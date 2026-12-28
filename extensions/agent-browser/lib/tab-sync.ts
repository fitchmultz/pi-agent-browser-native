import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLocalMachine } from "./machine-id.js";
import { isRecord } from "../../../src/portable/schemas.js";
import {
	applyTabSyncUpdates,
	type Approval,
	type TabSyncEvent,
} from "../../../src/portable/tab-sync.js";
import { type BrowserEndpoint, parseBrowserEndpoint } from "./browser-cdp.js";

export interface ManagedLease {
	readonly machineId?: string;
	readonly sessionId: string;
	readonly pid: number;
	readonly id: string;
	readonly handoff?: boolean;
	readonly creationTime?: string;
}

export interface SharedClaim {
	readonly machineId?: string;
	readonly instanceId?: string;
	readonly handoff?: boolean;
	readonly pid: number;
	readonly sessionId: string;
	readonly creationTime?: string;
}

export function filterClaimsByOwnerCreationTimes(
	claims: readonly SharedClaim[] | undefined,
	ownerCreationTimes: Readonly<Record<string, string>> | undefined,
	liveCreationTimeFor?: (pid: number) => string | undefined,
): readonly SharedClaim[] | undefined {
	return claims?.filter((entry) => {
		if (!isLocalMachine(entry)) {
			return false;
		}
		const recorded = ownerCreationTimes?.[String(entry.pid)];
		if (recorded === undefined) {
			return true;
		}
		if (entry.creationTime !== undefined) {
			return entry.creationTime === recorded;
		}
		const live = liveCreationTimeFor?.(entry.pid);
		return live === undefined || live === recorded;
	});
}

export function withoutOwnerCreationTimes(
	existing: Readonly<Record<string, string>> | undefined,
	pids: Iterable<number>,
): Readonly<Record<string, string>> | undefined {
	if (existing === undefined) {
		return undefined;
	}
	const dropped = new Set([...pids].map(String));
	const retained = Object.fromEntries(
		Object.entries(existing).filter(([key]) => !dropped.has(key)),
	);
	return Object.keys(retained).length > 0 ? retained : undefined;
}

export function withoutClaimCreationTimeForPid(
	claims: readonly SharedClaim[] | undefined,
	pid: number,
): readonly SharedClaim[] | undefined {
	if (claims === undefined) {
		return undefined;
	}
	const next = claims.map((entry) => {
		if (entry.pid !== pid || entry.creationTime === undefined) {
			return entry;
		}
		const { creationTime: _time, ...rest } = entry;
		return rest;
	});
	return next.some((entry, index) => entry !== claims[index]) ? next : claims;
}

export function withoutLeaseCreationTimeForPid(
	leases: readonly ManagedLease[] | undefined,
	pid: number,
): readonly ManagedLease[] | undefined {
	if (leases === undefined) {
		return undefined;
	}
	const next = leases.map((entry) => {
		if (entry.pid !== pid || entry.creationTime === undefined) {
			return entry;
		}
		const { creationTime: _time, ...rest } = entry;
		return rest;
	});
	return next.some((entry, index) => entry !== leases[index]) ? next : leases;
}

export function backfillClaimCreationTimeForPid(
	claims: readonly SharedClaim[] | undefined,
	pid: number,
	creationTime: string,
): readonly SharedClaim[] | undefined {
	if (claims === undefined) {
		return undefined;
	}
	const next = claims.map((entry) =>
		entry.pid === pid && entry.creationTime === undefined ? { ...entry, creationTime } : entry,
	);
	return next.some((entry, index) => entry !== claims[index]) ? next : claims;
}

export function backfillLeaseCreationTimeForPid(
	leases: readonly ManagedLease[] | undefined,
	pid: number,
	creationTime: string,
): readonly ManagedLease[] | undefined {
	if (leases === undefined) {
		return undefined;
	}
	const next = leases.map((entry) =>
		entry.pid === pid && entry.creationTime === undefined ? { ...entry, creationTime } : entry,
	);
	return next.some((entry, index) => entry !== leases[index]) ? next : leases;
}

function strippedOwnerFields(
	record: SharedSessionRecord,
	pid: number,
): Pick<SessionOwners, "ownerCreationTimes" | "sharedClaims" | "leases"> {
	const { ownerCreationTimes, sharedClaims, leases } = record;
	const nextCreationTimes = withoutOwnerCreationTimes(ownerCreationTimes, [pid]);
	const nextClaims = withoutClaimCreationTimeForPid(sharedClaims, pid);
	const nextLeases = withoutLeaseCreationTimeForPid(leases, pid);
	return {
		...(nextCreationTimes !== undefined ? { ownerCreationTimes: nextCreationTimes } : {}),
		...(nextClaims !== undefined ? { sharedClaims: nextClaims } : {}),
		...(nextLeases !== undefined ? { leases: nextLeases } : {}),
	};
}

function applyOwnerFields(
	record: SharedSessionRecord,
	fields: Pick<SessionOwners, "ownerCreationTimes" | "sharedClaims" | "leases">,
): SharedSessionRecord {
	if (record.port !== undefined) {
		const {
			ownerCreationTimes: _oldTimes,
			sharedClaims: _oldClaims,
			leases: _oldLeases,
			...base
		} = record;
		const cleaned: AttachedSessionRecord = { ...base, ...fields };
		return cleaned;
	}
	const {
		ownerCreationTimes: _oldTimes,
		sharedClaims: _oldClaims,
		leases: _oldLeases,
		...base
	} = record;
	const cleaned: SharedSessionRecord = { ...base, ...fields };
	return cleaned;
}

export function withoutOwnerPidCreationTimes(
	record: SharedSessionRecord,
	pid: number,
): SharedSessionRecord {
	return applyOwnerFields(record, strippedOwnerFields(record, pid));
}

export function withOwnerPidCreationTime(
	record: SharedSessionRecord,
	pid: number,
	creationTime: string,
): SharedSessionRecord {
	const recorded = record.ownerCreationTimes?.[String(pid)];
	if (recorded !== undefined && recorded !== creationTime) {
		return record;
	}
	const sharedClaims = backfillClaimCreationTimeForPid(record.sharedClaims, pid, creationTime);
	const leases = backfillLeaseCreationTimeForPid(record.leases, pid, creationTime);
	return applyOwnerFields(record, {
		ownerCreationTimes: { ...record.ownerCreationTimes, [String(pid)]: creationTime },
		...(sharedClaims !== undefined ? { sharedClaims } : {}),
		...(leases !== undefined ? { leases } : {}),
	});
}

export function withoutOwnerPidCreationTimesWhenUnreadable(
	record: SharedSessionRecord | undefined,
	pid: number,
	creationTime: string | undefined,
): SharedSessionRecord | undefined {
	return creationTime === undefined && record !== undefined
		? withoutOwnerPidCreationTimes(record, pid)
		: record;
}

function appendCreationStamps(
	stamps: string[],
	entries: readonly { readonly pid: number; readonly creationTime?: string }[] | undefined,
	pid: number,
): void {
	for (const entry of entries ?? []) {
		if (entry.pid === pid && entry.creationTime !== undefined) {
			stamps.push(entry.creationTime);
		}
	}
}

export function ownerCreationStamps(
	record: SharedSessionRecord | undefined,
	pid: number,
): readonly string[] {
	const stamps: string[] = [];
	appendCreationStamps(stamps, record?.sharedClaims, pid);
	appendCreationStamps(stamps, record?.leases, pid);
	const mapped = record?.ownerCreationTimes?.[String(pid)];
	if (mapped !== undefined) {
		stamps.push(mapped);
	}
	return stamps;
}

export function hasUnstampedCreationTime(
	sharedClaims: readonly SharedClaim[] | undefined,
	leases: readonly ManagedLease[] | undefined,
	pid: number,
): boolean {
	return (
		sharedClaims?.some((entry) => entry.pid === pid && entry.creationTime === undefined) === true ||
		leases?.some((entry) => entry.pid === pid && entry.creationTime === undefined) === true
	);
}

function seedCreationTimes(
	times: Map<string, string>,
	ownerSet: ReadonlySet<number>,
	existing: Readonly<Record<string, string>> | undefined,
): void {
	for (const [key, value] of Object.entries(existing ?? {})) {
		if (/^\d+$/u.test(key) && ownerSet.has(Number(key)) && value.length > 0) {
			times.set(key, value);
		}
	}
}

function setCreationTime(
	times: Map<string, string>,
	ownerSet: ReadonlySet<number>,
	pid: number,
	creationTime: string | undefined,
): void {
	if (creationTime !== undefined && ownerSet.has(pid)) {
		times.set(String(pid), creationTime);
	}
}

export function collectCreationTimes(
	owners: readonly number[],
	leases: readonly ManagedLease[],
	sharedClaims: readonly SharedClaim[] | undefined,
	existing: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
	const ownerSet = new Set(owners);
	const times = new Map<string, string>();
	seedCreationTimes(times, ownerSet, existing);
	const unstamped = new Set<number>();
	for (const entry of [...(sharedClaims ?? []), ...leases]) {
		if (entry.creationTime === undefined) {
			unstamped.add(entry.pid);
		}
	}
	for (const claim of sharedClaims ?? []) {
		if (!unstamped.has(claim.pid)) {
			setCreationTime(times, ownerSet, claim.pid, claim.creationTime);
		}
	}
	for (const lease of leases) {
		if (!unstamped.has(lease.pid)) {
			setCreationTime(times, ownerSet, lease.pid, lease.creationTime);
		}
	}
	return times.size > 0 ? Object.fromEntries(times) : undefined;
}

export function ownerHasUnstampedEntry(
	record: SharedSessionRecord | undefined,
	pid: number,
): boolean {
	return hasUnstampedCreationTime(record?.sharedClaims, record?.leases, pid);
}

export function omitOwnerCreationTimesRecord(
	record: SharedSessionRecord,
): Omit<SharedSessionRecord, "ownerCreationTimes"> {
	const { ownerCreationTimes: _previousTimes, ...rest } = record;
	return rest;
}

export function refreshOwnersMarkerIfNeeded(
	path: string,
	prev: SharedSessionRecord | undefined,
	next: SharedSessionRecord,
): void {
	if (!existsSync(path) || JSON.stringify(next) !== JSON.stringify(prev)) {
		writeSessionMarker(path, next);
	}
}

export function clearAttachingProfileDir(path: string, profileDir: string): void {
	try {
		const current = readSessionMarker(path);
		if (current === undefined || current.attachingProfileDir !== profileDir) {
			return;
		}
		const { attachingProfileDir: _reserved, ...rest } = current;
		writeSessionMarker(path, rest);
	} catch {
		// Best-effort cleanup; never turn a completed command into a failure.
	}
}

interface SessionOwners {
	readonly machineId?: string;
	readonly sessionName?: string;
	readonly socketDir?: string;
	readonly namespace?: string;
	readonly managedRoot?: string;
	readonly fresh?: "active" | "pendingCleanup";
	readonly leases?: readonly ManagedLease[];
	readonly sharedOwners?: readonly number[];
	readonly sharedClaims?: readonly SharedClaim[];
	readonly ownerCreationTimes?: Readonly<Record<string, string>>;
	readonly pid?: number;
	readonly owners: number[];
	readonly attachingProfileDir?: string;
	readonly sharedProfile?: string;
	readonly pendingApproval?: PendingApproval;
}

export interface ApprovalAttachment extends BrowserEndpoint {
	readonly existingTarget?: string;
	readonly profileDir?: string;
	readonly hostSession?: string;
}

export interface PendingApproval extends Approval {
	readonly daemonPid?: number;
	readonly daemonCreationTime?: string;
	readonly commandSummary?: string;
	readonly attachment?: ApprovalAttachment;
}

export interface AttachedSessionRecord extends SessionOwners {
	readonly port: number;
	readonly browserId?: string;
	readonly profileDir?: string;
	readonly hostSession?: string;
	readonly targetId?: string;
	readonly ownedTargetIds?: string[];
}

export type SharedSessionRecord =
	| AttachedSessionRecord
	| (SessionOwners & { readonly daemonOnly: true; readonly port?: never });

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function getErrorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function isValidPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65_535;
}

function parseStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.filter((id): id is string => typeof id === "string" && id.length > 0);
}

function parseNumberArray(value: unknown): number[] {
	return Array.isArray(value) ? value.filter((pid): pid is number => typeof pid === "number") : [];
}

export function markerPath(directory: string, sessionName: string): string {
	return join(directory, ".pi-tabs", `${sessionName}.json`);
}

function parseApprovalAttachment(raw: unknown): ApprovalAttachment | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	const endpoint = parseBrowserEndpoint(raw.port, raw.browserId);
	if (endpoint === undefined) {
		return undefined;
	}
	const existingTarget = nonEmptyString(raw.existingTarget);
	const profileDir = nonEmptyString(raw.profileDir);
	const hostSession = nonEmptyString(raw.hostSession);
	return {
		...endpoint,
		...(existingTarget !== undefined ? { existingTarget } : {}),
		...(profileDir !== undefined ? { profileDir } : {}),
		...(hostSession !== undefined ? { hostSession } : {}),
	};
}

function parsePendingApproval(raw: unknown): PendingApproval | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	const id = nonEmptyString(raw.id);
	const action = nonEmptyString(raw.action);
	const attachment = parseApprovalAttachment(raw.attachment);
	const daemonCreationTime = nonEmptyString(raw.daemonCreationTime);
	const commandSummary = nonEmptyString(raw.commandSummary);
	return id !== undefined && action !== undefined
		? {
				id,
				action,
				...(raw.tabAction === "new" || raw.tabAction === "switch" || raw.tabAction === "close"
					? { tabAction: raw.tabAction }
					: {}),
				...(typeof raw.daemonPid === "number" ? { daemonPid: raw.daemonPid } : {}),
				...(daemonCreationTime !== undefined ? { daemonCreationTime } : {}),
				...(commandSummary !== undefined ? { commandSummary } : {}),
				...(attachment !== undefined ? { attachment } : {}),
			}
		: undefined;
}

function parseManagedLease(value: unknown): ManagedLease | undefined {
	if (
		!isRecord(value) ||
		typeof value.pid !== "number" ||
		typeof value.id !== "string" ||
		typeof value.sessionId !== "string" ||
		!(value.handoff === undefined || typeof value.handoff === "boolean")
	) {
		return undefined;
	}
	const creationTime = nonEmptyString(value.creationTime);
	return {
		pid: value.pid,
		...(typeof value.machineId === "string" ? { machineId: value.machineId } : {}),
		id: value.id,
		sessionId: value.sessionId,
		...(value.handoff !== undefined ? { handoff: value.handoff } : {}),
		...(creationTime !== undefined ? { creationTime } : {}),
	};
}

function parseSharedClaim(value: unknown): SharedClaim | undefined {
	if (!isRecord(value) || typeof value.pid !== "number" || typeof value.sessionId !== "string") {
		return undefined;
	}
	const creationTime = nonEmptyString(value.creationTime);
	return {
		pid: value.pid,
		...(typeof value.machineId === "string" ? { machineId: value.machineId } : {}),
		sessionId: value.sessionId,
		...(typeof value.instanceId === "string" ? { instanceId: value.instanceId } : {}),
		...(typeof value.handoff === "boolean" ? { handoff: value.handoff } : {}),
		...(creationTime !== undefined ? { creationTime } : {}),
	};
}

function parseOwnerCreationTimes(value: unknown): Readonly<Record<string, string>> | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const entries: [string, string][] = [];
	for (const [key, raw] of Object.entries(value)) {
		const creationTime = nonEmptyString(raw);
		if (/^\d+$/u.test(key) && creationTime !== undefined) {
			entries.push([key, creationTime]);
		}
	}
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parseOwnership(record: Record<string, unknown>): SessionOwners {
	const leases = Array.isArray(record.leases)
		? record.leases.flatMap((lease) => {
				const parsed = parseManagedLease(lease);
				return parsed !== undefined ? [parsed] : [];
			})
		: undefined;
	const sharedClaims = Array.isArray(record.sharedClaims)
		? record.sharedClaims.flatMap((claim) => {
				const parsed = parseSharedClaim(claim);
				return parsed !== undefined ? [parsed] : [];
			})
		: undefined;
	const ownerCreationTimes = parseOwnerCreationTimes(record.ownerCreationTimes);
	return {
		owners: parseNumberArray(record.owners),
		...(record.fresh === "active" || record.fresh === "pendingCleanup"
			? { fresh: record.fresh }
			: {}),
		...(typeof record.managedRoot === "string" ? { managedRoot: record.managedRoot } : {}),
		...(leases !== undefined ? { leases } : {}),
		...(sharedClaims !== undefined ? { sharedClaims } : {}),
		...(ownerCreationTimes !== undefined ? { ownerCreationTimes } : {}),
		...(Array.isArray(record.sharedOwners)
			? { sharedOwners: parseNumberArray(record.sharedOwners) }
			: {}),
	};
}

function parseSessionOwners(record: Record<string, unknown>): SessionOwners {
	const attachingProfileDir = nonEmptyString(record.attachingProfileDir);
	const sharedProfile = nonEmptyString(record.sharedProfile);
	const pendingApproval = parsePendingApproval(record.pendingApproval);
	return {
		...parseOwnership(record),
		...(typeof record.machineId === "string" ? { machineId: record.machineId } : {}),
		...(typeof record.sessionName === "string" ? { sessionName: record.sessionName } : {}),
		...(typeof record.socketDir === "string" ? { socketDir: record.socketDir } : {}),
		...(typeof record.namespace === "string" ? { namespace: record.namespace } : {}),
		...(typeof record.pid === "number" ? { pid: record.pid } : {}),
		...(attachingProfileDir !== undefined ? { attachingProfileDir } : {}),
		...(sharedProfile !== undefined ? { sharedProfile } : {}),
		...(pendingApproval !== undefined ? { pendingApproval } : {}),
	};
}

function parseSessionRecord(record: unknown): SharedSessionRecord | undefined {
	if (!isRecord(record)) {
		return undefined;
	}
	const owners = parseSessionOwners(record);
	if (record.daemonOnly === true && record.port === undefined) {
		return { daemonOnly: true, ...owners };
	}
	if (!isValidPort(record.port)) {
		return undefined;
	}
	const profileDir = nonEmptyString(record.profileDir);
	const hostSession = nonEmptyString(record.hostSession);
	const ownedTargetIds = parseStringArray(record.ownedTargetIds);
	return {
		port: record.port,
		...(typeof record.browserId === "string" ? { browserId: record.browserId } : {}),
		...(profileDir !== undefined ? { profileDir } : {}),
		...(hostSession !== undefined ? { hostSession } : {}),
		...owners,
		...(typeof record.targetId === "string" ? { targetId: record.targetId } : {}),
		...(ownedTargetIds !== undefined ? { ownedTargetIds } : {}),
	};
}

export function readSessionMarker(path: string): SharedSessionRecord | undefined {
	try {
		return parseSessionRecord(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if (error instanceof SyntaxError || getErrorCode(error) === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/** Local daemon handles from a copied profile cannot be used on this machine. */
export function readLocalSessionMarker(path: string): SharedSessionRecord | undefined {
	const record = readSessionMarker(path);
	return isLocalMachine(record) ? record : undefined;
}

export function writeSessionMarker(path: string, record: SharedSessionRecord): void {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
	renameSync(temp, path);
}

export function getOwnedTargets(record: AttachedSessionRecord): string[] {
	return record.ownedTargetIds ?? [];
}

export function applyTabUpdates(
	path: string,
	record: AttachedSessionRecord,
	updates: readonly TabSyncEvent[],
): readonly string[] {
	const { targetId: _old, ...base } = record;
	const gone: string[] = [];
	writeSessionMarker(path, {
		...base,
		...applyTabSyncUpdates(record, updates, (id) => gone.push(id)),
	});
	return gone;
}
