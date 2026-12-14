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
import { runAgentBrowser, type RunProcessResult, withBackgroundEnv } from "./process.js";
import { probeProcess } from "./process-identity.js";
import { withProfileLock, withSessionLock } from "./profile-lock.js";
import {
	countLiveOwnersReadOnly,
	hasHeadedOrDebugHold,
	hasHostArtifacts,
	listPageTargets,
	reapDeadTabsAndPruneBlanks,
} from "./shared-reap.js";
import {
	type AttachmentAttempt,
	isSameHost,
	readActiveDaemonPid,
	readLiveAttachmentRecord,
	recordAttachmentAttempt,
} from "./shared-session.js";
import {
	applyTabSyncUpdates,
	type AttachedSessionRecord,
	didUnexpectedlyLaunchLocalBrowser,
	extractTabSyncUpdates,
	getOwnedTargets,
	isStaleCdpError,
	markerPath,
	parseJsonSafe,
	readApproval,
	readResponseData,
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
		await reapDeadTabsAndPruneBlanks({
			cwd: options.cwd,
			env,
			endpoint: existing,
			callbacks: REAP_CALLBACKS,
		});
		return { ...existing, profileDir, hostSession, profileLabel };
	}

	const lockPath = `${profileDir}.lock`;
	const info = await withProfileLock(lockPath, async () => {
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
	await reapDeadTabsAndPruneBlanks({
		cwd: options.cwd,
		env,
		endpoint: { port: info.port, browserId: info.browserId },
		callbacks: REAP_CALLBACKS,
	});
	return info;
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

type CloseResult = {
	readonly closed: boolean;
	readonly stdout: string;
	readonly stderr: string;
	readonly hostStopped?: boolean;
};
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

const REAP_CALLBACKS = {
	closeRecordedTarget,
	closeTargetViaCdp,
	readActiveDaemonPid,
	disconnectDaemon,
};

async function hasTarget(port: number, targetId: string): Promise<boolean> {
	const pages = await listPageTargets(port);
	return pages.some((target) => target.id === targetId);
}

const readAuthHold = (path: string) => readLiveProcessMarker(path, { pruneStale: false });

async function stopUnusedHostLocked(options: {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<boolean> {
	const { profileDir, hostSession, cwd, env } = options;
	if (await hasHeadedOrDebugHold(profileDir, env, readAuthHold)) {
		return false;
	}
	const liveEndpoint = await verifiedProfileEndpoint(profileDir);
	if (countLiveOwnersReadOnly(env, liveEndpoint) > 0) {
		return false;
	}
	if (liveEndpoint === undefined && !hasHostArtifacts(profileDir)) {
		return false;
	}
	await stopSharedHostLocked({ profileDir, hostSession, cwd, env });
	return true;
}

async function maybeStopUnusedSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly closedSession: boolean;
}): Promise<boolean> {
	const { config, profileOverride, cwd, env, closedSession } = options;
	const { profileDir, hostSession } = resolveSharedProfileDir(config, profileOverride, env);
	const endpoint = await verifiedProfileEndpoint(profileDir);
	const reap = await reapDeadTabsAndPruneBlanks({
		cwd,
		env,
		...(endpoint !== undefined ? { endpoint } : {}),
		callbacks: REAP_CALLBACKS,
	});
	const shouldStop =
		(closedSession || reap.reapedCount > 0) &&
		reap.liveOwnersForHost === 0 &&
		reap.unreapedCount === 0 &&
		(endpoint !== undefined || hasHostArtifacts(profileDir));
	if (!shouldStop || (await hasHeadedOrDebugHold(profileDir, env, readAuthHold))) {
		return false;
	}
	try {
		return await withProfileLock(`${profileDir}.lock`, () =>
			stopUnusedHostLocked({ profileDir, hostSession, cwd, env }),
		);
	} catch {
		return false;
	}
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

/** Own the root daemon and serialize its commands and approval slot. */
export async function withSharedSessionOwner<T>(
	options: {
		readonly sessionName: string;
		readonly ownerPid: number;
		readonly config: BrowserConfig;
		readonly profileOverride?: string;
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	},
	run: (state: {
		readonly path: string;
		readonly record: SharedSessionRecord;
		readonly expired: boolean;
	}) => Promise<T>,
): Promise<T> {
	const { sessionName, ownerPid, config, profileOverride, cwd, env } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	return withSessionLock(
		`${path}.lock`,
		async () => {
			const legacy = markerPath(
				resolveSharedProfileDir(config, profileOverride, env).profileDir,
				sessionName,
			);
			const { record: prev, expired } = await readLiveAttachmentRecord({
				path,
				legacy,
				sessionName,
				cwd,
				env,
			});
			const owners = liveOwners(prev, ownerPid);
			const record: SharedSessionRecord =
				prev === undefined ? { daemonOnly: true, owners } : { ...prev, owners };
			if (prev === undefined) {
				writeSessionMarker(path, record);
			} else {
				refreshOwnersMarkerIfNeeded(path, legacy, prev, owners);
			}
			return run({ path, record, expired });
		},
		options.signal,
	);
}

function isPreviousDaemon(
	prev: AttachedSessionRecord | undefined,
	pid: number | undefined,
): boolean {
	return prev !== undefined && pid !== undefined && (prev.pid ?? pid) === pid;
}

async function detachStaleAttachment(options: {
	readonly prev: AttachedSessionRecord | undefined;
	readonly sameHost: boolean;
	readonly pid: number | undefined;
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
	if (options.forceReattach || isPreviousDaemon(options.prev, options.pid)) {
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

function decodeAttachmentAttempt(
	result: RunProcessResult,
	existingTarget: string | undefined,
	sessionName: string,
): AttachmentAttempt {
	const data = readResponseData(parseJsonSafe(result.stdout));
	const approval = readApproval(data);
	if (approval !== undefined) {
		return { approval, proc: result };
	}
	const targetId = existingTarget ?? data?.targetId;
	if (typeof targetId !== "string" || !hasText(targetId)) {
		throw new Error(`Shared tab attachment for "${sessionName}" returned no target ID.`);
	}
	return { targetId };
}

async function attachSessionTab(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly background: boolean;
	readonly existingTarget: string | undefined;
	readonly signal: AbortSignal | undefined;
}): Promise<AttachmentAttempt> {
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
	return decodeAttachmentAttempt(result, existingTarget, sessionName);
}

function reusableAttachment(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	pid: number | undefined,
	forceReattach: boolean,
): AttachedSessionRecord | undefined {
	return sameHost &&
		prev !== undefined &&
		prev.owners.length > 0 &&
		pid !== undefined &&
		prev.pid === pid &&
		!forceReattach
		? prev
		: undefined;
}

/** Attach to the existing root daemon while holding its session lock. */
export async function ensureSessionAttachedLocked(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly ownerPid?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly background?: boolean;
	readonly forceReattach?: boolean;
	readonly signal?: AbortSignal;
}): Promise<RunProcessResult | undefined> {
	const env = options.env ?? process.env;
	const { sessionName, host, cwd } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	const legacy = markerPath(host.profileDir, sessionName);
	options.signal?.throwIfAborted();
	const record = readSessionMarker(path) ?? readSessionMarker(legacy);
	const owners = liveOwners(record, options.ownerPid ?? process.pid);
	const prev = record?.port !== undefined ? record : undefined;
	const sameHost = isSameHost(prev, host);
	const pid = await readActiveDaemonPid(sessionName, cwd, env);
	const forceReattach = options.forceReattach === true;
	// Reconnect legacy daemons once so they pick up the positive idle timeout.
	const reusable = reusableAttachment(prev, sameHost, pid, forceReattach);
	if (reusable !== undefined) {
		refreshOwnersMarkerIfNeeded(path, legacy, reusable, owners);
		return;
	}
	await detachStaleAttachment({
		prev,
		sameHost,
		pid,
		forceReattach,
		sessionName,
		cwd,
		env,
	});
	const existingTarget = await resolveReusableTarget(prev, sameHost, host.port);
	const attempt = await attachSessionTab({
		sessionName,
		host,
		cwd,
		env,
		background: options.background ?? true,
		existingTarget,
		signal: options.signal,
	});
	return recordAttachmentAttempt({
		path,
		legacy,
		host,
		owners,
		prev: sameHost ? prev : undefined,
		existingTarget,
		attempt,
		sessionName,
		cwd,
		env,
	});
}

/** Synchronize tab changes while holding the root session lock. */
export function syncAttachedSessionTabs(options: {
	readonly path: string;
	readonly parsed: ParsedArgv;
	readonly stdout: string;
	readonly spillUpdates?: readonly TabSyncUpdate[];
}): void {
	const updates = extractTabSyncUpdates(options.parsed, options.stdout, options.spillUpdates);
	if (updates.length === 0) {
		return;
	}
	const { path } = options;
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
}

async function closeSessionRecordLocked(options: {
	readonly location: string;
	readonly sessionName: string;
	readonly ownerPid: number | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<{ readonly result: CloseResult; readonly closedSession: boolean }> {
	const { location, sessionName, ownerPid, cwd, env } = options;
	const record = readSessionMarker(location);
	if (!record) {
		return { result: CLOSED, closedSession: false };
	}
	const owners = record.owners.filter((pid) => pid !== ownerPid && isProcessAlive(pid));
	if (ownerPid !== undefined) {
		writeSessionMarker(location, { ...record, owners });
		if (owners.length > 0) {
			return { result: CLOSED, closedSession: false };
		}
	}
	const target = record.port !== undefined ? await closeRecordedTarget(record) : CLOSED;
	if (!target.closed) {
		return { result: target, closedSession: false };
	}
	const alive = (await readActiveDaemonPid(sessionName, cwd, env)) !== undefined;
	const daemon = alive ? await disconnectDaemon(sessionName, cwd, env) : CLOSED;
	if (daemon.closed) {
		rmSync(location, { force: true });
	}
	return { result: daemon, closedSession: daemon.closed };
}

async function finishSharedClose(options: {
	readonly result: CloseResult;
	readonly closedSession: boolean;
	readonly config: BrowserConfig | undefined;
	readonly profileOverride: string | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<CloseResult> {
	if (!options.result.closed || options.config === undefined) {
		return options.result;
	}
	const hostStopped = await maybeStopUnusedSharedHost({
		config: options.config,
		...(options.profileOverride !== undefined ? { profileOverride: options.profileOverride } : {}),
		cwd: options.cwd,
		env: options.env,
		closedSession: options.closedSession,
	});
	return hostStopped ? { ...options.result, hostStopped: true } : options.result;
}

/** Explicit close tears down the root tab; Pi shutdown releases just this owner's lease. */
export async function closeSharedAttachedSession(options: {
	readonly sessionName: string;
	readonly config?: BrowserConfig;
	readonly profileOverride?: string;
	readonly ownerPid?: number;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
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
		return finishSharedClose({
			result: CLOSED,
			closedSession: false,
			config: options.config,
			profileOverride: options.profileOverride,
			cwd,
			env,
		});
	}
	const { result, closedSession } = await withSessionLock(
		`${path}.lock`,
		() =>
			closeSessionRecordLocked({
				location: !existsSync(path) && hasText(legacy) ? legacy : path,
				sessionName,
				ownerPid,
				cwd,
				env,
			}),
		options.signal,
	);
	return finishSharedClose({
		result,
		closedSession,
		config: options.config,
		profileOverride: options.profileOverride,
		cwd,
		env,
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
