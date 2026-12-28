import { parseArgv, type ParsedArgv } from "./argv.js";
import type { BrowserProcessResult } from "./env-types.js";
import { isRecord } from "./schemas.js";
import type {
	LogicalTabAction as TabSyncAction,
	LogicalApprovalState as Approval,
} from "./logical-state.js";
export interface TabSyncUpdate {
	readonly action: TabSyncAction;
	readonly targetId: string;
}
function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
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

/** Only batch calls can unwrap results. An eval may legitimately return this shape. */
export function batchSteps(raw: unknown): readonly unknown[] | undefined {
	if (Array.isArray(raw)) {
		const steps: readonly unknown[] = raw;
		return steps;
	}
	if (!isRecord(raw) || !isRecord(raw.data) || !Array.isArray(raw.data.results)) {
		return undefined;
	}
	const steps: readonly unknown[] = raw.data.results;
	return steps;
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
	const payload = isRecord(step.result) ? step.result : step.data;
	if (!Array.isArray(step.command) || !isRecord(payload)) {
		return undefined;
	}
	const tokens = step.command.filter((item): item is string => typeof item === "string");
	if (tokens.length === 0) {
		return undefined;
	}
	const parsedStep = parseArgv(tokens);
	const action = classifyTabAction(parsedStep.command, parsedStep.subcommand);
	const targetId = nonEmptyString(payload.targetId);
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

/** Detect stale CDP disconnection errors after a shared browser host restarts. */
export function isStaleCdpError(output: string): boolean {
	return /ECONNREFUSED|WebSocket.*closed|target closed|browser has been closed|Failed to connect to CDP|cannot connect to/iu.test(
		output,
	);
}

export function reportsUnexpectedLaunch(parsed: unknown): boolean {
	const steps = batchSteps(parsed);
	if (steps) {
		return steps.some(
			(step) => isRecord(step) && isUnexpectedLocalBrowserData(step.result ?? step.data),
		);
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

function failedEnvelope(envelope: unknown, raw: unknown): boolean {
	return (
		(isRecord(envelope) && envelope.success === false) ||
		(Array.isArray(raw) && raw.some((step: unknown) => isRecord(step) && step.success === false))
	);
}
function unsafeBatchReplay(raw: unknown, envelope: unknown): boolean {
	return (
		Array.isArray(raw) &&
		(raw.length > 1 ||
			(raw.length === 0 && raw === envelope) ||
			raw.some((step: unknown) => isRecord(step) && step.success === true))
	);
}
export function canReattach(parsed: ParsedArgv, proc: BrowserProcessResult): boolean {
	if (!parsed.isReadOnly || proc.aborted || proc.timedOut || proc.spawnError !== undefined) {
		return false;
	}
	const envelope = parseJsonSafe(proc.stdout);
	const steps = parsed.command === "batch" ? batchSteps(envelope) : undefined;
	const raw = steps ?? envelope;
	const output = [proc.stdout, proc.stderr].filter(Boolean).join("\n");
	if (/\boutcome_unknown\b/u.test(output)) {
		return false;
	}
	if (reportsUnexpectedLaunch(raw)) {
		return true;
	}
	if (unsafeBatchReplay(raw, envelope)) {
		return false;
	}
	if (proc.exitCode === 0 && !failedEnvelope(envelope, raw)) {
		return false;
	}
	return (
		stale(envelope, envelope === undefined ? output : proc.stderr) ||
		(raw !== envelope && stale(raw, proc.stderr))
	);
}
const TAB_GONE =
	/^(?:Error:\s*)?(?:tab_gone\b|Pinned tab (?:was closed|is gone|no longer exists)\b)/iu;
function stale(raw: unknown, stderr: string): boolean {
	const failed: unknown = Array.isArray(raw) ? raw[0] : raw;
	const diagnostic = isRecord(failed)
		? (nonEmptyString(failed.error) ?? nonEmptyString(failed.message))
		: undefined;
	const message = [diagnostic, stderr].join("\n").trim();
	const coded = isRecord(failed) && typeof failed.code === "string";
	return (
		isStaleCdpError(message) ||
		/^(?:Error:\s*)?CDP connection failed:/iu.test(message) ||
		(coded ? failed.code === "tab_gone" : TAB_GONE.test(message))
	);
}
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;
export const EVAL_WATCHDOG_MARGIN_MS = 15_000;
export const MAX_DERIVED_EVAL_WATCHDOG_MS = MAX_TIMEOUT_MS + EVAL_WATCHDOG_MARGIN_MS;
export function resolveWatchdogTimeoutMs(
	explicitTimeoutMs: number | undefined,
	evalTimeoutMs: number | undefined,
): number {
	if (explicitTimeoutMs !== undefined) {
		return explicitTimeoutMs;
	}
	if (evalTimeoutMs === undefined) {
		return DEFAULT_TIMEOUT_MS;
	}
	return Math.min(
		MAX_DERIVED_EVAL_WATCHDOG_MS,
		Math.max(DEFAULT_TIMEOUT_MS, evalTimeoutMs + EVAL_WATCHDOG_MARGIN_MS),
	);
}
