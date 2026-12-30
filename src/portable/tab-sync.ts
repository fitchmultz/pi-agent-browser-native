import { parseArgv, type ParsedArgv } from "./argv.js";
import type { BrowserProcessResult } from "./env-types.js";
import { isRecord } from "./schemas.js";
import type {
	LogicalTabAction as TabSyncAction,
	LogicalApprovalState as Approval,
} from "./logical-state.js";
export type { TabSyncAction, Approval };
export type TabSyncEvent = TabSyncUpdate | { readonly action: "gone" };

interface TabSyncUpdate {
	readonly action: TabSyncAction;
	readonly targetId: string;
}
function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

function readApprovalField(value: unknown): string | undefined {
	if (typeof value !== "string" || CONTROL_OR_LINE_BREAK.test(value)) {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function readResponseData(response: unknown): Record<string, unknown> | undefined {
	return isRecord(response) && response["success"] === true && isRecord(response["data"])
		? response["data"]
		: undefined;
}

export function readApproval(data: unknown): Approval | undefined {
	if (!isRecord(data) || data["confirmation_required"] !== true) {
		return undefined;
	}
	const id = readApprovalField(data["confirmation_id"]);
	const action = readApprovalField(data["action"]);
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

interface JsonProcessOutput {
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

interface ReplayResult extends BrowserProcessResult, JsonProcessOutput {
	readonly spill?: {
		readonly errorCode?: string;
		readonly tabGone?: boolean;
		readonly partialBatch?: boolean;
		readonly unexpectedLocalBrowser?: boolean;
	};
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

/** `--omit-command` indexes the original inputs, not the rows returned after empty steps or --bail. */
export function resolveBatchCommand(
	step: Record<string, unknown>,
	batchCommands?: readonly ParsedArgv[],
): ParsedArgv | undefined {
	if (Array.isArray(step["command"])) {
		const tokens = step["command"].filter((item): item is string => typeof item === "string");
		return parseArgv(tokens, { batchItem: true });
	}
	return typeof step["index"] === "number" ? batchCommands?.[step["index"]] : undefined;
}

export function batchTabAction(
	step: Record<string, unknown>,
	batchCommands?: readonly ParsedArgv[],
): TabSyncAction | undefined {
	const command = resolveBatchCommand(step, batchCommands);
	return classifyTabAction(command?.command, command?.subcommand);
}

function isStepList(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

export function batchResults(data: unknown): readonly unknown[] | undefined {
	const steps = isRecord(data) ? data["results"] : data;
	return isStepList(steps) ? steps : undefined;
}

/** Only batch calls can unwrap results. An eval may legitimately return this shape. */
export function batchSteps(value: unknown): readonly unknown[] | undefined {
	return batchResults(isRecord(value) ? value["data"] : value);
}

function extractBatchStepTabUpdate(
	step: unknown,
	batchCommands: readonly ParsedArgv[] | undefined,
): TabSyncEvent | undefined {
	if (tabGoneFailure(step)) {
		return { action: "gone" };
	}
	if (!isRecord(step) || step["success"] !== true || nonEmptyString(step["error"]) !== undefined) {
		return undefined;
	}
	const result = isRecord(step["result"]) ? step["result"] : step["data"];
	if (!isRecord(result)) {
		return undefined;
	}
	const targetId = nonEmptyString(result["targetId"]);
	if (targetId === undefined) {
		return undefined;
	}
	const action = batchTabAction(step, batchCommands);
	return action !== undefined ? { action, targetId } : undefined;
}

function extractSingleTabUpdate(parsed: ParsedArgv, envelope: unknown): TabSyncUpdate[] {
	const action = classifyTabAction(parsed.command, parsed.subcommand);
	if (action === undefined || !isRecord(envelope) || envelope["success"] !== true) {
		return [];
	}
	const targetId = isRecord(envelope["data"])
		? nonEmptyString(envelope["data"]["targetId"])
		: undefined;
	return targetId !== undefined ? [{ action, targetId }] : [];
}

/** Extract tab lifecycle updates from a `tab` or `batch` JSON envelope (or pre-extracted spill updates). */
export function extractTabSyncUpdates(
	parsed: ParsedArgv,
	stdout: string,
	spillUpdates?: readonly TabSyncEvent[],
): TabSyncEvent[] {
	if (spillUpdates !== undefined) {
		return [...spillUpdates];
	}
	if (parsed.command !== "tab" && parsed.command !== "batch") {
		return [];
	}
	return extractParsedTabSyncEvents(parsed, parseJsonSafe(stdout));
}

export function extractParsedTabSyncEvents(parsed: ParsedArgv, json: unknown): TabSyncEvent[] {
	if (parsed.command === "tab") {
		return extractSingleTabUpdate(parsed, json);
	}
	if (parsed.command !== "batch") {
		return [];
	}
	return (batchSteps(json) ?? [])
		.map((step) => extractBatchStepTabUpdate(step, parsed.batchCommands))
		.filter((update): update is TabSyncEvent => update !== undefined);
}

/** Logical markers only record tab commands. Local attachments also track vanished targets. */
export function extractParsedTabSyncUpdates(parsed: ParsedArgv, json: unknown): TabSyncUpdate[] {
	return extractParsedTabSyncEvents(parsed, json).filter((event) => event.action !== "gone");
}

function isUnexpectedLocalBrowserData(data: unknown): boolean {
	if (!isRecord(data) || !isRecord(data["lifecycle"])) {
		return false;
	}
	const lifecycle = data["lifecycle"];
	if (lifecycle["relaunchedBrowser"] === true) {
		return false;
	}
	return lifecycle["launched"] === true || lifecycle["reused"] === false;
}

/** Detect stale CDP disconnection errors after a shared browser host restarts. */
export function isStaleCdpError(output: string): boolean {
	return /ECONNREFUSED|WebSocket[\s\S]*closed|target closed|browser has been closed|Failed to connect to CDP|cannot connect to/iu.test(
		output,
	);
}

export function reportsUnexpectedLaunch(parsed: unknown, command?: string): boolean {
	const steps = command === undefined || command === "batch" ? batchSteps(parsed) : undefined;
	if (steps !== undefined) {
		return steps.some(
			(step) => isRecord(step) && isUnexpectedLocalBrowserData(step["result"] ?? step["data"]),
		);
	}
	return isRecord(parsed) && isUnexpectedLocalBrowserData(parsed["data"]);
}

/** Apply ordered tab updates to the active `targetId` and session-owned `ownedTargetIds`. */
export function applyTabSyncUpdates(
	current: { readonly targetId?: string; readonly ownedTargetIds?: readonly string[] },
	updates: readonly TabSyncEvent[],
	onGone?: (id: string) => void,
): { readonly targetId?: string; readonly ownedTargetIds: string[] } {
	let targetId = current.targetId;
	const owned = new Set<string>(current.ownedTargetIds ?? []);
	for (const update of updates) {
		if (update.action === "gone") {
			if (targetId !== undefined && targetId.length > 0) {
				onGone?.(targetId);
				owned.delete(targetId);
				targetId = undefined;
			}
			continue;
		}
		if (update.targetId.length === 0) {
			continue;
		}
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

export function hasTabGoneText(text: string): boolean {
	return /\btab_gone\b/iu.test(text);
}

function tabGoneFailure(result: unknown): boolean {
	return (
		isRecord(result) &&
		result["success"] !== true &&
		(result["code"] === "tab_gone" ||
			(typeof result["error"] === "string" && hasTabGoneText(result["error"])))
	);
}

export function reportsTabGone(proc: ReplayResult, command?: string): boolean {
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

function isPartialBatch(proc: ReplayResult): boolean {
	const parsed = parseProcessJson(proc);
	return proc.spill?.partialBatch === true || (batchSteps(parsed)?.length ?? 0) > 1;
}

/**
 * Defense-in-depth check: on a shared-CDP route, if upstream's `data.lifecycle` reports
 * `launched === true` or `reused === false`, the pinned daemon exited and upstream
 * silently launched a fresh unattached local daemon/browser instead of reusing the shared host.
 */
export function didUnexpectedlyLaunchLocalBrowser(stdout: string): boolean {
	return reportsUnexpectedLaunch(parseJsonSafe(stdout));
}

const PRE_DISPATCH_CDP_ERROR =
	/^(?:Error:\s*)?(?:CDP connection failed:|Failed to connect to CDP:)/u;

function matchesPreDispatchError(text: string): boolean {
	return PRE_DISPATCH_CDP_ERROR.test(text.trimStart());
}

function hasOutcomeUnknownRecord(value: unknown): boolean {
	return (
		isRecord(value) &&
		(value["code"] === "outcome_unknown" ||
			(typeof value["error"] === "string" && /\boutcome_unknown\b/u.test(value["error"])))
	);
}

function hasOutcomeUnknown(proc: ReplayResult, command?: string): boolean {
	if (proc.spill?.errorCode === "outcome_unknown") {
		return true;
	}
	const parsed = parseProcessJson(proc);
	if (hasOutcomeUnknownRecord(parsed)) {
		return true;
	}
	const steps = command === undefined || command === "batch" ? batchSteps(parsed) : undefined;
	if (steps?.some(hasOutcomeUnknownRecord) === true) {
		return true;
	}
	if (proc.exitCode === 0) {
		return false;
	}
	const text = parsed === undefined ? `${proc.stderr}\n${proc.stdout}` : proc.stderr;
	return /\boutcome_unknown\b/u.test(text);
}

function matchesPreDispatchRecord(record: unknown): boolean {
	return (
		isRecord(record) &&
		record["success"] !== true &&
		typeof record["error"] === "string" &&
		matchesPreDispatchError(record["error"])
	);
}

function isPreDispatchFailure(proc: ReplayResult, command?: string): boolean {
	if (proc.exitCode === 0 || proc.spill !== undefined || proc.stdoutSpilled === true) {
		return false;
	}
	const parsed = parseProcessJson(proc);
	if (Array.isArray(parsed)) {
		return (
			command === "batch" &&
			!unsafeBatchReplay(parsed, parsed) &&
			matchesPreDispatchRecord(parsed[0])
		);
	}
	if (isRecord(parsed)) {
		const steps = command === "batch" ? batchSteps(parsed) : undefined;
		return (
			!(steps !== undefined && unsafeBatchReplay(steps, parsed)) && matchesPreDispatchRecord(parsed)
		);
	}
	return matchesPreDispatchError(`${proc.stderr}\n${proc.stdout}`);
}

function failedEnvelope(envelope: unknown, raw: unknown): boolean {
	return (
		(isRecord(envelope) && envelope["success"] === false) ||
		(Array.isArray(raw) && raw.some((step: unknown) => isRecord(step) && step["success"] === false))
	);
}

function unsafeBatchReplay(raw: unknown, envelope: unknown): boolean {
	return (
		Array.isArray(raw) &&
		(raw.length > 1 ||
			(raw.length === 0 && raw === envelope) ||
			raw.some((step: unknown) => isRecord(step) && step["success"] === true))
	);
}

function canReplayLocal(parsed: ParsedArgv, proc: ReplayResult): boolean {
	if (hasOutcomeUnknown(proc, parsed.command)) {
		return false;
	}
	if (reportsTabGone(proc, parsed.command)) {
		return parsed.isReadOnly && !isPartialBatch(proc);
	}
	if (
		proc.spill?.unexpectedLocalBrowser === true ||
		reportsUnexpectedLaunch(parseProcessJson(proc), parsed.command)
	) {
		return parsed.isReadOnly;
	}
	if (isPreDispatchFailure(proc, parsed.command)) {
		return parsed.command !== "batch" || parsed.isReadOnly;
	}
	const output = `${proc.stderr}\n${proc.stdout}`;
	return (
		parsed.isReadOnly &&
		!isPartialBatch(proc) &&
		proc.exitCode !== 0 &&
		(hasTabGoneText(output) || isStaleCdpError(output))
	);
}

function hasBlockedSpillBatch(parsed: ParsedArgv, proc: ReplayResult): boolean {
	return (
		proc.spill?.partialBatch === true ||
		(proc.stdoutSpilled === true && parsed.command === "batch" && proc.spill === undefined)
	);
}

function hasSpilledTabGone(proc: ReplayResult): boolean {
	return proc.spill?.tabGone === true || proc.spill?.errorCode === "tab_gone";
}

function replayFallbackText(envelope: unknown, proc: ReplayResult): string {
	return envelope === undefined && proc.stdoutSpilled !== true
		? [proc.stdout, proc.stderr].filter(Boolean).join("\n")
		: proc.stderr;
}

function canReplayRead(parsed: ParsedArgv, proc: ReplayResult): boolean {
	if (hasOutcomeUnknown(proc, parsed.command)) {
		return false;
	}
	const envelope = parseProcessJson(proc);
	const steps = parsed.command === "batch" ? batchSteps(envelope) : undefined;
	const raw = steps ?? envelope;
	if (
		proc.spill?.unexpectedLocalBrowser === true ||
		reportsUnexpectedLaunch(envelope, parsed.command)
	) {
		return true;
	}
	if (hasBlockedSpillBatch(parsed, proc) || unsafeBatchReplay(raw, envelope)) {
		return false;
	}
	if (hasSpilledTabGone(proc)) {
		return true;
	}
	if (proc.exitCode === 0 && !failedEnvelope(envelope, raw)) {
		return false;
	}
	return (
		stale(envelope, replayFallbackText(envelope, proc)) ||
		(raw !== envelope && stale(raw, proc.stderr))
	);
}

/** Durable replays only reads. Local CLI calls can also prove failure before a single dispatch. */
export function canReattach(
	parsed: ParsedArgv,
	proc: ReplayResult,
	policy: "read-only" | "pre-dispatch" = "read-only",
): boolean {
	if (proc.aborted || proc.timedOut || proc.spawnError !== undefined) {
		return false;
	}
	return policy === "pre-dispatch"
		? canReplayLocal(parsed, proc)
		: parsed.isReadOnly && canReplayRead(parsed, proc);
}

const TAB_GONE =
	/^(?:Error:\s*)?(?:tab_gone\b|Pinned tab (?:was closed|is gone|no longer exists)\b)/iu;
function stale(raw: unknown, stderr: string): boolean {
	const failed: unknown = Array.isArray(raw) ? raw[0] : raw;
	const diagnostic = isRecord(failed)
		? (nonEmptyString(failed["error"]) ?? nonEmptyString(failed["message"]))
		: undefined;
	const message = [diagnostic, stderr].join("\n").trim();
	const coded = isRecord(failed) && typeof failed["code"] === "string";
	return (
		isStaleCdpError(message) ||
		/^(?:Error:\s*)?CDP connection failed:/iu.test(message) ||
		(coded ? failed["code"] === "tab_gone" : TAB_GONE.test(message))
	);
}
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;
/** Headroom over an explicit command timeout (upstream IPC read margin in `cli/src/connection.rs` is +10s, plus 5s for CLI spawn/flush). */
export const EVAL_WATCHDOG_MARGIN_MS = 15_000;
/** Upper bound for derived command watchdogs and the session/profile lock wait ceiling. */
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
