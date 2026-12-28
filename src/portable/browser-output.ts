import type { ParsedArgv } from "./argv.js";
import type {
	BrowserProcessResult as RunProcessResult,
	JsonObject,
	JsonValue,
} from "./env-types.js";
import { redactArgvItems, redactText, redactValue } from "./redact.js";
import { isRecord } from "./schemas.js";
import { batchSteps, parseProcessJson } from "./tab-sync.js";
const UNWRAP_TEXT_KEYS = new Set(["snapshot", "text", "html", "url", "title"]);

export interface ParsedEnvelope {
	readonly ok: boolean;
	readonly data: unknown;
	readonly error: string | undefined;
	readonly code: string | undefined;
	readonly warning: string | undefined;
	readonly isBatch: boolean;
}

export function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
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

function batchResults(data: unknown): readonly unknown[] | undefined {
	const steps = isRecord(data) ? data.results : data;
	return Array.isArray(steps) ? steps : undefined;
}

function withEnvelopeWarning(rendered: string, warning: string | undefined): string {
	return hasText(warning) ? `Warning: ${redactText(warning)}\n${rendered}` : rendered;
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

export function renderEnvelope(
	proc: RunProcessResult,
	parsed: ParsedArgv,
	options?: { readonly stripLifecycle: boolean },
): {
	readonly envelope: ParsedEnvelope | undefined;
	readonly data: unknown;
	readonly ok: boolean;
	readonly full: string;
} {
	const error = failure(proc);
	const envelope = parseUpstreamJson(proc, parsed.command);
	const ok = proc.exitCode === 0 && error === undefined && envelope?.ok !== false;
	if (error === undefined && envelope?.isBatch === true) {
		const wrapped = parseProcessJson(proc);
		if (isRecord(wrapped) && isRecord(wrapped.data)) {
			const data = { ...wrapped.data, results: envelope.data };
			const safe = redactValue({ ...wrapped, data }, options);
			if (isRecord(safe)) {
				const full =
					parsed.explicitJson === true
						? stringify(safe, true)
						: formatJsonEnvelopeText(proc, parsed, envelope, ok, safe.data);
				return { envelope, data: safe.data, ok, full };
			}
		}
	}
	const data = redactValue(envelope?.data, options);
	const full =
		error === undefined
			? formatJsonEnvelopeText(proc, parsed, envelope, ok, data)
			: redactText(error);
	return { envelope, data, ok, full };
}

export function renderBrowser(
	proc: RunProcessResult,
	parsed: ParsedArgv,
	session?: string,
): BrowserRender {
	const { envelope, data, ok, full } = renderEnvelope(proc, parsed);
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
	} else if (isJson(data)) {
		structured.data = data;
	} else {
		structured.text = full;
	}
	return {
		full,
		inline,
		ok,
		structured,
		attachmentData: parsed.command === "batch" ? batchResults(data) : structured.data,
	};
}
