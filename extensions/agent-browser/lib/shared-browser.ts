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

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

function isValidPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65_535;
}

function formatFailureDetail(stderr: string, stdout: string, exitCode: number): string {
	const combined = (stderr.length > 0 ? stderr : stdout).trim();
	return combined.length > 0 ? combined : `exit ${exitCode}`;
}

function readEndpoint(profileDir: string): HostEndpoint | undefined {
	const portFile = join(profileDir, "DevToolsActivePort");
	if (!existsSync(portFile)) {
		return undefined;
	}
	try {
		const [firstLine, browserId] = readFileSync(portFile, "utf8").trim().split(/\r?\n/u);
		if (!hasText(firstLine)) {
			return undefined;
		}
		const port = Number.parseInt(firstLine, 10);
		return isValidPort(port) ? { port, ...(hasText(browserId) ? { browserId } : {}) } : undefined;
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
		if (getErrorCode(error) === "ESRCH") {
			return false;
		}
		if (getErrorCode(error) === "EPERM") {
			return true;
		}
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
	if (hasText(config.executablePath)) {
		return config.executablePath;
	}
	return detectPreferredBrowserExecutable(env);
}

interface HostLaunchOptions {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly executablePath: string | undefined;
	readonly idleTimeoutMs: number;
	readonly headed: boolean;
	readonly url: string;
}

function buildHostLaunchArgs(options: HostLaunchOptions): string[] {
	const args = ["--session", options.hostSession, "--profile", options.profileDir];
	if (hasText(options.executablePath)) {
		args.push("--executable-path", options.executablePath);
	}
	if (options.headed) {
		args.push("--headed");
	}
	// Per `agent-browser --help`: `--idle-timeout 0` disables auto-shutdown so persistent auth stays alive.
	args.push("--idle-timeout", String(options.headed ? 0 : options.idleTimeoutMs));
	args.push("--json", "open", options.url);
	return args;
}

async function startSharedHostProcess(options: {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly config: BrowserConfig;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<HostEndpoint> {
	const { hostSession, profileDir, config, cwd, env } = options;
	mkdirSync(profileDir, { recursive: true, mode: 0o700 });
	const stalePortFile = join(profileDir, "DevToolsActivePort");
	if (existsSync(stalePortFile)) {
		rmSync(stalePortFile, { force: true });
	}

	// Close any lingering host daemon whose browser exited or crashed.
	await runAgentBrowser({
		args: ["--session", hostSession, "close"],
		cwd,
		env,
		timeoutMs: 5_000,
	});

	const executablePath = resolveExecutable(config, env);
	const launchArgs = buildHostLaunchArgs({
		hostSession,
		profileDir,
		executablePath,
		idleTimeoutMs: config.idleTimeoutMs,
		headed: false,
		url: "about:blank",
	});
	const result = await runAgentBrowser({
		args: launchArgs,
		cwd,
		env,
		timeoutMs: 30_000,
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (hasText(result.spawnError)) {
		throw new Error(result.spawnError);
	}
	if (result.exitCode !== 0) {
		const detail = formatFailureDetail(result.stderr, result.stdout, result.exitCode);
		throw new Error(`Failed to start shared persistent browser (${hostSession}): ${detail}`);
	}

	const endpoint = readEndpoint(profileDir);
	if (!endpoint || !(await probeCdpPort(endpoint.port))) {
		throw new Error(
			`Shared persistent browser started (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
		);
	}
	return endpoint;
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
		const endpoint = await startSharedHostProcess({
			hostSession,
			profileDir,
			config: options.config,
			cwd: options.cwd,
			env,
			...(options.signal ? { signal: options.signal } : {}),
		});
		return { ...endpoint, profileDir, hostSession, profileLabel };
	});
}

function markerPath(directory: string, sessionName: string): string {
	return join(directory, ".pi-tabs", `${sessionName}.json`);
}

function readAttachedMarker(path: string): AttachedSessionRecord | undefined {
	try {
		const record: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(record) || !isValidPort(record.port)) {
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
		if (error instanceof SyntaxError || getErrorCode(error) === "ENOENT") {
			return undefined;
		}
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

interface DaemonInfo {
	readonly active: boolean;
	readonly pid?: number;
	readonly cdpConnected: boolean;
}

const INACTIVE_DAEMON_INFO: DaemonInfo = { active: false, cdpConnected: false };

function isCdpConnectedRuntime(runtime: unknown): boolean {
	if (!isRecord(runtime)) {
		return false;
	}
	const effectiveLaunch = isRecord(runtime.effectiveLaunch) ? runtime.effectiveLaunch : undefined;
	// When attached via `--cdp`, effectiveLaunch.browserLaunched is false (or runtime.cdpUrl/cdpPort is set).
	return (
		typeof runtime.cdpUrl === "string" ||
		typeof runtime.cdpPort === "number" ||
		effectiveLaunch?.browserLaunched === false ||
		runtime.browserLaunched === true
	);
}

function parseDaemonInfoPayload(stdout: string): DaemonInfo {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return INACTIVE_DAEMON_INFO;
	}
	if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
		return INACTIVE_DAEMON_INFO;
	}
	const active = parsed.data.active === true;
	const pid =
		typeof parsed.data.pid === "number" && Number.isInteger(parsed.data.pid)
			? parsed.data.pid
			: undefined;
	return {
		active,
		...(pid !== undefined ? { pid } : {}),
		cdpConnected: isCdpConnectedRuntime(parsed.data.runtime),
	};
}

async function queryAttachedDaemonInfo(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<DaemonInfo> {
	const info = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "session", "info"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	if (info.exitCode !== 0) {
		return INACTIVE_DAEMON_INFO;
	}
	return parseDaemonInfoPayload(info.stdout);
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
		if (response.status === 404 || !(await hasTarget(port, targetId))) {
			return "not-found";
		}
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
	if (
		hasText(record.targetId) &&
		(await closeTargetViaCdp(record.port, record.targetId)) === "failed"
	) {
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
	if (!res.ok) {
		throw new Error(`Cannot list shared browser targets: HTTP ${res.status}`);
	}
	const targets: unknown = await res.json();
	if (!Array.isArray(targets)) {
		throw new Error("Invalid shared browser target list.");
	}
	return targets.some(
		(target: unknown) => isRecord(target) && target.type === "page" && target.id === targetId,
	);
}

function isSameHost(prev: AttachedSessionRecord | undefined, host: SharedHostInfo): boolean {
	if (!prev || prev.port !== host.port) {
		return false;
	}
	return !hasText(prev.browserId) || prev.browserId === host.browserId;
}

async function resolveAttachmentLiveness(
	prev: AttachedSessionRecord | undefined,
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly alive: boolean; readonly cdpConnected: boolean | undefined }> {
	if (prev?.pid !== undefined) {
		return { alive: isProcessAlive(prev.pid), cdpConnected: undefined };
	}
	const info = await queryAttachedDaemonInfo(sessionName, cwd, env);
	return { alive: info.active, cdpConnected: info.cdpConnected };
}

function refreshOwnersMarkerIfNeeded(
	path: string,
	legacy: string,
	prev: AttachedSessionRecord,
	owners: number[],
): void {
	if (!existsSync(path) || JSON.stringify(owners) !== JSON.stringify(prev.owners)) {
		writeAttachedMarker(path, { ...prev, owners });
		if (legacy !== path) {
			rmSync(legacy, { force: true });
		}
	}
}

async function detachStaleAttachment(options: {
	readonly prev: AttachedSessionRecord | undefined;
	readonly sameHost: boolean;
	readonly alive: boolean;
	readonly forceReattach: boolean;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	if (options.prev && !options.sameHost) {
		const closed = await closeRecordedTarget(options.prev);
		if (!closed.closed) {
			throw new Error(closed.stderr);
		}
	}
	if (options.alive || options.forceReattach) {
		const closed = await disconnectDaemon(options.sessionName, options.cwd, options.env);
		if (!closed.closed) {
			throw new Error(closed.stderr.length > 0 ? closed.stderr : closed.stdout);
		}
	}
}

async function resolveReusableTarget(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	port: number,
): Promise<string | undefined> {
	if (!sameHost || !hasText(prev?.targetId)) {
		return undefined;
	}
	return (await hasTarget(port, prev.targetId)) ? prev.targetId : undefined;
}

async function attachSessionTab(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly background: boolean;
	readonly existingTarget: string | undefined;
	readonly signal?: AbortSignal;
}): Promise<string | undefined> {
	const { sessionName, host, cwd, env, background, existingTarget } = options;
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
			...(existingTarget !== undefined ? [existingTarget] : ["new", "about:blank"]),
		],
		cwd,
		env: withBackgroundEnv(env, background),
		timeoutMs: 15_000,
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (result.exitCode !== 0) {
		const detail = formatFailureDetail(result.stderr, result.stdout, result.exitCode);
		throw new Error(result.spawnError ?? `Failed to attach session "${sessionName}": ${detail}`);
	}
	return existingTarget ?? extractTargetId(result.stdout);
}

function canReuseAttachment(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	liveness: { readonly alive: boolean; readonly cdpConnected: boolean | undefined },
	forceReattach: boolean,
): prev is AttachedSessionRecord {
	return (
		sameHost &&
		prev !== undefined &&
		prev.owners.length > 0 &&
		liveness.alive &&
		liveness.cdpConnected !== false &&
		!forceReattach
	);
}

async function persistAttachedMarker(options: {
	readonly path: string;
	readonly legacy: string;
	readonly host: SharedHostInfo;
	readonly owners: number[];
	readonly targetId: string | undefined;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const record: AttachedSessionRecord = {
		port: options.host.port,
		...(hasText(options.host.browserId) ? { browserId: options.host.browserId } : {}),
		owners: options.owners,
		...(hasText(options.targetId) ? { targetId: options.targetId } : {}),
	};
	writeAttachedMarker(options.path, record);
	const { pid } = await queryAttachedDaemonInfo(options.sessionName, options.cwd, options.env);
	if (pid !== undefined) {
		writeAttachedMarker(options.path, { ...record, pid });
	}
	if (options.legacy !== options.path) {
		rmSync(options.legacy, { force: true });
	}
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
		const sameHost = isSameHost(prev, host);
		const liveness = await resolveAttachmentLiveness(prev, sessionName, cwd, env);
		const forceReattach = options.forceReattach === true;
		// Reconnect legacy daemons once so they pick up the positive idle timeout.
		if (canReuseAttachment(prev, sameHost, liveness, forceReattach)) {
			refreshOwnersMarkerIfNeeded(path, legacy, prev, owners);
			return;
		}
		await detachStaleAttachment({
			prev,
			sameHost,
			alive: liveness.alive,
			forceReattach,
			sessionName,
			cwd,
			env,
		});
		const existingTarget = await resolveReusableTarget(prev, sameHost, host.port);
		const targetId = await attachSessionTab({
			sessionName,
			host,
			cwd,
			env,
			background: options.background ?? true,
			existingTarget,
			...(options.signal ? { signal: options.signal } : {}),
		});
		await persistAttachedMarker({ path, legacy, host, owners, targetId, sessionName, cwd, env });
	});
}

async function isRecordedDaemonAlive(
	record: AttachedSessionRecord,
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	if (record.pid !== undefined) {
		return isProcessAlive(record.pid);
	}
	return (await queryAttachedDaemonInfo(sessionName, cwd, env)).active;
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
	const hasLegacy = hasText(legacy) && existsSync(legacy);
	if (!existsSync(path) && !hasLegacy && !existsSync(`${path}.lock`)) {
		return CLOSED;
	}
	return withProfileLock(`${path}.lock`, async () => {
		const location = !existsSync(path) && hasText(legacy) ? legacy : path;
		const record = readAttachedMarker(location);
		if (!record) {
			return CLOSED;
		}
		const owners = record.owners.filter((pid) => pid !== ownerPid && isProcessAlive(pid));
		if (ownerPid !== undefined) {
			writeAttachedMarker(location, { ...record, owners });
			if (owners.length > 0) {
				return CLOSED;
			}
		}
		const target = await closeRecordedTarget(record);
		const alive = await isRecordedDaemonAlive(record, sessionName, cwd, env);
		const daemon = alive ? await disconnectDaemon(sessionName, cwd, env) : CLOSED;
		if (target.closed && daemon.closed) {
			rmSync(location, { force: true });
		}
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
	const trimmedUrl = options.url?.trim();
	const url = hasText(trimmedUrl) ? trimmedUrl : "about:blank";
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

		const launchArgs = buildHostLaunchArgs({
			hostSession,
			profileDir,
			executablePath,
			idleTimeoutMs: options.config.idleTimeoutMs,
			headed,
			url,
		});
		// Interactive headed auth explicitly wants the sign-in window visible in front of the user.
		const authEnv = headed ? { ...env, AGENT_BROWSER_BACKGROUND: "0" } : env;
		const result = await runAgentBrowser({
			args: launchArgs,
			cwd: options.cwd,
			env: authEnv,
			timeoutMs: 30_000,
		});
		if (hasText(result.spawnError)) {
			throw new Error(result.spawnError);
		}
		if (result.exitCode !== 0) {
			const detail = formatFailureDetail(result.stderr, result.stdout, result.exitCode);
			throw new Error(`Failed to open shared auth browser (${hostSession}): ${detail}`);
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
		...(hasText(executablePath) ? { executablePath } : {}),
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
