import type { ParsedArgv } from "./argv.js";
import {
	presentApprovals,
	type ApprovalGuidanceOptions,
	type PresentedApproval,
} from "./approval.js";
import type {
	BrowserProcessResult as RunProcessResult,
	JsonObject,
	JsonValue,
} from "./env-types.js";
import { redactArgvItems, redactText, redactValue } from "./redact.js";
import { isRecord } from "./schemas.js";
import { batchResults, batchSteps, parseProcessJson } from "./tab-sync.js";
import { hasText } from "./text.js";

export { hasText } from "./text.js";

export const UNWRAP_TEXT_KEYS: ReadonlySet<string> = new Set([
	"snapshot",
	"text",
	"html",
	"url",
	"title",
]);
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_BATCH_IMAGES = 4;
export const IMAGE_MIME_BY_EXT: ReadonlyMap<string, string> = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
	[".bmp", "image/bmp"],
]);

export interface ParsedEnvelope {
	readonly ok: boolean;
	readonly data: unknown;
	readonly error: string | undefined;
	readonly code: string | undefined;
	readonly warning: string | undefined;
	readonly isBatch: boolean;
}

export function pickNonEmpty(primary: string, fallback: string): string {
	return primary.length > 0 ? primary : fallback;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sanitizeBatchStep(step: unknown): unknown {
	if (!isRecord(step) || !Array.isArray(step.command)) {
		return step;
	}
	return { ...step, command: redactArgvItems(step.command) };
}

function parseBatchEnvelope(
	parsed: readonly unknown[],
	warning: string | undefined,
): ParsedEnvelope {
	const cleaned = parsed.map(sanitizeBatchStep);
	let failed = false;
	let firstCode: string | undefined;
	let outcomeUnknown = false;
	for (const step of parsed) {
		if (!isRecord(step)) {
			continue;
		}
		const stepFailed = step.success === false || nonEmptyString(step.error) !== undefined;
		if (stepFailed) {
			failed = true;
			const code = nonEmptyString(step.code);
			if (code === "outcome_unknown") {
				outcomeUnknown = true;
			}
			firstCode ??= code;
		}
	}
	return {
		ok: !failed,
		data: cleaned,
		error: failed ? "One or more batch steps failed." : undefined,
		code: outcomeUnknown ? "outcome_unknown" : firstCode,
		warning,
		isBatch: true,
	};
}

function parseObjectEnvelope(parsed: Record<string, unknown>): ParsedEnvelope | undefined {
	if (typeof parsed.success !== "boolean") {
		return undefined;
	}
	return {
		ok: parsed.success,
		data: parsed.data,
		error: nonEmptyString(parsed.error),
		code: nonEmptyString(parsed.code),
		warning: nonEmptyString(parsed.warning),
		isBatch: false,
	};
}

function parseUpstreamJson(
	proc: RunProcessResult,
	command: string | undefined,
): ParsedEnvelope | undefined {
	const parsed = parseProcessJson(proc);
	const steps = command === "batch" ? batchSteps(parsed) : undefined;
	if (steps) {
		const batch = parseBatchEnvelope(
			steps,
			isRecord(parsed) ? nonEmptyString(parsed.warning) : undefined,
		);
		if (isRecord(parsed) && parsed.success === false) {
			return { ...batch, ok: false, error: nonEmptyString(parsed.error) ?? batch.error };
		}
		return batch;
	}
	return isRecord(parsed) ? parseObjectEnvelope(parsed) : undefined;
}

function unwrapSingleFieldText(data: Record<string, unknown>): string | undefined {
	const entries = Object.entries(data);
	if (entries.length !== 1) {
		return undefined;
	}
	const [onlyKey, onlyVal] = entries[0] ?? [];
	if (onlyKey !== undefined && UNWRAP_TEXT_KEYS.has(onlyKey) && typeof onlyVal === "string") {
		return onlyVal.length > 0 ? onlyVal : "(empty)";
	}
	return undefined;
}

function formatCleanData(data: unknown): string {
	if (data === null || data === undefined) {
		return "OK";
	}
	if (typeof data === "string") {
		return data.length > 0 ? data : "(empty)";
	}
	if (isRecord(data)) {
		const unwrapped = unwrapSingleFieldText(data);
		if (unwrapped !== undefined) {
			return unwrapped;
		}
	}
	return stringify(data, true);
}

// Match a native tree line, not ref-like text inside a quoted label or a value.
const SNAPSHOT_REF =
	/^ *- ([\w-]+)(?: ("(?:[^"\\\n]|\\.)*"))? \[(?:[\w-]+(?:=[\w-]+)?, )*ref=(e\d+)\]/gmu;

function matchesTreeRef(ref: unknown, line: RegExpMatchArray | undefined): boolean {
	return (
		line !== undefined &&
		isRecord(ref) &&
		Object.keys(ref).length === 2 &&
		ref.role === line[1] &&
		typeof ref.name === "string" &&
		(ref.name === "" ? line[2] === undefined : JSON.stringify(ref.name) === line[2])
	);
}

function inlineSnapshot(data: unknown): unknown {
	if (!isRecord(data) || typeof data.snapshot !== "string" || !isRecord(data.refs)) {
		return data;
	}
	const { refs, ...rest } = data;
	const lines = new Map<string, RegExpMatchArray | undefined>();
	for (const line of data.snapshot.matchAll(SNAPSHOT_REF)) {
		const id = line[3];
		if (id !== undefined) {
			lines.set(id, lines.has(id) ? undefined : line);
		}
	}
	const entries = Object.entries(refs);
	const remaining = entries.filter(([id, ref]) => !matchesTreeRef(ref, lines.get(id)));
	if (remaining.length === entries.length) {
		return data;
	}
	return remaining.length === 0 ? rest : { ...data, refs: Object.fromEntries(remaining) };
}

function inlineBatchStep(step: unknown): unknown {
	if (
		!isRecord(step) ||
		!Array.isArray(step.command) ||
		step.command[0] !== "snapshot" ||
		step.command.includes("--json") ||
		nonEmptyString(step.warning) !== undefined
	) {
		return step;
	}
	if (isRecord(step.result)) {
		return { ...step, result: inlineSnapshot(step.result) };
	}
	return isRecord(step.data) ? { ...step, data: inlineSnapshot(step.data) } : step;
}

function withEnvelopeWarning(rendered: string, warning: string | undefined): string {
	return hasText(warning) ? `Warning: ${redactText(warning)}\n${rendered}` : rendered;
}

function omitDirectLifecycle(value: unknown): unknown {
	if (!isRecord(value) || !Object.hasOwn(value, "lifecycle")) {
		return value;
	}
	const { lifecycle: _lifecycle, ...rest } = value;
	return rest;
}

function omitStepResultLifecycle(result: Record<string, unknown>): unknown {
	let next: unknown = omitDirectLifecycle(result);
	if (isRecord(result.data)) {
		const cleanedData = omitDirectLifecycle(result.data);
		if (cleanedData !== result.data) {
			const base = isRecord(next) ? next : result;
			next = { ...base, data: cleanedData };
		}
	}
	return next;
}

function omitBatchStepLifecycle(step: unknown): unknown {
	if (!isRecord(step)) {
		return step;
	}
	const next = omitDirectLifecycle(step);
	const result = isRecord(step.result) ? omitStepResultLifecycle(step.result) : step.result;
	const data = omitDirectLifecycle(step.data);
	if (next === step && result === step.result && data === step.data) {
		return step;
	}
	const base = next === step ? step : next;
	return {
		...(isRecord(base) ? base : step),
		...(result !== step.result ? { result } : {}),
		...(data !== step.data ? { data } : {}),
	};
}

function omitBatchStepsLifecycle(steps: readonly unknown[]): readonly unknown[] {
	const cleaned: unknown[] = [];
	let changed = false;
	for (const step of steps) {
		const next = omitBatchStepLifecycle(step);
		if (next !== step) {
			changed = true;
		}
		cleaned.push(next);
	}
	return changed ? cleaned : steps;
}

function stripBoundaryLifecycle(data: unknown, batch: boolean): unknown {
	if (!batch) {
		return omitDirectLifecycle(data);
	}
	if (Array.isArray(data)) {
		return omitBatchStepsLifecycle(data);
	}
	if (!isRecord(data)) {
		return data;
	}
	const withoutLifecycle = omitDirectLifecycle(data);
	const results = data.results;
	if (!Array.isArray(results)) {
		return withoutLifecycle;
	}
	const cleanedResults = omitBatchStepsLifecycle(results);
	if (cleanedResults === results) {
		return withoutLifecycle;
	}
	const base = isRecord(withoutLifecycle) ? withoutLifecycle : data;
	return { ...base, results: cleanedResults };
}

function stripWrappedBatchLifecycle(packet: Record<string, unknown>): Record<string, unknown> {
	if (!isRecord(packet.data)) {
		return packet;
	}
	const cleanedData = stripBoundaryLifecycle(packet.data, true);
	return cleanedData === packet.data ? packet : { ...packet, data: cleanedData };
}

export function inlineSnapshotText(
	envelope: ParsedEnvelope | undefined,
	data: unknown,
	original: string,
): string {
	const results = envelope?.isBatch === true ? batchResults(data)?.map(inlineBatchStep) : undefined;
	if (results) {
		const compact = stringify(isRecord(data) ? { ...data, results } : results, true);
		return withEnvelopeWarning(compact, envelope?.warning);
	}
	const compact = inlineSnapshot(data);
	return compact === data ? original : stringify(compact, true);
}

function formatExplicitJsonText(
	proc: RunProcessResult,
	envelope: ParsedEnvelope | undefined,
	redactedData: unknown,
): string {
	if (!envelope) {
		return redactText(pickNonEmpty(proc.stdout, proc.stderr).trim());
	}
	const payload = envelope.isBatch
		? redactedData
		: {
				success: envelope.ok,
				data: redactedData ?? null,
				error: hasText(envelope.error) ? redactText(envelope.error) : null,
				...(hasText(envelope.code) ? { code: envelope.code } : {}),
				...(hasText(envelope.warning) ? { warning: redactText(envelope.warning) } : {}),
			};
	return stringify(payload, true);
}

function formatBatchFailureStepLine(step: Record<string, unknown>, stepNumber: number): string {
	const redactedCmd = Array.isArray(step.command)
		? redactArgvItems(step.command).map((item) => (typeof item === "string" ? item : "…"))
		: [];
	const cmdLabel = redactedCmd.length > 0 ? ` (${redactedCmd.join(" ")})` : "";
	const errText = nonEmptyString(step.error) ?? "Step failed";
	return `- Step ${stepNumber}${cmdLabel}: ${errText}`;
}

function formatFailedBatchText(steps: readonly unknown[], data: unknown, error?: string): string {
	const summaryLines: string[] = [];
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		if (!isRecord(step)) {
			continue;
		}
		if (step.success === false || nonEmptyString(step.error) !== undefined) {
			summaryLines.push(formatBatchFailureStepLine(step, i + 1));
		}
	}
	const header =
		summaryLines.length > 0
			? `One or more batch steps failed:\n${summaryLines.join("\n")}`
			: redactText(error ?? "One or more batch steps failed.");
	return `${header}\n\n${stringify(data, true)}`;
}

function formatJsonEnvelopeFailure(
	proc: RunProcessResult,
	envelope: ParsedEnvelope | undefined,
	redactedData: unknown,
): string {
	const steps = envelope?.isBatch === true ? batchResults(redactedData) : undefined;
	if (steps) {
		return formatFailedBatchText(steps, redactedData, envelope?.error);
	}
	const procFallback = pickNonEmpty(proc.stderr.trim(), proc.stdout.trim());
	const errText =
		envelope?.error ??
		(procFallback.length > 0 ? procFallback : `Command exited ${proc.exitCode ?? 1}`);
	return redactText(errText);
}

function formatJsonEnvelopeText(
	proc: RunProcessResult,
	parsed: ParsedArgv,
	envelope: ParsedEnvelope | undefined,
	ok: boolean,
	redactedData: unknown,
): string {
	if (parsed.explicitJson === true) {
		return formatExplicitJsonText(proc, envelope, redactedData);
	}
	if (!ok) {
		return formatJsonEnvelopeFailure(proc, envelope, redactedData);
	}
	if (envelope) {
		return withEnvelopeWarning(formatCleanData(redactedData), envelope.warning);
	}
	const fallback = pickNonEmpty(proc.stdout, proc.stderr).trim();
	return redactText(fallback.length > 0 ? fallback : "OK");
}

export function isJson(value: unknown): value is JsonValue {
	const todo = [value];
	while (todo.length > 0) {
		const next = todo.pop();
		if (next === null || typeof next === "string" || typeof next === "boolean") {
			continue;
		}
		if (typeof next === "number" && Number.isFinite(next)) {
			continue;
		}
		if (typeof next !== "object") {
			return false;
		}
		for (const child of Object.values(next)) {
			todo.push(child);
		}
	}
	return true;
}
// V8's recursive serializer can overflow on a valid, deeply nested CLI result.
export function stringify(value: unknown, pretty = false): string {
	try {
		return JSON.stringify(value, null, pretty ? 2 : 0);
	} catch (error) {
		if (!(error instanceof RangeError)) {
			throw error;
		}
	}
	const output: string[] = [];
	const work: (string | { value: unknown })[] = [{ value }];
	while (work.length > 0) {
		const next = work.pop();
		if (typeof next === "string") {
			output.push(next);
			continue;
		}
		const item = next?.value;
		if (typeof item !== "object" || item === null) {
			output.push(JSON.stringify(item));
			continue;
		}
		const array = Array.isArray(item);
		output.push(array ? "[" : "{");
		work.push(array ? "]" : "}");
		const entries = Object.entries(item);
		for (const [i, [key, child]] of entries.reverse().entries()) {
			if (i > 0) {
				work.push(",");
			}
			work.push({ value: child });
			if (!array) {
				work.push(JSON.stringify(key) + ":");
			}
		}
	}
	return output.join("");
}
export interface BrowserRender {
	readonly approval: PresentedApproval | undefined;
	readonly attachmentData: unknown;
	readonly full: string;
	readonly inline: string;
	readonly structured: JsonObject;
	readonly ok: boolean;
}
function failure(proc: RunProcessResult): string | undefined {
	if (proc.aborted) {
		return "Browser command aborted.";
	}
	if (proc.timedOut) {
		return "Browser wrapper timed out. The command may still have run in the daemon.";
	}
	return proc.spawnError;
}
export function canCompactSnapshots(
	parsed: ParsedArgv,
	envelope: ParsedEnvelope | undefined,
): boolean {
	return (
		parsed.explicitJson !== true &&
		((parsed.command === "snapshot" && envelope?.warning === undefined) ||
			(parsed.command === "batch" && envelope?.isBatch === true))
	);
}

function redactWrappedBatchEnvelope(
	proc: RunProcessResult,
	envelope: ParsedEnvelope,
	stripLifecycle: boolean,
): Record<string, unknown> | undefined {
	const wrapped = parseProcessJson(proc);
	if (!isRecord(wrapped) || !isRecord(wrapped.data)) {
		return undefined;
	}
	const data = { ...wrapped.data, results: envelope.data };
	const packet = { ...wrapped, data };
	const safe = redactValue(stripLifecycle ? stripWrappedBatchLifecycle(packet) : packet);
	return isRecord(safe) ? safe : undefined;
}

function redactEnvelopeData(
	envelope: ParsedEnvelope | undefined,
	stripLifecycle: boolean,
): unknown {
	if (envelope === undefined) {
		return undefined;
	}
	const envelopeData = stripLifecycle
		? stripBoundaryLifecycle(envelope.data, envelope.isBatch)
		: envelope.data;
	return redactValue(envelopeData);
}

export function renderEnvelope(
	proc: RunProcessResult,
	parsed: ParsedArgv,
	options?: ApprovalGuidanceOptions & { readonly stripLifecycle: boolean },
): {
	readonly approval: PresentedApproval | undefined;
	readonly envelope: ParsedEnvelope | undefined;
	readonly data: unknown;
	readonly ok: boolean;
	readonly full: string;
} {
	const error = failure(proc);
	const envelope = parseUpstreamJson(proc, parsed.command);
	const ok = proc.exitCode === 0 && error === undefined && envelope?.ok !== false;
	const stripLifecycle = options?.stripLifecycle === true;
	const wrapped =
		envelope?.isBatch === true
			? redactWrappedBatchEnvelope(proc, envelope, stripLifecycle)
			: undefined;
	const data = wrapped?.data ?? redactEnvelopeData(envelope, stripLifecycle);
	if (error !== undefined) {
		return { envelope, data, ok, full: redactText(error), approval: undefined };
	}
	const approval = presentApprovals(data, parsed, options);
	const full =
		wrapped !== undefined && parsed.explicitJson === true
			? stringify(wrapped, true)
			: formatJsonEnvelopeText(proc, parsed, envelope, ok, data);
	return { envelope, data, ok, full, approval };
}

export function renderBrowser(
	proc: RunProcessResult,
	parsed: ParsedArgv,
	session?: string,
	options?: ApprovalGuidanceOptions,
): BrowserRender {
	const { envelope, data, ok, full, approval } = renderEnvelope(proc, parsed, {
		...options,
		stripLifecycle: true,
	});
	const inline =
		ok && canCompactSnapshots(parsed, envelope) ? inlineSnapshotText(envelope, data, full) : full;
	const structured: JsonObject = { ok, exitCode: proc.exitCode ?? 1 };
	if (parsed.command !== undefined) {
		structured.command = redactText(parsed.command);
	}
	if (session !== undefined) {
		structured.session = session;
	}
	if (!ok) {
		structured.error = full;
	}
	if ((ok || approval !== undefined) && isJson(data)) {
		structured.data = data;
	} else if (ok) {
		structured.text = full;
	}
	return {
		approval,
		full,
		inline,
		ok,
		structured,
		attachmentData: parsed.command === "batch" ? batchResults(data) : structured.data,
	};
}
