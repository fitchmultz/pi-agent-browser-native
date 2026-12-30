import { rmSync } from "node:fs";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { browserWebSocketUrl, listPageTargets, verifyBrowserEndpoint } from "./browser-cdp.js";
import type { DaemonCloseTiming } from "./browser-timing.js";
import { type BrowserConfig, resolveSharedProfileDir } from "./config.js";
import { runAgentBrowser, type RunProcessResult, withBackgroundEnv } from "./process.js";
import { probeProcess } from "./process-observation.js";
import { withProfileLock, withSessionLock } from "./profile-lock.js";
import { takeEnsuredReap, type SharedHostInfo } from "./shared-profile-host.js";
import { clearRetiredHandoffsForIds, recordRetiredHandoff } from "./retired-handoffs.js";
import {
	CLOSED,
	type CloseResult,
	closeRecordedTarget,
	disconnectDaemon,
	hostReferences,
	type HostReference,
	maybeStopUnusedSharedHost,
	readClosingRecord,
	reapDeadSessionsForEnsure,
	closeUnsharedTargets,
	resolveReleaseTargets,
} from "./shared-reap.js";
import {
	type AttachmentAttempt,
	sessionPath,
	inspectActiveDaemonPid,
	ensurePinnedTargetBinding,
	isSameHost,
	readActiveDaemonPid,
	readDaemonPidFile,
	readLiveAttachmentRecord,
	recordAttachmentAttempt,
} from "./shared-session.js";
import {
	handoffSharedOwner,
	claimSharedOwnerWithPrefetch,
	releaseSharedOwnerWithPrefetch,
} from "./shared-ownership.js";
import { daemonInventory, inventoryEnv } from "./session.js";
import {
	applyTabUpdates,
	type AttachedSessionRecord,
	clearAttachingProfileDir,
	getOwnedTargets,
	omitOwnerCreationTimesRecord,
	readLocalSessionMarker,
	refreshOwnersMarkerIfNeeded,
	type SharedSessionRecord,
	writeSessionMarker,
} from "./tab-sync.js";
import { hasText } from "../../../src/portable/text.js";
import {
	extractTabSyncUpdates,
	parseJsonSafe,
	readApproval,
	readResponseData,
	type TabSyncEvent,
} from "../../../src/portable/tab-sync.js";

function formatFailureDetail(stderr: string, stdout: string, exitCode: number): string {
	const combined = (stderr.length > 0 ? stderr : stdout).trim();
	return combined.length > 0 ? combined : `exit ${exitCode}`;
}

function isProcessAlive(pid: number): boolean {
	return probeProcess(pid) !== "dead";
}

async function stopReleasedHosts(
	released: readonly HostReference[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	lockedPath?: string,
	timing?: DaemonCloseTiming,
): Promise<boolean> {
	return maybeStopUnusedSharedHost({
		released,
		...(lockedPath !== undefined ? { lockedPath } : {}),
		...timing,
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
	try {
		const current = readLocalSessionMarker(path, env)?.pendingApproval?.attachment;
		if (current?.port !== pending.port || current.browserId !== pending.browserId) {
			await stopReleasedHosts([pending], cwd, env, path);
		}
	} catch {
		// The normal reap can retry cleanup.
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
				path,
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
			if (prev?.sharedClaims !== undefined) {
				const retained = new Set(record.sharedClaims?.map((claim) => claim.instanceId));
				const adoptedIds = prev.sharedClaims
					.map((claim) => claim.instanceId)
					.filter((id) => id !== undefined && !retained.has(id));
				clearRetiredHandoffsForIds(adoptedIds, path, env);
			}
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
		env,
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
	readonly signal?: AbortSignal;
}): Promise<void> {
	const { signal } = options;
	if (options.prev !== undefined && !options.sameHost) {
		const { sessionName, cwd, env } = options;
		const closed = await closeUnsharedTargets(
			options.prev,
			sessionPath(sessionName, cwd, env),
			env,
			closeRecordedTarget,
			signal,
		);
		signal?.throwIfAborted();
		if (!closed.closed) {
			throw new Error(
				attachmentCloseFailure(closed, `Failed to close stale tabs for "${sessionName}".`),
			);
		}
	}
	// A daemon started by a URL read already owns the current policy and pending approvals.
	if (
		options.forceReattach ||
		(options.prev !== undefined && options.pid !== undefined && options.prev.pid === options.pid)
	) {
		const closed = await disconnectDaemon(
			options.sessionName,
			options.cwd,
			options.env,
			signal !== undefined ? { signal } : {},
		);
		signal?.throwIfAborted();
		if (!closed.closed) {
			throw new Error(
				attachmentCloseFailure(closed, `Failed to disconnect "${options.sessionName}".`),
			);
		}
	}
}

function attachmentCloseFailure(result: CloseResult, fallback: string): string {
	const stderr = result.stderr.trim();
	if (stderr.length > 0) {
		return stderr;
	}
	const stdout = result.stdout.trim();
	return stdout.length > 0 ? stdout : fallback;
}

async function resolveReusableTarget(
	prev: AttachedSessionRecord | undefined,
	sameHost: boolean,
	port: number,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!sameHost || prev === undefined) {
		return undefined;
	}
	const candidates = hasText(prev.targetId) ? [prev.targetId] : getOwnedTargets(prev);
	return firstLiveTarget(candidates, port, signal);
}

async function firstLiveTarget(
	candidates: readonly string[],
	port: number,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (candidates.length === 0) {
		return undefined;
	}
	const pages = await listPageTargets(port, signal);
	signal?.throwIfAborted();
	const live = new Set(pages.map(({ id }) => id));
	return candidates.find((id) => live.has(id));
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
	const targetId = existingTarget ?? data?.["targetId"];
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
	const { sessionName, host, cwd, env, background, existingTarget, signal } = options;
	const verification = await verifyBrowserEndpoint(host, signal);
	signal?.throwIfAborted();
	if (verification !== "match") {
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
			AGENT_BROWSER_NO_VERSION_CHECK: env["AGENT_BROWSER_NO_VERSION_CHECK"] ?? "1",
		},
		timeoutMs: 15_000,
		...(signal !== undefined ? { signal } : {}),
	});
	signal?.throwIfAborted();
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
	signal?: AbortSignal,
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
	const targetId = await firstLiveTarget(getOwnedTargets(prev), port, signal);
	return targetId === undefined ? undefined : { ...prev, targetId };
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
		try {
			await stopReleasedHosts([host], cwd, env, path);
		} catch {
			// Preserve the attachment failure.
		}
		throw error;
	}
}

async function attachLocked(
	options: AttachmentOptions,
	path: string,
	env: NodeJS.ProcessEnv,
): Promise<RunProcessResult | undefined> {
	const { sessionName, host, cwd, signal } = options;
	const timing = signal === undefined ? {} : { signal };
	signal?.throwIfAborted();
	const record = readLocalSessionMarker(path, env);
	const profile = hasText(record?.sharedProfile) ? { sharedProfile: record.sharedProfile } : {};
	const ownerPid = options.ownerPid ?? process.pid;
	const ownerState = await claimSharedOwnerWithPrefetch(
		record,
		ownerPid,
		undefined,
		env,
		undefined,
		path,
	);
	signal?.throwIfAborted();
	const prev = record?.port !== undefined ? record : undefined;
	const sameHost = isSameHost(prev, host);
	const forceReattach = options.forceReattach === true;
	const pid = await attachmentDaemonPid(options, env);
	const reusable = await reusableAttachment(prev, sameHost, pid, forceReattach, host.port, signal);
	signal?.throwIfAborted();
	if (reusable !== undefined) {
		const { attachingProfileDir: _reserved, ...cleanReusable } =
			omitOwnerCreationTimesRecord(reusable);
		refreshOwnersMarkerIfNeeded(path, record, {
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
		...timing,
	});
	signal?.throwIfAborted();
	if (prev !== undefined && !sameHost) {
		writeSessionMarker(path, {
			daemonOnly: true,
			sessionName,
			...daemonInventory(cwd, env),
			...ownerState,
			...profile,
			attachingProfileDir: host.profileDir,
		});
		await stopReleasedHosts([prev], cwd, env, path, timing);
	}
	const recorded = await withProfileLock(
		`${host.profileDir}.lock`,
		async () => {
			const existingTarget = await resolveReusableTarget(prev, sameHost, host.port, signal);
			const attempt = await attachSessionTab({
				sessionName,
				host,
				cwd,
				env,
				background: options.background ?? true,
				existingTarget,
				signal,
			});
			signal?.throwIfAborted();
			return recordAttachmentAttempt({
				path,
				host,
				ownership: ownerState,
				prev: sameHost ? prev : undefined,
				existingTarget,
				attempt,
				sessionName,
				...profile,
				...(hasText(options.commandSummary) ? { commandSummary: options.commandSummary } : {}),
				cwd,
				env,
			});
		},
		signal,
		env,
	);
	const alreadyReaped = takeEnsuredReap(host);
	await reapDeadSessionsForEnsure({
		profileDir: host.profileDir,
		cwd,
		env,
		force: !alreadyReaped,
		lockedPath: path,
		...timing,
	});
	signal?.throwIfAborted();
	return recorded;
}

/** Synchronize tab changes while holding the root session lock. */
export function syncAttachedSessionTabs(options: {
	readonly path: string;
	readonly env: NodeJS.ProcessEnv;
	readonly parsed: ParsedArgv;
	readonly stdout: string;
	readonly spillUpdates?: readonly TabSyncEvent[];
}): readonly string[] {
	const updates = extractTabSyncUpdates(options.parsed, options.stdout, options.spillUpdates);
	if (updates.length === 0) {
		return [];
	}
	const { path } = options;
	const record = readLocalSessionMarker(path, options.env);
	return record?.port === undefined ? [] : applyTabUpdates(path, record, updates);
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
	readonly timing: DaemonCloseTiming;
}): Promise<{
	readonly result: CloseResult;
	readonly releasedRecord?: SharedSessionRecord;
}> {
	const { location, sessionName, ownerPid, cwd, env, timing } = options;
	const { signal } = timing;
	const record = readClosingRecord(location, sessionName, cwd, env);
	if (record === undefined) {
		return { result: CLOSED };
	}
	if (ownerPid !== undefined) {
		if (options.handoff) {
			handoffSharedOwner(location, record, ownerPid, options.sessionId, options.instanceId, env);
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
			? await closeUnsharedTargets(record, location, env, closeRecordedTarget, signal)
			: CLOSED;
	if (!target.closed) {
		return { result: target };
	}
	const daemonEnv = inventoryEnv(record, env);
	signal?.throwIfAborted();
	const status = await inspectActiveDaemonPid(sessionName, cwd, daemonEnv);
	signal?.throwIfAborted();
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
		status.status === "live" ? await disconnectDaemon(sessionName, cwd, daemonEnv, timing) : CLOSED;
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
	readonly timing: DaemonCloseTiming;
}): Promise<CloseResult> {
	const { path, cwd, env, timing } = options;
	const { result, releasedRecord } = await withSessionLock(
		`${path}.lock`,
		() => closeSessionRecordLocked({ ...options, location: path }),
		timing.signal,
		env,
	);
	if (!result.closed || releasedRecord === undefined) {
		return result;
	}
	const hostStopped = await stopReleasedHosts(
		hostReferences(releasedRecord),
		cwd,
		env,
		undefined,
		timing,
	);
	return hostStopped ? { ...result, hostStopped: true } : result;
}

type CloseSharedSessionOptions = DaemonCloseTiming & {
	readonly instanceId?: string;
	readonly handoff?: boolean;
	readonly sessionId?: string;
	readonly sessionName: string;
	readonly ownerPid?: number;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly markerFiles?: readonly string[];
};

function recordRemainingHandoffs(
	entries: readonly [string, string][],
	options: CloseSharedSessionOptions,
	env: NodeJS.ProcessEnv,
): void {
	const { handoff, instanceId, sessionId, ownerPid = process.pid } = options;
	if (handoff !== true || instanceId === undefined || sessionId === undefined) {
		return;
	}
	for (const [markerPath] of entries) {
		try {
			recordRetiredHandoff({ instanceId, markerPath, sessionId, ownerPid, env });
		} catch {
			// A failed handoff write must not prevent the others or mask the close failure.
		}
	}
}

/** Explicit close tears down the root tab; Pi shutdown releases just this owner's lease. */
export async function closeSharedAttachedSession(
	options: CloseSharedSessionOptions,
): Promise<CloseResult> {
	const {
		sessionName,
		cwd,
		ownerPid,
		sessionId,
		instanceId,
		handoff,
		env = process.env,
		markerFiles,
		...timing
	} = options;
	const path = sessionPath(sessionName, cwd, env);
	const targets = await resolveReleaseTargets({
		cwd,
		path,
		sessionName,
		ownerPid,
		env,
		sessionId,
		...(markerFiles !== undefined ? { markerFiles } : {}),
	});
	if (targets.size === 0 && ownerPid === undefined) {
		await stopReleasedHosts([], cwd, env, undefined, timing);
	}
	let result = CLOSED;
	const targetEntries = [...targets];
	for (const [index, [location, targetSessionName]] of targetEntries.entries()) {
		let closed: CloseResult;
		try {
			closed = await releaseSessionPath({
				path: location,
				sessionId,
				instanceId,
				handoff: handoff === true,
				cwd,
				env,
				ownerPid,
				sessionName: targetSessionName,
				timing,
			});
		} catch (error) {
			recordRemainingHandoffs(targetEntries.slice(index), options, env);
			throw error;
		}
		if (!closed.closed || (closed.hostStopped === true && result.closed)) {
			result = closed;
		}
	}
	return result;
}
