import type { SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { browserTiming, describeShutdownFailure } from "./browser-timing.js";
import {
	buildRootSessionName,
	type DaemonInventory,
	inventoryDirectory,
	inventoryEnv,
} from "./session.js";
import { runAgentBrowser, type RunProcessResult } from "./process.js";
import type { LogicalLedger } from "./logical-ledger.js";
import { getLocalMachineId, isLocalMachine } from "./machine-id.js";
import {
	readProcessCreationTimeSync,
	runWithProcessIdentityPassAsync,
} from "./process-observation.js";
import { withSessionLock } from "./profile-lock.js";
import {
	clearRetiredHandoffsForIds,
	isRetiredHandoff,
	recordRetiredHandoff,
} from "./retired-handoffs.js";
import { listTabMarkerFiles, removeClosedSession } from "./shared-reap.js";
import { closeSucceeded, scopedMarkerPath, inspectActiveDaemonPid } from "./shared-session.js";
import {
	collectSharedRecordPids,
	liveLeases,
	liveSharedOwners,
	ownership,
} from "./shared-ownership.js";
import {
	readLocalSessionMarker as readSessionMarker,
	writeSessionMarker,
	backfillLeaseCreationTimeForPid,
	type ManagedLease,
	type SharedSessionRecord,
	withoutLeaseCreationTimeForPid,
	withoutOwnerCreationTimes,
	withoutOwnerPidCreationTimes,
	withOwnerPidCreationTime,
} from "./tab-sync.js";

interface ManagedSession extends DaemonInventory {
	readonly sessionName: string;
	readonly freshKey?: string;
	readonly generation: number;
}

export interface BrowserToolRuntime {
	readonly ledger?: LogicalLedger;
	readonly activeFreshSessions?: Map<string, string>;
	readonly managed?: Map<string, ManagedSession>;
	readonly instance?: string;
}

export function initRuntime(runtime: BrowserToolRuntime): Runtime {
	return Object.assign(runtime, {
		activeFreshSessions: runtime.activeFreshSessions ?? new Map<string, string>(),
		managed: runtime.managed ?? new Map<string, ManagedSession>(),
		instance: runtime.instance ?? randomUUID(),
	});
}

type Runtime = BrowserToolRuntime & Required<Omit<BrowserToolRuntime, "ledger">>;

export function sessionKey(name: string, inventory: DaemonInventory): string {
	return JSON.stringify([name, inventoryDirectory(inventory)]);
}

function forget(runtime: Runtime, key: string): void {
	const session = runtime.managed.get(key);
	if (session === undefined) {
		return;
	}
	runtime.managed.delete(key);
	const { sessionName, freshKey } = session;
	if (freshKey !== undefined) {
		if (runtime.activeFreshSessions.get(freshKey) === sessionName) {
			runtime.activeFreshSessions.delete(freshKey);
		}
	}
}

function withLeases(
	record: SharedSessionRecord,
	leases: readonly ManagedLease[],
	ownerPid: number,
	env: NodeJS.ProcessEnv,
): SharedSessionRecord {
	const verifiedCreationTime = readProcessCreationTimeSync(ownerPid, env);
	const cleanedRecord =
		verifiedCreationTime === undefined
			? withoutOwnerPidCreationTimes(record, ownerPid, env)
			: withOwnerPidCreationTime(record, ownerPid, verifiedCreationTime, env);
	let cleanedLeases: readonly ManagedLease[];
	if (verifiedCreationTime === undefined) {
		cleanedLeases = withoutLeaseCreationTimeForPid(leases, ownerPid, env) ?? [];
	} else if (cleanedRecord !== record) {
		cleanedLeases =
			backfillLeaseCreationTimeForPid(leases, ownerPid, verifiedCreationTime, env) ?? leases;
	} else {
		cleanedLeases = leases;
	}
	const {
		leases: _previous,
		sharedOwners: _shared,
		ownerCreationTimes: _previousTimes,
		managedRoot,
		...base
	} = cleanedRecord;
	const computed = ownership(
		liveSharedOwners(cleanedRecord, env),
		cleanedLeases,
		cleanedLeases.length > 0 ? managedRoot : undefined,
		cleanedRecord.sharedClaims,
		cleanedRecord.ownerCreationTimes,
		env,
	);
	return {
		...base,
		...computed,
	};
}

function hasSharedState(record: SharedSessionRecord, env: NodeJS.ProcessEnv): boolean {
	return (
		record.port !== undefined ||
		record.pendingApproval !== undefined ||
		record.attachingProfileDir !== undefined ||
		liveSharedOwners(record, env).length > 0
	);
}

interface LeaseOwner {
	readonly runtime: Runtime;
	readonly ownerPid: number;
	readonly sessionId: string;
	readonly env: NodeJS.ProcessEnv;
}

interface TrackingRequest extends LeaseOwner {
	readonly inventory: DaemonInventory;
	readonly sessionName: string;
	readonly freshKey?: string;
	readonly isClose: boolean;
	readonly root: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

let nextGeneration = 0;

interface TrackingSnapshot {
	readonly session: ManagedSession | undefined;
	readonly freshName: string | undefined;
	readonly freshSession: ManagedSession | undefined;
}

// A later failed waiter must not restore an earlier waiter that also failed.
const abandonedTracking = new WeakMap<ManagedSession, TrackingSnapshot>();

function trackingSnapshot(request: TrackingRequest, path: string): TrackingSnapshot {
	const { runtime, freshKey, inventory, env, sessionName } = request;
	const session = runtime.managed.get(path);
	const freshName = freshKey === undefined ? undefined : runtime.activeFreshSessions.get(freshKey);
	let freshSession: ManagedSession | undefined;
	if (freshName !== undefined) {
		freshSession =
			freshName === sessionName
				? session
				: runtime.managed.get(scopedMarkerPath(freshName, inventory, env));
	}
	return { session, freshName, freshSession };
}

/** Publish a generation before waiting on the file lock: even a queued open supersedes a close. */
function track(request: TrackingRequest, path: string): ManagedSession {
	const { runtime, sessionName, inventory, freshKey } = request;
	const session: ManagedSession = {
		...inventory,
		sessionName,
		generation: ++nextGeneration,
		...(freshKey !== undefined ? { freshKey } : {}),
	};
	runtime.managed.set(path, session);
	if (freshKey !== undefined) {
		runtime.activeFreshSessions.set(freshKey, sessionName);
	}
	return session;
}

function sameSession(lease: ManagedLease, owner: LeaseOwner): boolean {
	return (
		isLocalMachine(lease, owner.env) &&
		lease.pid === owner.ownerPid &&
		lease.sessionId === owner.sessionId
	);
}

function isSessionHandoff(lease: ManagedLease, owner: LeaseOwner, path: string): boolean {
	return (
		lease.sessionId === owner.sessionId &&
		isLocalMachine(lease, owner.env) &&
		(lease.handoff === true || isRetiredHandoff(lease.id, path, owner.sessionId, owner.env))
	);
}

/** An active instance releases its own lease, never a sibling's pending handoff. */
function leaseOwner(
	leases: readonly ManagedLease[],
	owner: LeaseOwner,
	path: string,
): (lease: ManagedLease) => boolean {
	const own = (lease: ManagedLease) =>
		lease.id === owner.runtime.instance && sameSession(lease, owner);
	return leases.some(own) ? own : (lease) => isSessionHandoff(lease, owner, path);
}

function registerLease(request: TrackingRequest, path: string): void {
	const { runtime, ownerPid, sessionName, inventory, root, env } = request;
	const current = readSessionMarker(path, env);
	const leases = liveLeases(current, env);
	const own = leaseOwner(leases, request, path);
	const others = leases.filter((lease) => !own(lease));
	const replacedIds = leases
		.filter((lease) => own(lease) && lease.id !== runtime.instance)
		.map((lease) => lease.id);
	const creationTime = readProcessCreationTimeSync(ownerPid, env);
	const { ownerCreationTimes, ...currentBase } = current ?? {
		daemonOnly: true as const,
		owners: [],
	};
	const nextCreationTimes =
		creationTime === undefined
			? withoutOwnerCreationTimes(ownerCreationTimes, [ownerPid])
			: ownerCreationTimes;
	const record: SharedSessionRecord = {
		...currentBase,
		machineId: getLocalMachineId(env),
		...(nextCreationTimes !== undefined ? { ownerCreationTimes: nextCreationTimes } : {}),
		sessionName,
		...inventory,
		managedRoot: buildRootSessionName(root),
		...(request.freshKey !== undefined ? { fresh: "active" } : {}),
	};
	writeSessionMarker(
		path,
		withLeases(
			record,
			[
				...others,
				{
					id: runtime.instance,
					machineId: getLocalMachineId(env),
					pid: ownerPid,
					sessionId: request.sessionId,
					...(creationTime !== undefined ? { creationTime } : {}),
				},
			],
			ownerPid,
			env,
		),
	);
	clearRetiredHandoffsForIds(replacedIds, path, request.env);
}

function finishClose(request: TrackingRequest, path: string, session: ManagedSession): void {
	const { runtime, env } = request;
	if (runtime.managed.get(path)?.generation !== session.generation) {
		return;
	}
	const record = readSessionMarker(path, env);
	const others = liveLeases(record, env).filter(
		(lease) => lease.id !== runtime.instance || !sameSession(lease, request),
	);
	if (record !== undefined && (others.length > 0 || hasSharedState(record, env))) {
		writeSessionMarker(path, withLeases(record, others, request.ownerPid, env));
	} else {
		removeClosedSession(path, record);
	}
	forget(runtime, path);
}

function withMarkerIdentities<T>(request: TrackingRequest, path: string, fn: () => T): Promise<T> {
	const { env, ownerPid } = request;
	const record = readSessionMarker(path, env);
	return runWithProcessIdentityPassAsync(collectSharedRecordPids(record, [ownerPid], env), fn, env);
}

function restoreEntry<K, V>(map: Map<K, V>, key: K, previous: V | undefined): void {
	if (previous === undefined) {
		map.delete(key);
	} else {
		map.set(key, previous);
	}
}

function previousTracking(
	snapshot: TrackingSnapshot,
	key: "session" | "freshSession",
): TrackingSnapshot {
	let candidate = snapshot;
	for (;;) {
		const previous = candidate[key];
		const abandoned = previous === undefined ? undefined : abandonedTracking.get(previous);
		if (abandoned === undefined) {
			return candidate;
		}
		candidate = abandoned;
	}
}

function rollbackTracking(
	request: TrackingRequest,
	path: string,
	session: ManagedSession,
	snapshot: TrackingSnapshot,
): void {
	const { runtime, freshKey, sessionName } = request;
	abandonedTracking.set(session, snapshot);
	if (runtime.managed.get(path) !== session) {
		return;
	}
	restoreEntry(runtime.managed, path, previousTracking(snapshot, "session").session);
	if (freshKey !== undefined && runtime.activeFreshSessions.get(freshKey) === sessionName) {
		restoreEntry(
			runtime.activeFreshSessions,
			freshKey,
			previousTracking(snapshot, "freshSession").freshName,
		);
	}
}

export async function runManaged<T extends { readonly proc: RunProcessResult }>(
	request: TrackingRequest,
	run: () => Promise<T>,
): Promise<T> {
	const { inventory, sessionName, env, freshKey, signal } = request;
	const path = scopedMarkerPath(sessionName, inventory, env);
	const snapshot = trackingSnapshot(request, path);
	const session = track(request, path);
	const registration = { complete: false };
	const finish = () =>
		withMarkerIdentities(request, path, () => finishClose(request, path, session));
	try {
		const freshResult = await withSessionLock(
			`${path}.lock`,
			async () => {
				await withMarkerIdentities(request, path, () => {
					signal?.throwIfAborted();
					registerLease(request, path);
					registration.complete = true;
				});
				if (freshKey === undefined) {
					return;
				}
				const result = await run();
				if (request.isClose && closeSucceeded(result.proc)) {
					await finish();
				}
				return result;
			},
			signal,
			env,
		);
		if (freshResult !== undefined) {
			return freshResult;
		}
	} catch (error) {
		if (!registration.complete) {
			rollbackTracking(request, path, session, snapshot);
		}
		throw error;
	}
	const result = await run();
	if (request.isClose && closeSucceeded(result.proc)) {
		await withSessionLock(`${path}.lock`, finish, signal, env);
	}
	return result;
}

async function shutdownClose(
	name: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<void> {
	const status = await inspectActiveDaemonPid(name, cwd, env);
	if (status.status === "dead") {
		return;
	}
	if (status.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${status.pid}; retry cleanup.`);
	}
	const result = await runAgentBrowser({
		args: ["--json", "--session", name, "close"],
		env,
		cwd,
		timeoutMs: signal === undefined ? browserTiming.shutdownTimeoutMs : 0,
		...(signal !== undefined ? { signal } : {}),
	});
	if (!closeSucceeded(result)) {
		throw new Error(`Could not close browser session ${name}; cleanup is still pending.`);
	}
}

type ShutdownEvent = SessionShutdownEvent & { disposition?: "handoff" | "provisional" | "release" };

function isHandoff(event: ShutdownEvent): boolean {
	return (
		event.reason === "quit" &&
		(event.disposition === "handoff" || event.disposition === "provisional")
	);
}

export function keepsRootAttachment(event: ShutdownEvent): boolean {
	return event.reason === "reload" || isHandoff(event);
}

interface Shutdown extends LeaseOwner {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly root: string;
	readonly event: ShutdownEvent;
	readonly signal?: AbortSignal;
	readonly markerFiles?: readonly string[];
}

function keepSession(record: SharedSessionRecord, event: ShutdownEvent): boolean {
	return record.sessionName === record.managedRoot ? keepsRootAttachment(event) : isHandoff(event);
}

async function releaseLocked(path: string, options: Shutdown): Promise<void> {
	const { runtime, cwd, env, event } = options;
	const record = readSessionMarker(path, env);
	if (record?.sessionName === undefined) {
		forget(runtime, path);
		return;
	}
	// The retiring worker no longer has authority over its published handoff.
	if (
		record.leases?.some(
			(lease) => lease.id === runtime.instance && isSessionHandoff(lease, options, path),
		) === true
	) {
		forget(runtime, path);
		return;
	}
	type ReleasePlan =
		| {
				readonly kind: "keep";
				readonly record: SharedSessionRecord;
				readonly retiredIds: readonly string[];
		  }
		| {
				readonly kind: "others";
				readonly record: SharedSessionRecord;
				readonly retiredIds: readonly string[];
		  }
		| {
				readonly kind: "close";
				readonly handoffRecord: SharedSessionRecord;
				readonly retiredIds: readonly string[];
		  };
	const plan = await runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [options.ownerPid], env),
		(): ReleasePlan => {
			const leases = liveLeases(record, env);
			const own = leaseOwner(leases, options, path);
			const retiredIds = leases
				.filter((entry) => own(entry) && entry.id !== runtime.instance)
				.map((entry) => entry.id);
			const handoffRecord = withLeases(
				record,
				leases.map((entry) => (own(entry) ? { ...entry, handoff: true } : entry)),
				options.ownerPid,
				env,
			);
			if (keepSession(record, event)) {
				return { kind: "keep", record: handoffRecord, retiredIds };
			}
			const others = leases.filter((entry) => !own(entry));
			if (others.length > 0 || (record.fresh === undefined && hasSharedState(record, env))) {
				return {
					kind: "others",
					record: withLeases(record, others, options.ownerPid, env),
					retiredIds,
				};
			}
			return { kind: "close", handoffRecord, retiredIds };
		},
		env,
	);
	if (plan.kind === "keep") {
		writeSessionMarker(path, plan.record);
		clearRetiredHandoffsForIds(plan.retiredIds, path, env);
		return;
	}
	if (plan.kind === "others") {
		writeSessionMarker(path, plan.record);
		clearRetiredHandoffsForIds(plan.retiredIds, path, env);
		forget(runtime, path);
		return;
	}
	try {
		await shutdownClose(record.sessionName, cwd, inventoryEnv(record, env), options.signal);
	} catch (error) {
		if (event.reason === "reload") {
			writeSessionMarker(path, plan.handoffRecord);
		}
		throw error;
	}
	removeClosedSession(path, record);
	clearRetiredHandoffsForIds(plan.retiredIds, path, env);
	forget(runtime, path);
}

export async function shutdownManaged(options: Shutdown): Promise<string[]> {
	const { runtime, env, root } = options;
	const paths = new Set(runtime.managed.keys());
	const managedRoot = buildRootSessionName(root);
	for (const path of options.markerFiles ?? listTabMarkerFiles(env)) {
		const record = readSessionMarker(path, env);
		if (
			record?.managedRoot === managedRoot &&
			record.leases?.some((entry) => isSessionHandoff(entry, options, path)) === true
		) {
			paths.add(path);
		}
	}
	const pathList = [...paths];
	const results = await Promise.allSettled(
		pathList.map((path) =>
			withSessionLock(`${path}.lock`, () => releaseLocked(path, options), options.signal, env),
		),
	);
	if (keepsRootAttachment(options.event)) {
		for (const [index, result] of results.entries()) {
			const failedPath = pathList[index];
			if (
				result.status === "rejected" &&
				failedPath !== undefined &&
				runtime.managed.has(failedPath)
			) {
				recordRetiredHandoff({
					instanceId: runtime.instance,
					markerPath: failedPath,
					sessionId: options.sessionId,
					ownerPid: options.ownerPid,
					env,
				});
			}
		}
	}
	return results.flatMap((result) =>
		result.status === "rejected" ? [describeShutdownFailure(result.reason, options.signal)] : [],
	);
}
