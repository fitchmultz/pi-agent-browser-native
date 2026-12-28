import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import {
	type BrowserEndpoint,
	browserWebSocketUrl,
	parseBrowserEndpoint,
	verifyBrowserEndpoint,
} from "./browser-cdp.js";
import { type BrowserConfig, getSharedProfilesRoot, resolveSharedProfileDir } from "./config.js";
import {
	authMarkerPath,
	headedHoldMarkerPath,
	hostMarkerPath,
	type OpenSharedAuthResult,
	readLiveProcessMarker,
	readProcessMarker,
	readVerifiedProcessMarker,
	resolveDirectBrowserExecutable,
	runSharedAuthWindowLocked,
	shouldUseDirectSharedBrowser,
	startAgentBrowserHostProcess,
	startDirectHeadlessHost,
	stopSharedHostLocked,
} from "./direct-browser.js";

import { runAgentBrowser, type RunProcessResult, withBackgroundEnv } from "./process.js";
import { probeProcess, runWithProcessIdentityPassAsync } from "./process-identity.js";
import { withProfileLock, withSessionLock } from "./profile-lock.js";
import {
	CLOSED,
	type CloseResult,
	closeRecordedTarget,
	disconnectDaemon,
	hasTarget,
	hostReferences,
	type HostReference,
	listTabMarkerFiles,
	markerPrefetchPids,
	maybeStopUnusedSharedHost,
	reapDeadSessionsForEnsure,
	probeProfileEndpoint,
	closeUnsharedTargets,
	verifiedProfileEndpoint,
} from "./shared-reap.js";
import {
	type AttachmentAttempt,
	handoffSharedOwner,
	isSharedHandoff,
	claimSharedOwnerWithPrefetch,
	daemonInventory,
	sessionPath,
	releaseSharedOwnerWithPrefetch,
	liveSharedOwners,
	matchesLegacyInventory,
	inventoryEnv,
	inspectActiveDaemonPid,
	ensurePinnedTargetBinding,
	isSameHost,
	readActiveDaemonPid,
	readDaemonPidFile,
	readLiveAttachmentRecord,
	recordAttachmentAttempt,
} from "./shared-session.js";
import {
	applyTabUpdates,
	type AttachedSessionRecord,
	clearAttachingProfileDir,
	getOwnedTargets,
	omitOwnerCreationTimesRecord,
	markerPath,
	readLocalSessionMarker as readSessionMarker,
	refreshOwnersMarkerIfNeeded,
	type SharedSessionRecord,
	writeSessionMarker,
} from "./tab-sync.js";
import { hasText } from "../../../src/portable/text.js";
import { isRecord } from "../../../src/portable/schemas.js";
import {
	didUnexpectedlyLaunchLocalBrowser,
	extractTabSyncUpdates,
	isStaleCdpError,
	parseJsonSafe,
	readApproval,
	readResponseData,
	type TabSyncEvent,
} from "../../../src/portable/tab-sync.js";

export { didUnexpectedlyLaunchLocalBrowser, isStaleCdpError };

export interface SharedHostInfo extends BrowserEndpoint {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

function formatFailureDetail(stderr: string, stdout: string, exitCode: number): string {
	const combined = (stderr.length > 0 ? stderr : stdout).trim();
	return combined.length > 0 ? combined : `exit ${exitCode}`;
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
		await readVerifiedProcessMarker(authMarkerPath(profileDir), env);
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
	readonly profileFlag?: string;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
	const { hostSession, profileDir, config, cwd, env } = options;
	const liveAuth = await readVerifiedProcessMarker(authMarkerPath(profileDir), env);
	if (liveAuth !== undefined) {
		const followUp = authFollowUpCommand("slash", options.profileFlag);
		throw new Error(
			`Shared browser sign-in window is currently open (PID ${liveAuth.pid}, profile ${profileDir}). ` +
				`Finish signing in and ${quitBrowserHint()}, or run ${followUp} so agents can attach.`,
		);
	}

	mkdirSync(profileDir, { recursive: true, mode: 0o700 });
	const directBin = resolveDirectBrowserExecutable(config, env, cwd);
	if (shouldUseDirectSharedBrowser(directBin, config.idleTimeoutMs, env, cwd)) {
		await stopSharedHostLocked({
			profileDir,
			hostSession,
			cwd,
			env,
		});
		return startDirectHeadlessHost({
			hostSession,
			executablePath: directBin,
			profileDir,
			cwd,
			env,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
	}

	const host = await readVerifiedProcessMarker(hostMarkerPath(profileDir), env);
	if (host !== undefined) {
		await stopSharedHostLocked(options);
	}
	return startAgentBrowserHostProcess(options);
}

const reapedOnEnsure = new WeakSet<SharedHostInfo>();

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
	const { profileDir, hostSession, profileLabel, profileSource } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);

	const existing = await probeProfileEndpoint(profileDir, {
		...(options.signal !== undefined ? { signal: options.signal } : {}),
		env,
	});
	if (existing.kind === "match") {
		const reaped = await reapDeadSessionsForEnsure({
			profileDir,
			cwd: options.cwd,
			env,
			force: false,
		});
		const info = { ...existing.endpoint, profileDir, hostSession, profileLabel };
		if (reaped) {
			reapedOnEnsure.add(info);
		}
		return info;
	}

	const lockPath = `${profileDir}.lock`;
	const info = await withProfileLock(lockPath, async () => {
		const rechecked = await probeProfileEndpoint(profileDir, {
			...(options.signal !== undefined ? { signal: options.signal } : {}),
			env,
		});
		if (rechecked.kind === "match") {
			return { ...rechecked.endpoint, profileDir, hostSession, profileLabel };
		}
		if (rechecked.kind === "inconclusive") {
			throw new Error("The shared browser CDP endpoint did not respond cleanly. Please retry.");
		}
		const endpoint = await startSharedHostProcess({
			hostSession,
			profileDir,
			config: options.config,
			cwd: options.cwd,
			env,
			...(profileSource === "named" ? { profileFlag: profileLabel } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
		return { ...endpoint, profileDir, hostSession, profileLabel };
	});
	await reapDeadSessionsForEnsure({ profileDir, cwd: options.cwd, env, force: true });
	reapedOnEnsure.add(info);
	return info;
}

async function stopReleasedHosts(
	released: readonly HostReference[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	lockedPath?: string,
): Promise<boolean> {
	return maybeStopUnusedSharedHost({
		released,
		...(lockedPath !== undefined ? { lockedPath } : {}),
		cwd,
		env,
	});
}

function attachedTo(record: SharedSessionRecord | undefined, profileDir: string): boolean {
	return record?.port !== undefined && record.profileDir === profileDir;
}

async function finishPendingAttachment(
	path: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	pending: HostReference | undefined,
): Promise<void> {
	if (pending === undefined) {
		return;
	}
	const current = readSessionMarker(path)?.pendingApproval?.attachment;
	if (current?.port !== pending.port || current.browserId !== pending.browserId) {
		await stopReleasedHosts([pending], cwd, env, path);
	}
}

/** Own the root daemon and serialize its commands and approval slot. */
export async function withSharedSessionOwner<T>(
	options: {
		readonly sessionId?: string;
		readonly instanceId?: string;
		readonly sessionName: string;
		readonly ownerPid: number;
		readonly config: BrowserConfig;
		readonly profileOverride?: string;
		readonly reserveProfileHost?: boolean;
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	},
	run: (state: {
		readonly path: string;
		readonly record: SharedSessionRecord;
		readonly expired: boolean;
		readonly precheckDaemonPid?: () => Promise<number | null>;
	}) => Promise<T>,
): Promise<T> {
	const { sessionName, ownerPid, config, profileOverride, cwd, env } = options;
	const path = sessionPath(sessionName, cwd, env);
	return withSessionLock(
		`${path}.lock`,
		async () => {
			const targetProfileDir = resolveSharedProfileDir(config, profileOverride, env).profileDir;
			const {
				record: prev,
				expired,
				expiredAttachment,
			} = await readLiveAttachmentRecord({
				path,
				sessionName,
				cwd,
				env,
			});
			const claimed = await claimSharedOwnerWithPrefetch(
				prev,
				ownerPid,
				options.sessionId,
				env,
				options.instanceId,
			);
			const provenance = {
				...daemonInventory(cwd, env),
				sessionName,
				...claimed,
				...(hasText(profileOverride) ? { sharedProfile: profileOverride.trim() } : {}),
			};
			const { sharedProfile: _previousSharedProfile, ...previousWithoutSharedProfile } =
				prev === undefined ? {} : omitOwnerCreationTimesRecord(prev);
			const baseRecord: SharedSessionRecord =
				prev === undefined
					? { daemonOnly: true, ...provenance }
					: { ...previousWithoutSharedProfile, ...provenance };
			const attached = attachedTo(prev, targetProfileDir);
			const needsHostReservation = options.reserveProfileHost === true && !attached;
			const record: SharedSessionRecord = needsHostReservation
				? { ...baseRecord, attachingProfileDir: targetProfileDir }
				: baseRecord;
			refreshOwnersMarkerIfNeeded(path, prev, record);
			try {
				const state = { path, record, expired };
				if (options.reserveProfileHost === true && attached) {
					return await run({
						...state,
						precheckDaemonPid: async () =>
							(await readActiveDaemonPid(sessionName, cwd, env)) ?? null,
					});
				}
				return await run(state);
			} finally {
				if (needsHostReservation) {
					clearAttachingProfileDir(path, targetProfileDir);
				}
				await finishPendingAttachment(
					path,
					cwd,
					env,
					expiredAttachment ?? prev?.pendingApproval?.attachment,
				);
			}
		},
		options.signal,
	);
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
		const { sessionName, cwd, env } = options;
		const closed = await closeUnsharedTargets(
			options.prev,
			sessionPath(sessionName, cwd, env),
			env,
			closeRecordedTarget,
		);
		if (!closed.closed) {
			throw new Error(closed.stderr);
		}
	}
	// A daemon started by a URL read already owns the current policy and pending approvals.
	if (
		options.forceReattach ||
		(options.prev !== undefined && options.pid !== undefined && options.prev.pid === options.pid)
	) {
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
	if (!sameHost || prev === undefined) {
		return undefined;
	}
	if (hasText(prev.targetId)) {
		return (await hasTarget(port, prev.targetId)) ? prev.targetId : undefined;
	}
	for (const id of getOwnedTargets(prev)) {
		if (await hasTarget(port, id)) {
			return id;
		}
	}
	return undefined;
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
	if (typeof targetId !== "string" || targetId.length === 0) {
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
	if (existingTarget !== undefined) {
		ensurePinnedTargetBinding(sessionName, existingTarget, cwd, env);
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
		env: {
			...withBackgroundEnv(env, background),
			AGENT_BROWSER_NO_VERSION_CHECK: env.AGENT_BROWSER_NO_VERSION_CHECK ?? "1",
		},
		timeoutMs: 15_000,
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (result.exitCode !== 0) {
		const detail = formatFailureDetail(result.stderr, result.stdout, result.exitCode);
		throw new Error(result.spawnError ?? `Failed to attach session "${sessionName}": ${detail}`);
	}
	return decodeAttachmentAttempt(result, existingTarget, sessionName);
}

async function reusableAttachment(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	pid: number | undefined,
	forceReattach: boolean,
	port: number,
): Promise<AttachedSessionRecord | undefined> {
	if (
		!sameHost ||
		prev === undefined ||
		prev.owners.length === 0 ||
		pid === undefined ||
		prev.pid !== pid ||
		forceReattach
	) {
		return undefined;
	}
	if (prev.targetId !== undefined || prev.ownedTargetIds === undefined) {
		return prev;
	}
	for (const id of getOwnedTargets(prev)) {
		if (await hasTarget(port, id)) {
			return { ...prev, targetId: id };
		}
	}
	return undefined;
}

interface AttachmentOptions {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly ownerPid?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly background?: boolean;
	readonly forceReattach?: boolean;
	readonly commandSummary?: string;
	/** Checked alongside host verification under this root lock. null means no live daemon. */
	readonly precheckedDaemonPid?: number | null;
	readonly signal?: AbortSignal;
}

async function attachmentDaemonPid(
	options: AttachmentOptions,
	env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
	if (options.forceReattach === true || options.precheckedDaemonPid === undefined) {
		return readActiveDaemonPid(options.sessionName, options.cwd, env);
	}
	if (options.precheckedDaemonPid === null) {
		return undefined;
	}
	// Re-verify the PID sidecar and liveness after host ensure/reap in case the daemon exited meanwhile.
	const currentPid = readDaemonPidFile(options.sessionName, options.cwd, env);
	if (currentPid === options.precheckedDaemonPid && isProcessAlive(currentPid)) {
		return currentPid;
	}
	return currentPid === undefined
		? undefined
		: readActiveDaemonPid(options.sessionName, options.cwd, env);
}

/** Attach to the existing root daemon while holding its session lock. */
export async function ensureSessionAttachedLocked(
	options: AttachmentOptions,
): Promise<RunProcessResult | undefined> {
	const { host, sessionName, cwd } = options;
	const env = options.env ?? process.env;
	const path = sessionPath(sessionName, cwd, env);
	try {
		return await attachLocked(options, path, env);
	} catch (error) {
		clearAttachingProfileDir(path, host.profileDir);
		await stopReleasedHosts([host], cwd, env, path);
		throw error;
	}
}

async function attachLocked(
	options: AttachmentOptions,
	path: string,
	env: NodeJS.ProcessEnv,
): Promise<RunProcessResult | undefined> {
	const { sessionName, host, cwd } = options;
	options.signal?.throwIfAborted();
	const record = readSessionMarker(path);
	const ownerPid = options.ownerPid ?? process.pid;
	const ownerState = await claimSharedOwnerWithPrefetch(record, ownerPid, undefined, env);
	const prev = record?.port !== undefined ? record : undefined;
	const sameHost = isSameHost(prev, host);
	const forceReattach = options.forceReattach === true;
	const pid = await attachmentDaemonPid(options, env);
	const reusable = await reusableAttachment(prev, sameHost, pid, forceReattach, host.port);
	if (reusable !== undefined) {
		const { attachingProfileDir: _reserved, ...cleanReusable } =
			omitOwnerCreationTimesRecord(reusable);
		refreshOwnersMarkerIfNeeded(path, reusable, {
			...cleanReusable,
			profileDir: host.profileDir,
			hostSession: host.hostSession,
			...ownerState,
		});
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
	if (prev !== undefined && !sameHost) {
		writeSessionMarker(path, {
			daemonOnly: true,
			sessionName,
			...daemonInventory(cwd, env),
			...ownerState,
			attachingProfileDir: host.profileDir,
		});
		await stopReleasedHosts([prev], cwd, env, path);
	}
	const recorded = await withProfileLock(
		`${host.profileDir}.lock`,
		async () => {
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
				host,
				ownership: ownerState,
				prev: sameHost ? prev : undefined,
				existingTarget,
				attempt,
				sessionName,
				...(hasText(record?.sharedProfile) ? { sharedProfile: record.sharedProfile } : {}),
				...(hasText(options.commandSummary) ? { commandSummary: options.commandSummary } : {}),
				cwd,
				env,
			});
		},
		options.signal,
	);
	const alreadyReaped = reapedOnEnsure.delete(host);
	await reapDeadSessionsForEnsure({
		profileDir: host.profileDir,
		cwd,
		env,
		force: !alreadyReaped,
		lockedPath: path,
	});
	return recorded;
}

/** Synchronize tab changes while holding the root session lock. */
export function syncAttachedSessionTabs(options: {
	readonly path: string;
	readonly parsed: ParsedArgv;
	readonly stdout: string;
	readonly spillUpdates?: readonly TabSyncEvent[];
}): readonly string[] {
	const updates = extractTabSyncUpdates(options.parsed, options.stdout, options.spillUpdates);
	if (updates.length === 0) {
		return [];
	}
	const { path } = options;
	const record = readSessionMarker(path);
	return record?.port === undefined ? [] : applyTabUpdates(path, record, updates);
}

function readClosingRecord(
	location: string,
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): SharedSessionRecord | undefined {
	const record = readSessionMarker(location);
	if (record === undefined || location !== markerPath(getSharedProfilesRoot(env), sessionName)) {
		return record;
	}
	return matchesLegacyInventory(record, cwd, env) ? record : undefined;
}

async function closeSessionRecordLocked(options: {
	readonly sessionId: string | undefined;
	readonly instanceId: string | undefined;
	readonly handoff: boolean;
	readonly location: string;
	readonly sessionName: string;
	readonly ownerPid: number | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<{
	readonly result: CloseResult;
	readonly releasedRecord?: SharedSessionRecord;
}> {
	const { location, sessionName, ownerPid, cwd, env } = options;
	const record = readClosingRecord(location, sessionName, cwd, env);
	if (record === undefined) {
		return { result: CLOSED };
	}
	if (ownerPid !== undefined) {
		if (options.handoff) {
			handoffSharedOwner(location, record, ownerPid, options.sessionId, options.instanceId);
			return { result: CLOSED };
		}
		const released = await releaseSharedOwnerWithPrefetch(
			location,
			record,
			ownerPid,
			options.sessionId,
			env,
			options.instanceId,
		);
		if (!released) {
			return { result: CLOSED };
		}
	}
	const target =
		record.port !== undefined
			? await closeUnsharedTargets(record, location, env, closeRecordedTarget)
			: CLOSED;
	if (!target.closed) {
		return { result: target };
	}
	const daemonEnv = inventoryEnv(record, env);
	const status = await inspectActiveDaemonPid(sessionName, cwd, daemonEnv);
	if (status.status === "unknown") {
		return {
			result: {
				closed: false,
				stdout: "",
				stderr: `Cannot verify browser daemon PID ${status.pid}; retry cleanup.`,
			},
		};
	}
	const daemon =
		status.status === "live" ? await disconnectDaemon(sessionName, cwd, daemonEnv) : CLOSED;
	if (daemon.closed) {
		rmSync(location, { force: true });
	}
	return {
		result: daemon,
		...(daemon.closed ? { releasedRecord: record } : {}),
	};
}

async function releaseSessionPath(options: {
	readonly sessionId: string | undefined;
	readonly instanceId: string | undefined;
	readonly handoff: boolean;
	readonly path: string;
	readonly sessionName: string;
	readonly ownerPid: number | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal: AbortSignal | undefined;
}): Promise<CloseResult> {
	const { path, cwd, env } = options;
	const { result, releasedRecord } = await withSessionLock(
		`${path}.lock`,
		() => closeSessionRecordLocked({ ...options, location: path }),
		options.signal,
	);
	if (!result.closed || releasedRecord === undefined) {
		return result;
	}
	const hostStopped = await stopReleasedHosts(
		hostReferences(releasedRecord),
		cwd,
		env,
		markerPath(getSharedProfilesRoot(env), options.sessionName),
	);
	return hostStopped ? { ...result, hostStopped: true } : result;
}

function releasePaths(
	cwd: string,
	path: string,
	sessionName: string,
	ownerPid: number | undefined,
	env: NodeJS.ProcessEnv,
	sessionId: string | undefined,
): Set<string> {
	const paths = new Set<string>();
	const legacy = markerPath(getSharedProfilesRoot(env), sessionName);
	if (readClosingRecord(legacy, sessionName, cwd, env) !== undefined) {
		paths.add(legacy);
	}
	if (existsSync(path) || existsSync(`${path}.lock`)) {
		paths.add(path);
	}
	if (ownerPid !== undefined) {
		for (const location of listTabMarkerFiles(env)) {
			const record = readClosingRecord(location, sessionName, cwd, env);
			if (
				record?.sessionName === sessionName &&
				(record.owners.length === 0 ||
					liveSharedOwners(record).includes(ownerPid) ||
					record.sharedClaims?.some((entry) => isSharedHandoff(entry, sessionId)) === true)
			) {
				paths.add(location);
			}
		}
	}

	return paths;
}

/** Explicit close tears down the root tab; Pi shutdown releases just this owner's lease. */
export async function closeSharedAttachedSession(options: {
	readonly instanceId?: string;
	readonly handoff?: boolean;
	readonly sessionId?: string;
	readonly sessionName: string;
	readonly ownerPid?: number;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<CloseResult> {
	const env = options.env ?? process.env;
	const { sessionName, cwd, ownerPid } = options;
	const path = sessionPath(sessionName, cwd, env);
	const paths = await runWithProcessIdentityPassAsync(
		markerPrefetchPids(env, [path], ownerPid !== undefined ? [ownerPid] : []),
		() => releasePaths(cwd, path, sessionName, ownerPid, env, options.sessionId),
		env,
	);
	if (paths.size === 0 && ownerPid === undefined) {
		await stopReleasedHosts([], cwd, env, markerPath(getSharedProfilesRoot(env), sessionName));
	}
	let result = CLOSED;
	for (const location of paths) {
		const closed = await releaseSessionPath({
			path: location,
			sessionId: options.sessionId,
			instanceId: options.instanceId,
			handoff: options.handoff === true,
			cwd,
			env,
			ownerPid,
			sessionName,
			signal: options.signal,
		});
		if (!closed.closed || (closed.hostStopped === true && result.closed)) {
			result = closed;
		}
	}
	return result;
}

type AuthSurface = "cli" | "slash";

const SAFE_SHELL_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/u;

function quoteCliProfile(value: string): string {
	if (SAFE_SHELL_ARG.test(value)) {
		return value;
	}
	if (process.platform === "win32") {
		return `"${value.replaceAll('"', '\\"')}"`;
	}
	return `'${value.replace(/'/gu, "'\\''")}'`;
}

function quoteSlashProfile(profile: string): string {
	if (!/[\s"']/u.test(profile)) {
		return profile;
	}
	return `"${profile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function authFollowUpCommand(surface: AuthSurface, profile?: string): string {
	const base = surface === "cli" ? "pi-agent-browser auth" : "/browser-auth";
	if (profile === undefined || profile.length === 0) {
		return `${base} --headless`;
	}
	const quoted = surface === "cli" ? quoteCliProfile(profile) : quoteSlashProfile(profile);
	const option = profile.startsWith("-") ? `--profile=${quoted}` : `--profile ${quoted}`;
	return `${base} ${option} --headless`;
}

export function quitBrowserHint(): string {
	return process.platform === "darwin" ? "quit the browser (Cmd+Q)" : "quit the browser";
}

export function formatBrowserAuthMessage(
	result: OpenSharedAuthResult,
	profile: string | undefined,
	mode: BrowserConfig["mode"],
): string {
	if (!result.headed) {
		if (result.alreadyHeadless === true) {
			return `Shared browser (${result.hostSession}) is already in headless mode; logins remain saved in ${result.profileDir}.`;
		}
		return `Switched shared browser (${result.hostSession}) back to headless mode; logins remain saved in ${result.profileDir}.`;
	}
	const followUp = authFollowUpCommand("slash", profile);
	const quit = quitBrowserHint();
	const urlSuffix = result.url !== undefined && result.url.length > 0 ? ` at ${result.url}` : "";
	const reuse =
		mode === "shared"
			? " and all agents will reuse those logins"
			: `; logins stay saved for shared mode only, and browser.mode is "${mode}" so regular calls will not use them unless you switch to shared mode or pass a shared profile`;
	if (result.cleanAuth) {
		return `Opened clean sign-in browser (profile ${result.profileDir}, no remote debugging)${urlSuffix}. Sign in once (Google, GitHub, WorkOS, etc.), then ${quit} or run ${followUp} when done${reuse}.`;
	}
	return `Opened delegated sign-in browser via agent-browser (${result.hostSession}, profile ${result.profileDir}; CDP + mock keychain, so Google Sign-In may reject it)${urlSuffix}. Use an unconfined local Brave/Chrome/Chromium with browser.idleTimeoutMs=0 and no proxy auth for clean sign-in. Run ${followUp} when done to return to headless mode.`;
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
	readonly authSurface?: AuthSurface;
}): Promise<OpenSharedAuthResult> {
	const env = options.env ?? process.env;
	const headed = options.headless !== true;
	const trimmedUrl = options.url?.trim();
	const requestedUrl = hasText(trimmedUrl) ? trimmedUrl : undefined;
	const { profileDir, hostSession, profileLabel, profileSource } = resolveSharedProfileDir(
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
			authRetryHint: `${quitBrowserHint()} first, then run ${authFollowUpCommand(options.authSurface ?? "slash", profileSource === "named" ? profileLabel : undefined)} again.`,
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

function activeHeadedHold(
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): { readonly markerPath: string; readonly pid?: number } | undefined {
	const holdPath = headedHoldMarkerPath(profileDir);
	if (!existsSync(holdPath)) {
		return undefined;
	}
	let raw: string;
	try {
		raw = readFileSync(holdPath, "utf8").trim();
	} catch {
		return undefined;
	}
	if (raw.length === 0) {
		return { markerPath: holdPath };
	}
	const data = parseJsonSafe(raw);
	if (!isRecord(data)) {
		return undefined;
	}
	const holdEndpoint = parseBrowserEndpoint(data.port, data.browserId);
	if (
		holdEndpoint === undefined ||
		endpoint === undefined ||
		holdEndpoint.port !== endpoint.port ||
		holdEndpoint.browserId !== endpoint.browserId
	) {
		return undefined;
	}
	if (typeof data.pid === "number") {
		let hostPid: number | undefined;
		try {
			hostPid = readProcessMarker(hostMarkerPath(profileDir))?.pid;
		} catch {
			return undefined;
		}
		if ((hostPid === undefined || hostPid === data.pid) && probeProcess(data.pid) !== "dead") {
			return { markerPath: holdPath, pid: data.pid };
		}
		return undefined;
	}
	return { markerPath: holdPath };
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
	readonly headedHoldMarkerPath?: string;
	readonly headedHoldPid?: number;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
	readonly profileSource: "default" | "named" | "custom-dir";
	readonly executablePath?: string;
}> {
	const { profileDir, hostSession, profileLabel, profileSource } = resolveSharedProfileDir(
		config,
		profileOverride,
		env,
	);
	const executablePath = resolveDirectBrowserExecutable(config, env);
	// Read-only status skips the profile lock and leaves stale marker cleanup to mutating paths.
	const [liveAuth, liveHost, endpoint] = await Promise.all([
		readLiveProcessMarker(authMarkerPath(profileDir), { pruneStale: false, env }),
		readLiveProcessMarker(hostMarkerPath(profileDir), { pruneStale: false, env }),
		verifiedProfileEndpoint(profileDir),
	]);
	const headedHold = activeHeadedHold(profileDir, endpoint);
	return {
		running: endpoint !== undefined || liveHost?.identity === "match",
		...(endpoint !== undefined ? { port: endpoint.port } : {}),
		...markerStatus(liveHost, "hostPid", "unverifiedHostPid"),
		...markerStatus(liveAuth, "authWindowPid", "unverifiedAuthWindowPid"),
		...(headedHold !== undefined
			? {
					headedHoldMarkerPath: headedHold.markerPath,
					...(headedHold.pid !== undefined ? { headedHoldPid: headedHold.pid } : {}),
				}
			: {}),
		profileDir,
		hostSession,
		profileLabel,
		profileSource,
		...(hasText(executablePath) ? { executablePath } : {}),
	};
}
