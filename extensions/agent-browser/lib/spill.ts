import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "./pi-host.js";
import { parseArgv } from "./argv.js";
import { resolvePathSafe } from "./config.js";
import {
	JsonDocument as Document,
	SPILL_BLOCK_BYTES as BLOCK,
	type Span,
	readRedactedCommandSummary,
	readRedactedStringPrefix,
	readSmallStringArray,
} from "./json-document.js";
import type { FileOutput, SpillResult } from "./process.js";
import { redactChunks } from "./redact.js";
import { type Approval, classifyTabAction, readApproval, type TabSyncUpdate } from "./tab-sync.js";

const UNWRAP_TEXT_KEYS = new Set(["snapshot", "text", "html", "url", "title"]);
const MAX_BATCH_FAILURE_SUMMARIES = 20;
const MAX_BATCH_ERROR_SUMMARY_CHARS = 500;

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

function hasOutput(value: string | FileOutput): boolean {
	return typeof value === "string" ? value.length > 0 : value.bytes > 0;
}

interface OverflowOptions {
	readonly json: boolean;
	readonly explicitJson: boolean;
	readonly cwd: string;
	readonly command?: string;
	readonly subcommand?: string;
	readonly outputPath?: string;
	readonly screenshot?: (path: string | undefined, batch: boolean) => string | undefined;
	readonly maxScreenshots: number;
}

function hasJsonEnvelopeError(stdout: string): boolean {
	try {
		const envelope: unknown = JSON.parse(stdout);
		return (
			typeof envelope === "object" &&
			envelope !== null &&
			"error" in envelope &&
			typeof envelope.error === "string" &&
			envelope.error.length > 0
		);
	} catch {
		return false;
	}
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
		// A normal-sized JSON error envelope still takes precedence over diagnostic stderr.
		if (hasJsonEnvelopeError(stdout)) {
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

function renderValueBody(
	doc: Document,
	rendered: Span | undefined,
	preRendered?: Iterable<string>,
): Iterable<string> {
	if (!rendered || doc.byte(rendered.start) === 110) {
		return ["OK"];
	}
	if (doc.byte(rendered.start) === 34) {
		return rendered.end - rendered.start === 2
			? ["(empty)"]
			: redactChunks(doc.chunks(rendered, true));
	}
	return preRendered ?? doc.json(rendered);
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

function readSmallCommandTokens(doc: Document, step: Span): string[] | undefined {
	return readSmallStringArray(doc, doc.field(step, "command"));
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
	command: string | undefined,
	subcommand: string | undefined,
): TabSyncUpdate | undefined {
	const action = classifyTabAction(command, subcommand);
	if (action === undefined || !dataSpan || doc.byte(dataSpan.start) !== 123) {
		return undefined;
	}
	const targetId = readSmallJsonString(doc, doc.field(dataSpan, "targetId"));
	return targetId !== undefined ? { action, targetId } : undefined;
}

function extractBatchStepTabUpdateFromDoc(
	doc: Document,
	step: Span,
	resultSpan: Span | undefined,
): TabSyncUpdate | undefined {
	if (!resultSpan || doc.byte(resultSpan.start) !== 123) {
		return undefined;
	}
	const cmdTokens = readSmallCommandTokens(doc, step);
	if (cmdTokens === undefined) {
		return undefined;
	}
	const parsedStep = parseArgv(cmdTokens);
	return extractTabUpdateFromDataSpan(doc, resultSpan, parsedStep.command, parsedStep.subcommand);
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
): { readonly spec: OverflowStructuredSpec; readonly chunks?: Iterable<string> } {
	const iter = doc.json(span);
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
	readonly ok: boolean;
	readonly content: Iterable<string>;
	readonly screenshots: string[];
	readonly errorCode?: string;
	readonly unexpectedLocalBrowser?: boolean;
	readonly tabUpdates?: TabSyncUpdate[];
	readonly approval?: Approval;
	readonly confirmation?: Record<string, unknown>;
	readonly structured?: OverflowStructuredSpec;
}

interface BatchStepFinding {
	readonly failed: boolean;
	readonly errorCode?: string;
	readonly failureLine?: string;
	readonly unexpectedLocalBrowser: boolean;
	readonly tabUpdate?: TabSyncUpdate;
	readonly approval?: Approval;
	readonly screenshot?: string;
}

function readSpilledApproval(doc: Document, data: Span | undefined): Approval | undefined {
	if (data === undefined || !isJsonBool(doc, doc.field(data, "confirmation_required"), true)) {
		return undefined;
	}
	return readApproval({
		confirmation_required: true,
		confirmation_id: readSmallJsonString(doc, doc.field(data, "confirmation_id")),
		action: readSmallJsonString(doc, doc.field(data, "action")),
	});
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
			data:
				approval !== undefined
					? { confirmation_required: true, confirmation_id: approval.id, action: approval.action }
					: {
							targetId:
								replayData === undefined
									? undefined
									: readSmallJsonString(doc, doc.field(replayData, "targetId")),
						},
		},
	};
}

function inspectBatchStep(
	doc: Document,
	step: Span,
	stepNumber: number,
	options: OverflowOptions,
	captureFailureSummary: boolean,
): BatchStepFinding {
	const result = doc.field(step, "result");
	const unexpectedLocalBrowser = isUnexpectedLocalBrowserInData(doc, result);
	const failed =
		isNonEmptyJsonString(doc, doc.field(step, "error")) ||
		isJsonBool(doc, doc.field(step, "success"), false);
	if (failed) {
		const errorCode = readSmallJsonString(doc, doc.field(step, "code"));
		return {
			failed: true,
			unexpectedLocalBrowser,
			...(errorCode !== undefined ? { errorCode } : {}),
			...(captureFailureSummary
				? { failureLine: formatBatchStepFailureSummary(doc, step, stepNumber) }
				: {}),
		};
	}
	const tabUpdate = extractBatchStepTabUpdateFromDoc(doc, step, result);
	const approval = readSpilledApproval(doc, result);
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
): Pick<RenderedOverflow, "errorCode" | "unexpectedLocalBrowser" | "approval" | "tabUpdates"> {
	const approval = findings.findLast((finding) => finding.approval !== undefined)?.approval;
	const errorCode = findings.find((f) => f.failed && f.errorCode !== undefined)?.errorCode;
	const unexpectedLocalBrowser = findings.some((f) => f.unexpectedLocalBrowser);
	const tabUpdates = findings.flatMap((f) => (f.tabUpdate !== undefined ? [f.tabUpdate] : []));
	return {
		...(errorCode !== undefined ? { errorCode } : {}),
		...(unexpectedLocalBrowser ? { unexpectedLocalBrowser: true } : {}),
		...(tabUpdates.length > 0 ? { tabUpdates } : {}),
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
	const content =
		!ok && !options.explicitJson
			? withBatchFailureHeader(failureLines, doc.json(root))
			: doc.json(root);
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
	},
): Iterable<string> {
	if (options.explicitJson) {
		return state.data !== undefined && state.preRenderedData !== undefined
			? doc.json(root, false, false, {
					key: "data",
					span: state.data,
					chunks: state.preRenderedData,
				})
			: doc.json(root);
	}
	const error = doc.field(root, "error");
	if (!state.ok && error && doc.byte(error.start) === 34) {
		return redactChunks(doc.chunks(error, true));
	}
	if (state.ok || !state.hasStderr) {
		const body = renderValueBody(doc, state.unwrapped, state.preRenderedData);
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
): { readonly spec?: OverflowStructuredSpec; readonly chunks?: Iterable<string> } {
	if (!ok) {
		return {};
	}
	if (data === undefined) {
		return { spec: { kind: "textFromHead" } };
	}
	return readBoundedJsonData(doc, data, DEFAULT_MAX_BYTES, retainChunks);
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
): Pick<RenderedOverflow, "approval" | "confirmation"> {
	const approval = readSpilledApproval(doc, data);
	const confirmation = readSpilledConfirmation(doc, data);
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
	const { spec: structured, chunks: dataChunks } = resolveObjectStructuredData(
		doc,
		data,
		state.ok,
		retainChunks,
	);
	const content = selectObjectOverflowContent(doc, root, options, {
		...state,
		data,
		unwrapped,
		preRenderedData: dataChunks,
	});
	return { content, ...(structured !== undefined ? { structured } : {}) };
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
	const ok = initial.ok && doc.byte(success.start) === 116;
	const data = doc.field(root, "data");
	const errorCode = readSmallJsonString(doc, doc.field(root, "code"));
	const unexpectedLocalBrowser = isUnexpectedLocalBrowserInData(doc, data);
	const tabUpdate =
		ok && data !== undefined
			? extractTabUpdateFromDataSpan(doc, data, options.command, options.subcommand)
			: undefined;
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
		...readSpilledApprovalFields(doc, data),
		...(errorCode !== undefined ? { errorCode } : {}),
		...(unexpectedLocalBrowser ? { unexpectedLocalBrowser: true } : {}),
		...(tabUpdate !== undefined ? { tabUpdates: [tabUpdate] } : {}),
		...(structured !== undefined ? { structured } : {}),
	};
}

function countNewlines(chunk: Buffer): number {
	let count = 0;
	for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
		count += 1;
	}
	return count;
}

function writeAllSync(fd: number, chunk: Buffer): void {
	for (let n = 0; n < chunk.length;) {
		n += writeSync(fd, chunk, n, chunk.length - n);
	}
}

function streamContentToFd(
	fd: number,
	content: Iterable<string>,
	head: Buffer,
): { readonly bytes: number; readonly lines: number } {
	let bytes = 0;
	let newlines = 0;
	let lastNewline = false;
	let pending = "";
	const flush = (): void => {
		if (pending.length === 0) {
			return;
		}
		const chunk = Buffer.from(pending);
		pending = "";
		if (bytes < head.length) {
			chunk.copy(head, bytes);
		}
		bytes += chunk.length;
		newlines += countNewlines(chunk);
		lastNewline = chunk.at(-1) === 10;
		writeAllSync(fd, chunk);
	};
	for (const text of content) {
		pending += text;
		if (pending.length >= BLOCK) {
			flush();
		}
	}
	flush();
	return { bytes, lines: newlines + Number(bytes > 0 && !lastNewline) };
}

function shouldKeepSpillFile(
	target: string | undefined,
	forceKeep: boolean,
	stats: { readonly bytes: number; readonly lines: number },
): boolean {
	return (
		forceKeep ||
		target !== undefined ||
		stats.bytes > DEFAULT_MAX_BYTES ||
		stats.lines > DEFAULT_MAX_LINES
	);
}

function writeSpillStream(
	content: Iterable<string>,
	cwd: string,
	outputPath: string | undefined,
	forceKeep = false,
): {
	readonly path?: string;
	readonly bytes: number;
	readonly lines: number;
	readonly head: string;
} {
	const dir = join(tmpdir(), "pi-agent-browser-output");
	const trimmedPath = outputPath?.trim();
	const target = hasText(trimmedPath) ? resolvePathSafe(trimmedPath, cwd) : undefined;
	const path = target ?? join(dir, `output-${randomUUID()}.txt`);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const fd = openSync(path, "w", 0o600);
	// Keep 4 extra bytes so trimming an incomplete trailing multi-byte UTF-8 sequence still leaves >DEFAULT_MAX_BYTES.
	const head = Buffer.alloc(DEFAULT_MAX_BYTES + 4);
	let stats: { readonly bytes: number; readonly lines: number };
	try {
		stats = streamContentToFd(fd, content, head);
	} catch (error) {
		if (target === undefined) {
			rmSync(path, { force: true });
		}
		throw error;
	} finally {
		closeSync(fd);
	}
	const keepFile = shouldKeepSpillFile(target, forceKeep, stats);
	if (!keepFile) {
		rmSync(path, { force: true });
	}
	return {
		...(keepFile ? { path } : {}),
		bytes: stats.bytes,
		lines: stats.lines,
		head: new StringDecoder("utf8").write(head.subarray(0, Math.min(stats.bytes, head.length))),
	};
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
		return buildNonEnvelopeOverflow(initial);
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

function buildSpillResultRecord(
	rendered: RenderedOverflow,
	written: {
		readonly path?: string;
		readonly bytes: number;
		readonly lines: number;
		readonly head: string;
	},
): SpillResult {
	const structuredFields = rendered.ok
		? resolveSpillStructuredFields(rendered.structured, written)
		: {};
	return {
		ok: rendered.ok,
		...(rendered.approval !== undefined ? { approval: rendered.approval } : {}),
		...(rendered.confirmation !== undefined ? { confirmation: rendered.confirmation } : {}),
		...(written.path !== undefined ? { path: written.path } : {}),
		...(rendered.errorCode !== undefined ? { errorCode: rendered.errorCode } : {}),
		...(rendered.unexpectedLocalBrowser === true ? { unexpectedLocalBrowser: true } : {}),
		...(rendered.tabUpdates !== undefined ? { tabUpdates: rendered.tabUpdates } : {}),
		...(rendered.ok && rendered.screenshots.length > 0
			? { screenshots: rendered.screenshots }
			: {}),
		...structuredFields,
		bytes: written.bytes,
		lines: written.lines,
		head: written.head,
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
