import { DEFAULT_MAX_BYTES } from "./pi-host.js";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { approvalFromResult } from "../../../src/portable/approval.js";
import {
	JsonDocument as Document,
	SPILL_BLOCK_BYTES as BLOCK,
	type Span,
	isStructuredJsonEnvelopeText,
	readRedactedCommandSummary,
	readRedactedStringPrefix,
	readSmallStringArray,
} from "./json-document.js";
import type { FileOutput, SpillResult } from "./process.js";
import { redactChunks } from "../../../src/portable/redact.js";
import { UNWRAP_TEXT_KEYS, hasText } from "../../../src/portable/browser-output.js";
import { type SpillWriteResult, writeSpillStream } from "./spill-write.js";
import {
	type Approval,
	batchTabAction,
	classifyTabAction,
	hasTabGoneText,
	readApproval,
	type TabSyncAction,
	type TabSyncEvent,
} from "../../../src/portable/tab-sync.js";

const MAX_BATCH_FAILURE_SUMMARIES = 20;
const MAX_BATCH_ERROR_SUMMARY_CHARS = 500;

function hasOutput(value: string | FileOutput): boolean {
	return typeof value === "string" ? value.length > 0 : value.bytes > 0;
}

interface OverflowOptions {
	readonly json: boolean;
	readonly explicitJson: boolean;
	readonly cwd: string;
	readonly command?: string;
	readonly subcommand?: string;
	readonly batchCommands?: readonly ParsedArgv[];
	readonly outputPath?: string;
	readonly screenshot?: (path: string | undefined, batch: boolean) => string | undefined;
	readonly maxScreenshots: number;
}

function selectOverflowSource(
	stdout: string | FileOutput,
	stderr: string | FileOutput,
	exitCode: number,
	options: OverflowOptions,
): FileOutput | undefined {
	let source: string | FileOutput = hasOutput(stdout) ? stdout : stderr;
	if (
		options.json &&
		exitCode !== 0 &&
		!options.explicitJson &&
		hasOutput(stderr) &&
		typeof stdout === "string"
	) {
		// Intact JSON object/array envelopes take precedence over diagnostic stderr.
		if (isStructuredJsonEnvelopeText(stdout)) {
			return undefined;
		}
		source = stderr;
	}
	return typeof source === "string" ? undefined : source;
}

function resolveScreenshotFromSpan(
	doc: Document,
	data: Span,
	batch: boolean,
	options: OverflowOptions,
): string | undefined {
	if (!options.screenshot) {
		return undefined;
	}
	const changed = doc.field(data, "changed");
	if (changed && doc.byte(changed.start) === 102) {
		return undefined;
	}
	const path = doc.field(data, "path");
	// Only a real filesystem path can refer to a screenshot; do not materialize arbitrary data.
	const name =
		path && doc.byte(path.start) === 34 && path.end - path.start <= BLOCK
			? doc.readString(path)
			: undefined;
	return options.screenshot(name, batch);
}

function unwrapSingleTextField(doc: Document, data: Span | undefined): Span | undefined {
	if (!data || doc.byte(data.start) !== 123) {
		return data;
	}
	let single: Span | undefined;
	for (const { key, value } of doc.members(data)) {
		if (key === "lifecycle") {
			continue;
		}
		if (
			single !== undefined ||
			!hasText(key) ||
			!UNWRAP_TEXT_KEYS.has(key) ||
			doc.byte(value.start) !== 34
		) {
			return data;
		}
		single = value;
	}
	return single ?? data;
}

function lifecycleStripPredicate(
	doc: Document,
	data: Span | undefined,
	command: string | undefined,
	root?: Span,
): ((span: Span) => boolean) | undefined {
	if (data === undefined && root === undefined) {
		return undefined;
	}
	const boundaries = new Set<string>();
	const add = (span: Span | undefined): void => {
		if (span !== undefined && doc.byte(span.start) === 123) {
			boundaries.add(`${span.start}:${span.end}`);
		}
	};
	add(root);
	const addStep = (step: Span): void => {
		add(step);
		const result = doc.field(step, "result");
		if (result !== undefined && doc.byte(result.start) === 123) {
			add(result);
			add(doc.field(result, "data"));
		}
		add(doc.field(step, "data"));
	};
	add(data);
	if (data !== undefined && command === "batch") {
		if (doc.byte(data.start) === 91) {
			for (const { value } of doc.members(data)) {
				addStep(value);
			}
		} else if (doc.byte(data.start) === 123) {
			const results = doc.field(data, "results");
			if (results !== undefined && doc.byte(results.start) === 91) {
				for (const { value } of doc.members(results)) {
					addStep(value);
				}
			}
		}
	}
	return boundaries.size > 0
		? (span: Span) => boundaries.has(`${span.start}:${span.end}`)
		: undefined;
}

function renderValueBody(
	doc: Document,
	rendered: Span | undefined,
	preRendered?: Iterable<string>,
	stripLifecycle?: (span: Span) => boolean,
): Iterable<string> {
	if (!rendered || doc.byte(rendered.start) === 110) {
		return ["OK"];
	}
	if (doc.byte(rendered.start) === 34) {
		return rendered.end - rendered.start === 2
			? ["(empty)"]
			: redactChunks(doc.chunks(rendered, true));
	}
	return preRendered ?? doc.json(rendered, false, false, undefined, stripLifecycle);
}

function withWarningPrefix(
	doc: Document,
	warning: Span | undefined,
	body: Iterable<string>,
): Iterable<string> {
	if (!warning || doc.byte(warning.start) !== 34 || warning.end - warning.start <= 2) {
		return body;
	}
	return (function* (): Generator<string> {
		yield "Warning: ";
		yield* redactChunks(doc.chunks(warning, true));
		yield "\n";
		yield* body;
	})();
}

function isNonEmptyJsonString(doc: Document, span: Span | undefined): span is Span {
	return span !== undefined && doc.byte(span.start) === 34 && span.end - span.start > 2;
}

function isJsonBool(doc: Document, span: Span | undefined, expected: boolean): boolean {
	return span !== undefined && doc.byte(span.start) === (expected ? 116 : 102);
}

function readSmallJsonString(
	doc: Document,
	span: Span | undefined,
	maxBytes = 256,
): string | undefined {
	if (!isNonEmptyJsonString(doc, span) || span.end - span.start > maxBytes) {
		return undefined;
	}
	return doc.readString(span);
}

function spilledBatchTabAction(
	doc: Document,
	step: Span,
	options: OverflowOptions,
): TabSyncAction | undefined {
	const command = readSmallStringArray(doc, doc.field(step, "command"));
	const index = doc.field(step, "index");
	return batchTabAction(
		{
			command,
			index:
				index !== undefined && index.end - index.start <= BLOCK
					? Number(doc.readBlock(index))
					: undefined,
		},
		options.batchCommands,
	);
}

function isUnexpectedLocalBrowserInData(doc: Document, data: Span | undefined): boolean {
	if (!data || doc.byte(data.start) !== 123) {
		return false;
	}
	const lifecycle = doc.field(data, "lifecycle");
	if (!lifecycle || doc.byte(lifecycle.start) !== 123) {
		return false;
	}
	if (isJsonBool(doc, doc.field(lifecycle, "relaunchedBrowser"), true)) {
		return false;
	}
	return (
		isJsonBool(doc, doc.field(lifecycle, "launched"), true) ||
		isJsonBool(doc, doc.field(lifecycle, "reused"), false)
	);
}

function formatBatchStepFailureSummary(doc: Document, step: Span, stepNumber: number): string {
	const cmdSummary = readRedactedCommandSummary(doc, doc.field(step, "command"));
	const cmdLabel = cmdSummary !== undefined ? ` (${cmdSummary})` : "";
	const errSpan = doc.field(step, "error");
	const redactedErr = isNonEmptyJsonString(doc, errSpan)
		? readRedactedStringPrefix(doc, errSpan, MAX_BATCH_ERROR_SUMMARY_CHARS)
		: "";
	const errText = redactedErr.length > 0 ? redactedErr : "Step failed";
	return `- Step ${stepNumber}${cmdLabel}: ${errText}`;
}

function extractTabUpdateFromDataSpan(
	doc: Document,
	dataSpan: Span | undefined,
	action: TabSyncAction | undefined,
): TabSyncEvent | undefined {
	if (action === undefined || !dataSpan || doc.byte(dataSpan.start) !== 123) {
		return undefined;
	}
	const targetId = readSmallJsonString(doc, doc.field(dataSpan, "targetId"));
	return targetId !== undefined ? { action, targetId } : undefined;
}

function withBatchFailureHeader(
	failureLines: readonly string[],
	body: Iterable<string>,
): Iterable<string> {
	const header =
		failureLines.length > 0
			? `One or more batch steps failed:\n${failureLines.join("\n")}\n\n`
			: "One or more batch steps failed.\n\n";
	return (function* (): Generator<string> {
		yield header;
		yield* body;
	})();
}

type OverflowStructuredSpec =
	| { readonly kind: "data"; readonly value: unknown }
	| { readonly kind: "batchFromHead" }
	| { readonly kind: "textFromHead" }
	| { readonly kind: "oversized" };

function readBoundedJsonData(
	doc: Document,
	span: Span,
	maxBytes: number,
	retainChunks: boolean,
	stripLifecycle?: (span: Span) => boolean,
): { readonly spec: OverflowStructuredSpec; readonly chunks?: Iterable<string> } {
	const iter = doc.json(span, false, false, undefined, stripLifecycle);
	let bytes = 0;
	const parts: string[] = [];
	// Use manual iteration so early return does not invoke iter.return() and truncate the stream.
	for (let step = iter.next(); step.done !== true; step = iter.next()) {
		bytes += Buffer.byteLength(step.value, "utf8");
		parts.push(step.value);
		if (bytes > maxBytes) {
			return retainChunks
				? {
						spec: { kind: "oversized" },
						chunks: (function* (): Generator<string> {
							yield* parts;
							yield* iter;
						})(),
					}
				: { spec: { kind: "oversized" } };
		}
	}
	const joined = parts.join("");
	let spec: OverflowStructuredSpec;
	try {
		spec = { kind: "data", value: JSON.parse(joined) };
	} catch {
		spec = { kind: "oversized" };
	}
	return retainChunks ? { spec, chunks: [joined] } : { spec };
}

interface RenderedOverflow {
	readonly tabGone?: boolean;
	readonly partialBatch?: boolean;
	readonly ok: boolean;
	readonly content: Iterable<string>;
	readonly screenshots: string[];
	readonly errorCode?: string;
	readonly unexpectedLocalBrowser?: boolean;
	readonly tabUpdates?: TabSyncEvent[];
	readonly approval?: Approval;
	readonly confirmation?: Record<string, unknown>;
	readonly structured?: OverflowStructuredSpec;
}

interface BatchStepFinding {
	readonly tabGone?: boolean;
	readonly failed: boolean;
	readonly errorCode?: string;
	readonly failureLine?: string;
	readonly unexpectedLocalBrowser: boolean;
	readonly tabUpdate?: TabSyncEvent;
	readonly approval?: Approval;
	readonly screenshot?: string;
}

function readSpilledApproval(
	doc: Document,
	data: Span | undefined,
	tabAction?: TabSyncAction,
): Approval | undefined {
	if (data === undefined || !isJsonBool(doc, doc.field(data, "confirmation_required"), true)) {
		return undefined;
	}
	const approval = readApproval({
		confirmation_required: true,
		confirmation_id: readSmallJsonString(doc, doc.field(data, "confirmation_id")),
		action: readSmallJsonString(doc, doc.field(data, "action")),
	});
	return approval !== undefined && tabAction !== undefined ? { ...approval, tabAction } : approval;
}

function readSpilledConfirmation(
	doc: Document,
	data: Span | undefined,
): Record<string, unknown> | undefined {
	if (data === undefined) {
		return undefined;
	}
	const action = readSmallJsonString(doc, doc.field(data, "action"));
	if (isJsonBool(doc, doc.field(data, "denied"), true)) {
		return { action, denied: true };
	}
	const result = doc.field(data, "result");
	if (result === undefined || !isJsonBool(doc, doc.field(data, "confirmed"), true)) {
		return undefined;
	}
	// The replay payload can be large; ownership only needs its ID, status and small metadata.
	const replayData = doc.field(result, "data");
	const approval = readSpilledApproval(doc, replayData);
	return {
		action,
		confirmed: true,
		result: {
			id: readSmallJsonString(doc, doc.field(result, "id")),
			success: isJsonBool(doc, doc.field(result, "success"), true),
			data: {
				...(approval !== undefined
					? { confirmation_required: true, confirmation_id: approval.id, action: approval.action }
					: {}),
				targetId:
					replayData === undefined
						? undefined
						: readSmallJsonString(doc, doc.field(replayData, "targetId")),
			},
		},
	};
}

function failureMetadata(
	doc: Document,
	span: Span | undefined,
	code?: string,
): Pick<RenderedOverflow, "errorCode" | "tabGone"> {
	let tabGone = code === "tab_gone";
	let errorCode = code;
	if (span !== undefined) {
		let tail = "";
		for (const chunk of doc.chunks(span, doc.byte(span.start) === 34)) {
			const piece = tail + chunk;
			if (hasTabGoneText(piece)) {
				tabGone = true;
			}
			if (/\boutcome_unknown\b/u.test(piece)) {
				errorCode = "outcome_unknown";
			}
			tail = piece.slice(-16);
		}
	}
	return { ...(tabGone ? { tabGone } : {}), ...(errorCode === undefined ? {} : { errorCode }) };
}

function inspectBatchStep(
	doc: Document,
	step: Span,
	stepNumber: number,
	options: OverflowOptions,
	captureFailureSummary: boolean,
): BatchStepFinding {
	const result = doc.field(step, "result") ?? doc.field(step, "data");
	const unexpectedLocalBrowser = isUnexpectedLocalBrowserInData(doc, result);
	const failed =
		isNonEmptyJsonString(doc, doc.field(step, "error")) ||
		isJsonBool(doc, doc.field(step, "success"), false);
	if (failed) {
		const errorCode = readSmallJsonString(doc, doc.field(step, "code"));
		const failure = failureMetadata(doc, doc.field(step, "error"), errorCode);
		return {
			failed: true,
			unexpectedLocalBrowser,
			...failure,
			...(failure.tabGone === true ? { tabUpdate: { action: "gone" } } : {}),
			...(captureFailureSummary
				? { failureLine: formatBatchStepFailureSummary(doc, step, stepNumber) }
				: {}),
		};
	}
	const tabAction = spilledBatchTabAction(doc, step, options);
	const tabUpdate = extractTabUpdateFromDataSpan(doc, result, tabAction);
	const approval =
		readSpilledApproval(doc, result, tabAction) ?? readSpilledApproval(doc, step, tabAction);
	const screenshot = result ? resolveScreenshotFromSpan(doc, result, true, options) : undefined;
	return {
		failed: false,
		unexpectedLocalBrowser,
		...(tabUpdate !== undefined ? { tabUpdate } : {}),
		...(approval !== undefined ? { approval } : {}),
		...(hasText(screenshot) ? { screenshot } : {}),
	};
}

function collectBatchFindings(
	doc: Document,
	root: Span,
	options: OverflowOptions,
): BatchStepFinding[] {
	const findings: BatchStepFinding[] = [];
	let failureSummaries = 0;
	let stepNumber = 0;
	for (const { value } of doc.members(root)) {
		stepNumber += 1;
		const finding = inspectBatchStep(
			doc,
			value,
			stepNumber,
			options,
			failureSummaries < MAX_BATCH_FAILURE_SUMMARIES,
		);
		if (finding.failureLine !== undefined) {
			failureSummaries += 1;
		}
		findings.push(finding);
	}
	return findings;
}

function batchMetadata(
	findings: readonly BatchStepFinding[],
): Pick<
	RenderedOverflow,
	"errorCode" | "unexpectedLocalBrowser" | "approval" | "tabUpdates" | "tabGone" | "partialBatch"
> {
	const approval = findings.findLast((finding) => finding.approval !== undefined)?.approval;
	const errorCode =
		findings.find((f) => f.errorCode === "outcome_unknown")?.errorCode ??
		findings.find((f) => f.failed && f.errorCode !== undefined)?.errorCode;
	const unexpectedLocalBrowser = findings.some((f) => f.unexpectedLocalBrowser);
	const tabUpdates = findings.flatMap((f) => (f.tabUpdate !== undefined ? [f.tabUpdate] : []));
	return {
		...(errorCode !== undefined ? { errorCode } : {}),
		...(unexpectedLocalBrowser ? { unexpectedLocalBrowser: true } : {}),
		...(tabUpdates.length > 0 ? { tabUpdates } : {}),
		...(findings.some((f) => f.tabGone === true) ? { tabGone: true } : {}),
		...(findings.length > 1 ? { partialBatch: true } : {}),
		...(approval !== undefined ? { approval } : {}),
	};
}

function renderBatchOverflow(
	doc: Document,
	root: Span,
	options: OverflowOptions,
	initialOk: boolean,
): RenderedOverflow {
	const findings = collectBatchFindings(doc, root, options);
	const ok = initialOk && findings.every((f) => !f.failed);
	const failureLines = findings.flatMap((f) =>
		f.failureLine !== undefined ? [f.failureLine] : [],
	);
	const screenshots = ok
		? [
				...new Set(findings.flatMap((f) => (f.screenshot !== undefined ? [f.screenshot] : []))),
			].slice(0, options.maxScreenshots)
		: [];
	const stripLifecycle = lifecycleStripPredicate(doc, root, options.command);
	const content =
		!ok && !options.explicitJson
			? withBatchFailureHeader(
					failureLines,
					doc.json(root, false, false, undefined, stripLifecycle),
				)
			: doc.json(root, false, false, undefined, stripLifecycle);
	return {
		ok,
		content,
		screenshots,
		...batchMetadata(findings),
		...(ok ? { structured: { kind: "batchFromHead" } } : {}),
	};
}

function selectObjectOverflowContent(
	doc: Document,
	root: Span,
	options: OverflowOptions,
	state: {
		readonly ok: boolean;
		readonly hasStderr: boolean;
		readonly fallback: Iterable<string>;
		readonly data: Span | undefined;
		readonly unwrapped: Span | undefined;
		readonly preRenderedData: Iterable<string> | undefined;
		readonly stripLifecycle: ((span: Span) => boolean) | undefined;
	},
): Iterable<string> {
	if (options.explicitJson) {
		return state.data !== undefined && state.preRenderedData !== undefined
			? doc.json(
					root,
					false,
					false,
					{
						key: "data",
						span: state.data,
						chunks: state.preRenderedData,
					},
					state.stripLifecycle,
				)
			: doc.json(root, false, false, undefined, state.stripLifecycle);
	}
	const error = doc.field(root, "error");
	if (!state.ok && error && doc.byte(error.start) === 34) {
		return redactChunks(doc.chunks(error, true));
	}
	if (state.ok || !state.hasStderr) {
		const body = renderValueBody(doc, state.unwrapped, state.preRenderedData, state.stripLifecycle);
		return withWarningPrefix(doc, doc.field(root, "warning"), body);
	}
	return state.fallback;
}

function collectObjectScreenshot(
	doc: Document,
	data: Span | undefined,
	ok: boolean,
	options: OverflowOptions,
): string[] {
	if (!ok || !data || options.maxScreenshots <= 0) {
		return [];
	}
	const resolved = resolveScreenshotFromSpan(doc, data, false, options);
	return hasText(resolved) ? [resolved] : [];
}

function resolveObjectStructuredData(
	doc: Document,
	data: Span | undefined,
	ok: boolean,
	retainChunks: boolean,
	stripLifecycle?: (span: Span) => boolean,
): { readonly spec?: OverflowStructuredSpec; readonly chunks?: Iterable<string> } {
	if (!ok) {
		return {};
	}
	if (data === undefined) {
		return { spec: { kind: "textFromHead" } };
	}
	return readBoundedJsonData(doc, data, DEFAULT_MAX_BYTES, retainChunks, stripLifecycle);
}

function buildNonEnvelopeOverflow(initial: {
	readonly ok: boolean;
	readonly content: Iterable<string>;
}): RenderedOverflow {
	return {
		ok: initial.ok,
		content: initial.content,
		screenshots: [],
		...(initial.ok ? { structured: { kind: "textFromHead" } } : {}),
	};
}

function readSpilledApprovalFields(
	doc: Document,
	data: Span | undefined,
	tabAction: TabSyncAction | undefined,
	command: string | undefined,
): Pick<RenderedOverflow, "approval" | "confirmation"> {
	const confirmation =
		command === "confirm" || command === "deny" ? readSpilledConfirmation(doc, data) : undefined;
	const approval =
		readSpilledApproval(doc, data, tabAction) ?? approvalFromResult(confirmation?.result);
	return {
		...(approval !== undefined ? { approval } : {}),
		...(confirmation !== undefined ? { confirmation } : {}),
	};
}

function shouldRetainDataChunks(
	doc: Document,
	data: Span | undefined,
	unwrapped: Span | undefined,
	ok: boolean,
	explicitJson: boolean,
): boolean {
	if (!ok || data === undefined) {
		return false;
	}
	if (explicitJson) {
		return true;
	}
	const byte = doc.byte(data.start);
	return unwrapped === data && byte !== 34 && byte !== 110;
}

function buildObjectContentAndStructured(
	doc: Document,
	root: Span,
	data: Span | undefined,
	options: OverflowOptions,
	state: { readonly ok: boolean; readonly hasStderr: boolean; readonly fallback: Iterable<string> },
): { readonly content: Iterable<string>; readonly structured?: OverflowStructuredSpec } {
	const unwrapped =
		!options.explicitJson && (state.ok || !state.hasStderr)
			? unwrapSingleTextField(doc, data)
			: undefined;
	const retainChunks = shouldRetainDataChunks(doc, data, unwrapped, state.ok, options.explicitJson);
	const stripLifecycle = lifecycleStripPredicate(doc, data, options.command, root);
	const { spec: structured, chunks: dataChunks } = resolveObjectStructuredData(
		doc,
		data,
		state.ok,
		retainChunks,
		stripLifecycle,
	);
	const content = selectObjectOverflowContent(doc, root, options, {
		...state,
		data,
		unwrapped,
		preRenderedData: dataChunks,
		stripLifecycle,
	});
	return { content, ...(structured !== undefined ? { structured } : {}) };
}

function renderObjectBatchOverflow(
	doc: Document,
	root: Span,
	data: Span | undefined,
	batchResults: Span,
	options: OverflowOptions,
	initial: { readonly ok: boolean; readonly content: Iterable<string> },
	success: Span,
): RenderedOverflow {
	const findings = collectBatchFindings(doc, batchResults, options);
	const ok =
		initial.ok && doc.byte(success.start) === 116 && findings.every((finding) => !finding.failed);
	const failureLines = findings.flatMap((finding) =>
		finding.failureLine !== undefined ? [finding.failureLine] : [],
	);
	const screenshots = ok
		? [
				...new Set(
					findings.flatMap((finding) =>
						finding.screenshot !== undefined ? [finding.screenshot] : [],
					),
				),
			].slice(0, options.maxScreenshots)
		: [];
	const stripLifecycle = lifecycleStripPredicate(doc, data, options.command, root);
	const body = options.explicitJson
		? doc.json(root, false, false, undefined, stripLifecycle)
		: doc.json(data !== undefined ? data : root, false, false, undefined, stripLifecycle);
	const envelopeErrorSpan = ok ? undefined : doc.field(root, "error");
	const envelopeError = isNonEmptyJsonString(doc, envelopeErrorSpan)
		? readRedactedStringPrefix(doc, envelopeErrorSpan, MAX_BATCH_ERROR_SUMMARY_CHARS)
		: undefined;
	const content =
		!ok && !options.explicitJson
			? (function* (): Generator<string> {
					if (hasText(envelopeError)) {
						yield `Error: ${envelopeError}\n\n`;
					}
					yield* withBatchFailureHeader(failureLines, body);
				})()
			: body;
	return {
		ok,
		content,
		screenshots,
		...batchMetadata(findings),
		...failureMetadata(doc, envelopeErrorSpan, readSmallJsonString(doc, doc.field(root, "code"))),
		...(ok ? { structured: { kind: "batchFromHead" } } : {}),
	};
}

function renderObjectSingleOverflow(
	doc: Document,
	root: Span,
	data: Span | undefined,
	options: OverflowOptions,
	initial: { readonly ok: boolean; readonly content: Iterable<string> },
	success: Span,
	hasStderr: boolean,
): RenderedOverflow {
	const ok = initial.ok && doc.byte(success.start) === 116;
	const errorCode = readSmallJsonString(doc, doc.field(root, "code"));
	const unexpectedLocalBrowser = isUnexpectedLocalBrowserInData(doc, data);
	const tabAction = classifyTabAction(options.command, options.subcommand);
	const tabUpdate =
		ok && data !== undefined ? extractTabUpdateFromDataSpan(doc, data, tabAction) : undefined;
	const screenshots = collectObjectScreenshot(doc, data, ok, options);
	const { content, structured } = buildObjectContentAndStructured(doc, root, data, options, {
		ok,
		hasStderr,
		fallback: initial.content,
	});
	return {
		ok,
		content,
		screenshots,
		...readSpilledApprovalFields(doc, data, tabAction, options.command),
		...failureMetadata(doc, ok ? undefined : doc.field(root, "error"), errorCode),
		...(unexpectedLocalBrowser ? { unexpectedLocalBrowser: true } : {}),
		...(tabUpdate !== undefined ? { tabUpdates: [tabUpdate] } : {}),
		...(structured !== undefined ? { structured } : {}),
	};
}

function renderObjectOverflow(
	doc: Document,
	root: Span,
	options: OverflowOptions,
	hasStderr: boolean,
	initial: { readonly ok: boolean; readonly content: Iterable<string> },
): RenderedOverflow {
	const success = doc.field(root, "success");
	if (!success || ![116, 102].includes(doc.byte(success.start))) {
		return buildNonEnvelopeOverflow(initial);
	}
	const data = doc.field(root, "data");
	const batchResults =
		options.command === "batch" && data !== undefined ? doc.field(data, "results") : undefined;
	if (batchResults !== undefined && doc.byte(batchResults.start) === 91) {
		return renderObjectBatchOverflow(doc, root, data, batchResults, options, initial, success);
	}
	return renderObjectSingleOverflow(doc, root, data, options, initial, success, hasStderr);
}

function resolveInitialOverflowContent(
	doc: Document,
	source: FileOutput,
	stderr: string | FileOutput,
	ok: boolean,
	options: OverflowOptions,
): Iterable<string> {
	if (!ok && !options.explicitJson && options.json && hasOutput(stderr) && source !== stderr) {
		return typeof stderr === "string"
			? redactChunks([stderr.trim()])
			: redactChunks(new Document(stderr).chunks({ start: 0, end: stderr.bytes }));
	}
	return redactChunks(doc.chunks({ start: 0, end: source.bytes }));
}

function tryRenderJsonOverflow(
	doc: Document,
	stderr: string | FileOutput,
	options: OverflowOptions,
	initial: { readonly ok: boolean; readonly content: Iterable<string> },
): RenderedOverflow {
	const start = doc.space(0);
	if (!options.json || (doc.byte(start) !== 123 && doc.byte(start) !== 91)) {
		return {
			...buildNonEnvelopeOverflow(initial),
			...(!initial.ok ? failureMetadata(doc, { start: 0, end: doc.file.bytes }) : {}),
		};
	}
	try {
		const root = doc.span(start);
		return doc.byte(start) === 91
			? renderBatchOverflow(doc, root, options, initial.ok)
			: renderObjectOverflow(doc, root, options, hasOutput(stderr), initial);
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
		return buildNonEnvelopeOverflow(initial);
	}
}

function resolveSpillStructuredFields(
	spec: OverflowStructuredSpec | undefined,
	written: { readonly bytes: number; readonly head: string },
): Pick<SpillResult, "hasStructuredData" | "structuredData" | "structuredText"> {
	if (!spec || spec.kind === "oversized") {
		return {};
	}
	if (spec.kind === "data") {
		return { hasStructuredData: true, structuredData: spec.value };
	}
	if (written.bytes > DEFAULT_MAX_BYTES) {
		return {};
	}
	if (spec.kind === "batchFromHead") {
		try {
			const parsed: unknown = JSON.parse(written.head);
			return { hasStructuredData: true, structuredData: parsed };
		} catch {
			return {};
		}
	}
	return { structuredText: written.head.trim() };
}

function spillWriteMetadata(
	rendered: RenderedOverflow,
	written: SpillWriteResult,
): Pick<
	SpillResult,
	"path" | "saveError" | "saveTarget" | "errorCode" | "unexpectedLocalBrowser" | "tabUpdates"
> {
	return {
		...(written.path !== undefined ? { path: written.path } : {}),
		...(written.saveError !== undefined ? { saveError: written.saveError } : {}),
		...(written.saveTarget !== undefined ? { saveTarget: written.saveTarget } : {}),
		...(rendered.errorCode !== undefined ? { errorCode: rendered.errorCode } : {}),
		...(rendered.unexpectedLocalBrowser === true ? { unexpectedLocalBrowser: true } : {}),
		...(rendered.tabUpdates !== undefined ? { tabUpdates: rendered.tabUpdates } : {}),
	};
}

function buildSpillResultRecord(
	rendered: RenderedOverflow,
	written: SpillWriteResult,
): SpillResult {
	const structuredFields = rendered.ok
		? resolveSpillStructuredFields(rendered.structured, written)
		: {};
	return {
		ok: rendered.ok,
		bytes: written.bytes,
		lines: written.lines,
		head: written.head,
		...spillWriteMetadata(rendered, written),
		...(rendered.tabGone === true ? { tabGone: true } : {}),
		...(rendered.partialBatch === true ? { partialBatch: true } : {}),
		...(rendered.approval !== undefined ? { approval: rendered.approval } : {}),
		...(rendered.confirmation !== undefined ? { confirmation: rendered.confirmation } : {}),
		...(rendered.ok && rendered.screenshots.length > 0
			? { screenshots: rendered.screenshots }
			: {}),
		...structuredFields,
	};
}

export function renderOverflow(
	stdout: string | FileOutput,
	stderr: string | FileOutput,
	exitCode: number,
	options: OverflowOptions,
): SpillResult | undefined {
	const source = selectOverflowSource(stdout, stderr, exitCode, options);
	if (!source) {
		return undefined;
	}
	const doc = new Document(source);
	const initialOk = exitCode === 0;
	const initialContent = resolveInitialOverflowContent(doc, source, stderr, initialOk, options);
	const rendered = tryRenderJsonOverflow(doc, stderr, options, {
		ok: initialOk,
		content: initialContent,
	});
	const forceKeep = rendered.ok && rendered.structured?.kind === "oversized";
	const written = writeSpillStream(rendered.content, options.cwd, options.outputPath, forceKeep);
	return buildSpillResultRecord(rendered, written);
}
