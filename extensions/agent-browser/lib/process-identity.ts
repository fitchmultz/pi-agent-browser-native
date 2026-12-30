import { readlinkSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, win32 } from "node:path";
import { resolveWindowsAgentBrowser } from "../../../scripts/windows-paths.mjs";
import {
	DARWIN_BROWSER_CANDIDATES,
	KNOWN_BROWSER_EXECUTABLE_BASENAMES,
	KNOWN_UNIX_BROWSER_BASENAMES,
} from "./config.js";
import { getAgentBrowserBinary } from "./process.js";
import {
	probeProcess,
	readProcessCmdline,
	readUnixSnapshot,
	readWindowsProcess,
	type ProcessCmdline,
} from "./process-observation.js";

const SCRIPT_INTERPRETERS = new Set(["env", "node", "sh", "bash", "dash", "zsh"]);
// Chromium's shell launchers must exec the browser, not be recorded as the owner.
const BROWSER_SCRIPT_INTERPRETERS = new Set(["env", "node"]);
const SHELL_LAUNCH_INTERPRETERS = new Set(["sh", "bash", "dash", "zsh"]);
function matchesRawWatcherLabel(raw: string, label: string): boolean {
	if (label.length === 0) {
		return false;
	}
	for (let i = raw.indexOf(label); i !== -1; i = raw.indexOf(label, i + 1)) {
		const before = i === 0 ? undefined : raw[i - 1];
		const after = raw[i + label.length];
		if (
			(before === undefined || /\s/u.test(before)) &&
			(after === undefined || /\s/u.test(after))
		) {
			return true;
		}
	}
	return false;
}

export async function isHostWatcher(
	pid: number,
	label: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	if (probeProcess(pid) !== "live") {
		return false;
	}
	const command = await readProcessCmdline(pid, process.platform, env);
	if (command?.argv !== undefined) {
		return command.argv.includes(label);
	}
	return command?.raw !== undefined && matchesRawWatcherLabel(command.raw, label);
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

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const NODE_CODE_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
const NODE_VALUE_FLAGS = new Set(
	"-r --require --import --loader --experimental-loader --env-file --env-file-if-exists -C --conditions --title --redirect-warnings --diagnostic-dir --heap-prof-dir --cpu-prof-dir --inspect-port".split(
		" ",
	),
);
const MAX_INTERPRETER_DEPTH = 3;

function isNodeCodeFlag(token: string): boolean {
	return NODE_CODE_FLAGS.has(token) || token.startsWith("--eval=") || token.startsWith("--print=");
}

function advanceNodeArgvFlag(argv: readonly string[], index: number): number | undefined {
	const token = argv[index];
	if (token === undefined || isNodeCodeFlag(token)) {
		return undefined;
	}
	return index + (NODE_VALUE_FLAGS.has(token) ? 2 : 1);
}

function skipArgvInterpreterOptions(
	argv: readonly string[],
	startIndex: number,
	interpreter: string,
): number | undefined {
	let index = startIndex;
	while (index < argv.length) {
		const token = argv[index];
		if (token === undefined) {
			return undefined;
		}
		if (interpreter === "env" && ENV_ASSIGNMENT_RE.test(token)) {
			index += 1;
			continue;
		}
		if (interpreter === "node" && token.startsWith("-")) {
			if (token === "--") {
				return index + 1;
			}
			const next = advanceNodeArgvFlag(argv, index);
			if (next === undefined) {
				return undefined;
			}
			index = next;
			continue;
		}
		return index;
	}
	return undefined;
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
	let interpreter = basename(first).toLowerCase();
	if (!SCRIPT_INTERPRETERS.has(interpreter)) {
		return false;
	}
	let index = 1;
	for (let depth = 1; depth <= MAX_INTERPRETER_DEPTH; depth++) {
		const nextIndex = skipArgvInterpreterOptions(argv, index, interpreter);
		const token = nextIndex === undefined ? undefined : argv[nextIndex];
		if (nextIndex === undefined || token === undefined || token.startsWith("-")) {
			return false;
		}
		if (isDaemonBinaryToken(token, configuredBin, configuredBase)) {
			return true;
		}
		const base = basename(token).toLowerCase();
		if (!SCRIPT_INTERPRETERS.has(base)) {
			return false;
		}
		interpreter = base;
		index = nextIndex + 1;
	}
	return false;
}

function nextRawToken(text: string): string {
	return text.split(/\s/u, 1)[0] ?? "";
}

function skipRawNodeFlags(text: string): string | undefined {
	let rest = text;
	for (let token = nextRawToken(rest); token.startsWith("-"); token = nextRawToken(rest)) {
		if (token === "--") {
			return rest.slice(token.length).trimStart();
		}
		if (isNodeCodeFlag(token)) {
			return undefined;
		}
		rest = rest.slice(token.length).trimStart();
		if (NODE_VALUE_FLAGS.has(token)) {
			rest = rest.slice(nextRawToken(rest).length).trimStart();
		}
	}
	return rest;
}

function stripLeadingInterpreters(raw: string): string | undefined {
	let rest = raw.trimStart();
	for (let i = 0; i < MAX_INTERPRETER_DEPTH; i++) {
		const token = nextRawToken(rest);
		const base = basename(token).toLowerCase();
		if (token.length === 0 || !SCRIPT_INTERPRETERS.has(base)) {
			return rest;
		}
		rest = rest.slice(token.length).trimStart();
		if (base === "env") {
			for (let next = nextRawToken(rest); ENV_ASSIGNMENT_RE.test(next); next = nextRawToken(rest)) {
				rest = rest.slice(next.length).trimStart();
			}
		} else if (base === "node") {
			const next = skipRawNodeFlags(rest);
			if (next === undefined) {
				return undefined;
			}
			rest = next;
		}
	}
	return rest;
}

function matchesDaemonRaw(raw: string, configuredBin: string, configuredBase: string): boolean {
	// ps flattens argv too. Keep matching a configured path containing spaces,
	// including when it is the script passed to a shebang interpreter.
	const path = stripLeadingInterpreters(raw);
	return (
		path !== undefined &&
		(path === configuredBin ||
			path.startsWith(`${configuredBin} `) ||
			matchesDaemonArgv(raw.trim().split(/\s+/u), configuredBin, configuredBase))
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

async function verifyDaemonProcess(
	pid: number,
	configuredBin: string,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): Promise<boolean | undefined> {
	if (platform === "win32") {
		const winProc = await readWindowsProcess(pid, env);
		return winProc?.executablePath === undefined
			? undefined
			: matchesWindowsDaemonExecutable(winProc.executablePath, configuredBin);
	}
	const info = await readProcessCmdline(pid, platform, env);
	if (info === undefined || info.raw === "") {
		return undefined;
	}
	const configuredBase = basename(configuredBin).toLowerCase();
	return info.argv !== undefined
		? matchesDaemonArgv(info.argv, configuredBin, configuredBase)
		: matchesDaemonRaw(info.raw ?? "", configuredBin, configuredBase);
}

/**
 * Verify a live PID belongs to an `agent-browser` daemon (and not an unrelated process that
 * recycled the PID after the daemon exited).
 */
export async function inspectDaemonProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<"live" | "dead" | "unknown"> {
	const status = probeProcess(pid);
	if (status !== "live") {
		return status;
	}
	const configuredBin =
		platform === "win32" ? resolveWindowsAgentBrowser(env) : getAgentBrowserBinary(env);
	const matches =
		configuredBin === undefined
			? undefined
			: await verifyDaemonProcess(pid, configuredBin, platform, env);
	if (matches === false) {
		return "dead";
	}
	const current = probeProcess(pid);
	if (current !== "live") {
		return current;
	}
	return matches === true ? "live" : "unknown";
}

export async function matchesAgentBrowserDaemonProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	return (await inspectDaemonProcess(pid, env, platform)) === "live";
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
	let target: string;
	try {
		target = readlinkSync(join(profileDir, "SingletonLock"));
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT"
			? "missing"
			: "unknown";
	}
	if (target === `${hostname()}-${pid}`) {
		return "same";
	}
	const match = /^(.+)-(\d+)$/u.exec(target);
	if (match === null || match[1] !== hostname()) {
		return "other";
	}
	const targetPid = Number(match[2]);
	if (!Number.isSafeInteger(targetPid) || targetPid <= 0) {
		return "other";
	}
	switch (probeProcess(targetPid)) {
		case "dead":
			return "missing";
		case "live":
			return "other";
		case "unknown":
			return "unknown";
	}
}

function matchesFlattenedExecutable(
	command: string,
	executableVariants: readonly string[],
): boolean {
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
		if (!BROWSER_SCRIPT_INTERPRETERS.has(basename(first).toLowerCase())) {
			break;
		}
		command = command.slice(first.length).trimStart();
	}
	return matchesFlattenedExecutable(command, executableVariants);
}

function isFlattenedShellLauncher(title: string, executableVariants: readonly string[]): boolean {
	if (executableVariants.length === 0) {
		return false;
	}
	let command = title;
	const first = command.split(/\s/u, 1)[0] ?? "";
	if (basename(first).toLowerCase() === "env") {
		command = command.slice(first.length).trimStart();
	}
	const shell = command.split(/\s/u, 1)[0] ?? "";
	if (!SHELL_LAUNCH_INTERPRETERS.has(basename(shell).toLowerCase())) {
		return false;
	}
	command = command.slice(shell.length).trimStart();
	return matchesFlattenedExecutable(command, executableVariants);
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

function inspectShellLauncherArgs(args: readonly string[], profileDir: string): ProfileArgument {
	return inspectProfileArgs(args, profileDir) === "match" ? "unknown" : "mismatch";
}

function inspectInterpretedUnixArgv(
	argv: readonly string[],
	profileDir: string,
	variants: readonly string[],
): ProfileArgument {
	const [first = "", second, third] = argv;
	const firstBase = basename(first).toLowerCase();
	if (second === undefined) {
		return "mismatch";
	}
	if (SHELL_LAUNCH_INTERPRETERS.has(firstBase)) {
		return matchesRecordedExecutable(second, variants)
			? inspectShellLauncherArgs(argv.slice(2), profileDir)
			: "mismatch";
	}
	if (!BROWSER_SCRIPT_INTERPRETERS.has(firstBase)) {
		return "mismatch";
	}
	if (matchesRecordedExecutable(second, variants)) {
		return inspectProfileArgs(argv.slice(2), profileDir);
	}
	if (firstBase !== "env" || third === undefined || !matchesRecordedExecutable(third, variants)) {
		return "mismatch";
	}
	const secondBase = basename(second).toLowerCase();
	if (BROWSER_SCRIPT_INTERPRETERS.has(secondBase)) {
		return inspectProfileArgs(argv.slice(3), profileDir);
	}
	return SHELL_LAUNCH_INTERPRETERS.has(secondBase)
		? inspectShellLauncherArgs(argv.slice(3), profileDir)
		: "mismatch";
}

function inspectUnixArgv(
	argv: readonly string[],
	profileDir: string,
	variants: readonly string[],
): ProfileArgument {
	const first = argv[0];
	if (first === undefined) {
		return "unknown";
	}
	if (isBrowserCommand(first, variants)) {
		return inspectProfileArgs(argv.slice(1), profileDir);
	}
	return inspectInterpretedUnixArgv(argv, profileDir, variants);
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
	if (hasFlattenedBrowserCommand(title, variants)) {
		return inspectFlattenedProfile(title, profileDir, argv === undefined || ownsLock);
	}
	if (isFlattenedShellLauncher(title, variants)) {
		const profile = inspectFlattenedProfile(title, profileDir, argv === undefined || ownsLock);
		return profile === "match" || profile === "unknown" ? "unknown" : "mismatch";
	}
	return "mismatch";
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
	env: NodeJS.ProcessEnv,
): Promise<ProfileObservation | undefined> {
	const entry = await readWindowsProcess(record.pid, env);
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

function hasDifferentCreationTime(record: ProcessIdentity, actual: string): boolean {
	return record.creationTime !== undefined && record.creationTime !== actual;
}

async function observeUnixBrowser(
	record: BrowserProcessRecord,
	profileDir: string,
	env: NodeJS.ProcessEnv,
): Promise<ProfileObservation | undefined> {
	const snapshot = await readUnixSnapshot(record.pid, env);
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
	env: NodeJS.ProcessEnv,
): Promise<ProfileObservation | undefined> {
	try {
		return process.platform === "win32"
			? await observeWindowsBrowser(record, profileDir, env)
			: await observeUnixBrowser(record, profileDir, env);
	} catch {
		return undefined;
	}
}

/** A failed lookup never proves absence or a conflicting identity. */
export async function inspectProfileBrowserProcess(
	record: BrowserProcessRecord,
	profileDir: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<ProcessOwnership> {
	const { pid } = record;
	const liveness = probeProcess(pid);
	if (liveness !== "live") {
		return { kind: liveness };
	}
	const observed = await observeBrowser(record, profileDir, env);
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
