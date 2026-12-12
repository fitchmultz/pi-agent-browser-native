import { existsSync, mkdirSync, rmSync } from "node:fs";
import type { ParsedArgv } from "./argv.js";
import {
	type BrowserEndpoint,
	browserWebSocketUrl,
	CDP_PROBE_TIMEOUT_MS,
	isCdpConnectionRefused,
	parseBrowserEndpoint,
	readBrowserEndpoint,
	verifyBrowserEndpoint,
} from "./browser-cdp.js";
import { type BrowserConfig, getSharedProfilesRoot, resolveSharedProfileDir } from "./config.js";
import {
	authMarkerPath,
	hostMarkerPath,
	type OpenSharedAuthResult,
	readLiveProcessMarker,
	readRecordedHostEndpoint,
	readVerifiedProcessMarker,
	resolveDirectBrowserExecutable,
	runSharedAuthWindowLocked,
	shouldUseDirectSharedBrowser,
	startAgentBrowserHostProcess,
	startDirectHeadlessHost,
	stopSharedHostLocked,
} from "./direct-browser.js";
import { runAgentBrowser, withBackgroundEnv } from "./process.js";
import { matchesAgentBrowserDaemonProcess, probeProcess } from "./process-identity.js";
import { withProfileLock } from "./profile-lock.js";
import {
	applyTabSyncUpdates,
	type AttachedSessionRecord,
	didUnexpectedlyLaunchLocalBrowser,
	extractTabSyncUpdates,
	extractTargetId,
	getOwnedTargets,
	isStaleCdpError,
	markerPath,
	readSessionMarker,
	type SharedSessionRecord,
	type TabSyncUpdate,
	writeSessionMarker,
} from "./tab-sync.js";

export { didUnexpectedlyLaunchLocalBrowser, isStaleCdpError };

export interface SharedHostInfo extends BrowserEndpoint {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

function formatFailureDetail(stderr: string, stdout: string, exitCode: number): string {
	const combined = (stderr.length > 0 ? stderr : stdout).trim();
	return combined.length > 0 ? combined : `exit ${exitCode}`;
}

async function verifiedProfileEndpoint(profileDir: string): Promise<BrowserEndpoint | undefined> {
	const endpoint = readBrowserEndpoint(profileDir);
	if (endpoint === undefined) {
		return undefined;
	}
	const recorded = readRecordedHostEndpoint(profileDir);
	if (
		recorded === null ||
		(recorded !== undefined &&
			(recorded.port !== endpoint.port || recorded.browserId !== endpoint.browserId))
	) {
		return undefined;
	}
	return (await verifyBrowserEndpoint(endpoint)) === "match" ? endpoint : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
	return probeProcess(pid) !== "dead";
}

/** Gracefully stop the persistent shared browser host so cookies and storage flush cleanly. */
export async function stopSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	await withProfileLock(`${profileDir}.lock`, async () => {
		await readVerifiedProcessMarker(authMarkerPath(profileDir));
		await stopSharedHostLocked({
			profileDir,
			hostSession,
			cwd: options.cwd,
			env,
		});
	});
}

async function startSharedHostProcess(options: {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly config: BrowserConfig;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
	const { hostSession, profileDir, config, cwd, env } = options;
	const liveAuth = await readVerifiedProcessMarker(authMarkerPath(profileDir));
	if (liveAuth !== undefined) {
		throw new Error(
			`Shared browser sign-in window is currently open (PID ${liveAuth.pid}, profile ${profileDir}). ` +
				`Finish signing in and quit that browser (Cmd+Q), or run /browser-auth --headless so agents can attach.`,
		);
	}

	mkdirSync(profileDir, { recursive: true, mode: 0o700 });
	const directBin = resolveDirectBrowserExecutable(config, env);
	if (shouldUseDirectSharedBrowser(directBin, config.idleTimeoutMs, env, cwd)) {
		await stopSharedHostLocked({
			profileDir,
			hostSession,
			cwd,
			env,
		});
		return startDirectHeadlessHost({
			executablePath: directBin,
			profileDir,
			cwd,
			env,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
	}

	const host = await readVerifiedProcessMarker(hostMarkerPath(profileDir));
	if (host !== undefined) {
		await stopSharedHostLocked(options);
	}
	return startAgentBrowserHostProcess(options);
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

	const existing = await verifiedProfileEndpoint(profileDir);
	if (existing !== undefined) {
		return { ...existing, profileDir, hostSession, profileLabel };
	}

	const lockPath = `${profileDir}.lock`;
	return withProfileLock(lockPath, async () => {
		const rechecked = await verifiedProfileEndpoint(profileDir);
		if (rechecked !== undefined) {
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
		return isCdpConnectionRefused(error) ? "host-down" : "failed";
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
	const ownedTargets = getOwnedTargets(record);
	if (ownedTargets.length === 0) {
		return CLOSED;
	}
	const endpoint = parseBrowserEndpoint(record.port, record.browserId);
	if (endpoint === undefined) {
		return CLOSED;
	}
	const verification = await verifyBrowserEndpoint(endpoint);
	if (verification === "mismatch") {
		return CLOSED;
	}
	if (verification === "inconclusive") {
		return {
			closed: false,
			stdout: "",
			stderr: `Could not verify the shared browser on CDP port ${record.port}; retry cleanup.`,
		};
	}
	const failed: string[] = [];
	for (const targetId of ownedTargets) {
		const status = await closeTargetViaCdp(record.port, targetId);
		if (status === "host-down") {
			return CLOSED;
		}
		if (status === "failed") {
			failed.push(targetId);
		}
	}
	if (failed.length > 0) {
		return {
			closed: false,
			stdout: "",
			stderr: `Failed to close tab ${failed.join(", ")} on shared CDP port ${record.port}.`,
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
	return prev.browserId === host.browserId;
}

async function resolveAttachmentLiveness(
	prev: AttachedSessionRecord | undefined,
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly alive: boolean; readonly cdpConnected: boolean | undefined }> {
	if (prev?.pid !== undefined) {
		if (!isProcessAlive(prev.pid)) {
			return { alive: false, cdpConnected: undefined };
		}
		if (await matchesAgentBrowserDaemonProcess(prev.pid, env)) {
			return { alive: true, cdpConnected: undefined };
		}
	}
	const info = await queryAttachedDaemonInfo(sessionName, cwd, env);
	return { alive: info.active, cdpConnected: info.cdpConnected };
}

function refreshOwnersMarkerIfNeeded(
	path: string,
	legacy: string,
	prev: SharedSessionRecord,
	owners: number[],
): void {
	if (!existsSync(path) || JSON.stringify(owners) !== JSON.stringify(prev.owners)) {
		writeSessionMarker(path, { ...prev, owners });
		if (legacy !== path) {
			rmSync(legacy, { force: true });
		}
	}
}

function liveOwners(record: SharedSessionRecord | undefined, ownerPid: number): number[] {
	return [...new Set([...(record?.owners ?? []).filter(isProcessAlive), ownerPid])];
}

/** Own the shared root daemon without starting or attaching its browser. */
export async function retainSharedSessionOwner(options: {
	readonly sessionName: string;
	readonly ownerPid: number;
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const { sessionName, ownerPid, config, profileOverride, env } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	await withProfileLock(`${path}.lock`, async () => {
		const legacy = markerPath(
			resolveSharedProfileDir(config, profileOverride, env).profileDir,
			sessionName,
		);
		const prev = readSessionMarker(path) ?? readSessionMarker(legacy);
		const owners = liveOwners(prev, ownerPid);
		if (prev === undefined) {
			writeSessionMarker(path, { daemonOnly: true, owners });
		} else {
			refreshOwnersMarkerIfNeeded(path, legacy, prev, owners);
		}
	});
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
	if (options.prev !== undefined && !options.sameHost) {
		const closed = await closeRecordedTarget(options.prev);
		if (!closed.closed) {
			throw new Error(closed.stderr);
		}
	}
	// A daemon started by a URL read already owns the current policy and pending approvals.
	if (options.forceReattach || (options.alive && options.prev !== undefined)) {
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
	if ((await verifyBrowserEndpoint(host)) !== "match") {
		throw new Error(`Shared browser endpoint changed on CDP port ${host.port}; retry the call.`);
	}
	const result = await runAgentBrowser({
		args: [
			"--session",
			sessionName,
			"--cdp",
			browserWebSocketUrl(host),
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

function reusableAttachment(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	liveness: { readonly alive: boolean; readonly cdpConnected: boolean | undefined },
	forceReattach: boolean,
): AttachedSessionRecord | undefined {
	return sameHost &&
		prev !== undefined &&
		prev.owners.length > 0 &&
		liveness.alive &&
		liveness.cdpConnected !== false &&
		!forceReattach
		? prev
		: undefined;
}

async function persistAttachedMarker(options: {
	readonly path: string;
	readonly legacy: string;
	readonly host: SharedHostInfo;
	readonly owners: number[];
	readonly targetId: string | undefined;
	readonly ownedTargetIds: string[];
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const record: AttachedSessionRecord = {
		port: options.host.port,
		browserId: options.host.browserId,
		owners: options.owners,
		...(hasText(options.targetId) ? { targetId: options.targetId } : {}),
		ownedTargetIds: options.ownedTargetIds,
	};
	writeSessionMarker(options.path, record);
	const { pid } = await queryAttachedDaemonInfo(options.sessionName, options.cwd, options.env);
	if (pid !== undefined) {
		writeSessionMarker(options.path, { ...record, pid });
	}
	if (options.legacy !== options.path) {
		rmSync(options.legacy, { force: true });
	}
}

function resolveNextOwnedTargets(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	existingTarget: string | undefined,
	targetId: string | undefined,
): string[] {
	const owned = new Set<string>(sameHost && prev !== undefined ? getOwnedTargets(prev) : []);
	if (existingTarget === undefined && hasText(targetId)) {
		owned.add(targetId);
	}
	return [...owned];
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
		const record = readSessionMarker(path) ?? readSessionMarker(legacy);
		const prev = record?.port !== undefined ? record : undefined;
		const owners = liveOwners(record, options.ownerPid ?? process.pid);
		const sameHost = isSameHost(prev, host);
		const liveness = await resolveAttachmentLiveness(prev, sessionName, cwd, env);
		const forceReattach = options.forceReattach === true;
		// Reconnect legacy daemons once so they pick up the positive idle timeout.
		const reusable = reusableAttachment(prev, sameHost, liveness, forceReattach);
		if (reusable !== undefined) {
			refreshOwnersMarkerIfNeeded(path, legacy, reusable, owners);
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
		const ownedTargetIds = resolveNextOwnedTargets(prev, sameHost, existingTarget, targetId);
		await persistAttachedMarker({
			path,
			legacy,
			host,
			owners,
			targetId,
			ownedTargetIds,
			sessionName,
			cwd,
			env,
		});
	});
}

/** Synchronize `.pi-tabs/<session>.json` after `tab new`, `tab <ref>`, `tab close`, or `batch`. */
export async function syncAttachedSessionTabs(options: {
	readonly sessionName: string;
	readonly parsed: ParsedArgv;
	readonly stdout: string;
	readonly spillUpdates?: readonly TabSyncUpdate[];
	readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
	const updates = extractTabSyncUpdates(options.parsed, options.stdout, options.spillUpdates);
	if (updates.length === 0) {
		return;
	}
	const env = options.env ?? process.env;
	const path = markerPath(getSharedProfilesRoot(env), options.sessionName);
	if (!existsSync(path)) {
		return;
	}
	await withProfileLock(`${path}.lock`, async () => {
		const record = readSessionMarker(path);
		if (record?.port === undefined) {
			return;
		}
		const next = applyTabSyncUpdates(record, updates);
		const { targetId: _prevTarget, ...rest } = record;
		writeSessionMarker(path, {
			...rest,
			...(next.targetId !== undefined ? { targetId: next.targetId } : {}),
			ownedTargetIds: next.ownedTargetIds,
		});
	});
}

async function isRecordedDaemonAlive(
	record: SharedSessionRecord,
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	if (record.pid !== undefined) {
		if (!isProcessAlive(record.pid)) {
			return false;
		}
		if (await matchesAgentBrowserDaemonProcess(record.pid, env)) {
			return true;
		}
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
		const record = readSessionMarker(location);
		if (!record) {
			return CLOSED;
		}
		const owners = record.owners.filter((pid) => pid !== ownerPid && isProcessAlive(pid));
		if (ownerPid !== undefined) {
			writeSessionMarker(location, { ...record, owners });
			if (owners.length > 0) {
				return CLOSED;
			}
		}
		const target = record.port !== undefined ? await closeRecordedTarget(record) : CLOSED;
		if (!target.closed) {
			return target;
		}
		const alive = await isRecordedDaemonAlive(record, sessionName, cwd, env);
		const daemon = alive ? await disconnectDaemon(sessionName, cwd, env) : CLOSED;
		if (daemon.closed) {
			rmSync(location, { force: true });
		}
		return daemon;
	});
}

/**
 * Open the shared persistent browser in clean sign-in mode (no `--remote-debugging-port`, no
 * automation flags, real OS keychain) so Google, passkeys/Touch ID, Cloudflare, and Okta accept
 * the sign-in once for all agents. Passing `headless: true` closes the sign-in window and starts
 * the persistent headless CDP host on the exact same profile so every agent reuses the saved logins.
 */
export async function openSharedAuthWindow(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly url?: string;
	readonly headless?: boolean;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<OpenSharedAuthResult> {
	const env = options.env ?? process.env;
	const headed = options.headless !== true;
	const trimmedUrl = options.url?.trim();
	const requestedUrl = hasText(trimmedUrl) ? trimmedUrl : undefined;
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	return withProfileLock(`${profileDir}.lock`, async () => {
		mkdirSync(profileDir, { recursive: true, mode: 0o700 });
		return runSharedAuthWindowLocked({
			config: options.config,
			hostSession,
			profileDir,
			headed,
			requestedUrl,
			cwd: options.cwd,
			env,
		});
	});
}

function markerStatus(
	marker: Awaited<ReturnType<typeof readLiveProcessMarker>>,
	verified: "authWindowPid" | "hostPid",
	unverified: "unverifiedAuthWindowPid" | "unverifiedHostPid",
): Partial<Record<typeof verified | typeof unverified, number>> {
	return marker === undefined
		? {}
		: {
				[marker.identity === "match" ? verified : unverified]: marker.pid,
			};
}

export async function inspectSharedHostStatus(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{
	readonly running: boolean;
	readonly port?: number;
	readonly authWindowPid?: number;
	readonly unverifiedAuthWindowPid?: number;
	readonly hostPid?: number;
	readonly unverifiedHostPid?: number;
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
	const executablePath = resolveDirectBrowserExecutable(config, env);
	// Read-only status skips the profile lock and leaves stale marker cleanup to mutating paths.
	const [liveAuth, liveHost, endpoint] = await Promise.all([
		readLiveProcessMarker(authMarkerPath(profileDir), { pruneStale: false }),
		readLiveProcessMarker(hostMarkerPath(profileDir), { pruneStale: false }),
		verifiedProfileEndpoint(profileDir),
	]);
	return {
		running: endpoint !== undefined || liveHost?.identity === "match",
		...(endpoint !== undefined ? { port: endpoint.port } : {}),
		...markerStatus(liveHost, "hostPid", "unverifiedHostPid"),
		...markerStatus(liveAuth, "authWindowPid", "unverifiedAuthWindowPid"),
		profileDir,
		hostSession,
		profileLabel,
		...(hasText(executablePath) ? { executablePath } : {}),
	};
}
