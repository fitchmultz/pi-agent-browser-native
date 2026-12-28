import { createHash, randomUUID } from "node:crypto";
import type { BrowserLease } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import { MAX_TIMEOUT_MS } from "../portable/tab-sync.js";
import type { LogicalApprovalState, LogicalTabAction } from "../portable/logical-state.js";
import { join, unwrap } from "./files.js";
import { cleanupMachine, type Machine } from "./browser-process.js";

export interface MarkerAddress {
	readonly machine: Machine;
	readonly namespace?: string;
	readonly rootId: string;
	readonly directory: string;
	readonly path: string;
	readonly sessionName: string;
	readonly ownerInstanceId: string;
	readonly machineId: string;
}
export interface Pending extends LogicalApprovalState {
	readonly daemonPid?: number;
	readonly daemonStamp?: string;
	readonly port?: number;
	readonly browserId?: string;
}
export interface Marker {
	machineId: string;
	namespace?: string;
	rootId: string;
	sessionName: string;
	ownerInstanceId: string;
	leases: BrowserLease[];
	rootTargetId?: string;
	rootTargetClosed?: boolean;
	attachedBy?: string;
	daemonStamp?: string;
	ownedTargetIds: string[];
	targetId?: string;
	tabAction?: LogicalTabAction;
	pendingApproval?: Pending;
	hostSession?: string;
	profileKey?: string;
	endpoint?: string;
	pendingCleanup?: boolean;
}
export function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 20);
}
export async function markerAddress(
	machine: Machine,
	root: string,
	rootId: string,
	sessionName: string,
	ownerInstanceId: string,
	namespace?: string,
): Promise<MarkerAddress> {
	const { env, context } = machine;
	const directory = await join(env, context, root, ".pi-tabs");
	const path = await join(env, context, directory, sessionName + "." + hash(env.id) + ".json");
	return {
		directory,
		path,
		machine,
		rootId,
		ownerInstanceId,
		sessionName,
		machineId: env.id,
		...(namespace !== undefined ? { namespace } : {}),
	};
}
function strings(raw: unknown): raw is string[] {
	return Array.isArray(raw) && raw.every((item: unknown) => typeof item === "string");
}
function validPending(raw: unknown): raw is Pending {
	return (
		isRecord(raw) &&
		typeof raw.id === "string" &&
		typeof raw.action === "string" &&
		typeof raw.machineId === "string" &&
		(raw.daemonPid === undefined || typeof raw.daemonPid === "number") &&
		validAction(raw.tabAction)
	);
}
function validAction(action: unknown): boolean {
	return action === undefined || action === "new" || action === "close" || action === "switch";
}
function validLeases(value: unknown): value is BrowserLease[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item: unknown) =>
				isRecord(item) &&
				typeof item.id === "string" &&
				typeof item.expiresAt === "number" &&
				(item.ownerPid === undefined || typeof item.ownerPid === "number") &&
				(item.ownerCreationTime === undefined || typeof item.ownerCreationTime === "string"),
		)
	);
}
function validHost(raw: Record<string, unknown>): boolean {
	return (
		(raw.namespace === undefined || typeof raw.namespace === "string") &&
		(raw.endpoint === undefined || typeof raw.endpoint === "string") &&
		(raw.targetId === undefined || typeof raw.targetId === "string") &&
		(raw.rootTargetId === undefined || typeof raw.rootTargetId === "string") &&
		(raw.hostSession === undefined || typeof raw.hostSession === "string") &&
		(raw.profileKey === undefined || typeof raw.profileKey === "string")
	);
}
function validMarker(raw: unknown): raw is Marker {
	if (
		!isRecord(raw) ||
		typeof raw.rootId !== "string" ||
		typeof raw.machineId !== "string" ||
		typeof raw.sessionName !== "string" ||
		typeof raw.ownerInstanceId !== "string"
	) {
		return false;
	}
	if (!validLeases(raw.leases) || !strings(raw.ownedTargetIds) || !validAction(raw.tabAction)) {
		return false;
	}
	return validHost(raw) && (raw.pendingApproval === undefined || validPending(raw.pendingApproval));
}
function heartbeatPath(path: string, id: string): string {
	return path + ".hb-" + encodeURIComponent(id);
}
async function liveLeases(
	{ machine, ownerInstanceId }: MarkerAddress,
	path: string,
	leases: BrowserLease[],
): Promise<BrowserLease[]> {
	const { env, context } = machine;
	const live: BrowserLease[] = [];
	for (const lease of leases) {
		if (lease.id === ownerInstanceId || lease.expiresAt > Date.now()) {
			live.push(lease);
			continue;
		}
		const file = heartbeatPath(path, lease.id);
		const beat = await env.readTextFile(file, context);
		if (!beat.ok && beat.error.code !== "not_found" && unwrap(await env.exists(file, context))) {
			throw new Error(beat.error.message);
		}
		const expiresAt = Math.max(lease.expiresAt, beat.ok ? Number(beat.value) : 0);
		if (expiresAt > Date.now() || (await machine.isLeaseAlive?.(lease)) === true) {
			live.push(lease);
		} else if (beat.ok) {
			unwrap(await env.remove(file, { force: true }, context));
		}
	}
	return live;
}
async function readMarker(address: MarkerAddress, path: string): Promise<Marker | undefined> {
	const { machine, machineId } = address;
	const { env, context } = machine;
	const read = await env.readTextFile(path, context);
	if (!read.ok && read.error.code === "not_found") {
		return undefined;
	}
	if (!read.ok && !unwrap(await env.exists(path, context))) {
		return undefined;
	}
	const raw: unknown = JSON.parse(unwrap(read));
	if (!validMarker(raw) || raw.machineId !== machineId) {
		throw new Error("Browser marker has invalid ownership or belongs to a different machine.");
	}
	return raw;
}
export async function current(address: MarkerAddress): Promise<Marker | undefined> {
	const marker = await readMarker(address, address.path);
	if (marker && (marker.rootId !== address.rootId || marker.sessionName !== address.sessionName)) {
		throw new Error("Browser marker belongs to another session.");
	}
	if (marker) {
		marker.leases = await liveLeases(address, address.path, marker.leases);
	}
	return marker;
}
export interface Peer {
	readonly path: string;
	readonly marker: Marker;
}
export async function otherMarkers(address: MarkerAddress): Promise<Peer[]> {
	const {
		machine: { env, context },
		directory,
		sessionName,
		machineId,
	} = address;
	const found: Peer[] = [];
	const suffix = "." + hash(machineId) + ".json";
	for (const file of unwrap(await env.listDir(directory, context))) {
		if (!file.name.endsWith(suffix) || file.name === sessionName + suffix) {
			continue;
		}
		const path = await join(env, context, directory, file.name);
		const peer = await readMarker(address, path);
		if (peer && file.name === peer.sessionName + suffix) {
			found.push({ path, marker: peer });
		}
	}
	return found;
}
export async function profilePeers(
	address: MarkerAddress,
	profileKey: string | undefined,
	endpoint?: string,
): Promise<{ live: Peer[]; expired: Peer[] }> {
	const live: Peer[] = [];
	const expired: Peer[] = [];
	const candidates = await otherMarkers(address);
	const matches = ({ marker }: Peer) => (marker.profileKey ?? marker.hostSession) === profileKey;
	const endpoints = new Set(candidates.filter(matches).map(({ marker }) => marker.endpoint));
	endpoints.add(endpoint);
	for (const peer of candidates) {
		const { marker } = peer;
		const sameProfile = matches(peer);
		if (!sameProfile && (marker.endpoint === undefined || !endpoints.has(marker.endpoint))) {
			continue;
		}
		// A pin transfer can write this peer back. Never prune a lease out from
		// under a command that still holds its session lock.
		const leases = await liveLeases(address, peer.path, marker.leases);
		if (leases.length > 0 || (await sessionBusy(address, marker.sessionName))) {
			live.push(peer);
		} else if (sameProfile) {
			expired.push(peer);
		}
	}
	return { live, expired };
}
async function atomicWrite(
	machine: Machine,
	path: string,
	content: string,
	tempPrefix = path,
): Promise<void> {
	const { env, context } = cleanupMachine(machine);
	const temp = tempPrefix + "." + randomUUID() + ".tmp";
	unwrap(await env.writeFile(temp, content, context));
	const renamed = await env.renameFile(temp, path, context);
	if (!renamed.ok) {
		await env.remove(temp, { force: true }, context);
		throw new Error(renamed.error.message);
	}
}
export function saveMarker({ path, machine }: MarkerAddress, marker: Marker): Promise<void> {
	return atomicWrite(machine, path, JSON.stringify(marker));
}
export async function acquire(address: MarkerAddress): Promise<Marker> {
	const { machineId, sessionName, rootId, ownerInstanceId } = address;
	const marker: Marker = (await current(address)) ?? {
		machineId,
		sessionName,
		rootId,
		ownerInstanceId,
		leases: [],
		ownedTargetIds: [],
		...(address.namespace !== undefined ? { namespace: address.namespace } : {}),
	};
	delete marker.pendingCleanup;
	if (marker.leases.length === 0) {
		marker.ownerInstanceId = ownerInstanceId;
	}
	renew(address, marker);
	await saveMarker(address, marker);
	return marker;
}
function renew(address: MarkerAddress, marker: Marker): void {
	const {
		machine: { leaseTtlMs = 1_800_000, ownerPid, ownerCreationTime },
		ownerInstanceId: id,
	} = address;
	const lease: BrowserLease = {
		id,
		expiresAt: Date.now() + leaseTtlMs,
		...(ownerPid !== undefined ? { ownerPid } : {}),
		...(ownerCreationTime !== undefined ? { ownerCreationTime } : {}),
	};
	marker.leases = marker.leases.filter((item) => item.id !== id);
	marker.leases.push(lease);
}
export function heartbeat(address: MarkerAddress): () => Promise<void> {
	const { machine, path, ownerInstanceId } = address;
	const file = heartbeatPath(path, ownerInstanceId);
	const ttl = machine.leaseTtlMs ?? 1_800_000;
	let pending: Promise<void> | undefined;
	const timer = setInterval(
		() => {
			pending ??= atomicWrite(machine, file, String(Date.now() + ttl))
				.catch(() => undefined)
				.finally(() => {
					pending = undefined;
				});
		},
		Math.max(1, Math.floor(ttl / 3)),
	);
	timer.unref();
	return async () => {
		clearInterval(timer);
		await pending;
		const { env, context } = cleanupMachine(machine);
		unwrap(await env.remove(file, { force: true }, context));
	};
}
const LOCK_TTL_MS = 60_000;
const LOCK_RENEW_MS = 15_000;
const LOCK_MARGIN_MS = 5_000;
interface LockOwner {
	readonly machineId: string;
	readonly ownerId: string;
	readonly acquiredAt: number;
	generation: number;
	expiresAt: number;
}
function ownerFile(owner: LockOwner): string {
	return `owner-${owner.ownerId}-${String(owner.generation)}.json`;
}
function isDirectoryError(error: { code?: string; message: string }): boolean {
	return (
		error.code === "is_directory" ||
		error.code === "EISDIR" ||
		/EISDIR|is a directory/iu.test(error.message)
	);
}
async function clearOwner(machine: Machine, lock: string, path?: string): Promise<void> {
	const { env, context } = cleanupMachine(machine);
	if (path !== undefined) {
		unwrap(await env.remove(path, { force: true }, context));
	}
	const removed = await env.remove(lock, { recursive: false }, context);
	if (removed.ok || !env.exec) {
		return;
	}
	if (isDirectoryError(removed.error)) {
		// rmdir can never unlink a successor's populated directory.
		await env.exec(
			["rmdir", lock],
			{ cwd: machine.cwd, timeout: 5, onOutput: () => undefined },
			context,
		);
	}
}
// Some runner-only targets cannot replace or rmdir an empty directory. Serialize
// checking that it is empty and publishing the unique owner file in that case.
const publishing = new Set<string>();
async function publish(
	{ env, context }: Machine,
	lock: string,
	stage: string,
	staged: string,
	path: string,
): Promise<boolean> {
	const key = env.exec ? undefined : JSON.stringify([env.id, lock]);
	if (key !== undefined) {
		if (publishing.has(key)) {
			return false;
		}
		publishing.add(key);
	}
	try {
		const acquired = await env.renameFile(stage, lock, context);
		if (acquired.ok) {
			return true;
		}
		if (acquired.error.code === "permission_denied") {
			throw new Error(acquired.error.message);
		}
		if (env.exec) {
			return false;
		}
		const entries = await env.listDir(lock, context);
		if (!entries.ok || entries.value.length !== 0) {
			return false;
		}
		const removed = await env.remove(lock, { recursive: false }, context);
		if (removed.ok || !isDirectoryError(removed.error)) {
			return false;
		}
		unwrap(await env.renameFile(staged, path, context));
		await env.remove(stage, { recursive: true, force: true }, context);
		return true;
	} finally {
		if (key !== undefined) {
			publishing.delete(key);
		}
	}
}
async function recover(machine: Machine, lock: string): Promise<void> {
	const { env, context } = machine;
	const files = await env.listDir(lock, context);
	if (!files.ok) {
		return;
	}
	if (files.value.length === 0) {
		const info = await env.fileInfo(lock, context);
		if (info.ok && info.value.mtimeMs !== undefined && Date.now() - info.value.mtimeMs > 1000) {
			await clearOwner(machine, lock);
		}
		return;
	}
	for (const file of files.value) {
		if (!/^owner-[\w-]+\.json$/u.test(file.name)) {
			continue;
		}
		const path = await join(env, context, lock, file.name);
		const data = await env.readTextFile(path, context);
		if (!data.ok) {
			continue;
		}
		let owner: unknown;
		try {
			owner = JSON.parse(data.value);
		} catch {
			if (file.mtimeMs !== undefined && Date.now() - file.mtimeMs >= 2000) {
				await clearOwner(machine, lock, path);
			}
			continue;
		}
		if (isRecord(owner) && typeof owner.expiresAt === "number" && owner.expiresAt <= Date.now()) {
			await clearOwner(machine, lock, path);
		}
	}
}
// The lock is on the target machine, not the worker. It protects lease changes and
// last-owner checks across independent workers sharing a profile directory.
export async function withInventory<T>(
	address: MarkerAddress,
	update: () => Promise<T>,
): Promise<T> {
	return withLock(address, hash(address.machineId), update);
}
function sessionLockName(machineId: string, session: string): string {
	return session + "." + hash(machineId);
}
// Inventory is already held. Never wait for a session lock here: an active
// command may need inventory to finish publishing its marker.
async function sessionBusy(address: MarkerAddress, session: string): Promise<boolean> {
	const { machine, machineId, directory } = address;
	const { env, context } = machine;
	const lock = await join(env, context, directory, sessionLockName(machineId, session) + ".lock");
	await recover(machine, lock);
	const files = await env.listDir(lock, context);
	if (!files.ok && !unwrap(await env.exists(lock, context))) {
		return false;
	}
	return unwrap(files).length > 0;
}
// Always take the session lock before inventory. Keep the inventory available
// to unrelated roots and lease renewals while a command is in flight.
export async function withSessionLock<T>(
	address: MarkerAddress,
	update: () => Promise<T>,
	timeoutMs = MAX_TIMEOUT_MS,
): Promise<T> {
	return withLock(
		address,
		sessionLockName(address.machineId, address.sessionName),
		update,
		timeoutMs,
	);
}
async function withLock<T>(
	address: MarkerAddress,
	name: string,
	update: () => Promise<T>,
	timeoutMs = MAX_TIMEOUT_MS,
): Promise<T> {
	const { directory, machine, machineId } = address;
	const { env, context } = machine;
	unwrap(await env.createDir(directory, { recursive: true }, context));
	const lock = await join(env, context, directory, name + ".lock");
	const ownerId = randomUUID();
	const owner = { machineId, ownerId, acquiredAt: Date.now(), generation: 0, expiresAt: 0 };
	const file = ownerFile(owner);
	const path = await join(env, context, lock, file);
	const stage = lock + ".pending-" + ownerId;
	const staged = await join(env, context, stage, file);
	unwrap(await env.createDir(stage, { recursive: false }, context));
	const deadline = Date.now() + timeoutMs;
	let published = false;
	try {
		// Publish an already populated directory. Atomic rename cannot overwrite a non-empty lock.
		for (;;) {
			context.abortSignal?.throwIfAborted();
			if (Date.now() >= owner.expiresAt - LOCK_TTL_MS + LOCK_RENEW_MS) {
				owner.expiresAt = Date.now() + LOCK_TTL_MS;
				unwrap(await env.writeFile(staged, JSON.stringify(owner), context));
			}
			if (await publish(machine, lock, stage, staged, path)) {
				published = true;
				break;
			}
			if (Date.now() > deadline) {
				throw new Error("Timed out waiting for the browser session lock.");
			}
			await recover(machine, lock);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 30);
			});
		}
		const files = unwrap(await env.listDir(lock, context));
		if (
			files.length !== 1 ||
			files[0]?.name !== file ||
			Date.now() >= owner.expiresAt - LOCK_MARGIN_MS
		) {
			throw new Error("Browser inventory lock changed before acquisition.");
		}
		return await whileOwned(machine, lock, owner, update);
	} finally {
		if (published) {
			const currentPath = await join(env, cleanupMachine(machine).context, lock, ownerFile(owner));
			await clearOwner(machine, lock, currentPath);
		} else {
			await env.remove(stage, { recursive: true, force: true }, cleanupMachine(machine).context);
		}
	}
}
async function whileOwned<T>(
	machine: Machine,
	lock: string,
	owner: LockOwner,
	update: () => Promise<T>,
): Promise<T> {
	const { env, context } = cleanupMachine(machine);
	let pending: Promise<void> | undefined;
	const timer = setInterval(() => {
		pending ??= renewLock()
			.catch(() => undefined)
			.finally(() => {
				pending = undefined;
			});
	}, LOCK_RENEW_MS);
	timer.unref();
	async function renewLock(): Promise<void> {
		const path = await join(env, context, lock, ownerFile(owner));
		const next = {
			...owner,
			generation: owner.generation + 1,
			expiresAt: Date.now() + LOCK_TTL_MS,
		};
		const nextPath = await join(env, context, lock, ownerFile(next));
		if (unwrap(await env.exists(path, context)) && Date.now() < owner.expiresAt - LOCK_MARGIN_MS) {
			// A stale reader can only unlink the generation it observed.
			// Stage outside the lock so a crashed writer cannot prevent rmdir.
			await atomicWrite(machine, nextPath, JSON.stringify(next), lock);
			Object.assign(owner, next);
			unwrap(await env.remove(path, { force: true }, context));
		}
	}
	try {
		return await update();
	} finally {
		clearInterval(timer);
		await pending;
	}
}
