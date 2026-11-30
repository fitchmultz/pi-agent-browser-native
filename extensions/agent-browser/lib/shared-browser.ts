import {
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	closeSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import { dirname, join } from "node:path";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	resolveSharedProfileDir,
} from "./config.js";
import { runAgentBrowser } from "./process.js";

export interface SharedHostInfo {
	readonly port: number;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

const LOCK_STALE_MS = 35_000;
const LOCK_WAIT_TIMEOUT_MS = 35_000;
const LOCK_POLL_MS = 100;
const CDP_PROBE_TIMEOUT_MS = 450;

/** In-memory cache of `sessionName -> attached host port` for zero-overhead follow-ups. */
const attachedPortCache = new Map<string, number>();

export function clearSharedBrowserCache(): void {
	attachedPortCache.clear();
}

function readDevToolsPort(profileDir: string): number | undefined {
	const portFile = join(profileDir, "DevToolsActivePort");
	if (!existsSync(portFile)) {
		return undefined;
	}
	try {
		const firstLine = readFileSync(portFile, "utf8").split(/\r?\n/u)[0]?.trim();
		if (!firstLine) {
			return undefined;
		}
		const port = Number.parseInt(firstLine, 10);
		return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
	} catch {
		return undefined;
	}
}

/** Fast loopback probe (~1 ms) to confirm the shared browser CDP endpoint is actually serving. */
export function probeCdpPort(port: number): Promise<boolean> {
	return new Promise<boolean>((resolvePromise) => {
		const req = httpGet(
			{ host: "127.0.0.1", port, path: "/json/version", timeout: CDP_PROBE_TIMEOUT_MS },
			(res) => {
				res.resume();
				resolvePromise(res.statusCode === 200);
			},
		);
		req.on("timeout", () => {
			req.destroy();
			resolvePromise(false);
		});
		req.on("error", () => {
			resolvePromise(false);
		});
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return getErrorCode(error) === "EPERM";
	}
}

function isLockStale(lockPath: string): boolean {
	try {
		const stats = statSync(lockPath);
		if (Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
			return true;
		}
		const content = readFileSync(lockPath, "utf8").trim();
		const pid = Number.parseInt(content, 10);
		if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) {
			return true;
		}
	} catch {
		return true;
	}
	return false;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolvePromise) => {
		const timer = setTimeout(resolvePromise, ms);
		timer.unref();
	});
}

async function acquireLockFile(lockPath: string, deadline: number): Promise<void> {
	try {
		const fd = openSync(lockPath, "wx", 0o600);
		writeFileSync(fd, `${process.pid}\n`);
		closeSync(fd);
		return;
	} catch (error) {
		if (getErrorCode(error) !== "EEXIST") {
			throw error;
		}
		if (isLockStale(lockPath)) {
			try {
				unlinkSync(lockPath);
			} catch {
				// Another process beat us to removing the stale lock.
			}
			return acquireLockFile(lockPath, deadline);
		}
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for shared browser startup lock (${lockPath}).`, {
				cause: error,
			});
		}
		await sleep(LOCK_POLL_MS);
		return acquireLockFile(lockPath, deadline);
	}
}

async function withProfileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	await acquireLockFile(lockPath, Date.now() + LOCK_WAIT_TIMEOUT_MS);
	try {
		return await fn();
	} finally {
		try {
			unlinkSync(lockPath);
		} catch {
			// Ignore if already cleaned up.
		}
	}
}

function resolveExecutable(config: BrowserConfig, env: NodeJS.ProcessEnv): string | undefined {
	if (config.executablePath && config.executablePath.length > 0) {
		return config.executablePath;
	}
	return detectPreferredBrowserExecutable(env);
}

function buildHostLaunchArgs(
	hostSession: string,
	profileDir: string,
	executablePath: string | undefined,
	idleTimeoutMs: number,
	headed: boolean,
	url: string,
): string[] {
	const args = ["--session", hostSession, "--profile", profileDir];
	if (executablePath) {
		args.push("--executable-path", executablePath);
	}
	if (headed) {
		args.push("--headed");
	}
	args.push("--idle-timeout", String(headed ? 0 : idleTimeoutMs));
	args.push("--json", "open", url);
	return args;
}

/**
 * Ensure the persistent shared browser host is running for the selected profile and return its live CDP port.
 * Fast path when already running: reads DevToolsActivePort + 1 ms loopback check (zero subprocesses).
 */
export async function ensureSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<SharedHostInfo> {
	const env = options.env ?? process.env;
	const { profileDir, hostSession, profileLabel } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);

	// Fast path without lock: if DevToolsActivePort exists and responds, return immediately.
	const existingPort = readDevToolsPort(profileDir);
	if (existingPort !== undefined && (await probeCdpPort(existingPort))) {
		return { port: existingPort, profileDir, hostSession, profileLabel };
	}

	const lockPath = `${profileDir}.lock`;
	return withProfileLock(lockPath, async () => {
		const recheckedPort = readDevToolsPort(profileDir);
		if (recheckedPort !== undefined && (await probeCdpPort(recheckedPort))) {
			return { port: recheckedPort, profileDir, hostSession, profileLabel };
		}

		mkdirSync(profileDir, { recursive: true, mode: 0o700 });
		const stalePortFile = join(profileDir, "DevToolsActivePort");
		if (existsSync(stalePortFile)) {
			rmSync(stalePortFile, { force: true });
		}

		// Close any lingering host daemon whose browser exited or crashed.
		await runAgentBrowser({
			args: ["--session", hostSession, "close"],
			cwd: options.cwd,
			env,
			timeoutMs: 5_000,
		});

		const executablePath = resolveExecutable(options.config, env);
		const launchArgs = buildHostLaunchArgs(
			hostSession,
			profileDir,
			executablePath,
			options.config.idleTimeoutMs,
			false,
			"about:blank",
		);
		const result = await runAgentBrowser({
			args: launchArgs,
			cwd: options.cwd,
			env,
			timeoutMs: 30_000,
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (result.spawnError) {
			throw new Error(result.spawnError);
		}
		if (result.exitCode !== 0) {
			const detail = (result.stderr || result.stdout).trim();
			throw new Error(
				`Failed to start shared persistent browser (${hostSession}): ${detail || `exit ${result.exitCode}`}`,
			);
		}

		const port = readDevToolsPort(profileDir);
		if (port === undefined || !(await probeCdpPort(port))) {
			throw new Error(
				`Shared persistent browser started (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
			);
		}
		return { port, profileDir, hostSession, profileLabel };
	});
}

function tabMarkerPath(profileDir: string, sessionName: string): string {
	return join(profileDir, ".pi-tabs", `${sessionName}.json`);
}

function readAttachedMarkerPort(profileDir: string, sessionName: string): number | undefined {
	const filePath = tabMarkerPath(profileDir, sessionName);
	if (!existsSync(filePath)) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (typeof parsed === "object" && parsed !== null && "port" in parsed) {
			const port = (parsed as { port?: unknown }).port;
			return typeof port === "number" ? port : undefined;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function writeAttachedMarkerPort(profileDir: string, sessionName: string, port: number): void {
	const filePath = tabMarkerPath(profileDir, sessionName);
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	writeFileSync(filePath, JSON.stringify({ port, updatedAt: Date.now() }), { mode: 0o600 });
}

function removeAttachedMarker(profileDir: string, sessionName: string): void {
	try {
		rmSync(tabMarkerPath(profileDir, sessionName), { force: true });
	} catch {
		// Ignore cleanup errors.
	}
}

async function isAgentDaemonActive(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	const info = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "session", "info"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	if (info.exitCode !== 0) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(info.stdout);
		if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
			return false;
		}
		const runtime = parsed.data.runtime;
		return parsed.data.active === true && isRecord(runtime) && runtime.browserLaunched === true;
	} catch {
		return false;
	}
}

/**
 * Ensure `sessionName` is attached to the live shared browser host in its own private pinned tab.
 * Reuses an already-attached session (including across parent <-> subagent processes) without opening duplicate tabs.
 */
export async function ensureSessionAttachedToSharedHost(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly forceReattach?: boolean;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { sessionName, host } = options;

	if (!options.forceReattach && attachedPortCache.get(sessionName) === host.port) {
		return;
	}

	if (!options.forceReattach) {
		const markerPort = readAttachedMarkerPort(host.profileDir, sessionName);
		if (markerPort === host.port && (await isAgentDaemonActive(sessionName, options.cwd, env))) {
			attachedPortCache.set(sessionName, host.port);
			return;
		}
	}

	// Clean up any stale daemon bound to an old CDP port before attaching fresh.
	await runAgentBrowser({
		args: ["--session", sessionName, "close"],
		cwd: options.cwd,
		env,
		timeoutMs: 5_000,
	});

	const attachResult = await runAgentBrowser({
		args: [
			"--session",
			sessionName,
			"--cdp",
			String(host.port),
			"--pin-tab",
			"--json",
			"tab",
			"new",
			"about:blank",
		],
		cwd: options.cwd,
		env,
		timeoutMs: 15_000,
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (attachResult.spawnError) {
		throw new Error(attachResult.spawnError);
	}
	if (attachResult.exitCode !== 0) {
		const detail = (attachResult.stderr || attachResult.stdout).trim();
		throw new Error(
			`Failed to attach session "${sessionName}" to shared browser on port ${host.port}: ${detail || `exit ${attachResult.exitCode}`}`,
		);
	}

	attachedPortCache.set(sessionName, host.port);
	writeAttachedMarkerPort(host.profileDir, sessionName, host.port);
}

/**
 * Close only this agent session's tab and daemon — leaving the shared persistent host browser
 * and every other agent's tabs completely untouched.
 */
export async function closeSharedAttachedSession(options: {
	readonly sessionName: string;
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly closed: boolean; readonly stderr: string; readonly stdout: string }> {
	const env = options.env ?? process.env;
	const { profileDir } = resolveSharedProfileDir(options.config, options.profileOverride, env);

	// Best-effort close our pinned tab first (ignores "Cannot close the last tab").
	await runAgentBrowser({
		args: ["--session", options.sessionName, "--json", "tab", "close"],
		cwd: options.cwd,
		env,
		timeoutMs: 5_000,
	});

	const closeResult = await runAgentBrowser({
		args: ["--session", options.sessionName, "--json", "close"],
		cwd: options.cwd,
		env,
		timeoutMs: 10_000,
	});

	attachedPortCache.delete(options.sessionName);
	removeAttachedMarker(profileDir, options.sessionName);

	return {
		closed: closeResult.exitCode === 0,
		stdout: closeResult.stdout,
		stderr: closeResult.stderr,
	};
}

/** Check if an error message indicates the attached CDP connection dropped (e.g. host restarted). */
export function isStaleCdpError(output: string): boolean {
	return /CDP connection failed|WebSocket|Connection refused|Target closed|Session closed|browser has been closed/iu.test(
		output,
	);
}

/**
 * Open (or switch) the shared persistent profile in a headed window so the user can sign in once
 * (Touch ID / Okta / MFA / Passkey). All cookies, localStorage, and IndexedDB persist on disk
 * and are immediately shared with every agent.
 */
export async function openSharedAuthWindow(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly url?: string;
	readonly headless?: boolean;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<{
	readonly hostSession: string;
	readonly profileDir: string;
	readonly headed: boolean;
	readonly url: string;
}> {
	const env = options.env ?? process.env;
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	mkdirSync(profileDir, { recursive: true, mode: 0o700 });

	const headed = options.headless !== true;
	const url = options.url && options.url.trim().length > 0 ? options.url.trim() : "about:blank";
	const executablePath = resolveExecutable(options.config, env);

	// Gracefully close the running host first so Chrome/Brave flushes Cookies/LevelDB cleanly
	// before relaunching in headed (or back to headless) mode.
	await runAgentBrowser({
		args: ["--session", hostSession, "close"],
		cwd: options.cwd,
		env,
		timeoutMs: 10_000,
	});

	const stalePortFile = join(profileDir, "DevToolsActivePort");
	if (existsSync(stalePortFile)) {
		rmSync(stalePortFile, { force: true });
	}
	attachedPortCache.clear();

	const launchArgs = buildHostLaunchArgs(
		hostSession,
		profileDir,
		executablePath,
		options.config.idleTimeoutMs,
		headed,
		url,
	);
	const result = await runAgentBrowser({
		args: launchArgs,
		cwd: options.cwd,
		env,
		timeoutMs: 30_000,
	});
	if (result.spawnError) {
		throw new Error(result.spawnError);
	}
	if (result.exitCode !== 0) {
		const detail = (result.stderr || result.stdout).trim();
		throw new Error(
			`Failed to launch ${headed ? "headed" : "headless"} shared browser (${hostSession}): ${detail || `exit ${result.exitCode}`}`,
		);
	}

	return { hostSession, profileDir, headed, url };
}

/** Check whether the shared host browser is currently alive for status/doctor output. */
export async function inspectSharedHostStatus(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{
	readonly running: boolean;
	readonly port: number | undefined;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
	readonly executablePath: string | undefined;
}> {
	const { profileDir, hostSession, profileLabel } = resolveSharedProfileDir(
		config,
		profileOverride,
		env,
	);
	const port = readDevToolsPort(profileDir);
	const running = port !== undefined && (await probeCdpPort(port));
	return {
		running,
		port: running ? port : undefined,
		profileDir,
		hostSession,
		profileLabel,
		executablePath: resolveExecutable(config, env),
	};
}
