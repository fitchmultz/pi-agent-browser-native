import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { parsePsCreationTime, readPsCreationTimesAsync } from "./process-identity-ps.js";

export interface ProcessCmdline {
	readonly argv?: readonly string[];
	readonly raw?: string;
}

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

export async function readWindowsProcess(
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

export async function readProcessCmdline(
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

export async function readUnixSnapshot(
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
