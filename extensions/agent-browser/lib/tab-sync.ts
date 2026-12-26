import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgv, type ParsedArgv } from "./argv.js";
import { type BrowserEndpoint, parseBrowserEndpoint } from "./browser-cdp.js";

export type TabSyncAction = "new" | "switch" | "close";

export interface TabSyncUpdate {
	readonly action: TabSyncAction;
	readonly targetId: string;
}

export interface ManagedLease {
	readonly sessionId: string;
	readonly pid: number;
	readonly id: string;
	readonly handoff?: boolean;
}

export interface SharedClaim {
	readonly pid: number;
	readonly sessionId: string;
}

interface SessionOwners {
	readonly sessionName?: string;
	readonly socketDir?: string;
	readonly namespace?: string;
	readonly managedRoot?: string;
	readonly fresh?: "active" | "pendingCleanup";
	readonly leases?: readonly ManagedLease[];
	readonly sharedOwners?: readonly number[];
	readonly sharedClaims?: readonly SharedClaim[];
	readonly pid?: number;
	readonly owners: number[];
	readonly attachingProfileDir?: string;
	readonly pendingApproval?: PendingApproval;
}

export interface Approval {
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
	return id !== undefined && action !== undefined
		? {
				id,
				action,
				...(typeof raw.daemonPid === "number" ? { daemonPid: raw.daemonPid } : {}),
				...(attachment !== undefined ? { attachment } : {}),
			}
		: undefined;
}

function isManagedLease(value: unknown): value is ManagedLease {
	return (
		isRecord(value) &&
		typeof value.pid === "number" &&
		typeof value.id === "string" &&
		typeof value.sessionId === "string" &&
		(value.handoff === undefined || typeof value.handoff === "boolean")
	);
}

function isSharedClaim(value: unknown): value is SharedClaim {
	return isRecord(value) && typeof value.pid === "number" && typeof value.sessionId === "string";
}

function parseOwnership(record: Record<string, unknown>): SessionOwners {
	return {
		owners: parseNumberArray(record.owners),
		...(record.fresh === "active" || record.fresh === "pendingCleanup"
			? { fresh: record.fresh }
			: {}),
		...(typeof record.managedRoot === "string" ? { managedRoot: record.managedRoot } : {}),
		...(Array.isArray(record.leases) ? { leases: record.leases.filter(isManagedLease) } : {}),
		...(Array.isArray(record.sharedClaims)
			? { sharedClaims: record.sharedClaims.filter(isSharedClaim) }
			: {}),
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

function extractBatchStepTabUpdate(step: unknown): TabSyncUpdate | undefined {
	if (!isRecord(step) || step.success !== true || nonEmptyString(step.error) !== undefined) {
		return undefined;
	}
	if (!Array.isArray(step.command) || !isRecord(step.result)) {
		return undefined;
	}
	const tokens = step.command.filter((item): item is string => typeof item === "string");
	if (tokens.length === 0) {
		return undefined;
	}
	const parsedStep = parseArgv(tokens);
	const action = classifyTabAction(parsedStep.command, parsedStep.subcommand);
	const targetId = nonEmptyString(step.result.targetId);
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
	if (parsed.command !== "batch" || !Array.isArray(json)) {
		return [];
	}
	return json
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

/** Detect stale CDP disconnection errors after a shared browser host restarts. */
export function isStaleCdpError(output: string): boolean {
	return /ECONNREFUSED|WebSocket.*closed|target closed|browser has been closed|Failed to connect to CDP|cannot connect to/iu.test(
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

/** Apply ordered tab updates to the active `targetId` and session-owned `ownedTargetIds`. */
export function applyTabSyncUpdates(
	current: { readonly targetId?: string; readonly ownedTargetIds?: readonly string[] },
	updates: readonly TabSyncUpdate[],
): { readonly targetId?: string; readonly ownedTargetIds: string[] } {
	let targetId = current.targetId;
	const owned = new Set<string>(current.ownedTargetIds ?? []);
	for (const update of updates) {
		if (update.action === "new") {
			targetId = update.targetId;
			owned.add(update.targetId);
		} else if (update.action === "switch") {
			targetId = update.targetId;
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
