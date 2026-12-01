import {
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	closeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	resolveSharedProfileDir,
} from "./config.js";
import { DEFAULT_TIMEOUT_MS, runAgentBrowser, withBackgroundEnv } from "./process.js";

export interface SharedHostInfo {
	readonly port: number;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

interface AttachedSessionRecord {
	readonly port: number;
	readonly pid?: number;
	readonly targetId?: string;
}

const LOCK_POLL_MS = 100;
/** Localhost loopback TCP connect/refuse settles in <5ms; 1s absorbs cold CI startup jitter. */
const CDP_PROBE_TIMEOUT_MS = 1_000;

/** In-memory cache of `sessionName -> { port, pid }` for microsecond PID-verified fast paths. */
const attachedCache = new Map<string, AttachedSessionRecord>();

export function clearSharedBrowserCache(): void {
	attachedCache.clear();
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
export async function probeCdpPort(port: number): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
		});
		await response.body?.cancel();
		return response.ok;
	} catch {
		return false;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

export function isProcessAlive(pid: number): boolean {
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
		const content = readFileSync(lockPath, "utf8").trim();
		const pid = Number.parseInt(content, 10);
		return !Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid);
	} catch {
		return true;
	}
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
	await acquireLockFile(lockPath, Date.now() + DEFAULT_TIMEOUT_MS);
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
	// Per `agent-browser --help`: `--idle-timeout 0` disables auto-shutdown so persistent auth stays alive.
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

function readAttachedMarker(
	profileDir: string,
	sessionName: string,
): AttachedSessionRecord | undefined {
	const filePath = tabMarkerPath(profileDir, sessionName);
	if (!existsSync(filePath)) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (isRecord(parsed) && typeof parsed.port === "number") {
			const pid =
				typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : undefined;
			const targetId =
				typeof parsed.targetId === "string" && parsed.targetId.length > 0
					? parsed.targetId
					: undefined;
			return {
				port: parsed.port,
				...(pid !== undefined ? { pid } : {}),
				...(targetId !== undefined ? { targetId } : {}),
			};
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function writeAttachedMarker(
	profileDir: string,
	sessionName: string,
	record: AttachedSessionRecord,
): void {
	const filePath = tabMarkerPath(profileDir, sessionName);
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	writeFileSync(
		filePath,
		JSON.stringify({
			port: record.port,
			...(record.pid !== undefined ? { pid: record.pid } : {}),
			...(record.targetId !== undefined ? { targetId: record.targetId } : {}),
			updatedAt: Date.now(),
		}),
		{ mode: 0o600 },
	);
}

function extractTargetId(stdout: string): string | undefined {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!isRecord(parsed) || !isRecord(parsed.data)) {
			return undefined;
		}
		return typeof parsed.data.targetId === "string" && parsed.data.targetId.length > 0
			? parsed.data.targetId
			: undefined;
	} catch {
		return undefined;
	}
}

function removeAttachedMarker(profileDir: string, sessionName: string): void {
	try {
		rmSync(tabMarkerPath(profileDir, sessionName), { force: true });
	} catch {
		// Ignore cleanup errors.
	}
}

async function queryAttachedDaemonInfo(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly active: boolean; readonly pid?: number; readonly cdpConnected: boolean }> {
	const info = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "session", "info"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	if (info.exitCode !== 0) {
		return { active: false, cdpConnected: false };
	}
	try {
		const parsed: unknown = JSON.parse(info.stdout);
		if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
			return { active: false, cdpConnected: false };
		}
		const active = parsed.data.active === true;
		const pid =
			typeof parsed.data.pid === "number" && Number.isInteger(parsed.data.pid)
				? parsed.data.pid
				: undefined;
		const runtime = parsed.data.runtime;
		const effectiveLaunch =
			isRecord(runtime) && isRecord(runtime.effectiveLaunch) ? runtime.effectiveLaunch : undefined;
		// When attached via `--cdp`, effectiveLaunch.browserLaunched is false (or runtime.cdpUrl/cdpPort is set).
		const cdpConnected =
			isRecord(runtime) &&
			(typeof runtime.cdpUrl === "string" ||
				typeof runtime.cdpPort === "number" ||
				effectiveLaunch?.browserLaunched === false ||
				runtime.browserLaunched === true);
		return { active, ...(pid !== undefined ? { pid } : {}), cdpConnected };
	} catch {
		return { active: false, cdpConnected: false };
	}
}

/**
 * Close an orphaned page target directly through Chromium's loopback CDP HTTP endpoint
 * (`PUT /json/close/<targetId>`). Bypasses the host daemon's cached tab list and never
 * spawns a subprocess or throwaway browser when the shared host is already stopped.
 */
async function closeTargetViaCdp(
	port: number,
	targetId: string,
): Promise<"closed" | "not-found" | "host-down" | "failed"> {
	try {
		const response = await fetch(
			`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`,
			{
				method: "PUT",
				signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
			},
		);
		await response.body?.cancel();
		if (response.ok) {
			return "closed";
		}
		if (response.status === 404) {
			return "not-found";
		}
		return "failed";
	} catch {
		return (await probeCdpPort(port)) ? "failed" : "host-down";
	}
}

/**
 * Close an attached session's pinned tab and daemon without spawning a throwaway browser.
 * - When the attached daemon is alive: send `tab close` then `close` directly to `sessionName`.
 * - When the attached daemon is already dead: close any recorded `targetId` directly via
 *   Chromium's loopback CDP `/json/close/<targetId>` so stale daemon caches never leak tabs
 *   and a stopped host never launches a throwaway browser.
 */
async function detachAttachedSession(options: {
	readonly sessionName: string;
	readonly cdpPort?: number;
	readonly record?: AttachedSessionRecord;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<{
	readonly exitCode: number | null;
	readonly stderr: string;
	readonly stdout: string;
}> {
	const { sessionName, cdpPort, record, cwd, env } = options;
	let daemonAlive = false;
	if (record?.pid !== undefined) {
		daemonAlive = isProcessAlive(record.pid);
	} else {
		const info = await queryAttachedDaemonInfo(sessionName, cwd, env);
		daemonAlive = info.active;
	}

	if (!daemonAlive) {
		const targetPort = cdpPort ?? record?.port;
		if (record?.targetId && targetPort !== undefined) {
			const status = await closeTargetViaCdp(targetPort, record.targetId);
			if (status === "failed") {
				return {
					exitCode: 1,
					stderr: `Failed to close orphaned tab ${record.targetId} on shared CDP port ${targetPort}.`,
					stdout: "",
				};
			}
		}
		return { exitCode: 0, stderr: "", stdout: "" };
	}

	await runAgentBrowser({
		args: ["--session", sessionName, "--json", "tab", "close"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	const closeResult = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "close"],
		cwd,
		env,
		timeoutMs: 10_000,
	});
	return {
		exitCode: closeResult.exitCode,
		stderr: closeResult.stderr,
		stdout: closeResult.stdout,
	};
}

/**
 * Ensure `sessionName` is attached to the live shared browser host in its own private pinned tab.
 * Fast path checks cached port + live daemon PID (`process.kill(pid, 0)`, ~10 µs, zero subprocesses)
 * so an exited/OOM'd/closed daemon is detected before spawning an unauthenticated browser.
 */
export async function ensureSessionAttachedToSharedHost(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly background?: boolean;
	readonly forceReattach?: boolean;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { sessionName, host } = options;

	const previousRecord =
		attachedCache.get(sessionName) ?? readAttachedMarker(host.profileDir, sessionName);

	if (!options.forceReattach) {
		const cached = attachedCache.get(sessionName);
		if (cached && cached.port === host.port) {
			if (cached.pid !== undefined) {
				if (isProcessAlive(cached.pid)) {
					return;
				}
				attachedCache.delete(sessionName);
			} else {
				// No PID recorded (e.g. test double without `session info` pid): verify via marker existence.
				const marker = readAttachedMarker(host.profileDir, sessionName);
				if (marker?.port === host.port) {
					return;
				}
				attachedCache.delete(sessionName);
			}
		}

		const marker = readAttachedMarker(host.profileDir, sessionName);
		if (marker && marker.port === host.port) {
			if (marker.pid !== undefined && isProcessAlive(marker.pid)) {
				attachedCache.set(sessionName, marker);
				return;
			}
			if (marker.pid === undefined) {
				const daemon = await queryAttachedDaemonInfo(sessionName, options.cwd, env);
				if (daemon.active && daemon.cdpConnected) {
					const record: AttachedSessionRecord = {
						port: host.port,
						...(daemon.pid !== undefined ? { pid: daemon.pid } : {}),
						...(marker.targetId !== undefined ? { targetId: marker.targetId } : {}),
					};
					attachedCache.set(sessionName, record);
					if (daemon.pid !== undefined) {
						writeAttachedMarker(host.profileDir, sessionName, record);
					}
					return;
				}
			}
		}
	}

	// Clean up any stale pinned tab and daemon bound to an old CDP port (or dead daemon's orphan tab).
	await detachAttachedSession({
		sessionName,
		cdpPort: host.port,
		...(previousRecord ? { record: previousRecord } : {}),
		cwd: options.cwd,
		env,
	});

	// Attach with `--idle-timeout 0` (per `agent-browser --help`: 0 disables idle auto-shutdown)
	// because the wrapper owns this pinned tab's lifetime and closes it explicitly on `close`.
	const attachEnv = withBackgroundEnv(env, options.background ?? true);
	const attachResult = await runAgentBrowser({
		args: [
			"--session",
			sessionName,
			"--cdp",
			String(host.port),
			"--pin-tab",
			"--idle-timeout",
			"0",
			"--json",
			"tab",
			"new",
			"about:blank",
		],
		cwd: options.cwd,
		env: attachEnv,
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

	// Capture the newly attached daemon's PID and pinned targetId so fast-path checks stay ~10 µs
	// and dead-daemon recovery can close any orphaned tab directly through the live host.
	const targetId = extractTargetId(attachResult.stdout);
	const info = await queryAttachedDaemonInfo(sessionName, options.cwd, env);
	const record: AttachedSessionRecord = {
		port: host.port,
		...(info.pid !== undefined ? { pid: info.pid } : {}),
		...(targetId !== undefined ? { targetId } : {}),
	};
	attachedCache.set(sessionName, record);
	writeAttachedMarker(host.profileDir, sessionName, record);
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
	const existingRecord =
		attachedCache.get(options.sessionName) ?? readAttachedMarker(profileDir, options.sessionName);
	const cdpPort = readDevToolsPort(profileDir) ?? existingRecord?.port;

	const closeResult = await detachAttachedSession({
		sessionName: options.sessionName,
		...(cdpPort !== undefined ? { cdpPort } : {}),
		...(existingRecord ? { record: existingRecord } : {}),
		cwd: options.cwd,
		env,
	});

	if (closeResult.exitCode === 0) {
		attachedCache.delete(options.sessionName);
		removeAttachedMarker(profileDir, options.sessionName);
	}

	return {
		closed: closeResult.exitCode === 0,
		stderr: closeResult.stderr,
		stdout: closeResult.stdout,
	};
}

/**
 * Open (or restart into headed mode) the shared persistent browser so the user can sign into sites once.
 * Passing `headless: true` restarts it back to headless mode while preserving all persisted logins.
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
	readonly port: number;
	readonly headed: boolean;
	readonly url: string;
}> {
	const env = options.env ?? process.env;
	const headed = options.headless !== true;
	const url = options.url && options.url.trim().length > 0 ? options.url.trim() : "about:blank";
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	const executablePath = resolveExecutable(options.config, env);

	const lockPath = `${profileDir}.lock`;
	return withProfileLock(lockPath, async () => {
		mkdirSync(profileDir, { recursive: true, mode: 0o700 });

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
		attachedCache.clear();

		const launchArgs = buildHostLaunchArgs(
			hostSession,
			profileDir,
			executablePath,
			options.config.idleTimeoutMs,
			headed,
			url,
		);
		// Interactive headed auth explicitly wants the sign-in window visible in front of the user.
		const authEnv = headed ? { ...env, AGENT_BROWSER_BACKGROUND: "0" } : env;
		const result = await runAgentBrowser({
			args: launchArgs,
			cwd: options.cwd,
			env: authEnv,
			timeoutMs: 30_000,
		});
		if (result.spawnError) {
			throw new Error(result.spawnError);
		}
		if (result.exitCode !== 0) {
			const detail = (result.stderr || result.stdout).trim();
			throw new Error(
				`Failed to open shared auth browser (${hostSession}): ${detail || `exit ${result.exitCode}`}`,
			);
		}

		const port = readDevToolsPort(profileDir);
		if (port === undefined || !(await probeCdpPort(port))) {
			throw new Error(
				`Shared auth browser launched (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
			);
		}

		return { hostSession, profileDir, port, headed, url };
	});
}

export async function inspectSharedHostStatus(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{
	readonly running: boolean;
	readonly port?: number;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
	readonly executablePath?: string;
}> {
	const { profileDir, hostSession, profileLabel } = resolveSharedProfileDir(
		config,
		profileOverride,
		env,
	);
	const executablePath = resolveExecutable(config, env);
	const port = readDevToolsPort(profileDir);
	const running = port !== undefined && (await probeCdpPort(port));
	return {
		running,
		...(running ? { port } : {}),
		profileDir,
		hostSession,
		profileLabel,
		...(executablePath ? { executablePath } : {}),
	};
}

/** Detect stale CDP disconnection errors after a shared browser host restarts. */
export function isStaleCdpError(output: string): boolean {
	return /ECONNREFUSED|WebSocket.*closed|target closed|browser has been closed|Failed to connect to CDP|cannot connect to/iu.test(
		output,
	);
}

/**
 * Defense-in-depth check: on a shared-CDP route, if upstream's `data.lifecycle` reports
 * `launched === true` or `reused === false`, the pinned daemon exited and upstream
 * silently launched a fresh unattached local daemon/browser instead of reusing the shared host.
 * Note: `effectiveLaunch.browserLaunched` is `true` even for healthy reused attached sessions,
 * so we key strictly on the per-call `launched` / `reused` fields.
 */
export function didUnexpectedlyLaunchLocalBrowser(stdout: string): boolean {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!isRecord(parsed) || !isRecord(parsed.data) || !isRecord(parsed.data.lifecycle)) {
			return false;
		}
		const lifecycle = parsed.data.lifecycle;
		if (lifecycle.relaunchedBrowser === true) {
			return false;
		}
		return lifecycle.launched === true || lifecycle.reused === false;
	} catch {
		return false;
	}
}
