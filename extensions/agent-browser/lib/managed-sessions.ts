import type { SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { browserTiming, describeShutdownFailure } from "./browser-timing.js";
import { buildRootSessionName } from "./session.js";
import { runAgentBrowser, type RunProcessResult } from "./process.js";
import type { LogicalLedger } from "./logical-ledger.js";
import {
	getLocalMachineId,
	isLocalMachine,
	readProcessCreationTimeSync,
	runWithProcessIdentityPassAsync,
} from "./process-identity.js";
import { withSessionLock } from "./profile-lock.js";
import {
	clearRetiredHandoffsForIds,
	isRetiredHandoff,
	recordRetiredHandoff,
} from "./retired-handoffs.js";
import { listTabMarkerFiles, removeClosedSession } from "./shared-reap.js";
import {
	closeSucceeded,
	collectSharedRecordPids,
	scopedMarkerPath,
	liveLeases,
	liveSharedOwners,
	ownership,
	type DaemonInventory,
	inventoryDirectory,
	inventoryEnv,
	inspectActiveDaemonPid,
} from "./shared-session.js";
import {
	readLocalSessionMarker as readSessionMarker,
	writeSessionMarker,
	backfillLeaseCreationTimeForPid,
	filterClaimsByOwnerCreationTimes,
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
): SharedSessionRecord {
	const verifiedCreationTime = readProcessCreationTimeSync(ownerPid);
	const cleanedRecord =
		verifiedCreationTime === undefined
			? withoutOwnerPidCreationTimes(record, ownerPid)
			: withOwnerPidCreationTime(record, ownerPid, verifiedCreationTime);
	const recordedCreationTime = record.ownerCreationTimes?.[String(ownerPid)];
	let cleanedLeases: readonly ManagedLease[];
	if (verifiedCreationTime === undefined) {
		cleanedLeases = withoutLeaseCreationTimeForPid(leases, ownerPid) ?? [];
	} else if (recordedCreationTime === undefined || recordedCreationTime === verifiedCreationTime) {
		cleanedLeases =
			backfillLeaseCreationTimeForPid(leases, ownerPid, verifiedCreationTime) ?? leases;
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
		liveSharedOwners(cleanedRecord),
		cleanedLeases,
		cleanedLeases.length > 0 ? managedRoot : undefined,
		filterClaimsByOwnerCreationTimes(
			cleanedRecord.sharedClaims,
			cleanedRecord.ownerCreationTimes,
			readProcessCreationTimeSync,
		),
		cleanedRecord.ownerCreationTimes,
	);
	return {
		...base,
		...computed,
	};
}

function hasSharedState(record: SharedSessionRecord): boolean {
	return (
		record.port !== undefined ||
		record.pendingApproval !== undefined ||
		record.attachingProfileDir !== undefined ||
		liveSharedOwners(record).length > 0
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
		isLocalMachine(lease) && lease.pid === owner.ownerPid && lease.sessionId === owner.sessionId
	);
}

function isSessionHandoff(lease: ManagedLease, owner: LeaseOwner, path: string): boolean {
	return (
		(lease.handoff === true || isRetiredHandoff(lease.id, path, owner.sessionId, owner.env)) &&
		isLocalMachine(lease) &&
		lease.sessionId === owner.sessionId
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
	const { runtime, ownerPid, sessionName, inventory, root } = request;
	const current = readSessionMarker(path);
	const leases = liveLeases(current);
	const own = leaseOwner(leases, request, path);
	const others = leases.filter((lease) => !own(lease));
	const replacedIds = leases
		.filter((lease) => own(lease) && lease.id !== runtime.instance)
		.map((lease) => lease.id);
	const creationTime = readProcessCreationTimeSync(ownerPid);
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
		machineId: getLocalMachineId(),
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
					machineId: getLocalMachineId(),
					pid: ownerPid,
					sessionId: request.sessionId,
					...(creationTime !== undefined ? { creationTime } : {}),
				},
			],
			ownerPid,
		),
	);
	clearRetiredHandoffsForIds(replacedIds, path, request.env);
}

function finishClose(request: TrackingRequest, path: string, session: ManagedSession): void {
	const { runtime } = request;
	if (runtime.managed.get(path)?.generation !== session.generation) {
		return;
	}
	const record = readSessionMarker(path);
	const others = liveLeases(record).filter(
		(lease) => lease.id !== runtime.instance || !sameSession(lease, request),
	);
	if (record !== undefined && (others.length > 0 || hasSharedState(record))) {
		writeSessionMarker(path, withLeases(record, others, request.ownerPid));
	} else {
		removeClosedSession(path, record);
	}
	forget(runtime, path);
}

export async function runManaged<T extends { readonly proc: RunProcessResult }>(
	request: TrackingRequest,
	run: () => Promise<T>,
): Promise<T> {
	const { inventory, sessionName, env } = request;
	const path = scopedMarkerPath(sessionName, inventory, env);
	const session = track(request, path);
	if (request.freshKey !== undefined) {
		return withSessionLock(
			`${path}.lock`,
			async () => {
				const current = readSessionMarker(path);
				await runWithProcessIdentityPassAsync(
					collectSharedRecordPids(current, [request.ownerPid]),
					() => registerLease(request, path),
					env,
				);
				const result = await run();
				if (request.isClose && closeSucceeded(result.proc)) {
					const latest = readSessionMarker(path);
					await runWithProcessIdentityPassAsync(
						collectSharedRecordPids(latest, [request.ownerPid]),
						() => finishClose(request, path, session),
						env,
					);
				}
				return result;
			},
			request.signal,
		);
	}
	await withSessionLock(
		`${path}.lock`,
		async () => {
			const current = readSessionMarker(path);
			await runWithProcessIdentityPassAsync(
				collectSharedRecordPids(current, [request.ownerPid]),
				() => registerLease(request, path),
				env,
			);
		},
		request.signal,
	);
	const result = await run();
	if (request.isClose && closeSucceeded(result.proc)) {
		await withSessionLock(`${path}.lock`, async () => {
			const current = readSessionMarker(path);
			await runWithProcessIdentityPassAsync(
				collectSharedRecordPids(current, [request.ownerPid]),
				() => finishClose(request, path, session),
				env,
			);
		});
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
	const record = readSessionMarker(path);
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
		collectSharedRecordPids(record, [options.ownerPid]),
		(): ReleasePlan => {
			const leases = liveLeases(record);
			const own = leaseOwner(leases, options, path);
			const retiredIds = leases
				.filter((entry) => own(entry) && entry.id !== runtime.instance)
				.map((entry) => entry.id);
			const handoffRecord = withLeases(
				record,
				leases.map((entry) => (own(entry) ? { ...entry, handoff: true } : entry)),
				options.ownerPid,
			);
			if (keepSession(record, event)) {
				return { kind: "keep", record: handoffRecord, retiredIds };
			}
			const others = leases.filter((entry) => !own(entry));
			if (others.length > 0 || (record.fresh === undefined && hasSharedState(record))) {
				return { kind: "others", record: withLeases(record, others, options.ownerPid), retiredIds };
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
		const record = readSessionMarker(path);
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
			withSessionLock(`${path}.lock`, () => releaseLocked(path, options), options.signal),
		),
	);
	if (keepsRootAttachment(options.event)) {
		for (const [index, result] of results.entries()) {
			const failedPath = pathList[index];
			if (result.status === "rejected" && failedPath !== undefined) {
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
