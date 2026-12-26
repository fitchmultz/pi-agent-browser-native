import type { SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { SHUTDOWN_CLOSE_TIMEOUT_MS } from "./browser-timing.js";
import { buildRootSessionName } from "./session.js";
import { runAgentBrowser, type RunProcessResult } from "./process.js";
import { withSessionLock } from "./profile-lock.js";
import { listTabMarkerFiles, removeClosedSession } from "./shared-reap.js";
import {
	closeSucceeded,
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
	readSessionMarker,
	writeSessionMarker,
	type ManagedLease,
	type SharedSessionRecord,
} from "./tab-sync.js";

interface ManagedSession extends DaemonInventory {
	readonly sessionName: string;
	readonly freshKey?: string;
	readonly generation: number;
	readonly bypass: boolean;
}

export interface BrowserToolRuntime {
	readonly freshSessions: Set<string>;
	readonly bypassSessions?: Set<string>;
	readonly activeFreshSessions?: Map<string, string>;
	readonly managed?: Map<string, ManagedSession>;
	readonly instance?: string;
}

export function initRuntime(runtime: BrowserToolRuntime): Required<BrowserToolRuntime> {
	return Object.assign(runtime, {
		activeFreshSessions: runtime.activeFreshSessions ?? new Map<string, string>(),
		bypassSessions: runtime.bypassSessions ?? new Set<string>(),
		managed: runtime.managed ?? new Map<string, ManagedSession>(),
		instance: runtime.instance ?? randomUUID(),
	});
}

type Runtime = Required<BrowserToolRuntime>;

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
		runtime.freshSessions.delete(sessionName);
		if (runtime.activeFreshSessions.get(freshKey) === sessionName) {
			runtime.activeFreshSessions.delete(freshKey);
		}
	}
	if (session.bypass) {
		runtime.bypassSessions.delete(sessionName);
	}
}

function withLeases(
	record: SharedSessionRecord,
	leases: readonly ManagedLease[],
): SharedSessionRecord {
	const { leases: _previous, sharedOwners: _shared, managedRoot, ...base } = record;
	return {
		...base,
		...ownership(
			liveSharedOwners(record),
			leases,
			leases.length > 0 ? managedRoot : undefined,
			record.sharedClaims,
		),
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
}

interface TrackingRequest extends LeaseOwner {
	readonly inventory: DaemonInventory;
	readonly sessionName: string;
	readonly freshKey?: string;
	readonly isClose: boolean;
	readonly bypass: boolean;
	readonly root: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

let nextGeneration = 0;

/** Publish a generation before waiting on the file lock: even a queued open supersedes a close. */
function track(request: TrackingRequest, path: string): ManagedSession {
	const { runtime, sessionName, inventory, freshKey, bypass } = request;
	const session: ManagedSession = {
		...inventory,
		sessionName,
		bypass,
		generation: ++nextGeneration,
		...(freshKey !== undefined ? { freshKey } : {}),
	};
	runtime.managed.set(path, session);
	if (freshKey !== undefined) {
		runtime.activeFreshSessions.set(freshKey, sessionName);
		runtime.freshSessions.add(sessionName);
	}
	if (bypass) {
		runtime.bypassSessions.add(sessionName);
	}
	return session;
}

function sameSession(lease: ManagedLease, owner: LeaseOwner): boolean {
	return lease.pid === owner.ownerPid && lease.sessionId === owner.sessionId;
}

function isSessionHandoff(lease: ManagedLease, owner: LeaseOwner): boolean {
	return lease.handoff === true && sameSession(lease, owner);
}

/** An active instance releases its own lease, never a sibling's pending handoff. */
function leaseOwner(
	leases: readonly ManagedLease[],
	owner: LeaseOwner,
): (lease: ManagedLease) => boolean {
	const own = (lease: ManagedLease) =>
		lease.id === owner.runtime.instance && sameSession(lease, owner);
	return leases.some(own) ? own : (lease) => isSessionHandoff(lease, owner);
}

function registerLease(request: TrackingRequest, path: string): void {
	const { runtime, ownerPid, sessionName, inventory, root } = request;
	const current = readSessionMarker(path);
	const leases = liveLeases(current);
	const own = leaseOwner(leases, request);
	const others = leases.filter((lease) => !own(lease));
	const record: SharedSessionRecord = {
		...(current ?? { daemonOnly: true, owners: [] }),
		sessionName,
		...inventory,
		managedRoot: buildRootSessionName(root),
		...(request.freshKey !== undefined ? { fresh: "active" } : {}),
	};
	writeSessionMarker(
		path,
		withLeases(record, [
			...others,
			{ id: runtime.instance, pid: ownerPid, sessionId: request.sessionId },
		]),
	);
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
		writeSessionMarker(path, withLeases(record, others));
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
	await withSessionLock(`${path}.lock`, async () => registerLease(request, path), request.signal);
	const result = await run();
	if (request.isClose && closeSucceeded(result.proc)) {
		await withSessionLock(`${path}.lock`, async () => finishClose(request, path, session));
	}
	return result;
}

async function shutdownClose(name: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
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
		timeoutMs: SHUTDOWN_CLOSE_TIMEOUT_MS,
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
}

function keepSession(record: SharedSessionRecord, event: ShutdownEvent): boolean {
	return record.sessionName === record.managedRoot
		? keepsRootAttachment(event)
		: isHandoff(event) && record.sessionName?.startsWith("pi-bypass-") === true;
}

async function releaseLocked(path: string, options: Shutdown): Promise<void> {
	const { runtime, cwd, env, event } = options;
	const record = readSessionMarker(path);
	if (record?.sessionName === undefined) {
		forget(runtime, path);
		return;
	}
	const leases = liveLeases(record);
	const own = leaseOwner(leases, options);
	const handoff = () =>
		writeSessionMarker(
			path,
			withLeases(
				record,
				leases.map((entry) => (own(entry) ? { ...entry, handoff: true } : entry)),
			),
		);
	if (keepSession(record, event)) {
		handoff();
		return;
	}
	const others = leases.filter((entry) => !own(entry));
	if (others.length > 0 || hasSharedState(record)) {
		writeSessionMarker(path, withLeases(record, others));
	} else {
		try {
			await shutdownClose(record.sessionName, cwd, inventoryEnv(record, env));
		} catch (error) {
			if (event.reason === "reload") {
				handoff();
			}
			throw error;
		}
		removeClosedSession(path, record);
	}
	forget(runtime, path);
}

export async function shutdownManaged(options: Shutdown): Promise<string[]> {
	const { runtime, env, root } = options;
	const paths = new Set(runtime.managed.keys());
	const managedRoot = buildRootSessionName(root);
	for (const path of listTabMarkerFiles(env)) {
		const record = readSessionMarker(path);
		if (
			record?.managedRoot === managedRoot &&
			record.leases?.some((entry) => isSessionHandoff(entry, options)) === true
		) {
			paths.add(path);
		}
	}
	const results = await Promise.allSettled(
		[...paths].map((path) => withSessionLock(`${path}.lock`, () => releaseLocked(path, options))),
	);
	return results.flatMap((result) =>
		result.status === "rejected"
			? [result.reason instanceof Error ? result.reason.message : "Browser cleanup failed."]
			: [],
	);
}
