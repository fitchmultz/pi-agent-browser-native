import { execFile, execFileSync } from "node:child_process";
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
const execFileAsync = promisify(execFile);

async function readWindowsProcessField(
	pid: number,
	field: "CommandLine" | "ExecutablePath",
): Promise<string | undefined> {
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
				`[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').${field}`,
			],
			{ encoding: "utf8", timeout: 3_000, windowsHide: true },
		);
		const raw = stdout.trim();
		return raw.length > 0 ? raw : undefined;
	} catch {
		return undefined;
	}
}

async function readProcessCmdline(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): Promise<ProcessCmdline | undefined> {
	if (platform === "linux" || platform === "android") {
		try {
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/u, "");
			return cmdline.length > 0 ? { argv: cmdline.split("\0") } : undefined;
		} catch {
			return undefined;
		}
	}
	if (platform === "win32") {
		const raw = await readWindowsProcessField(pid, "CommandLine");
		return raw === undefined ? undefined : { raw };
	}
	try {
		const raw = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "args="], {
			encoding: "utf8",
			timeout: 1_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return raw.length > 0 ? { raw } : undefined;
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

/**
 * Verify a live PID belongs to an `agent-browser` daemon (and not an unrelated process that
 * recycled the PID after the daemon exited).
 */
export async function matchesAgentBrowserDaemonProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	if (platform === "win32") {
		return matchesWindowsDaemonExecutable(
			await readWindowsProcessField(pid, "ExecutablePath"),
			resolveWindowsAgentBrowser(env),
		);
	}
	const info = await readProcessCmdline(pid, platform);
	if (info === undefined) {
		return false;
	}
	const configuredBin = getAgentBrowserBinary(env);
	if (configuredBin === undefined) {
		return false;
	}
	const configuredBase = basename(configuredBin).toLowerCase();
	if (info.argv !== undefined) {
		return matchesDaemonArgv(info.argv, configuredBin, configuredBase);
	}
	return matchesDaemonRaw(info.raw ?? "", configuredBin, configuredBase);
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
function readSingletonOwner(profileDir: string, pid: number): "same" | "missing" | "other" {
	try {
		return readlinkSync(join(profileDir, "SingletonLock")) === `${hostname()}-${pid}`
			? "same"
			: "other";
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT"
			? "missing"
			: "other";
	}
}

function matchesRecordedFlattenedCommand(
	title: string,
	executableVariants: readonly string[],
): boolean {
	if (executableVariants.length === 0) {
		return false;
	}
	const first = title.split(/\s/u, 1)[0] ?? "";
	const command = SCRIPT_INTERPRETERS.has(basename(first))
		? title.slice(first.length).trimStart()
		: title;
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

function matchesFlattenedProfile(
	title: string,
	profileDir: string,
	executableVariants: readonly string[],
	source: "lock" | "ps" | "proc",
): boolean {
	if (!hasFlattenedBrowserCommand(title, executableVariants)) {
		return false;
	}
	if (source === "lock" && !title.includes(PROFILE_FLAG)) {
		return true;
	}
	const flag = FLATTENED_PROFILE_FLAG.exec(title);
	if (flag === null) {
		return false;
	}
	const value = title.slice(flag.index + flag[0].length);
	if (!value.startsWith(profileDir)) {
		return false;
	}
	const rest = value.slice(profileDir.length);
	// A following switch in a flattened Linux title could be part of a longer profile path.
	return (
		rest.length === 0 ||
		(source !== "proc" && /^ --\S/u.test(rest) && !FLATTENED_PROFILE_FLAG.test(rest))
	);
}

function matchesProfileArgs(
	args: readonly string[],
	profileDir: string,
	ownsLock: boolean,
): boolean {
	let hasProfile = false;
	for (const [index, arg] of args.entries()) {
		if (arg === PROFILE_FLAG || arg.startsWith(`${PROFILE_FLAG}=`)) {
			if (
				arg === PROFILE_FLAG
					? args[index + 1] !== profileDir
					: arg !== `${PROFILE_FLAG}=${profileDir}`
			) {
				return false;
			}
			hasProfile = true;
		}
	}
	return hasProfile || (ownsLock && !args.some((arg) => arg.includes(PROFILE_FLAG)));
}

export function matchesProfileBrowserArgv(
	argv: readonly string[],
	profileDir: string,
	pid: number,
	executablePath?: string,
): boolean {
	const owner = readSingletonOwner(profileDir, pid);
	if (owner === "other") {
		return false;
	}
	const first = argv[0];
	if (first === undefined) {
		return false;
	}
	const executableVariants = resolveExecutableVariants(executablePath);
	if (argv.length === 1) {
		// Chromium's Linux process title joins argv with spaces without escaping.
		return matchesFlattenedProfile(
			first,
			profileDir,
			executableVariants,
			owner === "same" ? "lock" : "proc",
		);
	}
	if (
		!isBrowserCommand(first, executableVariants) &&
		!(
			executableVariants.length > 0 &&
			SCRIPT_INTERPRETERS.has(basename(first)) &&
			argv[1] !== undefined &&
			matchesRecordedExecutable(argv[1], executableVariants)
		)
	) {
		return false;
	}
	return matchesProfileArgs(argv.slice(1), profileDir, owner === "same");
}

/**
 * Verify a live PID actually belongs to a browser launched against `profileDir` so OS PID
 * recycling after a crash cannot make a stale `.pi-auth.json` / `.pi-host.json` marker block
 * shared-mode calls or send `SIGTERM` to an unrelated process.
 */
export async function inspectProfileBrowserProcess(
	pid: number,
	profileDir: string,
	executablePath?: string,
): Promise<"match" | "mismatch" | "unknown"> {
	const info = await readProcessCmdline(pid);
	if (info === undefined) {
		return process.platform === "win32" ? "unknown" : "mismatch";
	}
	let matches: boolean;
	if (info.argv !== undefined) {
		matches = matchesProfileBrowserArgv(info.argv, profileDir, pid, executablePath);
	} else if (process.platform !== "win32") {
		const owner = readSingletonOwner(profileDir, pid);
		matches =
			owner !== "other" &&
			matchesFlattenedProfile(
				info.raw ?? "",
				profileDir,
				resolveExecutableVariants(executablePath),
				owner === "same" ? "lock" : "ps",
			);
	} else {
		const argsLine = info.raw ?? "";
		const expectedArg = `${PROFILE_FLAG}=${profileDir}`;
		matches = [expectedArg, `"${expectedArg}"`].some(
			(arg) => argsLine.includes(` ${arg} `) || argsLine.endsWith(` ${arg}`),
		);
	}
	return matches ? "match" : "mismatch";
}
