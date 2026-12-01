import {
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	closeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	getSharedProfilesRoot,
	resolveSharedProfileDir,
} from "./config.js";
import { DEFAULT_TIMEOUT_MS, runAgentBrowser, withBackgroundEnv } from "./process.js";

interface HostEndpoint {
	readonly port: number;
	readonly browserId?: string;
}

export interface SharedHostInfo extends HostEndpoint {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

interface AttachedSessionRecord extends HostEndpoint {
	readonly pid?: number;
	readonly targetId?: string;
	readonly owners: number[];
}

const LOCK_POLL_MS = 100;
/** Localhost loopback TCP connect/refuse settles in <5ms; 1s absorbs cold CI startup jitter. */
const CDP_PROBE_TIMEOUT_MS = 1_000;

function readEndpoint(profileDir: string): HostEndpoint | undefined {
	const portFile = join(profileDir, "DevToolsActivePort");
	if (!existsSync(portFile)) {
		return undefined;
	}
	try {
		const [firstLine, browserId] = readFileSync(portFile, "utf8").trim().split(/\r?\n/u);
		if (!firstLine) {
			return undefined;
		}
		const port = Number.parseInt(firstLine, 10);
		return Number.isInteger(port) && port > 0 && port <= 65_535
			? { port, ...(browserId ? { browserId } : {}) }
			: undefined;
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
		if (getErrorCode(error) === "ESRCH") return false;
		if (getErrorCode(error) === "EPERM") return true;
		throw error;
	}
}

function isLockStale(lockPath: string): boolean {
	try {
		const content = readFileSync(lockPath, "utf8").trim();
		const pid = Number(content);
		// A competing process may not have published its PID yet.
		return Number.isInteger(pid) && pid > 0
			? !isProcessAlive(pid)
			: Date.now() - statSync(lockPath).mtimeMs > 2_000;
	} catch {
		return false;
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

	const existing = readEndpoint(profileDir);
	if (existing && (await probeCdpPort(existing.port))) {
		return { ...existing, profileDir, hostSession, profileLabel };
	}

	const lockPath = `${profileDir}.lock`;
	return withProfileLock(lockPath, async () => {
		const rechecked = readEndpoint(profileDir);
		if (rechecked && (await probeCdpPort(rechecked.port))) {
			return { ...rechecked, profileDir, hostSession, profileLabel };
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

		const endpoint = readEndpoint(profileDir);
		if (!endpoint || !(await probeCdpPort(endpoint.port))) {
			throw new Error(
				`Shared persistent browser started (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
			);
		}
		return { ...endpoint, profileDir, hostSession, profileLabel };
	});
}

function markerPath(directory: string, sessionName: string): string {
	return join(directory, ".pi-tabs", `${sessionName}.json`);
}

function readAttachedMarker(path: string): AttachedSessionRecord | undefined {
	try {
		const record: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!isRecord(record) ||
			typeof record.port !== "number" ||
			!Number.isInteger(record.port) ||
			record.port <= 0 ||
			record.port > 65_535
		) {
			return undefined;
		}
		return {
			port: record.port,
			...(typeof record.browserId === "string" ? { browserId: record.browserId } : {}),
			...(typeof record.pid === "number" ? { pid: record.pid } : {}),
			...(typeof record.targetId === "string" ? { targetId: record.targetId } : {}),
			owners: Array.isArray(record.owners)
				? record.owners.filter((pid): pid is number => typeof pid === "number")
				: [],
		};
	} catch (error) {
		if (error instanceof SyntaxError || getErrorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function writeAttachedMarker(path: string, record: AttachedSessionRecord): void {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
	renameSync(temp, path);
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
	const inactive = { active: false, cdpConnected: false };
	if (info.exitCode !== 0) return inactive;
	let parsed: unknown;
	try {
		parsed = JSON.parse(info.stdout);
	} catch {
		return inactive;
	}
	if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
		return inactive;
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
		if (response.status === 404 || !(await hasTarget(port, targetId))) return "not-found";
		return "failed";
	} catch (error) {
		return error instanceof Error && getErrorCode(error.cause) === "ECONNREFUSED"
			? "host-down"
			: "failed";
	}
}

type CloseResult = { readonly closed: boolean; readonly stdout: string; readonly stderr: string };
const CLOSED: CloseResult = { closed: true, stdout: "", stderr: "" };

async function disconnectDaemon(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<CloseResult> {
	const result = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "close"],
		cwd,
		env,
		timeoutMs: 10_000,
	});
	return {
		closed: result.exitCode === 0,
		stdout: result.stdout,
		stderr: result.spawnError ?? result.stderr,
	};
}

async function closeRecordedTarget(record: AttachedSessionRecord): Promise<CloseResult> {
	if (record.targetId && (await closeTargetViaCdp(record.port, record.targetId)) === "failed") {
		return {
			closed: false,
			stdout: "",
			stderr: `Failed to close tab ${record.targetId} on shared CDP port ${record.port}.`,
		};
	}
	return CLOSED;
}

async function hasTarget(port: number, targetId: string): Promise<boolean> {
	const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
		signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`Cannot list shared browser targets: HTTP ${res.status}`);
	const targets: unknown = await res.json();
	if (!Array.isArray(targets)) throw new Error("Invalid shared browser target list.");
	return targets.some(
		(target: unknown) => isRecord(target) && target.type === "page" && target.id === targetId,
	);
}

/** One daemon name per Pi root, including when its selected profile changes. */
export async function ensureSessionAttachedToSharedHost(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly ownerPid?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly background?: boolean;
	readonly forceReattach?: boolean;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { sessionName, host, cwd } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	const legacy = markerPath(host.profileDir, sessionName);
	await withProfileLock(`${path}.lock`, async () => {
		options.signal?.throwIfAborted();
		const prev = readAttachedMarker(path) ?? readAttachedMarker(legacy);
		const owners = [
			...new Set([...(prev?.owners ?? []).filter(isProcessAlive), options.ownerPid ?? process.pid]),
		];
		const sameHost =
			prev?.port === host.port && (!prev.browserId || prev.browserId === host.browserId);
		const info =
			prev?.pid === undefined ? await queryAttachedDaemonInfo(sessionName, cwd, env) : undefined;
		const alive = prev?.pid !== undefined ? isProcessAlive(prev.pid) : info?.active;
		// Reconnect legacy daemons once so they pick up the positive idle timeout.
		if (
			sameHost &&
			prev.owners.length &&
			alive &&
			info?.cdpConnected !== false &&
			!options.forceReattach
		) {
			if (!existsSync(path) || JSON.stringify(owners) !== JSON.stringify(prev.owners)) {
				writeAttachedMarker(path, { ...prev, owners });
				if (legacy !== path) rmSync(legacy, { force: true });
			}
			return;
		}
		if (prev && !sameHost) {
			const closed = await closeRecordedTarget(prev);
			if (!closed.closed) throw new Error(closed.stderr);
		}
		if (alive || options.forceReattach) {
			const closed = await disconnectDaemon(sessionName, cwd, env);
			if (!closed.closed) throw new Error(closed.stderr || closed.stdout);
		}
		const existingTarget =
			sameHost && prev.targetId && (await hasTarget(host.port, prev.targetId))
				? prev.targetId
				: undefined;
		const result = await runAgentBrowser({
			args: [
				"--session",
				sessionName,
				"--cdp",
				String(host.port),
				"--pin-tab",
				"--idle-timeout",
				"1800000",
				"--json",
				"tab",
				...(existingTarget ? [existingTarget] : ["new", "about:blank"]),
			],
			cwd,
			env: withBackgroundEnv(env, options.background ?? true),
			timeoutMs: 15_000,
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (result.exitCode !== 0) {
			throw new Error(
				result.spawnError ??
					`Failed to attach session "${sessionName}": ${(result.stderr || result.stdout).trim()}`,
			);
		}
		const targetId = existingTarget ?? extractTargetId(result.stdout);
		const record = {
			port: host.port,
			...(host.browserId ? { browserId: host.browserId } : {}),
			owners,
			...(targetId ? { targetId } : {}),
		};
		writeAttachedMarker(path, record);
		const { pid } = await queryAttachedDaemonInfo(sessionName, cwd, env);
		if (pid !== undefined) writeAttachedMarker(path, { ...record, pid });
		if (legacy !== path) rmSync(legacy, { force: true });
	});
}

/** Explicit close tears down the root tab; Pi shutdown releases just this owner's lease. */
export async function closeSharedAttachedSession(options: {
	readonly sessionName: string;
	readonly config?: BrowserConfig;
	readonly profileOverride?: string;
	readonly ownerPid?: number;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<CloseResult> {
	const env = options.env ?? process.env;
	const { sessionName, cwd, ownerPid } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	const legacy =
		options.config &&
		markerPath(
			resolveSharedProfileDir(options.config, options.profileOverride, env).profileDir,
			sessionName,
		);
	if (!existsSync(path) && !(legacy && existsSync(legacy)) && !existsSync(`${path}.lock`))
		return CLOSED;
	return withProfileLock(`${path}.lock`, async () => {
		const location = !existsSync(path) && legacy ? legacy : path;
		const record = readAttachedMarker(location);
		if (!record) return CLOSED;
		const owners = record.owners.filter((pid) => pid !== ownerPid && isProcessAlive(pid));
		if (ownerPid !== undefined) {
			writeAttachedMarker(location, { ...record, owners });
			if (owners.length) return CLOSED;
		}
		const target = await closeRecordedTarget(record);
		const alive =
			record.pid !== undefined
				? isProcessAlive(record.pid)
				: (await queryAttachedDaemonInfo(sessionName, cwd, env)).active;
		const daemon = alive ? await disconnectDaemon(sessionName, cwd, env) : CLOSED;
		if (target.closed && daemon.closed) rmSync(location, { force: true });
		return target.closed ? daemon : target;
	});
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

		const port = readEndpoint(profileDir)?.port;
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
	const port = readEndpoint(profileDir)?.port;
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
