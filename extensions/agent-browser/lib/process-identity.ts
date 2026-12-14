import { execFile } from "node:child_process";
import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, win32 } from "node:path";
import { promisify } from "node:util";
import { resolveWindowsAgentBrowser } from "../../../scripts/windows-paths.mjs";
import {
	DARWIN_BROWSER_CANDIDATES,
	KNOWN_BROWSER_EXECUTABLE_BASENAMES,
	KNOWN_UNIX_BROWSER_BASENAMES,
} from "./config.js";
import { getAgentBrowserBinary } from "./process.js";

interface ProcessCmdline {
	readonly argv?: readonly string[];
	readonly raw?: string;
}

const SCRIPT_INTERPRETERS = new Set(["env", "node", "sh", "bash", "dash", "zsh"]);
// Chromium's shell launchers must exec the browser, not be recorded as the owner.
const BROWSER_SCRIPT_INTERPRETERS = new Set(["env", "node"]);
const execFileAsync = promisify(execFile);
const DAEMON_CACHE_TTL_MS = 5_000;
const MAX_DAEMON_CACHE_ENTRIES = 64;

interface VerifiedDaemonCacheEntry {
	readonly pid: number;
	readonly creationTime?: string;
	readonly expiresAt: number;
}

const verifiedDaemonCache = new Map<string, VerifiedDaemonCacheEntry>();

export function clearProcessIdentityCache(): void {
	verifiedDaemonCache.clear();
}

function cacheVerifiedDaemon(key: string, entry: VerifiedDaemonCacheEntry): void {
	if (verifiedDaemonCache.size >= MAX_DAEMON_CACHE_ENTRIES && !verifiedDaemonCache.has(key)) {
		const oldestKey = verifiedDaemonCache.keys().next().value;
		if (oldestKey !== undefined) {
			verifiedDaemonCache.delete(oldestKey);
		}
	}
	verifiedDaemonCache.set(key, entry);
}

function errorCode(error: unknown): unknown {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

interface WindowsProcess {
	readonly executablePath?: string;
	readonly creationTime?: string;
	readonly commandLine?: string;
}

function nonemptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseWindowsProcess(raw: unknown): WindowsProcess | undefined {
	if (typeof raw !== "object" || raw === null) {
		return undefined;
	}
	const executablePath = nonemptyString("ExecutablePath" in raw ? raw.ExecutablePath : undefined);
	const creationTime = nonemptyString("CreationDate" in raw ? raw.CreationDate : undefined);
	const commandLine = nonemptyString("CommandLine" in raw ? raw.CommandLine : undefined);
	return {
		...(executablePath !== undefined ? { executablePath } : {}),
		...(creationTime !== undefined ? { creationTime } : {}),
		...(commandLine !== undefined ? { commandLine } : {}),
	};
}

async function readWindowsProcess(pid: number): Promise<WindowsProcess | undefined> {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return undefined;
	}
	try {
		const { stdout } = await execFileAsync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ExecutablePath, CreationDate, CommandLine | ConvertTo-Json -Compress`,
			],
			{ encoding: "utf8", timeout: 3_000, windowsHide: true },
		);
		return parseWindowsProcess(JSON.parse(stdout));
	} catch {
		return undefined;
	}
}

async function readProcessCmdline(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): Promise<(ProcessCmdline & { readonly creationTime?: string }) | undefined> {
	if (platform === "linux" || platform === "android") {
		try {
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/u, "");
			return cmdline.length > 0 ? { argv: cmdline.split("\0") } : undefined;
		} catch {
			return undefined;
		}
	}
	try {
		return await readPs(pid, true);
	} catch {
		return undefined;
	}
}

function isDaemonBinaryToken(
	token: string,
	configuredBin: string,
	configuredBase: string,
): boolean {
	const base = basename(token).toLowerCase();
	if (
		base === "agent-browser" ||
		base.startsWith("agent-browser-") ||
		base.startsWith("agent-browser.")
	) {
		return true;
	}
	return configuredBin !== "agent-browser" && (token === configuredBin || base === configuredBase);
}

function matchesDaemonArgv(
	argv: readonly string[],
	configuredBin: string,
	configuredBase: string,
): boolean {
	const first = argv[0];
	if (first === undefined) {
		return false;
	}
	if (isDaemonBinaryToken(first, configuredBin, configuredBase)) {
		return true;
	}
	if (!SCRIPT_INTERPRETERS.has(basename(first).toLowerCase())) {
		return false;
	}
	for (let i = 1; i < Math.min(argv.length, 4); i++) {
		const token = argv[i];
		if (token === undefined || token.startsWith("-")) {
			return false;
		}
		if (SCRIPT_INTERPRETERS.has(basename(token).toLowerCase())) {
			continue;
		}
		return isDaemonBinaryToken(token, configuredBin, configuredBase);
	}
	return false;
}

function matchesDaemonRaw(raw: string, configuredBin: string, configuredBase: string): boolean {
	// ps flattens argv too. Keep matching a configured path containing spaces,
	// including when it is the script passed to a shebang interpreter.
	const argv = raw.split(/\s+/u);
	const first = argv[0] ?? "";
	const path = SCRIPT_INTERPRETERS.has(basename(first).toLowerCase())
		? raw.slice(first.length).trimStart()
		: raw;
	return (
		path === configuredBin ||
		path.startsWith(`${configuredBin} `) ||
		matchesDaemonArgv(argv, configuredBin, configuredBase)
	);
}

export function matchesWindowsDaemonExecutable(
	executablePath: string | undefined,
	configuredBin: string | undefined,
): boolean {
	return (
		executablePath !== undefined &&
		configuredBin !== undefined &&
		win32.normalize(executablePath).toLowerCase() === win32.normalize(configuredBin).toLowerCase()
	);
}

function evictPidFromDaemonCache(pid: number): void {
	for (const [key, entry] of verifiedDaemonCache) {
		if (entry.pid === pid) {
			verifiedDaemonCache.delete(key);
		}
	}
}

async function verifyDaemonProcess(
	pid: number,
	configuredBin: string,
	platform: NodeJS.Platform,
): Promise<{ readonly matched: boolean; readonly creationTime?: string }> {
	if (platform === "win32") {
		const winProc = await readWindowsProcess(pid);
		return {
			matched: matchesWindowsDaemonExecutable(winProc?.executablePath, configuredBin),
			...(winProc?.creationTime !== undefined ? { creationTime: winProc.creationTime } : {}),
		};
	}
	const info = await readProcessCmdline(pid, platform);
	if (info === undefined) {
		return { matched: false };
	}
	const configuredBase = basename(configuredBin).toLowerCase();
	const matched =
		info.argv !== undefined
			? matchesDaemonArgv(info.argv, configuredBin, configuredBase)
			: matchesDaemonRaw(info.raw ?? "", configuredBin, configuredBase);
	return {
		matched,
		...(info.creationTime !== undefined ? { creationTime: info.creationTime } : {}),
	};
}

/**
 * Verify a live PID belongs to an `agent-browser` daemon (and not an unrelated process that
 * recycled the PID after the daemon exited).
 */
export async function matchesAgentBrowserDaemonProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	if (probeProcess(pid) !== "live") {
		evictPidFromDaemonCache(pid);
		return false;
	}
	const configuredBin =
		platform === "win32" ? resolveWindowsAgentBrowser(env) : getAgentBrowserBinary(env);
	if (configuredBin === undefined) {
		return false;
	}
	const cacheKey = `${platform}\0${configuredBin}\0${pid}`;
	const cached = verifiedDaemonCache.get(cacheKey);
	if (cached !== undefined && Date.now() < cached.expiresAt) {
		return true;
	}
	const verification = await verifyDaemonProcess(pid, configuredBin, platform);
	if (verification.matched) {
		cacheVerifiedDaemon(cacheKey, {
			pid,
			...(verification.creationTime !== undefined
				? { creationTime: verification.creationTime }
				: {}),
			expiresAt: Date.now() + DAEMON_CACHE_TTL_MS,
		});
	}
	return verification.matched;
}

const PROFILE_FLAG = "--user-data-dir";
const FLATTENED_PROFILE_FLAG = / --user-data-dir[= ]/u;

function resolveExecutableVariants(executablePath: string | undefined): readonly string[] {
	if (executablePath === undefined || executablePath.length === 0) {
		return [];
	}
	const variants = new Set<string>([executablePath]);
	try {
		variants.add(realpathSync(executablePath));
	} catch {
		// Executable may be absent or a synthetic test path; retain the recorded path.
	}
	return [...variants];
}

function matchesRecordedExecutable(
	command: string,
	executableVariants: readonly string[],
): boolean {
	if (executableVariants.length === 0) {
		return false;
	}
	if (executableVariants.includes(command)) {
		return true;
	}
	try {
		return executableVariants.includes(realpathSync(command));
	} catch {
		return false;
	}
}

function isBrowserCommand(command: string, executableVariants: readonly string[]): boolean {
	return (
		matchesRecordedExecutable(command, executableVariants) ||
		KNOWN_BROWSER_EXECUTABLE_BASENAMES.has(basename(command).toLowerCase())
	);
}

// A stale lock can outlive its browser. It can rule out a PID, but cannot identify it alone.
function readSingletonOwner(
	profileDir: string,
	pid: number,
): "same" | "missing" | "other" | "unknown" {
	try {
		return readlinkSync(join(profileDir, "SingletonLock")) === `${hostname()}-${pid}`
			? "same"
			: "other";
	} catch (error) {
		return errorCode(error) === "ENOENT" ? "missing" : "unknown";
	}
}

function matchesRecordedFlattenedCommand(
	title: string,
	executableVariants: readonly string[],
): boolean {
	if (executableVariants.length === 0) {
		return false;
	}
	let command = title;
	for (let i = 0; i < 3; i++) {
		const first = command.split(/\s/u, 1)[0] ?? "";
		if (!BROWSER_SCRIPT_INTERPRETERS.has(basename(first))) {
			break;
		}
		command = command.slice(first.length).trimStart();
	}
	if (
		executableVariants.some((variant) => command === variant || command.startsWith(`${variant} `))
	) {
		return true;
	}
	const prefix = command.split(/\s--/u, 1)[0]?.trim();
	if (prefix !== undefined && prefix.length > 0) {
		try {
			return executableVariants.includes(realpathSync(prefix));
		} catch {
			return false;
		}
	}
	return false;
}

function hasFlattenedBrowserCommand(title: string, executableVariants: readonly string[]): boolean {
	if (matchesRecordedFlattenedCommand(title, executableVariants)) {
		return true;
	}
	if (
		DARWIN_BROWSER_CANDIDATES.some(
			(candidate) => title === candidate || title.startsWith(`${candidate} `),
		)
	) {
		return true;
	}
	const first = title.split(/\s/u, 1)[0] ?? "";
	return KNOWN_UNIX_BROWSER_BASENAMES.has(basename(first).toLowerCase());
}

type ProfileArgument = "match" | "mismatch" | "missing" | "unknown";

function inspectFlattenedProfile(
	title: string,
	profileDir: string,
	allowSwitchBoundary: boolean,
): ProfileArgument {
	const flag = FLATTENED_PROFILE_FLAG.exec(title);
	if (flag === null) {
		return "missing";
	}
	const value = title.slice(flag.index + flag[0].length);
	if (!value.startsWith(profileDir)) {
		return "mismatch";
	}
	const rest = value.slice(profileDir.length);
	if (rest.length === 0) {
		return "match";
	}
	if (FLATTENED_PROFILE_FLAG.test(rest)) {
		return "mismatch";
	}
	if (/^ --\S/u.test(rest)) {
		return allowSwitchBoundary ? "match" : "unknown";
	}
	return "mismatch";
}

function inspectProfileArgs(args: readonly string[], profileDir: string): ProfileArgument {
	let hasProfile = false;
	for (const [index, arg] of args.entries()) {
		if (arg === PROFILE_FLAG || arg.startsWith(`${PROFILE_FLAG}=`)) {
			if (
				arg === PROFILE_FLAG
					? args[index + 1] !== profileDir
					: arg !== `${PROFILE_FLAG}=${profileDir}`
			) {
				return "mismatch";
			}
			hasProfile = true;
		}
	}
	return hasProfile ? "match" : "missing";
}

// Windows CRT argument decoding: whitespace outside quotes delimits an argument, and
// backslashes immediately before a quote determine whether it is a literal quote.
function windowsArgs(commandLine: string): string[] {
	const args: string[] = [];
	const tokens = commandLine.matchAll(/([^"\\\s]+)|(\\*)(")|([\\]+)|(\s+)/gu);
	let arg = "";
	let quoted = false;
	let started = false;
	for (const [token, , slashes, quote, , space] of tokens) {
		if (quote !== undefined) {
			const count = slashes?.length ?? 0;
			arg += "\\".repeat(Math.floor(count / 2));
			if (count % 2 === 0) {
				quoted = !quoted;
			} else {
				arg += '"';
			}
		} else if (space !== undefined && !quoted) {
			if (started) {
				args.push(arg);
				arg = "";
				started = false;
			}
			continue;
		} else {
			arg += token;
		}
		started = true;
	}
	if (started) {
		args.push(arg);
	}
	return args;
}

interface ProcessIdentity {
	readonly pid: number;
	readonly creationTime?: string;
}

export type ProcessOwnership =
	| { readonly kind: "match"; readonly pid: number; readonly creationTime: string }
	| { readonly kind: "dead" | "mismatch" | "unknown" };

export function probeProcess(pid: number): "live" | "dead" | "unknown" {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return "unknown";
	}
	try {
		process.kill(pid, 0);
		return "live";
	} catch (error) {
		switch (errorCode(error)) {
			case "ESRCH":
				return "dead";
			case "EPERM":
				return "live";
			default:
				return "unknown";
		}
	}
}

function linuxCreationTime(pid: number): string {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	// comm is parenthesized and can itself contain spaces and closing parentheses.
	const tick = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	if (tick === undefined || !/^\d+$/u.test(tick)) {
		throw new Error("Missing process start time");
	}
	return tick;
}

async function readPs(
	pid: number,
	withCommand: boolean,
): Promise<{ creationTime: string; raw?: string }> {
	const { stdout } = await execFileAsync(
		"ps",
		["-ww", "-p", String(pid), "-o", "lstart=", ...(withCommand ? ["-o", "args="] : [])],
		{
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
			timeout: 1_000,
		},
	);
	const output = stdout.trim();
	const start = /^\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}/u.exec(output)?.[0];
	if (start === undefined) {
		throw new Error("Missing process start time");
	}
	return {
		creationTime: start,
		...(withCommand ? { raw: output.slice(start.length).trimStart() } : {}),
	};
}

export async function readProcessCreationTime(pid: number): Promise<string | undefined> {
	try {
		if (process.platform === "linux" || process.platform === "android") {
			return linuxCreationTime(pid);
		}
		if (process.platform === "win32") {
			return (await readWindowsProcess(pid))?.creationTime;
		}
		return (await readPs(pid, false)).creationTime;
	} catch {
		return undefined;
	}
}

function inspectUnixArgv(
	argv: readonly string[],
	profileDir: string,
	variants: readonly string[],
): ProfileArgument {
	const [first, script] = argv;
	if (first === undefined) {
		return "unknown";
	}
	if (isBrowserCommand(first, variants)) {
		return inspectProfileArgs(argv.slice(1), profileDir);
	}
	return BROWSER_SCRIPT_INTERPRETERS.has(basename(first)) &&
		script !== undefined &&
		matchesRecordedExecutable(script, variants)
		? inspectProfileArgs(argv.slice(2), profileDir)
		: "mismatch";
}

function inspectUnixCommand(
	info: ProcessCmdline,
	profileDir: string,
	executablePath: string | undefined,
	ownsLock: boolean,
): ProfileArgument {
	const variants = resolveExecutableVariants(executablePath);
	const argv = info.argv;
	if (argv !== undefined && argv.length !== 1) {
		return inspectUnixArgv(argv, profileDir, variants);
	}
	const title = info.raw ?? argv?.[0] ?? "";
	if (title.length === 0) {
		return "unknown";
	}
	return hasFlattenedBrowserCommand(title, variants)
		? inspectFlattenedProfile(title, profileDir, argv === undefined || ownsLock)
		: "mismatch";
}

export function matchesProfileBrowserArgv(
	argv: readonly string[],
	profileDir: string,
	pid: number,
	executablePath?: string,
): boolean {
	const owner = readSingletonOwner(profileDir, pid);
	return (
		(owner === "same" || owner === "missing") &&
		inspectUnixCommand({ argv }, profileDir, executablePath, owner === "same") === "match"
	);
}

interface BrowserProcessRecord extends ProcessIdentity {
	readonly executablePath?: string;
}

interface ProfileObservation {
	readonly creationTime: string;
	readonly profile: ProfileArgument;
}

function isWindowsBrowserImage(image: string, configured: string | undefined): boolean {
	const base = win32.basename(image).toLowerCase();
	return (
		matchesWindowsDaemonExecutable(image, configured) ||
		base === "msedge.exe" ||
		(base.endsWith(".exe") && KNOWN_UNIX_BROWSER_BASENAMES.has(base.slice(0, -4)))
	);
}

async function observeWindowsBrowser(
	record: BrowserProcessRecord,
	profileDir: string,
): Promise<ProfileObservation | undefined> {
	const entry = await readWindowsProcess(record.pid);
	if (
		entry?.executablePath === undefined ||
		entry.commandLine === undefined ||
		entry.creationTime === undefined
	) {
		return undefined;
	}
	const profile = isWindowsBrowserImage(entry.executablePath, record.executablePath)
		? inspectProfileArgs(windowsArgs(entry.commandLine).slice(1), profileDir)
		: "mismatch";
	return { creationTime: entry.creationTime, profile };
}

async function readUnixSnapshot(
	pid: number,
): Promise<(ProcessCmdline & { creationTime: string }) | undefined> {
	if (process.platform !== "linux" && process.platform !== "android") {
		return readPs(pid, true);
	}
	const creationTime = linuxCreationTime(pid);
	const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/u, "");
	return cmdline.length > 0 && linuxCreationTime(pid) === creationTime
		? { creationTime, argv: cmdline.split("\0") }
		: undefined;
}

function hasDifferentCreationTime(record: ProcessIdentity, actual: string): boolean {
	return record.creationTime !== undefined && record.creationTime !== actual;
}

async function observeUnixBrowser(
	record: BrowserProcessRecord,
	profileDir: string,
): Promise<ProfileObservation | undefined> {
	const snapshot = await readUnixSnapshot(record.pid);
	const owner = readSingletonOwner(profileDir, record.pid);
	if (snapshot === undefined || owner === "unknown") {
		return undefined;
	}
	const { creationTime } = snapshot;
	if (owner === "other" || hasDifferentCreationTime(record, creationTime)) {
		return { creationTime, profile: "mismatch" };
	}
	const profile = inspectUnixCommand(snapshot, profileDir, record.executablePath, owner === "same");
	if (profile === "missing" && (owner === "same" || record.creationTime !== undefined)) {
		return {
			creationTime,
			profile: owner === "same" && record.creationTime !== undefined ? "match" : "unknown",
		};
	}
	return { creationTime, profile };
}

async function observeBrowser(
	record: BrowserProcessRecord,
	profileDir: string,
): Promise<ProfileObservation | undefined> {
	try {
		return process.platform === "win32"
			? await observeWindowsBrowser(record, profileDir)
			: await observeUnixBrowser(record, profileDir);
	} catch {
		return undefined;
	}
}

/** A failed lookup never proves absence or a conflicting identity. */
export async function inspectProfileBrowserProcess(
	record: BrowserProcessRecord,
	profileDir: string,
): Promise<ProcessOwnership> {
	const { pid } = record;
	const liveness = probeProcess(pid);
	if (liveness !== "live") {
		return { kind: liveness };
	}
	const observed = await observeBrowser(record, profileDir);
	const current = probeProcess(pid);
	if (current !== "live") {
		return { kind: current };
	}
	if (observed === undefined || observed.profile === "unknown") {
		return { kind: "unknown" };
	}
	const { creationTime, profile } = observed;
	if (profile !== "match" || hasDifferentCreationTime(record, creationTime)) {
		return { kind: "mismatch" };
	}
	return { kind: "match", pid, creationTime };
}
