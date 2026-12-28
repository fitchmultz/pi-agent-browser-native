import type { RunProcessResult } from "./process.js";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLocalMachine } from "./machine-id.js";
import { parseArgv, type ParsedArgv } from "./argv.js";
import { type BrowserEndpoint, parseBrowserEndpoint } from "./browser-cdp.js";

export type TabSyncAction = "new" | "switch" | "close";

export type TabSyncUpdate =
	| { readonly action: TabSyncAction; readonly targetId: string }
	| { readonly action: "gone" };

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
	readonly pendingApproval?: PendingApproval;
}

export interface Approval {
	readonly tabAction?: TabSyncAction;
	readonly id: string;
	readonly action: string;
}

export interface ApprovalAttachment extends BrowserEndpoint {
	readonly existingTarget?: string;
	readonly profileDir?: string;
	readonly hostSession?: string;
}

export interface PendingApproval extends Approval {
	readonly daemonPid?: number;
	readonly daemonCreationTime?: string;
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
	return id !== undefined && action !== undefined
		? {
				id,
				action,
				...(raw.tabAction === "new" || raw.tabAction === "switch" || raw.tabAction === "close"
					? { tabAction: raw.tabAction }
					: {}),
				...(typeof raw.daemonPid === "number" ? { daemonPid: raw.daemonPid } : {}),
				...(daemonCreationTime !== undefined ? { daemonCreationTime } : {}),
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
	const pendingApproval = parsePendingApproval(record.pendingApproval);
	return {
		...parseOwnership(record),
		...(typeof record.machineId === "string" ? { machineId: record.machineId } : {}),
		...(typeof record.sessionName === "string" ? { sessionName: record.sessionName } : {}),
		...(typeof record.socketDir === "string" ? { socketDir: record.socketDir } : {}),
		...(typeof record.namespace === "string" ? { namespace: record.namespace } : {}),
		...(typeof record.pid === "number" ? { pid: record.pid } : {}),
		...(attachingProfileDir !== undefined ? { attachingProfileDir } : {}),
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

export function readResponseData(response: unknown): Record<string, unknown> | undefined {
	return isRecord(response) && response.success === true && isRecord(response.data)
		? response.data
		: undefined;
}

export function readApproval(data: unknown): Approval | undefined {
	if (!isRecord(data) || data.confirmation_required !== true) {
		return undefined;
	}
	const id = nonEmptyString(data.confirmation_id);
	const action = nonEmptyString(data.action);
	if (id === undefined || action === undefined) {
		throw new Error("Browser returned a confirmation without an ID or action.");
	}
	return { id, action };
}

export function parseJsonSafe(stdout: string): unknown {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
		return undefined;
	}
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

export interface JsonProcessOutput {
	readonly stdout: string;
	readonly stdoutSpilled?: boolean;
}

const processJson = new WeakMap<JsonProcessOutput, { readonly value: unknown }>();

/** Shared consumers inspect the same immutable response; skip only when stdout itself overflowed. */
export function parseProcessJson(proc: JsonProcessOutput): unknown {
	if (proc.stdoutSpilled === true) {
		return undefined;
	}
	const cached = processJson.get(proc);
	if (cached !== undefined) {
		return cached.value;
	}
	const value = parseJsonSafe(proc.stdout);
	processJson.set(proc, { value });
	return value;
}

/** Classify a parsed `tab` command into a marker sync action, or undefined for read-only/non-tab calls. */
export function classifyTabAction(
	command: string | undefined,
	subcommand: string | undefined,
): TabSyncAction | undefined {
	if (command !== "tab" || subcommand === undefined || subcommand.length === 0) {
		return undefined;
	}
	if (subcommand === "new") {
		return "new";
	}
	if (subcommand === "close") {
		return "close";
	}
	if (subcommand === "list" || subcommand === "keep") {
		return undefined;
	}
	return "switch";
}

export function batchTabAction(command: unknown): TabSyncAction | undefined {
	if (!Array.isArray(command)) {
		return undefined;
	}
	const tokens = command.filter((item): item is string => typeof item === "string");
	if (tokens.length === 0) {
		return undefined;
	}
	const parsed = parseArgv(tokens);
	return classifyTabAction(parsed.command, parsed.subcommand);
}

function isStepList(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

export function batchSteps(value: unknown): readonly unknown[] | undefined {
	if (isStepList(value)) {
		return value;
	}
	return isRecord(value) && isRecord(value.data) && isStepList(value.data.results)
		? value.data.results
		: undefined;
}

function extractBatchStepTabUpdate(step: unknown): TabSyncUpdate | undefined {
	if (tabGoneFailure(step)) {
		return { action: "gone" };
	}
	if (!isRecord(step) || step.success !== true || nonEmptyString(step.error) !== undefined) {
		return undefined;
	}
	const result = step.result ?? step.data;
	if (!Array.isArray(step.command) || !isRecord(result)) {
		return undefined;
	}
	const action = batchTabAction(step.command);
	const targetId = nonEmptyString(result.targetId);
	return action !== undefined && targetId !== undefined ? { action, targetId } : undefined;
}

function extractSingleTabUpdate(parsed: ParsedArgv, envelope: unknown): TabSyncUpdate[] {
	const action = classifyTabAction(parsed.command, parsed.subcommand);
	if (action === undefined || !isRecord(envelope) || envelope.success !== true) {
		return [];
	}
	const targetId = isRecord(envelope.data) ? nonEmptyString(envelope.data.targetId) : undefined;
	return targetId !== undefined ? [{ action, targetId }] : [];
}

/** Extract tab lifecycle updates from a `tab` or `batch` JSON envelope (or pre-extracted spill updates). */
export function extractTabSyncUpdates(
	parsed: ParsedArgv,
	stdout: string,
	spillUpdates?: readonly TabSyncUpdate[],
): TabSyncUpdate[] {
	if (spillUpdates !== undefined) {
		return [...spillUpdates];
	}
	if (parsed.command !== "tab" && parsed.command !== "batch") {
		return [];
	}
	return extractParsedTabSyncUpdates(parsed, parseJsonSafe(stdout));
}

export function extractParsedTabSyncUpdates(parsed: ParsedArgv, json: unknown): TabSyncUpdate[] {
	if (parsed.command === "tab") {
		return extractSingleTabUpdate(parsed, json);
	}
	if (parsed.command !== "batch") {
		return [];
	}
	return (batchSteps(json) ?? [])
		.map((step) => extractBatchStepTabUpdate(step))
		.filter((update): update is TabSyncUpdate => update !== undefined);
}

function isUnexpectedLocalBrowserData(data: unknown): boolean {
	if (!isRecord(data) || !isRecord(data.lifecycle)) {
		return false;
	}
	const lifecycle = data.lifecycle;
	if (lifecycle.relaunchedBrowser === true) {
		return false;
	}
	return lifecycle.launched === true || lifecycle.reused === false;
}

export function hasTabGoneText(text: string): boolean {
	return /\btab_gone\b/iu.test(text);
}

function tabGoneFailure(result: unknown): boolean {
	return (
		isRecord(result) &&
		(result.code === "tab_gone" ||
			(typeof result.error === "string" && hasTabGoneText(result.error)))
	);
}

export function reportsTabGone(proc: RunProcessResult, command?: string): boolean {
	if (proc.spill?.tabGone === true || proc.spill?.errorCode === "tab_gone") {
		return true;
	}
	const parsed = parseProcessJson(proc);
	if (
		(command === undefined || command === "batch") &&
		batchSteps(parsed)?.some(tabGoneFailure) === true
	) {
		return true;
	}
	if (tabGoneFailure(parsed)) {
		return true;
	}
	return (
		proc.exitCode !== 0 &&
		(hasTabGoneText(proc.stderr) ||
			(parsed === undefined && proc.spill === undefined && hasTabGoneText(proc.stdout)))
	);
}

export function isPartialBatch(proc: RunProcessResult): boolean {
	const parsed = parseProcessJson(proc);
	return proc.spill?.partialBatch === true || (batchSteps(parsed)?.length ?? 0) > 1;
}

/** Detect stale CDP disconnection errors after a shared browser host restarts. */
export function isStaleCdpError(output: string): boolean {
	return /\btab_gone\b|ECONNREFUSED|WebSocket.*closed|target closed|browser has been closed|Failed to connect to CDP|cannot connect to/iu.test(
		output,
	);
}

/**
 * Defense-in-depth check: on a shared-CDP route, if upstream's `data.lifecycle` reports
 * `launched === true` or `reused === false`, the pinned daemon exited and upstream
 * silently launched a fresh unattached local daemon/browser instead of reusing the shared host.
 */
export function didUnexpectedlyLaunchLocalBrowser(stdout: string): boolean {
	return reportsUnexpectedLaunch(parseJsonSafe(stdout));
}

export function reportsUnexpectedLaunch(parsed: unknown): boolean {
	if (Array.isArray(parsed)) {
		return parsed.some((step) => isRecord(step) && isUnexpectedLocalBrowserData(step.result));
	}
	return isRecord(parsed) && isUnexpectedLocalBrowserData(parsed.data);
}

export function applyTabUpdates(
	path: string,
	record: AttachedSessionRecord,
	updates: readonly TabSyncUpdate[],
): readonly string[] {
	const { targetId: _old, ...base } = record;
	const gone: string[] = [];
	writeSessionMarker(path, {
		...base,
		...applyTabSyncUpdates(record, updates, (id) => gone.push(id)),
	});
	return gone;
}

/** Apply ordered tab updates to the active `targetId` and session-owned `ownedTargetIds`. */
export function applyTabSyncUpdates(
	current: { readonly targetId?: string; readonly ownedTargetIds?: readonly string[] },
	updates: readonly TabSyncUpdate[],
	onGone?: (id: string) => void,
): { readonly targetId?: string; readonly ownedTargetIds: string[] } {
	let targetId = current.targetId;
	const owned = new Set<string>(current.ownedTargetIds ?? []);
	for (const update of updates) {
		if (update.action === "new") {
			targetId = update.targetId;
			owned.add(update.targetId);
		} else if (update.action === "switch") {
			targetId = update.targetId;
		} else if (update.action === "gone") {
			if (targetId !== undefined) {
				onGone?.(targetId);
				owned.delete(targetId);
				targetId = undefined;
			}
		} else {
			owned.delete(update.targetId);
			if (targetId === update.targetId) {
				targetId = undefined;
			}
		}
	}
	return {
		...(targetId !== undefined && targetId.length > 0 ? { targetId } : {}),
		ownedTargetIds: [...owned],
	};
}
