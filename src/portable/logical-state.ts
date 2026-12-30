import { VALID_BROWSER_MODES } from "./config-keys.js";
import { isRecord } from "./schemas.js";

export const LOGICAL_STATE_VERSION = 1;
export const LOGICAL_STATE_CUSTOM_TYPE = "pi-agent-browser:state";
export const LOGICAL_STATE_DOC_KIND = "pi.agent-browser.state";

export type LogicalBrowserMode = "shared" | "profile" | "ephemeral" | "auto-connect";
export type LogicalTabAction = "new" | "switch" | "close";

/**
 * Serializable logical summary of a session's tab marker (no live CDP target IDs,
 * ports, browser IDs, local paths, or PIDs).
 */
export interface LogicalTabMarkerState {
	readonly sessionName: string;
	readonly hasAttachedTab: boolean;
	readonly tabCount: number;
	readonly tabAction?: LogicalTabAction;
}

/**
 * Serializable logical approval state (no daemon PIDs, CDP endpoints, or local paths).
 * On restore or roam, callers MUST revalidate against the live target daemon/machine
 * before allowing confirmation; cross-machine or dead-daemon approvals reconcile as expired.
 */
export interface LogicalApprovalState {
	readonly id: string;
	readonly action: string;
	readonly tabAction?: LogicalTabAction;
	readonly machineId?: string;
	readonly sessionName?: string;
}

/**
 * Serializable snapshot of trust and search surface gating.
 * Always re-evaluated against live host trust on restore/roam; never grants trust by itself.
 */
export interface LogicalSurfaceGatingState {
	readonly projectTrusted: boolean;
	readonly searchVisible: boolean;
}

/**
 * Strictly serializable, host-independent logical state for browser sessions.
 *
 * Includes session/root identity, profile selection, logical tab marker summary,
 * logical approval state, and surface gating snapshot.
 *
 * Host-local live handles (PIDs, CDP ports/URLs, local filesystem paths, file locks,
 * live tab target IDs, OS keychain bindings, raw daemon-bound pendingApproval records,
 * and credentials) are strictly excluded and rejected by validation.
 */
export interface AgentBrowserLogicalState {
	readonly version: typeof LOGICAL_STATE_VERSION;
	readonly sessionNamespace: string;
	readonly rootId: string;
	readonly mode: LogicalBrowserMode;
	readonly profile?: string;
	readonly profileOverride?: string;
	readonly profileOverrideNamespace?: string;
	readonly profileOverrideInventory?: string;
	readonly routeGeneration: number;
	readonly activeFreshSession?: string;
	readonly expiredApprovalId?: string;
	readonly tabMarker?: LogicalTabMarkerState;
	readonly approval?: LogicalApprovalState;
	readonly surfaceGating?: LogicalSurfaceGatingState;
	readonly pendingCleanup?: boolean;
	readonly lastMachineId?: string;
}

export interface LogicalStateUpdate {
	readonly sessionNamespace?: string;
	readonly rootId?: string;
	readonly mode?: LogicalBrowserMode;
	readonly profile?: string | null;
	readonly profileOverride?: string | null;
	readonly profileOverrideNamespace?: string | null;
	readonly profileOverrideInventory?: string | null;
	readonly incrementGeneration?: boolean;
	readonly activeFreshSession?: string | null;
	readonly expiredApprovalId?: string | null;
	readonly tabMarker?: LogicalTabMarkerState | null;
	readonly approval?: LogicalApprovalState | null;
	readonly surfaceGating?: LogicalSurfaceGatingState | null;
	readonly pendingCleanup?: boolean | null;
	readonly lastMachineId?: string | null;
}

const VALID_TAB_ACTIONS = new Set<string>(["new", "switch", "close"]);

const FORBIDDEN_EPHEMERAL_KEYS = new Set<string>([
	"pid",
	"daemonPid",
	"ownerPid",
	"port",
	"browserId",
	"cdpUrl",
	"profileDir",
	"socketDir",
	"outputPath",
	"screenshotPaths",
	"pendingApproval",
	"owners",
	"sharedOwners",
	"sharedClaims",
	"leases",
	"targetId",
	"ownedTargetIds",
	"credentials",
	"endpoint",
	"configPath",
	"rootTargetId",
	"daemonStamp",
	"ownerInstanceId",
	"profileKey",
	"hostSession",
]);

function readOptionalNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function isLogicalBrowserMode(value: unknown): value is LogicalBrowserMode {
	return typeof value === "string" && VALID_BROWSER_MODES.some((mode) => mode === value);
}

function isLogicalTabAction(value: unknown): value is LogicalTabAction {
	return typeof value === "string" && VALID_TAB_ACTIONS.has(value);
}

function hasForbiddenKey(raw: object): boolean {
	for (const key of Object.keys(raw)) {
		if (FORBIDDEN_EPHEMERAL_KEYS.has(key)) {
			return true;
		}
	}
	return false;
}

function asPlainObject(raw: unknown): Record<string, unknown> | undefined {
	if (!isRecord(raw) || hasForbiddenKey(raw)) {
		return undefined;
	}
	return raw;
}

function parseOptionalStringField(
	value: unknown,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
	if (value === undefined) {
		return { ok: true };
	}
	const parsed = readOptionalNonEmptyString(value);
	if (parsed === undefined) {
		return { ok: false };
	}
	return { ok: true, value: parsed };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseTabMarker(raw: unknown): LogicalTabMarkerState | undefined {
	const record = asPlainObject(raw);
	if (record === undefined) {
		return undefined;
	}
	const sessionName = readOptionalNonEmptyString(record.sessionName);
	if (
		sessionName === undefined ||
		typeof record.hasAttachedTab !== "boolean" ||
		!isNonNegativeSafeInteger(record.tabCount)
	) {
		return undefined;
	}
	if (record.tabAction !== undefined && !isLogicalTabAction(record.tabAction)) {
		return undefined;
	}
	return {
		sessionName,
		hasAttachedTab: record.hasAttachedTab,
		tabCount: record.tabCount,
		...(record.tabAction !== undefined ? { tabAction: record.tabAction } : {}),
	};
}

function parseApproval(raw: unknown): LogicalApprovalState | undefined {
	const record = asPlainObject(raw);
	if (record === undefined) {
		return undefined;
	}
	const id = readOptionalNonEmptyString(record.id);
	const action = readOptionalNonEmptyString(record.action);
	const machine = parseOptionalStringField(record.machineId);
	const session = parseOptionalStringField(record.sessionName);
	if (id === undefined || action === undefined || !machine.ok || !session.ok) {
		return undefined;
	}
	if (record.tabAction !== undefined && !isLogicalTabAction(record.tabAction)) {
		return undefined;
	}
	return {
		id,
		action,
		...(record.tabAction !== undefined ? { tabAction: record.tabAction } : {}),
		...(machine.value !== undefined ? { machineId: machine.value } : {}),
		...(session.value !== undefined ? { sessionName: session.value } : {}),
	};
}

function parseSurfaceGating(raw: unknown): LogicalSurfaceGatingState | undefined {
	const record = asPlainObject(raw);
	if (record === undefined) {
		return undefined;
	}
	if (typeof record.projectTrusted !== "boolean" || typeof record.searchVisible !== "boolean") {
		return undefined;
	}
	return {
		projectTrusted: record.projectTrusted,
		searchVisible: record.searchVisible,
	};
}

export function createInitialLogicalState(options: {
	readonly sessionNamespace: string;
	readonly rootId: string;
	readonly mode?: LogicalBrowserMode;
	readonly profile?: string;
	readonly surfaceGating?: LogicalSurfaceGatingState;
	readonly lastMachineId?: string;
}): AgentBrowserLogicalState {
	const profile = readOptionalNonEmptyString(options.profile);
	const lastMachineId = readOptionalNonEmptyString(options.lastMachineId);
	return {
		version: LOGICAL_STATE_VERSION,
		sessionNamespace: options.sessionNamespace.trim(),
		rootId: options.rootId.trim(),
		mode: options.mode ?? "shared",
		...(profile !== undefined ? { profile } : {}),
		routeGeneration: 0,
		...(options.surfaceGating !== undefined ? { surfaceGating: options.surfaceGating } : {}),
		...(lastMachineId !== undefined ? { lastMachineId } : {}),
	};
}

interface ParsedNestedLogicalFields {
	readonly tabMarker?: LogicalTabMarkerState;
	readonly approval?: LogicalApprovalState;
	readonly surfaceGating?: LogicalSurfaceGatingState;
}

function parseOptionalNested(
	record: Record<string, unknown>,
): { readonly ok: true; readonly fields: ParsedNestedLogicalFields } | { readonly ok: false } {
	const tabMarker = record.tabMarker === undefined ? undefined : parseTabMarker(record.tabMarker);
	if (record.tabMarker !== undefined && tabMarker === undefined) {
		return { ok: false };
	}
	const approval = record.approval === undefined ? undefined : parseApproval(record.approval);
	if (record.approval !== undefined && approval === undefined) {
		return { ok: false };
	}
	const surfaceGating =
		record.surfaceGating === undefined ? undefined : parseSurfaceGating(record.surfaceGating);
	if (record.surfaceGating !== undefined && surfaceGating === undefined) {
		return { ok: false };
	}
	return {
		ok: true,
		fields: {
			...(tabMarker !== undefined ? { tabMarker } : {}),
			...(approval !== undefined ? { approval } : {}),
			...(surfaceGating !== undefined ? { surfaceGating } : {}),
		},
	};
}

interface ParsedOptionalScalars {
	readonly profile?: string;
	readonly profileOverride?: string;
	readonly profileOverrideNamespace?: string;
	readonly profileOverrideInventory?: string;
	readonly activeFreshSession?: string;
	readonly expiredApprovalId?: string;
	readonly pendingCleanup?: boolean;
	readonly lastMachineId?: string;
}

function parseOptionalScalars(
	record: Record<string, unknown>,
): { readonly ok: true; readonly fields: ParsedOptionalScalars } | { readonly ok: false } {
	const entries = [
		["profile", parseOptionalStringField(record.profile)],
		["profileOverride", parseOptionalStringField(record.profileOverride)],
		["profileOverrideNamespace", parseOptionalStringField(record.profileOverrideNamespace)],
		["profileOverrideInventory", parseOptionalStringField(record.profileOverrideInventory)],
		["activeFreshSession", parseOptionalStringField(record.activeFreshSession)],
		["expiredApprovalId", parseOptionalStringField(record.expiredApprovalId)],
		["lastMachineId", parseOptionalStringField(record.lastMachineId)],
	] as const;
	const validCleanup =
		record.pendingCleanup === undefined || typeof record.pendingCleanup === "boolean";
	if (!validCleanup || entries.some(([, parsed]) => !parsed.ok)) {
		return { ok: false };
	}
	const fields: Record<string, string | boolean> = {};
	for (const [key, parsed] of entries) {
		if (parsed.ok && parsed.value !== undefined) {
			fields[key] = parsed.value;
		}
	}
	if (fields.profileOverride === undefined) {
		delete fields.profileOverrideNamespace;
		delete fields.profileOverrideInventory;
	}
	if (record.pendingCleanup === true) {
		fields.pendingCleanup = true;
	}
	return { ok: true, fields };
}

export function parseLogicalState(raw: unknown): AgentBrowserLogicalState | undefined {
	const record = asPlainObject(raw);
	if (record === undefined || record.version !== LOGICAL_STATE_VERSION) {
		return undefined;
	}
	const sessionNamespace = readOptionalNonEmptyString(record.sessionNamespace);
	const rootId = readOptionalNonEmptyString(record.rootId);
	if (
		sessionNamespace === undefined ||
		rootId === undefined ||
		!isLogicalBrowserMode(record.mode) ||
		!isNonNegativeSafeInteger(record.routeGeneration)
	) {
		return undefined;
	}
	const scalars = parseOptionalScalars(record);
	const nested = parseOptionalNested(record);
	if (!scalars.ok || !nested.ok) {
		return undefined;
	}
	return {
		version: LOGICAL_STATE_VERSION,
		sessionNamespace,
		rootId,
		mode: record.mode,
		routeGeneration: record.routeGeneration,
		...scalars.fields,
		...nested.fields,
	};
}

function resolveUpdatedOptional<T>(
	updateValue: T | null | undefined,
	currentValue: T | undefined,
): T | undefined {
	if (updateValue === null) {
		return undefined;
	}
	return updateValue !== undefined ? updateValue : currentValue;
}

function resolveUpdatedOptionalString(
	updateValue: string | null | undefined,
	currentValue: string | undefined,
): string | undefined {
	if (updateValue === null) {
		return undefined;
	}
	if (updateValue === undefined) {
		return currentValue;
	}
	return readOptionalNonEmptyString(updateValue);
}

function resolveUpdatedRequiredString(
	updateValue: string | undefined,
	currentValue: string,
): string {
	if (updateValue === undefined) {
		return currentValue;
	}
	return readOptionalNonEmptyString(updateValue) ?? currentValue;
}

function resolveProfileOverrideFields(
	current: AgentBrowserLogicalState,
	update: LogicalStateUpdate,
): Pick<
	AgentBrowserLogicalState,
	"profileOverride" | "profileOverrideNamespace" | "profileOverrideInventory"
> {
	const profileOverride = resolveUpdatedOptionalString(
		update.profileOverride,
		current.profileOverride,
	);
	if (profileOverride === undefined) {
		return {};
	}
	const profileOverrideNamespace = resolveUpdatedOptionalString(
		update.profileOverrideNamespace,
		current.profileOverrideNamespace,
	);
	const profileOverrideInventory = resolveUpdatedOptionalString(
		update.profileOverrideInventory,
		current.profileOverrideInventory,
	);
	return {
		profileOverride,
		...(profileOverrideNamespace !== undefined ? { profileOverrideNamespace } : {}),
		...(profileOverrideInventory !== undefined ? { profileOverrideInventory } : {}),
	};
}

function canonicalizeTabMarker(marker: LogicalTabMarkerState): LogicalTabMarkerState | undefined {
	const sessionName = readOptionalNonEmptyString(marker.sessionName);
	if (sessionName === undefined || !Number.isSafeInteger(marker.tabCount) || marker.tabCount < 0) {
		return undefined;
	}
	if (marker.tabAction !== undefined && !VALID_TAB_ACTIONS.has(marker.tabAction)) {
		return undefined;
	}
	return {
		sessionName,
		hasAttachedTab: marker.hasAttachedTab,
		tabCount: marker.tabCount,
		...(marker.tabAction !== undefined ? { tabAction: marker.tabAction } : {}),
	};
}

function canonicalizeApproval(approval: LogicalApprovalState): LogicalApprovalState | undefined {
	const id = readOptionalNonEmptyString(approval.id);
	const action = readOptionalNonEmptyString(approval.action);
	if (id === undefined || action === undefined) {
		return undefined;
	}
	if (approval.tabAction !== undefined && !VALID_TAB_ACTIONS.has(approval.tabAction)) {
		return undefined;
	}
	const machineId = readOptionalNonEmptyString(approval.machineId);
	const sessionName = readOptionalNonEmptyString(approval.sessionName);
	return {
		id,
		action,
		...(approval.tabAction !== undefined ? { tabAction: approval.tabAction } : {}),
		...(machineId !== undefined ? { machineId } : {}),
		...(sessionName !== undefined ? { sessionName } : {}),
	};
}

function resolveUpdatedTabMarker(
	updateValue: LogicalTabMarkerState | null | undefined,
	currentValue: LogicalTabMarkerState | undefined,
): LogicalTabMarkerState | undefined {
	const value = resolveUpdatedOptional(updateValue, currentValue);
	return value === undefined ? undefined : canonicalizeTabMarker(value);
}

function resolveUpdatedApproval(
	updateValue: LogicalApprovalState | null | undefined,
	currentValue: LogicalApprovalState | undefined,
): LogicalApprovalState | undefined {
	const value = resolveUpdatedOptional(updateValue, currentValue);
	return value === undefined ? undefined : canonicalizeApproval(value);
}

export function reduceLogicalState(
	current: AgentBrowserLogicalState,
	update: LogicalStateUpdate,
): AgentBrowserLogicalState {
	const nextProfile = resolveUpdatedOptionalString(update.profile, current.profile);
	const nextFresh = resolveUpdatedOptionalString(
		update.activeFreshSession,
		current.activeFreshSession,
	);
	const nextExpired = resolveUpdatedOptionalString(
		update.expiredApprovalId,
		current.expiredApprovalId,
	);
	const nextTabMarker = resolveUpdatedTabMarker(update.tabMarker, current.tabMarker);
	const nextApproval = resolveUpdatedApproval(update.approval, current.approval);
	const nextSurfaceGating = resolveUpdatedOptional(update.surfaceGating, current.surfaceGating);
	const nextPendingCleanup = resolveUpdatedOptional(update.pendingCleanup, current.pendingCleanup);
	const nextMachineId = resolveUpdatedOptionalString(update.lastMachineId, current.lastMachineId);
	const nextGeneration =
		update.incrementGeneration === true ? current.routeGeneration + 1 : current.routeGeneration;
	return {
		version: LOGICAL_STATE_VERSION,
		sessionNamespace: resolveUpdatedRequiredString(
			update.sessionNamespace,
			current.sessionNamespace,
		),
		rootId: resolveUpdatedRequiredString(update.rootId, current.rootId),
		mode: update.mode ?? current.mode,
		...(nextProfile !== undefined ? { profile: nextProfile } : {}),
		...resolveProfileOverrideFields(current, update),
		routeGeneration: nextGeneration,
		...(nextFresh !== undefined ? { activeFreshSession: nextFresh } : {}),
		...(nextExpired !== undefined ? { expiredApprovalId: nextExpired } : {}),
		...(nextTabMarker !== undefined ? { tabMarker: nextTabMarker } : {}),
		...(nextApproval !== undefined ? { approval: nextApproval } : {}),
		...(nextSurfaceGating !== undefined ? { surfaceGating: nextSurfaceGating } : {}),
		...(nextPendingCleanup === true ? { pendingCleanup: true } : {}),
		...(nextMachineId !== undefined ? { lastMachineId: nextMachineId } : {}),
	};
}

function tabMarkerEqual(
	left: LogicalTabMarkerState | undefined,
	right: LogicalTabMarkerState | undefined,
): boolean {
	if (left === right) {
		return true;
	}
	if (left === undefined || right === undefined) {
		return false;
	}
	return (
		left.sessionName === right.sessionName &&
		left.hasAttachedTab === right.hasAttachedTab &&
		left.tabCount === right.tabCount &&
		left.tabAction === right.tabAction
	);
}

function approvalEqual(
	left: LogicalApprovalState | undefined,
	right: LogicalApprovalState | undefined,
): boolean {
	if (left === right) {
		return true;
	}
	if (left === undefined || right === undefined) {
		return false;
	}
	return (
		left.id === right.id &&
		left.action === right.action &&
		left.tabAction === right.tabAction &&
		left.machineId === right.machineId &&
		left.sessionName === right.sessionName
	);
}

function surfaceGatingEqual(
	left: LogicalSurfaceGatingState | undefined,
	right: LogicalSurfaceGatingState | undefined,
): boolean {
	if (left === right) {
		return true;
	}
	if (left === undefined || right === undefined) {
		return false;
	}
	return left.projectTrusted === right.projectTrusted && left.searchVisible === right.searchVisible;
}

function logicalStateIdentityEqual(
	left: AgentBrowserLogicalState,
	right: AgentBrowserLogicalState,
): boolean {
	return (
		left.sessionNamespace === right.sessionNamespace &&
		left.rootId === right.rootId &&
		left.mode === right.mode &&
		left.profile === right.profile &&
		left.profileOverride === right.profileOverride &&
		left.profileOverrideNamespace === right.profileOverrideNamespace &&
		left.profileOverrideInventory === right.profileOverrideInventory &&
		left.routeGeneration === right.routeGeneration
	);
}

export function logicalStateEqual(
	left: AgentBrowserLogicalState | undefined,
	right: AgentBrowserLogicalState | undefined,
): boolean {
	if (left === right) {
		return true;
	}
	if (left === undefined || right === undefined) {
		return false;
	}
	return (
		logicalStateIdentityEqual(left, right) &&
		left.activeFreshSession === right.activeFreshSession &&
		left.expiredApprovalId === right.expiredApprovalId &&
		tabMarkerEqual(left.tabMarker, right.tabMarker) &&
		approvalEqual(left.approval, right.approval) &&
		surfaceGatingEqual(left.surfaceGating, right.surfaceGating) &&
		left.pendingCleanup === right.pendingCleanup &&
		left.lastMachineId === right.lastMachineId
	);
}

export function isCrossMachineMove(
	state: AgentBrowserLogicalState | undefined,
	currentMachineId: string | undefined,
): boolean {
	const previous = state?.lastMachineId;
	const current = readOptionalNonEmptyString(currentMachineId);
	return previous !== undefined && (current === undefined || previous !== current);
}

/**
 * Checks whether a logically persisted approval can still be reconciled against
 * the current machine (must still be verified against the live local daemon!).
 */
export function isLogicalApprovalEligibleForMachine(
	approval: LogicalApprovalState | undefined,
	currentMachineId: string | undefined,
): boolean {
	if (approval === undefined) {
		return false;
	}
	const current = readOptionalNonEmptyString(currentMachineId);
	if (current === undefined) {
		return approval.machineId === undefined;
	}
	return approval.machineId === undefined || approval.machineId === current;
}

export function extractLatestLogicalStateFromEntries(
	entries: readonly unknown[],
): AgentBrowserLogicalState | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isRecord(entry)) {
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== LOGICAL_STATE_CUSTOM_TYPE) {
			continue;
		}
		return parseLogicalState(entry.data);
	}
	return undefined;
}
