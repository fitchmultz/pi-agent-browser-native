import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, win32 } from "node:path";
import { promisify } from "node:util";
import { parsePsCreationTime, readPsCreationTimesAsync } from "./process-identity-ps.js";
import { resolveWindowsAgentBrowser } from "../../../scripts/windows-paths.mjs";
import {
	DARWIN_BROWSER_CANDIDATES,
	KNOWN_BROWSER_EXECUTABLE_BASENAMES,
	KNOWN_UNIX_BROWSER_BASENAMES,
} from "./config.js";
import { getAgentBrowserBinary } from "./process.js";

export { getLocalMachineId, isLocalMachine } from "./machine-id.js";

interface ProcessCmdline {
	readonly argv?: readonly string[];
	readonly raw?: string;
}

const SCRIPT_INTERPRETERS = new Set(["env", "node", "sh", "bash", "dash", "zsh"]);
// Chromium's shell launchers must exec the browser, not be recorded as the owner.
const BROWSER_SCRIPT_INTERPRETERS = new Set(["env", "node"]);
const SHELL_LAUNCH_INTERPRETERS = new Set(["sh", "bash", "dash", "zsh"]);
const execFileAsync = promisify(execFile);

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

async function readWindowsProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsProcess | undefined> {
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
			{ encoding: "utf8", env, timeout: 3_000, windowsHide: true },
		);
		return parseWindowsProcess(JSON.parse(stdout));
	} catch {
		return undefined;
	}
}

async function readProcessCmdline(
	pid: number,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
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
		return await readPs(pid, true, env);
	} catch {
		return undefined;
	}
}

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
		return errorCode(error) === "ENOENT" ? "missing" : "unknown";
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

const MAX_PID = 2_147_483_647;

function isValidPid(pid: number): boolean {
	return Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_PID;
}

export function probeProcess(pid: number): "live" | "dead" | "unknown" {
	if (!isValidPid(pid)) {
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
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ creationTime: string; raw?: string }> {
	const { stdout } = await execFileAsync(
		"ps",
		["-ww", "-p", String(pid), "-o", "lstart=", ...(withCommand ? ["-o", "args="] : [])],
		{
			encoding: "utf8",
			env: { ...env, LC_ALL: "C", TZ: "UTC" },
			timeout: 1_000,
		},
	);
	const output = stdout.trim();
	const start = parsePsCreationTime(output);
	return {
		creationTime: start,
		...(withCommand ? { raw: output.slice(start.length).trimStart() } : {}),
	};
}

let selfCreationTime: string | undefined;
const creationTimePass = new AsyncLocalStorage<Map<number, string | undefined>>();

/** Reuse process start-time reads only within one command/cleanup operation. */
export function runWithProcessIdentityPass<T>(run: () => T): T {
	if (creationTimePass.getStore() !== undefined) {
		return run();
	}
	return creationTimePass.run(new Map(), run);
}

/** Async pass wrapper that warms known PIDs with non-blocking ps before sync checks run. */
export async function runWithProcessIdentityPassAsync<T>(
	pids: Iterable<number>,
	run: () => T | Promise<T>,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<T> {
	if (creationTimePass.getStore() !== undefined) {
		return run();
	}
	const pass = new Map<number, string | undefined>();
	return await creationTimePass.run(pass, async () => {
		await prefetchProcessCreationTimes(pids, env, platform);
		return run();
	});
}

function collectMissingPids(
	pids: Iterable<number>,
	pass: Map<number, string | undefined>,
): number[] {
	return [...new Set(pids)].filter((pid) => isValidPid(pid) && !pass.has(pid));
}

function prefetchLinuxCreationTimes(
	pids: readonly number[],
	pass: Map<number, string | undefined>,
): void {
	for (const pid of pids) {
		let creationTime: string | undefined;
		try {
			creationTime = linuxCreationTime(pid);
		} catch {
			creationTime = undefined;
		}
		pass.set(pid, creationTime);
	}
}

function prefetchAsyncPids(
	pids: readonly number[],
	pass: Map<number, string | undefined>,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): number[] {
	const asyncPids: number[] = [];
	for (const pid of pids) {
		if (pid === process.pid && platform === process.platform) {
			pass.set(pid, readProcessCreationTimeSync(pid, env, platform));
		} else {
			asyncPids.push(pid);
		}
	}
	return asyncPids;
}

function excludeConfirmedDeadPids(
	pids: readonly number[],
	pass: Map<number, string | undefined>,
): number[] {
	const livePids: number[] = [];
	for (const pid of pids) {
		if (probeProcess(pid) === "dead") {
			pass.set(pid, undefined);
		} else {
			livePids.push(pid);
		}
	}
	return livePids;
}

const WINDOWS_PREFETCH_CONCURRENCY = 4;

async function prefetchWindowsCreationTimes(
	pids: readonly number[],
	pass: Map<number, string | undefined>,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const livePids = excludeConfirmedDeadPids(pids, pass);
	if (livePids.length === 0) {
		return;
	}
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < livePids.length) {
			const pid = livePids[nextIndex];
			nextIndex += 1;
			if (pid !== undefined) {
				pass.set(pid, (await readWindowsProcess(pid, env))?.creationTime);
			}
		}
	};
	const workerCount = Math.min(WINDOWS_PREFETCH_CONCURRENCY, livePids.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

export async function prefetchProcessCreationTimes(
	pids: Iterable<number>,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<void> {
	const pass = creationTimePass.getStore();
	if (pass === undefined) {
		return;
	}
	const missing = collectMissingPids(pids, pass);
	if (missing.length === 0) {
		return;
	}
	if (platform === "win32") {
		await prefetchWindowsCreationTimes(missing, pass, env);
		return;
	}
	if (platform === "linux" || platform === "android") {
		prefetchLinuxCreationTimes(missing, pass);
		return;
	}
	const asyncPids = excludeConfirmedDeadPids(prefetchAsyncPids(missing, pass, env, platform), pass);
	if (asyncPids.length === 0) {
		return;
	}
	const values = await readPsCreationTimesAsync(asyncPids, env);
	for (const pid of asyncPids) {
		pass.set(pid, values.get(pid));
	}
}

function readPsCreationTimeSync(pid: number, env: NodeJS.ProcessEnv): string {
	return parsePsCreationTime(
		execFileSync("ps", ["-ww", "-p", String(pid), "-o", "lstart="], {
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
			env: { ...env, LC_ALL: "C", TZ: "UTC" },
			timeout: 1_000,
		}),
	);
}

function readPlatformCreationTimeSync(
	pid: number,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): string | undefined {
	if (platform === "linux" || platform === "android") {
		return linuxCreationTime(pid);
	}
	if (platform === "win32") {
		return undefined;
	}
	if (pid === process.pid && platform === process.platform) {
		selfCreationTime ??= readPsCreationTimeSync(pid, env);
		return selfCreationTime;
	}
	return readPsCreationTimeSync(pid, env);
}

/**
 * Read a stable process start identity without blocking on async work. Legacy records without a
 * recorded identity keep the existing PID-liveness fallback.
 */
export function readProcessCreationTimeSync(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!isValidPid(pid)) {
		return undefined;
	}
	const pass = creationTimePass.getStore();
	if (pass?.has(pid) === true) {
		return pass.get(pid);
	}
	let creationTime: string | undefined;
	try {
		creationTime = readPlatformCreationTimeSync(pid, env, platform);
	} catch {
		creationTime = undefined;
	}
	pass?.set(pid, creationTime);
	return creationTime;
}

export async function readProcessCreationTime(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
	if (!isValidPid(pid)) {
		return undefined;
	}
	try {
		if (process.platform === "linux" || process.platform === "android") {
			return linuxCreationTime(pid);
		}
		if (process.platform === "win32") {
			return (await readWindowsProcess(pid, env))?.creationTime;
		}
		return (await readPs(pid, false, env)).creationTime;
	} catch {
		return undefined;
	}
}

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

async function readUnixSnapshot(
	pid: number,
	env: NodeJS.ProcessEnv,
): Promise<(ProcessCmdline & { creationTime: string }) | undefined> {
	if (process.platform !== "linux" && process.platform !== "android") {
		return readPs(pid, true, env);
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
