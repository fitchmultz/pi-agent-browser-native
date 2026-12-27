import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { formatSize } from "./pi-host.js";
import type { ParsedArgv } from "./argv.js";
import { resolvePathWithinWorkingDirectory } from "./config.js";
import {
	applyOutputPathOrTruncate,
	boundedPreviewFromText,
	formatSaveFailureWarning,
	prependWarning,
	writeSpillFile,
} from "./output-save.js";
import type { RunProcessResult } from "./process.js";
import { redactArgvItems, redactText, redactValue } from "./redact.js";
import type { SessionRoute } from "./session.js";
import {
	appendStructuredSpillNotice,
	buildInlineStructuredPayload,
	buildStructuredBase,
	extractSpillInlinePayload,
	finalizeBoundedStructured,
	withStructuredSpillNoticeIfAdded,
	type StructuredResolution,
} from "./structured-output.js";
import { parseProcessJson } from "./tab-sync.js";

export { parseProcessJson };

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_BATCH_IMAGES = 4;
const UNWRAP_TEXT_KEYS = new Set(["snapshot", "text", "html", "url", "title"]);

const IMAGE_MIME_BY_EXT = new Map<string, string>([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
	[".bmp", "image/bmp"],
]);

export interface AgentBrowserDetails {
	readonly command?: string;
	readonly session?: string;
	readonly mode: string;
	readonly exitCode: number;
	readonly inspection?: boolean;
	readonly timedOut?: boolean;
	readonly aborted?: boolean;
	readonly errorCode?: string;
	readonly outputPath?: string;
	readonly screenshotPaths?: readonly string[];
	readonly tabSyncWarning?: string;
	readonly args: readonly string[];
}

export interface BrowserOutputContext {
	readonly parsed: ParsedArgv;
	readonly route: SessionRoute;
	readonly cwd: string;
	readonly outputPath?: string;
	readonly redactedArgs: readonly string[];
	readonly timeoutMs: number;
}

interface ParsedEnvelope {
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function baseDetails(
	ctx: BrowserOutputContext,
	exitCode: number,
): {
	readonly command?: string;
	readonly session?: string;
	readonly mode: string;
	readonly exitCode: number;
	readonly args: readonly string[];
} {
	return {
		...(hasText(ctx.parsed.command) ? { command: ctx.parsed.command } : {}),
		...(hasText(ctx.route.sessionName) ? { session: ctx.route.sessionName } : {}),
		mode: ctx.route.effectiveMode,
		exitCode,
		args: ctx.redactedArgs,
	};
}

/** Strip verbose `lifecycle` telemetry from parsed upstream objects so model context stays lean. */
function stripLifecycleNoise(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => stripLifecycleNoise(item));
	}
	if (!isRecord(value)) {
		return value;
	}
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(value)) {
		if (key === "lifecycle") {
			continue;
		}
		out[key] = stripLifecycleNoise(val);
	}
	return out;
}

function sanitizeBatchStep(step: unknown): unknown {
	if (!isRecord(step) || !Array.isArray(step.command)) {
		return step;
	}
	return { ...step, command: redactArgvItems(step.command) };
}

function parseBatchEnvelope(parsed: readonly unknown[]): ParsedEnvelope {
	const cleaned = stripLifecycleNoise(parsed.map(sanitizeBatchStep));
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
		warning: undefined,
		isBatch: true,
	};
}

function parseObjectEnvelope(parsed: Record<string, unknown>): ParsedEnvelope | undefined {
	if (typeof parsed.success !== "boolean") {
		return undefined;
	}
	return {
		ok: parsed.success,
		data: stripLifecycleNoise(parsed.data),
		error: nonEmptyString(parsed.error),
		code: nonEmptyString(parsed.code),
		warning: nonEmptyString(parsed.warning),
		isBatch: false,
	};
}

function parseUpstreamJson(proc: RunProcessResult): ParsedEnvelope | undefined {
	const parsed = parseProcessJson(proc);
	if (Array.isArray(parsed)) {
		return parseBatchEnvelope(parsed);
	}
	return isRecord(parsed) ? parseObjectEnvelope(parsed) : undefined;
}

function resolveExistingImagePath(candidate: unknown, cwd: string): string | undefined {
	if (typeof candidate !== "string" || candidate.trim().length === 0) {
		return undefined;
	}
	let resolved: string;
	try {
		resolved = resolvePathWithinWorkingDirectory(candidate, cwd);
	} catch {
		return undefined;
	}
	if (!IMAGE_MIME_BY_EXT.has(extname(resolved).toLowerCase()) || !existsSync(resolved)) {
		return undefined;
	}
	return resolved;
}

function collectBatchScreenshotPaths(steps: readonly unknown[], cwd: string): string[] {
	const paths: string[] = [];
	for (const step of steps) {
		if (!isRecord(step) || Boolean(step.error)) {
			continue;
		}
		const result = step.result;
		if (!isRecord(result) || result.changed === false) {
			continue;
		}
		const resolved = resolveExistingImagePath(result.path, cwd);
		if (resolved !== undefined && !paths.includes(resolved)) {
			paths.push(resolved);
			if (paths.length >= MAX_BATCH_IMAGES) {
				break;
			}
		}
	}
	return paths;
}

function collectSingleScreenshotPath(
	explicitArgPath: string | undefined,
	envelope: ParsedEnvelope | undefined,
	cwd: string,
): string[] {
	if (envelope && isRecord(envelope.data)) {
		if (envelope.data.changed === false) {
			return [];
		}
		const fromEnvelope = resolveExistingImagePath(envelope.data.path, cwd);
		if (fromEnvelope !== undefined) {
			return [fromEnvelope];
		}
	}
	const fromArg = hasText(explicitArgPath)
		? resolveExistingImagePath(explicitArgPath, cwd)
		: undefined;
	return fromArg !== undefined ? [fromArg] : [];
}

export function collectScreenshotPaths(
	command: string | undefined,
	explicitArgPath: string | undefined,
	envelope: ParsedEnvelope | undefined,
	cwd: string,
): string[] {
	if (envelope?.isBatch === true && Array.isArray(envelope.data)) {
		return collectBatchScreenshotPaths(envelope.data, cwd);
	}
	if (command !== "screenshot") {
		return [];
	}
	return collectSingleScreenshotPath(explicitArgPath, envelope, cwd);
}

function loadImageAttachments(paths: readonly string[]): ImageContent[] {
	const images: ImageContent[] = [];
	for (const filePath of paths) {
		const mimeType = IMAGE_MIME_BY_EXT.get(extname(filePath).toLowerCase());
		if (mimeType === undefined) {
			continue;
		}
		try {
			const stats = statSync(filePath);
			if (!stats.isFile() || stats.size === 0 || stats.size > MAX_IMAGE_BYTES) {
				continue;
			}
			const data = readFileSync(filePath).toString("base64");
			images.push({ type: "image", data, mimeType });
		} catch {
			// Skip unreadable screenshot files cleanly.
		}
	}
	return images;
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
	return JSON.stringify(data, null, 2);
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
	return { ...step, result: inlineSnapshot(step.result) };
}

function inlineSnapshotText(command: string | undefined, data: unknown, original: string): string {
	const compact =
		command === "batch" && Array.isArray(data) ? data.map(inlineBatchStep) : inlineSnapshot(data);
	return compact === data ? original : JSON.stringify(compact, null, 2);
}

export function buildAbortedOrTimedOutResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const reason = proc.aborted
		? "Browser command aborted."
		: `Browser wrapper timed out after ${ctx.timeoutMs}ms (CLI terminated; the command may still have run in the daemon).`;
	const spillPath = proc.spill?.path;
	const extra = hasText(spillPath)
		? `Full output saved to ${spillPath}.`
		: redactText(pickNonEmpty(proc.stderr, proc.stdout).trim());
	const text = extra.length > 0 ? `${reason}\n${extra}` : reason;
	return {
		isError: true,
		content: [{ type: "text", text }],
		details: {
			...baseDetails(ctx, proc.exitCode),
			timedOut: proc.timedOut,
			aborted: proc.aborted,
			...(hasText(spillPath) ? { outputPath: spillPath } : {}),
		},
	};
}

function spillTruncationNotice(
	preview: { readonly bytes: number; readonly lines: number },
	spill: { readonly bytes: number; readonly lines: number },
	path: string | undefined,
): string {
	const savedNotice = hasText(path) ? `; full output saved to ${path}` : "";
	return `[Output truncated: showing ${preview.lines} of ${spill.lines} lines (${formatSize(preview.bytes)} of ${formatSize(spill.bytes)})${savedNotice}]`;
}

function formatSpillPreviewText(
	spill: NonNullable<RunProcessResult["spill"]>,
	path: string | undefined,
): string {
	const preview = boundedPreviewFromText(spill.head);
	const wasTruncated =
		preview.truncated || spill.bytes > preview.bytes || spill.lines > preview.lines;
	if (wasTruncated) {
		return `${preview.content}\n\n${spillTruncationNotice(preview, spill, path)}`;
	}
	if (hasText(path) && spill.ok) {
		return appendStructuredSpillNotice(preview.content, path);
	}
	return pickNonEmpty(preview.content, "(empty)");
}

function formatSpillText(
	spill: NonNullable<RunProcessResult["spill"]>,
	ctx: BrowserOutputContext,
	effectivePath: string | undefined,
): string {
	if (ctx.parsed.explicitJson === true) {
		if (!hasText(effectivePath)) {
			return formatSpillPreviewText(spill, effectivePath);
		}
		return JSON.stringify({
			success: spill.ok,
			outputPath: effectivePath,
			bytes: spill.bytes,
			lines: spill.lines,
		});
	}
	if (hasText(ctx.outputPath) && hasText(effectivePath)) {
		return `Saved output (${formatSize(spill.bytes)}) to ${effectivePath}\n\n${spill.head.slice(0, 800)}`;
	}
	return formatSpillPreviewText(spill, effectivePath);
}

function spillSaveWarning(spill: NonNullable<RunProcessResult["spill"]>): string | undefined {
	return hasText(spill.saveError)
		? formatSaveFailureWarning(spill.saveTarget, spill.saveError)
		: undefined;
}

function resolveSpillStructured(
	proc: RunProcessResult,
	spill: NonNullable<RunProcessResult["spill"]>,
	ctx: BrowserOutputContext,
	paths: readonly string[],
	saveWarning: string | undefined,
): StructuredResolution | undefined {
	if (!spill.ok) {
		return undefined;
	}
	return finalizeBoundedStructured(
		buildStructuredBase(ctx, proc.exitCode, true, paths[0]),
		extractSpillInlinePayload(spill),
		spill.path,
		saveWarning === undefined ? () => writeSpillFile(spill.head) : undefined,
	);
}

function buildSpillDetails(
	proc: RunProcessResult,
	spill: NonNullable<RunProcessResult["spill"]>,
	ctx: BrowserOutputContext,
	paths: readonly string[],
	effectivePath: string | undefined,
): AgentBrowserDetails {
	return {
		...baseDetails(ctx, proc.exitCode),
		...(hasText(effectivePath) ? { outputPath: effectivePath } : {}),
		...(hasText(spill.errorCode) ? { errorCode: spill.errorCode } : {}),
		...(paths.length > 0 ? { screenshotPaths: paths } : {}),
		...(ctx.parsed.isInspection ? { inspection: true } : {}),
	};
}

export function buildSpillResult(
	proc: RunProcessResult,
	spill: NonNullable<RunProcessResult["spill"]>,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const paths = spill.screenshots ?? [];
	const saveWarning = spillSaveWarning(spill);
	const resolvedStructured = resolveSpillStructured(proc, spill, ctx, paths, saveWarning);
	const effectivePath = resolvedStructured?.spillPath ?? spill.path;
	const warning = saveWarning ?? resolvedStructured?.spillWarning;
	return {
		isError: !spill.ok,
		content: [
			{ type: "text", text: prependWarning(warning, formatSpillText(spill, ctx, effectivePath)) },
			...loadImageAttachments(paths),
		],
		...(resolvedStructured !== undefined
			? { structuredContent: resolvedStructured.structured }
			: {}),
		details: buildSpillDetails(proc, spill, ctx, paths, effectivePath),
	};
}

function resolvePlainTextStructured(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
	rawText: string,
	savedPath: string | undefined,
	saveWarning: string | undefined,
): StructuredResolution | undefined {
	if (proc.exitCode !== 0) {
		return undefined;
	}
	return finalizeBoundedStructured(
		buildStructuredBase(ctx, proc.exitCode, false),
		{ text: rawText },
		savedPath,
		saveWarning === undefined ? () => writeSpillFile(rawText) : undefined,
	);
}

function buildPlainTextDetails(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
	effectivePath: string | undefined,
): AgentBrowserDetails {
	return {
		...(hasText(ctx.parsed.command) ? { command: ctx.parsed.command } : {}),
		mode: ctx.route.effectiveMode,
		exitCode: proc.exitCode,
		...(ctx.parsed.isInspection ? { inspection: true } : {}),
		...(hasText(effectivePath) ? { outputPath: effectivePath } : {}),
		args: ctx.redactedArgs,
	};
}

export function buildPlainTextResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const rawText = redactText(pickNonEmpty(proc.stdout, proc.stderr).trim());
	const isError = proc.exitCode !== 0;
	const { visibleText, savedPath, saveWarning } = applyOutputPathOrTruncate(
		rawText,
		ctx.outputPath,
		ctx.cwd,
	);
	const resolvedStructured = resolvePlainTextStructured(proc, ctx, rawText, savedPath, saveWarning);
	const effectivePath = resolvedStructured?.spillPath ?? savedPath;
	const warning = saveWarning ?? resolvedStructured?.spillWarning;
	const finalVisibleText = withStructuredSpillNoticeIfAdded(
		prependWarning(warning, visibleText),
		savedPath,
		effectivePath,
	);
	const fallbackText = isError ? `Command exited ${proc.exitCode}` : "OK";
	return {
		isError,
		content: [{ type: "text", text: pickNonEmpty(finalVisibleText, fallbackText) }],
		...(resolvedStructured !== undefined
			? { structuredContent: resolvedStructured.structured }
			: {}),
		details: buildPlainTextDetails(proc, ctx, effectivePath),
	};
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
	return JSON.stringify(payload, null, 2);
}

function formatBatchFailureStepLine(step: Record<string, unknown>, stepNumber: number): string {
	const redactedCmd = Array.isArray(step.command)
		? redactArgvItems(step.command).map((item) => (typeof item === "string" ? item : "…"))
		: [];
	const cmdLabel = redactedCmd.length > 0 ? ` (${redactedCmd.join(" ")})` : "";
	const errText = nonEmptyString(step.error) ?? "Step failed";
	return `- Step ${stepNumber}${cmdLabel}: ${errText}`;
}

function formatFailedBatchText(steps: readonly unknown[]): string {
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
			: "One or more batch steps failed.";
	return `${header}\n\n${JSON.stringify(steps, null, 2)}`;
}

function formatJsonEnvelopeFailure(
	proc: RunProcessResult,
	envelope: ParsedEnvelope | undefined,
	redactedData: unknown,
): string {
	if (envelope?.isBatch === true && Array.isArray(redactedData)) {
		return formatFailedBatchText(redactedData);
	}
	const procFallback = pickNonEmpty(proc.stderr.trim(), proc.stdout.trim());
	const errText =
		envelope?.error ?? (procFallback.length > 0 ? procFallback : `Command exited ${proc.exitCode}`);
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
		const rendered = formatCleanData(redactedData);
		return hasText(envelope.warning)
			? `Warning: ${redactText(envelope.warning)}\n${rendered}`
			: rendered;
	}
	const fallback = pickNonEmpty(proc.stdout, proc.stderr).trim();
	return redactText(fallback.length > 0 ? fallback : "OK");
}

function buildJsonEnvelopeDetails(
	ctx: BrowserOutputContext,
	exitCode: number,
	errorCode: string | undefined,
	savedPath: string | undefined,
	screenshotPaths: readonly string[],
): AgentBrowserDetails {
	return {
		...baseDetails(ctx, exitCode),
		...(hasText(errorCode) ? { errorCode } : {}),
		...(hasText(savedPath) ? { outputPath: savedPath } : {}),
		...(screenshotPaths.length > 0 ? { screenshotPaths } : {}),
	};
}

function formatFinalJsonEnvelopeText(
	explicitJson: boolean | undefined,
	ok: boolean,
	visibleText: string,
	savedPath: string | undefined,
	effectivePath: string | undefined,
): string {
	if (explicitJson === true && hasText(effectivePath)) {
		return JSON.stringify({ success: ok, outputPath: effectivePath });
	}
	const decorated = withStructuredSpillNoticeIfAdded(visibleText, savedPath, effectivePath);
	return pickNonEmpty(decorated, "(empty)");
}

interface EnvelopeStructuredInput {
	readonly ok: boolean;
	readonly exitCode: number;
	readonly redactedData: unknown;
	readonly fullText: string;
	readonly savedPath: string | undefined;
	readonly allowSpill: boolean;
	readonly firstScreenshot: string | undefined;
}

function resolveEnvelopeStructured(
	ctx: BrowserOutputContext,
	input: EnvelopeStructuredInput,
): StructuredResolution | undefined {
	if (!input.ok) {
		return undefined;
	}
	return finalizeBoundedStructured(
		buildStructuredBase(ctx, input.exitCode, true, input.firstScreenshot),
		buildInlineStructuredPayload(input.redactedData, input.fullText),
		input.savedPath,
		input.allowSpill ? () => writeSpillFile(input.fullText) : undefined,
	);
}

function canCompactSnapshots(
	parsed: ParsedArgv,
	envelope: ParsedEnvelope | undefined,
	ok: boolean,
	path: string | undefined,
): boolean {
	return (
		(parsed.command === "snapshot" || (parsed.command === "batch" && envelope?.isBatch === true)) &&
		parsed.explicitJson !== true &&
		path === undefined &&
		ok &&
		!hasText(envelope?.warning)
	);
}

function resolveEnvelopeOk(proc: RunProcessResult, envelope: ParsedEnvelope | undefined): boolean {
	return proc.exitCode === 0 && (envelope === undefined || envelope.ok);
}

interface FinalEnvelopeTextInput {
	readonly ctx: BrowserOutputContext;
	readonly envelope: ParsedEnvelope | undefined;
	readonly ok: boolean;
	readonly redactedData: unknown;
	readonly visibleText: string;
	readonly savedPath: string | undefined;
	readonly effectivePath: string | undefined;
	readonly warning: string | undefined;
}

function formatFinalEnvelopeText(input: FinalEnvelopeTextInput): string {
	const compact =
		input.warning === undefined &&
		canCompactSnapshots(input.ctx.parsed, input.envelope, input.ok, input.effectivePath);
	const composedText = prependWarning(input.warning, input.visibleText);
	return formatFinalJsonEnvelopeText(
		input.ctx.parsed.explicitJson,
		input.ok,
		compact
			? inlineSnapshotText(input.ctx.parsed.command, input.redactedData, composedText)
			: composedText,
		input.savedPath,
		input.effectivePath,
	);
}

export function buildJsonEnvelopeResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const envelope = parseUpstreamJson(proc);
	const ok = resolveEnvelopeOk(proc, envelope);
	const redactedData = envelope === undefined ? undefined : redactValue(envelope.data);
	const screenshotPaths = ok
		? collectScreenshotPaths(ctx.parsed.command, ctx.parsed.screenshotPath, envelope, ctx.cwd)
		: [];
	const fullText = formatJsonEnvelopeText(proc, ctx.parsed, envelope, ok, redactedData);
	const { visibleText, savedPath, saveWarning } = applyOutputPathOrTruncate(
		fullText,
		ctx.outputPath,
		ctx.cwd,
	);
	const resolvedStructured = resolveEnvelopeStructured(ctx, {
		ok,
		exitCode: proc.exitCode,
		redactedData,
		fullText,
		savedPath,
		allowSpill: saveWarning === undefined,
		firstScreenshot: screenshotPaths[0],
	});
	const effectivePath = resolvedStructured?.spillPath ?? savedPath;
	const warning = saveWarning ?? resolvedStructured?.spillWarning;
	const text = formatFinalEnvelopeText({
		ctx,
		envelope,
		ok,
		redactedData,
		visibleText,
		savedPath,
		effectivePath,
		warning,
	});
	const content: (TextContent | ImageContent)[] = [
		{ type: "text", text },
		...loadImageAttachments(screenshotPaths),
	];
	const result: AgentToolResult<AgentBrowserDetails> = {
		isError: !ok,
		content,
		...(resolvedStructured !== undefined
			? { structuredContent: resolvedStructured.structured }
			: {}),
		details: buildJsonEnvelopeDetails(
			ctx,
			proc.exitCode,
			envelope?.code,
			effectivePath,
			screenshotPaths,
		),
	};
	return result;
}
