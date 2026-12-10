import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, win32 } from "node:path";
import { resolveWindowsAgentBrowser } from "../../../scripts/windows-paths.mjs";
import { getAgentBrowserBinary } from "./process.js";

interface ProcessCmdline {
	readonly argv?: readonly string[];
	readonly raw?: string;
}

const SCRIPT_INTERPRETERS = new Set(["env", "node", "sh", "bash", "dash", "zsh"]);

function readWindowsProcessField(
	pid: number,
	field: "CommandLine" | "ExecutablePath",
): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return undefined;
	}
	try {
		const raw = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').${field}`,
			],
			{ encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
		).trim();
		return raw.length > 0 ? raw : undefined;
	} catch {
		return undefined;
	}
}

function readProcessCmdline(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): ProcessCmdline | undefined {
	if (platform === "linux" || platform === "android") {
		try {
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/u, "");
			return cmdline.length > 0 ? { argv: cmdline.split("\0") } : undefined;
		} catch {
			return undefined;
		}
	}
	if (platform === "win32") {
		const raw = readWindowsProcessField(pid, "CommandLine");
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
export function matchesAgentBrowserDaemonProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (platform === "win32") {
		return matchesWindowsDaemonExecutable(
			readWindowsProcessField(pid, "ExecutablePath"),
			resolveWindowsAgentBrowser(env),
		);
	}
	const info = readProcessCmdline(pid, platform);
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

function matchesFlattenedProfile(title: string, profileDir: string, pid: number): boolean {
	for (const separator of ["=", " "]) {
		const expected = ` --user-data-dir${separator}${profileDir}`;
		const index = title.indexOf(expected);
		if (index === -1) {
			continue;
		}
		const rest = title.slice(index + expected.length);
		if (rest.length > 0 && !/^ --\S/u.test(rest)) {
			continue;
		}
		try {
			return readlinkSync(join(profileDir, "SingletonLock")) === `${hostname()}-${pid}`;
		} catch (error) {
			// Without the lock, a following switch could be part of a longer profile path.
			return (
				rest.length === 0 && error instanceof Error && "code" in error && error.code === "ENOENT"
			);
		}
	}
	return false;
}

export function matchesProfileBrowserArgv(
	argv: readonly string[],
	profileDir: string,
	pid: number,
): boolean {
	if (argv.length === 1) {
		// Chromium's Linux process title joins argv with spaces without escaping.
		return matchesFlattenedProfile(argv[0] ?? "", profileDir, pid);
	}
	const flag = "--user-data-dir";
	const expectedArg = `${flag}=${profileDir}`;
	return argv
		.slice(1)
		.some((arg, index) => arg === expectedArg || (arg === flag && argv[index + 2] === profileDir));
}

/**
 * Verify a live PID actually belongs to a browser launched against `profileDir` so OS PID
 * recycling after a crash cannot make a stale `.pi-auth.json` / `.pi-host.json` marker block
 * shared-mode calls or send `SIGTERM` to an unrelated process.
 */
export function matchesProfileBrowserProcess(pid: number, profileDir: string): boolean {
	const expectedArg = `--user-data-dir=${profileDir}`;
	const info = readProcessCmdline(pid);
	if (info === undefined) {
		return false;
	}
	if (info.argv !== undefined) {
		return matchesProfileBrowserArgv(info.argv, profileDir, pid);
	}
	const argsLine = info.raw ?? "";
	return [expectedArg, `"${expectedArg}"`].some(
		(arg) => argsLine.includes(` ${arg} `) || argsLine.endsWith(` ${arg}`),
	);
}
