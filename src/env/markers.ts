import { createHash } from "node:crypto";
import type { BrowserLease } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import { MAX_TIMEOUT_MS } from "../portable/tab-sync.js";
import type { LogicalApprovalState, LogicalTabAction } from "../portable/logical-state.js";
import { join, unwrap } from "./files.js";
import {
	cleanupMachine,
	combineSignals,
	withLockMachine,
	type Machine,
} from "./browser-process.js";
import {
	atomicWrite,
	formatFence,
	isNotFoundError,
	lockActive,
	withLock,
	type InventoryLease,
	type SessionLease,
} from "./locks.js";

export {
	LOCK_LEASE_LOST,
	leaseLostError,
	throwIfLockLost,
	type InventoryLease,
	type LockLease,
	type SessionLease,
} from "./locks.js";

export const DURABLE_TABS_DIR = ".pi-durable-tabs";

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
	readonly commandSummary?: string;
	/** Older markers stored the summary under this key. */
	readonly command?: string;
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
	profileDir?: string;
	configPath?: string;
	endpoint?: string;
	pendingCleanup?: boolean;
}
interface MarkerTombstone {
	readonly deleted: true;
	readonly machineId: string;
	readonly rootId: string;
	readonly sessionName: string;
	readonly fence: number;
	readonly seq: number;
}
interface MarkerVersion {
	readonly fence: number;
	readonly seq: number;
}
interface MarkerEntry extends MarkerVersion {
	readonly sessionName: string;
	readonly name: string;
	readonly tombstone: boolean;
}
export function withLockAddress(
	address: MarkerAddress,
	...signals: readonly (AbortSignal | undefined)[]
): MarkerAddress {
	return { ...address, machine: withLockMachine(address.machine, ...signals) };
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
	const directory = await join(env, context, root, DURABLE_TABS_DIR);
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
		typeof raw["id"] === "string" &&
		typeof raw["action"] === "string" &&
		typeof raw["machineId"] === "string" &&
		optionalString(raw["commandSummary"]) &&
		optionalString(raw["command"]) &&
		optionalString(raw["sessionName"]) &&
		optionalString(raw["daemonStamp"]) &&
		optionalString(raw["browserId"]) &&
		optionalNumber(raw["daemonPid"]) &&
		optionalNumber(raw["port"]) &&
		validAction(raw["tabAction"])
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
				typeof item["id"] === "string" &&
				Number.isFinite(item["expiresAt"]) &&
				optionalNumber(item["ownerPid"]) &&
				optionalString(item["ownerCreationTime"]),
		)
	);
}
function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}
function optionalNumber(value: unknown): boolean {
	return value === undefined || Number.isFinite(value);
}
function optionalBoolean(value: unknown): boolean {
	return value === undefined || typeof value === "boolean";
}
function validHost(raw: Record<string, unknown>): boolean {
	return [
		raw["namespace"],
		raw["endpoint"],
		raw["profileDir"],
		raw["configPath"],
		raw["targetId"],
		raw["rootTargetId"],
		raw["hostSession"],
		raw["profileKey"],
		raw["attachedBy"],
		raw["daemonStamp"],
	].every(optionalString);
}
function validMarker(raw: unknown): raw is Marker {
	if (
		!isRecord(raw) ||
		typeof raw["rootId"] !== "string" ||
		typeof raw["machineId"] !== "string" ||
		typeof raw["sessionName"] !== "string" ||
		typeof raw["ownerInstanceId"] !== "string"
	) {
		return false;
	}
	if (
		!validLeases(raw["leases"]) ||
		!strings(raw["ownedTargetIds"]) ||
		!validAction(raw["tabAction"])
	) {
		return false;
	}
	return (
		validHost(raw) &&
		optionalBoolean(raw["rootTargetClosed"]) &&
		optionalBoolean(raw["pendingCleanup"]) &&
		(raw["pendingApproval"] === undefined || validPending(raw["pendingApproval"]))
	);
}
function validTombstone(raw: unknown): raw is MarkerTombstone {
	return (
		isRecord(raw) &&
		raw["deleted"] === true &&
		typeof raw["machineId"] === "string" &&
		typeof raw["rootId"] === "string" &&
		typeof raw["sessionName"] === "string" &&
		Number.isSafeInteger(raw["fence"]) &&
		Number.isSafeInteger(raw["seq"])
	);
}
function formatSeq(seq: number): string {
	return String(seq).padStart(6, "0");
}
function compareVersion(a: MarkerVersion, b: MarkerVersion): number {
	return a.fence !== b.fence ? a.fence - b.fence : a.seq - b.seq;
}
function parseMarkerFileName(name: string, machineHash: string): MarkerEntry | undefined {
	const separator = "." + machineHash + ".";
	const index = name.lastIndexOf(separator);
	if (index <= 0) {
		return undefined;
	}
	const sessionName = name.slice(0, index);
	const tail = name.slice(index + separator.length);
	if (tail === "json") {
		return { sessionName, name, fence: 0, seq: 0, tombstone: false };
	}
	const match = /^g(\d+)-(\d+)\.(?:(tombstone)\.)?json$/u.exec(tail);
	if (!match) {
		return undefined;
	}
	const fence = Number(match[1]);
	const seq = Number(match[2]);
	if (!Number.isSafeInteger(fence) || !Number.isSafeInteger(seq)) {
		return undefined;
	}
	return {
		sessionName,
		name,
		fence,
		seq,
		tombstone: match[3] === "tombstone",
	};
}
async function versionedMarkerPath(
	address: MarkerAddress,
	version: MarkerVersion,
	tombstone: boolean,
): Promise<string> {
	const {
		machine: { env, context },
		directory,
		sessionName,
		machineId,
	} = address;
	const suffix = tombstone ? ".tombstone.json" : ".json";
	const fileName = `${sessionName}.${hash(machineId)}.g${formatFence(version.fence)}-${formatSeq(version.seq)}${suffix}`;
	return join(env, context, directory, fileName);
}
async function listMarkerEntries(
	machine: Machine,
	directory: string,
	machineId: string,
): Promise<MarkerEntry[]> {
	const { env, context } = machine;
	const listed = await env.listDir(directory, context);
	if (!listed.ok) {
		if (isNotFoundError(listed.error.code) || !unwrap(await env.exists(directory, context))) {
			return [];
		}
		throw new Error(listed.error.message);
	}
	const machineHash = hash(machineId);
	const entries: MarkerEntry[] = [];
	for (const file of listed.value) {
		const parsed = parseMarkerFileName(file.name, machineHash);
		if (parsed) {
			entries.push(parsed);
		}
	}
	return entries;
}
function heartbeatPath(path: string, id: string): string {
	return path + ".hb-" + encodeURIComponent(id);
}
async function readHeartbeat(machine: Machine, path: string): Promise<string | undefined> {
	const { env, context } = machine;
	const beat = await env.readTextFile(path, context);
	if (!beat.ok && !isNotFoundError(beat.error.code) && unwrap(await env.exists(path, context))) {
		throw new Error(beat.error.message);
	}
	return beat.ok ? beat.value : undefined;
}
async function liveLeases(
	{ machine, ownerInstanceId }: MarkerAddress,
	path: string,
	leases: BrowserLease[],
	preserveOwner = true,
): Promise<BrowserLease[]> {
	const { env, context } = machine;
	const live: BrowserLease[] = [];
	for (const lease of leases) {
		if ((preserveOwner && lease.id === ownerInstanceId) || lease.expiresAt > Date.now()) {
			live.push(lease);
			continue;
		}
		const file = heartbeatPath(path, lease.id);
		const beat = await readHeartbeat(machine, file);
		const heartbeatExpiry = Number(beat);
		const freshHeartbeat = Number.isFinite(heartbeatExpiry) && heartbeatExpiry > Date.now();
		if (freshHeartbeat || (await machine.isLeaseAlive?.(lease)) === true) {
			live.push(lease);
		} else if (beat !== undefined) {
			await env.remove(file, { force: true }, context).catch(() => undefined);
		}
	}
	return live;
}
class InvalidMarkerError extends Error {
	readonly record: unknown;

	constructor(message: string, record?: unknown, options?: ErrorOptions) {
		super(message, options);
		this.record = record;
	}
}

async function readEntry(
	address: MarkerAddress,
	entry: MarkerEntry,
): Promise<
	{ readonly kind: "marker"; readonly marker: Marker } | { readonly kind: "tombstone" } | undefined
> {
	const { machine, machineId, directory } = address;
	const { env, context } = machine;
	const path = await join(env, context, directory, entry.name);
	const read = await env.readTextFile(path, context);
	if (!read.ok && isNotFoundError(read.error.code)) {
		return undefined;
	}
	if (!read.ok && !unwrap(await env.exists(path, context))) {
		return undefined;
	}
	const content = unwrap(read);
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch (error) {
		throw new InvalidMarkerError("Browser marker contains invalid JSON.", undefined, {
			cause: error,
		});
	}
	if (entry.tombstone) {
		if (
			!validTombstone(raw) ||
			raw.machineId !== machineId ||
			raw.sessionName !== entry.sessionName
		) {
			throw new InvalidMarkerError("Browser marker tombstone has invalid ownership.");
		}
		return { kind: "tombstone" };
	}
	if (!validMarker(raw) || raw.machineId !== machineId || raw.sessionName !== entry.sessionName) {
		throw new InvalidMarkerError(
			"Browser marker has invalid ownership or belongs to a different machine.",
			raw,
		);
	}
	return { kind: "marker", marker: raw };
}
async function readLatestMarker(
	address: MarkerAddress,
	sessionName: string,
	entries: readonly MarkerEntry[],
): Promise<Marker | undefined> {
	const matching = entries
		.filter((entry) => entry.sessionName === sessionName)
		.sort((a, b) => compareVersion(b, a));
	for (const entry of matching) {
		const loaded = await readEntry(address, entry);
		if (!loaded) {
			continue;
		}
		return loaded.kind === "marker" ? loaded.marker : undefined;
	}
	return undefined;
}
export async function current(
	address: MarkerAddress,
	options?: { readonly preserveOwner: boolean },
): Promise<Marker | undefined> {
	const entries = await listMarkerEntries(address.machine, address.directory, address.machineId);
	const marker = await readLatestMarker(address, address.sessionName, entries);
	if (marker && (marker.rootId !== address.rootId || marker.sessionName !== address.sessionName)) {
		throw new Error("Browser marker belongs to another session.");
	}
	if (marker) {
		marker.leases = await liveLeases(address, address.path, marker.leases, options?.preserveOwner);
	}
	return marker;
}
export interface Peer {
	readonly path: string;
	readonly marker: Marker;
}
export function peerAddress(address: MarkerAddress, peer: Peer): MarkerAddress {
	return {
		...address,
		path: peer.path,
		rootId: peer.marker.rootId,
		sessionName: peer.marker.sessionName,
		...(peer.marker.namespace !== undefined ? { namespace: peer.marker.namespace } : {}),
	};
}
async function readPeer(
	address: MarkerAddress,
	sessionName: string,
	entries: readonly MarkerEntry[],
): Promise<Marker | InvalidMarkerError | undefined> {
	try {
		return await readLatestMarker(address, sessionName, entries);
	} catch (error) {
		address.machine.context.abortSignal?.throwIfAborted();
		if (error instanceof InvalidMarkerError) {
			// Never use an older version when the latest ownership record is invalid.
			return error;
		}
		throw error;
	}
}
export async function pendingCleanupPeers(address: MarkerAddress): Promise<Peer[]> {
	const {
		machine: { env, context },
		directory,
		machineId,
	} = address;
	const entries = await listMarkerEntries(address.machine, directory, machineId);
	const sessions = new Set<string>();
	for (const entry of entries) {
		sessions.add(entry.sessionName);
	}
	const found: Peer[] = [];
	const suffix = "." + hash(machineId) + ".json";
	for (const sessionName of sessions) {
		const marker = await readPeer(address, sessionName, entries);
		if (
			marker !== undefined &&
			!(marker instanceof InvalidMarkerError) &&
			marker.rootId === address.rootId &&
			marker.sessionName === sessionName &&
			marker.pendingCleanup === true
		) {
			const path = await join(env, context, directory, sessionName + suffix);
			found.push({ path, marker });
		}
	}
	return found;
}
interface InvalidPeer {
	readonly sessionName: string;
	readonly path: string;
	readonly record: unknown;
}
async function scanPeerMarkers(
	address: MarkerAddress,
): Promise<{ readonly peers: Peer[]; readonly invalid: InvalidPeer[] }> {
	const {
		machine: { env, context },
		directory,
		sessionName,
		machineId,
	} = address;
	const entries = await listMarkerEntries(address.machine, directory, machineId);
	const sessions = new Set<string>();
	for (const entry of entries) {
		if (entry.sessionName !== sessionName) {
			sessions.add(entry.sessionName);
		}
	}
	const peers: Peer[] = [];
	const invalid: InvalidPeer[] = [];
	const suffix = "." + hash(machineId) + ".json";
	for (const peerSession of sessions) {
		const peer = await readPeer(address, peerSession, entries);
		if (peer === undefined) {
			continue;
		}
		const path = await join(env, context, directory, peerSession + suffix);
		if (peer instanceof InvalidMarkerError) {
			invalid.push({ sessionName: peerSession, path, record: peer.record });
		} else {
			peers.push({ path, marker: peer });
		}
	}
	return { peers, invalid };
}
export async function otherMarkers(address: MarkerAddress): Promise<Peer[]> {
	return (await scanPeerMarkers(address)).peers;
}
function sessionLockName(machineId: string, session: string): string {
	return session + "." + hash(machineId);
}
// Inventory is already held. Never wait for a session lock here: an active
// command may need inventory to finish publishing its marker.
function sessionBusy(address: MarkerAddress, session: string): Promise<boolean> {
	return lockActive(
		address.machine,
		address.directory,
		sessionLockName(address.machineId, session),
	);
}
function mayShareProfile(
	record: Record<string, unknown>,
	profileKey: string | undefined,
	endpoints: ReadonlySet<string | undefined>,
): boolean {
	const { endpoint, profileKey: key, hostSession } = record;
	const peerKey = key ?? hostSession;
	return (
		!optionalString(key) ||
		!optionalString(hostSession) ||
		!optionalString(endpoint) ||
		(peerKey === undefined && endpoint === undefined) ||
		peerKey === profileKey ||
		(profileKey !== undefined && hostSession === profileKey) ||
		(typeof endpoint === "string" && endpoints.has(endpoint))
	);
}
async function mayHaveLiveOwner(
	address: MarkerAddress,
	{ sessionName, path, record }: InvalidPeer,
	profileKey: string | undefined,
	endpoints: ReadonlySet<string | undefined>,
): Promise<boolean> {
	if (
		!isRecord(record) ||
		record["machineId"] !== address.machineId ||
		record["sessionName"] !== sessionName
	) {
		return true;
	}
	if (!mayShareProfile(record, profileKey, endpoints)) {
		return false;
	}
	if (!validLeases(record["leases"])) {
		return true;
	}
	try {
		return (
			(await liveLeases(address, path, record["leases"])).length > 0 ||
			(await sessionBusy(address, sessionName))
		);
	} catch {
		address.machine.context.abortSignal?.throwIfAborted();
		return true;
	}
}
export async function profilePeers(
	address: MarkerAddress,
	profileKey: string | undefined,
	endpoint?: string,
): Promise<{ live: Peer[]; expired: Peer[]; ownershipUnknown: boolean }> {
	const live: Peer[] = [];
	const expired: Peer[] = [];
	const { peers: candidates, invalid } = await scanPeerMarkers(address);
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
	for (const peer of invalid) {
		// Readable profile and lease fields can rule a peer out, but never make
		// an invalid marker safe to modify or close.
		if (await mayHaveLiveOwner(address, peer, profileKey, endpoints)) {
			return { live, expired, ownershipUnknown: true };
		}
	}
	return { live, expired, ownershipUnknown: false };
}
async function pruneObsoleteEntries(
	address: MarkerAddress,
	published: MarkerVersion,
	lockSignal: AbortSignal | undefined,
): Promise<void> {
	const machine = cleanupMachine(address.machine, lockSignal);
	const { env, context } = machine;
	const entries = await listMarkerEntries(machine, address.directory, address.machineId);
	for (const entry of entries) {
		if (entry.sessionName !== address.sessionName || compareVersion(entry, published) >= 0) {
			continue;
		}
		const target = await join(env, context, address.directory, entry.name);
		await env.remove(target, { force: true }, context).catch(() => undefined);
	}
}
async function maxMarkerFence(address: MarkerAddress): Promise<number> {
	let highest = 0;
	for (const entry of await listMarkerEntries(
		address.machine,
		address.directory,
		address.machineId,
	)) {
		if (entry.fence > highest) {
			highest = entry.fence;
		}
	}
	return highest;
}
async function assertLocksOwned(inventory: InventoryLease, session: SessionLease): Promise<void> {
	await inventory.assertOwned();
	await session.assertOwned();
}
async function restorePreWriteState(
	address: MarkerAddress,
	failedVersion: MarkerVersion,
	inventory: InventoryLease,
): Promise<void> {
	await inventory.assertOwned();
	const invMachine = cleanupMachine(address.machine, inventory.signal);
	const inventoryAddress: MarkerAddress = { ...address, machine: invMachine };
	const entries = await listMarkerEntries(invMachine, address.directory, address.machineId);
	const prior = entries
		.filter(
			(entry) =>
				entry.sessionName === address.sessionName && compareVersion(entry, failedVersion) < 0,
		)
		.sort((a, b) => compareVersion(b, a));
	let previousMarker: Marker | undefined;
	for (const entry of prior) {
		const loaded = await readEntry(inventoryAddress, entry);
		if (!loaded) {
			continue;
		}
		if (loaded.kind === "marker") {
			previousMarker = loaded.marker;
		}
		break;
	}
	const version: MarkerVersion = {
		fence: inventory.fence,
		seq: inventory.nextSeq(),
	};
	if (previousMarker) {
		const restorePath = await versionedMarkerPath(inventoryAddress, version, false);
		await atomicWrite(
			address.machine,
			restorePath,
			JSON.stringify(previousMarker),
			restorePath,
			inventory.signal,
			() => inventory.assertOwned(),
		);
	} else {
		const restorePath = await versionedMarkerPath(inventoryAddress, version, true);
		const tombstone: MarkerTombstone = {
			deleted: true,
			machineId: address.machineId,
			rootId: address.rootId,
			sessionName: address.sessionName,
			...version,
		};
		await atomicWrite(
			address.machine,
			restorePath,
			JSON.stringify(tombstone),
			restorePath,
			inventory.signal,
			() => inventory.assertOwned(),
		);
	}
}
async function rollbackUncommittedWrite(
	address: MarkerAddress,
	target: string,
	version: MarkerVersion,
	inventory: InventoryLease,
): Promise<void> {
	const isInventoryAborted = () => inventory.signal.aborted;
	if (isInventoryAborted()) {
		const fresh = cleanupMachine(address.machine);
		await fresh.env.remove(target, { force: true }, fresh.context).catch(() => undefined);
		return;
	}
	const { env, context } = cleanupMachine(address.machine, inventory.signal);
	const removed = await env.remove(target, { force: true }, context);
	if (removed.ok || isNotFoundError(removed.error.code)) {
		return;
	}
	if (isInventoryAborted()) {
		const fresh = cleanupMachine(address.machine);
		await fresh.env.remove(target, { force: true }, fresh.context).catch(() => undefined);
		return;
	}
	await restorePreWriteState(address, version, inventory);
}
export async function saveMarker(
	address: MarkerAddress,
	marker: Marker,
	inventory: InventoryLease,
	session: SessionLease,
): Promise<void> {
	await assertLocksOwned(inventory, session);
	const lockSignal = combineSignals(
		address.machine.context.abortSignal,
		session.signal,
		inventory.signal,
	);
	const version: MarkerVersion = {
		fence: inventory.fence,
		seq: inventory.nextSeq(),
	};
	const target = await versionedMarkerPath(address, version, false);
	await atomicWrite(address.machine, target, JSON.stringify(marker), target, lockSignal, () =>
		assertLocksOwned(inventory, session),
	);
	try {
		await assertLocksOwned(inventory, session);
	} catch (error) {
		await rollbackUncommittedWrite(address, target, version, inventory);
		throw error;
	}
	await pruneObsoleteEntries(address, version, lockSignal);
}
export async function deleteMarker(
	address: MarkerAddress,
	inventory: InventoryLease,
	session: SessionLease,
): Promise<void> {
	await assertLocksOwned(inventory, session);
	const lockSignal = combineSignals(
		address.machine.context.abortSignal,
		session.signal,
		inventory.signal,
	);
	const version: MarkerVersion = {
		fence: inventory.fence,
		seq: inventory.nextSeq(),
	};
	const target = await versionedMarkerPath(address, version, true);
	const tombstone: MarkerTombstone = {
		deleted: true,
		machineId: address.machineId,
		rootId: address.rootId,
		sessionName: address.sessionName,
		...version,
	};
	await atomicWrite(address.machine, target, JSON.stringify(tombstone), target, lockSignal, () =>
		assertLocksOwned(inventory, session),
	);
	try {
		await assertLocksOwned(inventory, session);
	} catch (error) {
		await rollbackUncommittedWrite(address, target, version, inventory);
		throw error;
	}
	await pruneObsoleteEntries(address, version, lockSignal);
}
export async function acquire(
	address: MarkerAddress,
	inventory: InventoryLease,
	session: SessionLease,
): Promise<Marker> {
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
	if (marker.leases.length === 0) {
		marker.ownerInstanceId = ownerInstanceId;
	}
	renew(address, marker);
	await saveMarker(address, marker, inventory, session);
	return marker;
}
const DEFAULT_LEASE_TTL_MS = 1_800_000;
function leaseTtl(machine: Machine): number {
	const ttl = machine.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
	return Number.isFinite(ttl) ? ttl : DEFAULT_LEASE_TTL_MS;
}
function renew(address: MarkerAddress, marker: Marker): void {
	const { machine, ownerInstanceId: id } = address;
	const { ownerPid, ownerCreationTime } = machine;
	const lease: BrowserLease = {
		id,
		expiresAt: Date.now() + leaseTtl(machine),
		...(ownerPid !== undefined ? { ownerPid } : {}),
		...(ownerCreationTime !== undefined ? { ownerCreationTime } : {}),
	};
	marker.leases = marker.leases.filter((item) => item.id !== id);
	marker.leases.push(lease);
}
export function heartbeat(address: MarkerAddress): () => Promise<void> {
	const { machine, path, ownerInstanceId } = address;
	const file = heartbeatPath(path, ownerInstanceId);
	const ttl = leaseTtl(machine);
	let pending: Promise<void> | undefined;
	async function beat(): Promise<void> {
		try {
			await atomicWrite(machine, file, String(Date.now() + ttl));
		} catch {
			// Best-effort heartbeat; next interval retries.
		} finally {
			pending = undefined;
		}
	}
	const timer = setInterval(
		() => {
			pending ??= beat();
		},
		Math.max(1, Math.floor(ttl / 3)),
	);
	timer.unref();
	return async () => {
		clearInterval(timer);
		await pending;
		const { env, context } = cleanupMachine(machine);
		await env.remove(file, { force: true }, context).catch(() => undefined);
	};
}
// The lock is on the target machine, not the worker. It protects lease changes and
// last-owner checks across independent workers sharing a profile directory.
export async function withInventory<T>(
	address: MarkerAddress,
	update: (lease: InventoryLease) => Promise<T>,
): Promise<T> {
	return withLock(
		address.machine,
		address.directory,
		hash(address.machineId),
		(lease) => update({ ...lease, kind: "inventory" }),
		MAX_TIMEOUT_MS,
		() => maxMarkerFence(address),
	);
}
// Always take the session lock before inventory. Keep the inventory available
// to unrelated roots and lease renewals while a command is in flight.
export async function withSessionLock<T>(
	address: MarkerAddress,
	update: (lease: SessionLease) => Promise<T>,
	timeoutMs = MAX_TIMEOUT_MS,
): Promise<T> {
	return withLock(
		address.machine,
		address.directory,
		sessionLockName(address.machineId, address.sessionName),
		(lease) => update({ ...lease, kind: "session" }),
		timeoutMs,
	);
}
