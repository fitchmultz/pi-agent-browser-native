import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import type { ImageContent, JsonValue, TextContent } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import type { ParsedArgv } from "./argv.js";
import { resolvePathSafe } from "./config.js";
import type { RunProcessResult } from "./process.js";
import { redactArgvItems, redactText, redactValue } from "./redact.js";
import type { SessionRoute } from "./session.js";
import { parseJsonSafe } from "./tab-sync.js";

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
	for (const step of parsed) {
		if (!isRecord(step)) {
			continue;
		}
		const stepFailed = step.success === false || nonEmptyString(step.error) !== undefined;
		if (stepFailed) {
			failed = true;
			firstCode ??= nonEmptyString(step.code);
		}
	}
	return {
		ok: !failed,
		data: cleaned,
		error: failed ? "One or more batch steps failed." : undefined,
		code: firstCode,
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

const processJson = new WeakMap<RunProcessResult, { readonly value: unknown }>();

/** Shared consumers inspect the same immutable response, including failed parses. */
export function parseProcessJson(proc: RunProcessResult): unknown {
	if (proc.spill !== undefined) {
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
	const resolved = resolvePathSafe(candidate, cwd);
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

function writeSpillFile(content: string): string {
	const dir = join(tmpdir(), "pi-agent-browser-output");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const filePath = join(dir, `output-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
	writeFileSync(filePath, content, { mode: 0o600 });
	return filePath;
}

export function applyOutputPathOrTruncate(
	fullText: string,
	outputPath: string | undefined,
	cwd: string,
): { readonly visibleText: string; readonly savedPath?: string } {
	if (outputPath !== undefined && outputPath.trim().length > 0) {
		const resolved = resolvePathSafe(outputPath, cwd);
		mkdirSync(dirname(resolved), { recursive: true });
		writeFileSync(resolved, fullText, "utf8");
		const preview =
			fullText.length > 800
				? `${fullText.slice(0, 800)}\n... (${formatSize(Buffer.byteLength(fullText, "utf8"))} total)`
				: fullText;
		return {
			visibleText: `Saved output (${formatSize(Buffer.byteLength(fullText, "utf8"))}) to ${resolved}\n\n${preview}`,
			savedPath: resolved,
		};
	}

	const truncated = truncateHead(fullText, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	if (!truncated.truncated) {
		return { visibleText: fullText };
	}

	const spillPath = writeSpillFile(fullText);
	return {
		visibleText: `${truncated.content}\n\n[Output truncated: showing ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)}); full output saved to ${spillPath}]`,
		savedPath: spillPath,
	};
}

function toJsonRecord(value: Record<string, unknown>, depth: number): { [key: string]: JsonValue } {
	const out: { [key: string]: JsonValue } = {};
	for (const [k, v] of Object.entries(value)) {
		if (v !== undefined) {
			out[k] = toJsonValue(v, depth + 1);
		}
	}
	return out;
}

function toJsonValue(value: unknown, depth = 0): JsonValue {
	if (depth > 20 || value === null) {
		return null;
	}
	switch (typeof value) {
		case "string":
		case "boolean":
			return value;
		case "number":
			return Number.isFinite(value) ? value : null;
		case "object":
			if (Array.isArray(value)) {
				return value.map((item) => toJsonValue(item, depth + 1));
			}
			return isRecord(value) ? toJsonRecord(value, depth) : null;
		case "undefined":
		case "bigint":
		case "function":
		case "symbol":
		default:
			return null;
	}
}

function fitsStructuredBudget(value: JsonValue): boolean {
	return Buffer.byteLength(JSON.stringify(value), "utf8") <= DEFAULT_MAX_BYTES;
}

function appendStructuredSpillNotice(visibleText: string, spillPath: string): string {
	const base = pickNonEmpty(visibleText, "(empty)");
	return `${base}\n\n[Structured output omitted to fit context budget; full output saved to ${spillPath}]`;
}

interface StructuredResolution {
	readonly structured: JsonValue;
	readonly spillPath?: string;
}

type InlineStructuredPayload = { readonly data: JsonValue } | { readonly text: string } | undefined;

function buildStructuredBase(
	ctx: BrowserOutputContext,
	exitCode: number,
	includeSession: boolean,
	firstScreenshot?: string,
): { readonly [key: string]: JsonValue } {
	return {
		ok: true,
		...(hasText(ctx.parsed.command) ? { command: ctx.parsed.command } : {}),
		...(includeSession && hasText(ctx.route.sessionName) ? { session: ctx.route.sessionName } : {}),
		exitCode,
		...(hasText(firstScreenshot) ? { screenshotPath: firstScreenshot } : {}),
	};
}

function withStructuredSpillNoticeIfAdded(
	visibleText: string,
	savedPath: string | undefined,
	effectivePath: string | undefined,
): string {
	if (!hasText(savedPath) && hasText(effectivePath)) {
		return appendStructuredSpillNotice(visibleText, effectivePath);
	}
	return visibleText;
}

function finalizeBoundedStructured(
	base: { readonly [key: string]: JsonValue },
	inlinePayload: InlineStructuredPayload,
	existingPath: string | undefined,
	createSpillFile: () => string,
): StructuredResolution {
	if (inlinePayload !== undefined) {
		const candidate: JsonValue = {
			...base,
			...inlinePayload,
			...(hasText(existingPath) ? { outputPath: existingPath } : {}),
		};
		if (fitsStructuredBudget(candidate)) {
			return {
				structured: candidate,
				...(hasText(existingPath) ? { spillPath: existingPath } : {}),
			};
		}
	}
	const spillPath = hasText(existingPath) ? existingPath : createSpillFile();
	return {
		structured: { ...base, outputPath: spillPath },
		spillPath,
	};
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

function formatSpillPreviewText(
	spill: NonNullable<RunProcessResult["spill"]>,
	path: string | undefined,
): string {
	const { head, bytes, lines, ok } = spill;
	const preview = truncateHead(head, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	const wasTruncated =
		preview.truncated || bytes > preview.outputBytes || lines > preview.outputLines;
	if (wasTruncated && hasText(path)) {
		return `${preview.content}\n\n[Output truncated: showing ${preview.outputLines} of ${lines} lines (${formatSize(preview.outputBytes)} of ${formatSize(bytes)}); full output saved to ${path}]`;
	}
	if (ok && hasText(path)) {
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
		return hasText(effectivePath)
			? JSON.stringify({
					success: spill.ok,
					outputPath: effectivePath,
					bytes: spill.bytes,
					lines: spill.lines,
				})
			: pickNonEmpty(spill.head, "(empty)");
	}
	if (hasText(ctx.outputPath) && hasText(effectivePath)) {
		return `Saved output (${formatSize(spill.bytes)}) to ${effectivePath}\n\n${spill.head.slice(0, 800)}`;
	}
	return formatSpillPreviewText(spill, effectivePath);
}

function extractSpillInlinePayload(
	spill: NonNullable<RunProcessResult["spill"]>,
): InlineStructuredPayload {
	if (spill.hasStructuredData === true) {
		return { data: toJsonValue(spill.structuredData) };
	}
	if (spill.structuredText !== undefined) {
		return { text: spill.structuredText };
	}
	return undefined;
}

export function buildSpillResult(
	proc: RunProcessResult,
	spill: NonNullable<RunProcessResult["spill"]>,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const paths = spill.screenshots ?? [];
	const resolvedStructured = spill.ok
		? finalizeBoundedStructured(
				buildStructuredBase(ctx, proc.exitCode, true, paths[0]),
				extractSpillInlinePayload(spill),
				spill.path,
				() => writeSpillFile(spill.head),
			)
		: undefined;
	const effectivePath = resolvedStructured?.spillPath ?? spill.path;
	return {
		isError: !spill.ok,
		content: [
			{ type: "text", text: formatSpillText(spill, ctx, effectivePath) },
			...loadImageAttachments(paths),
		],
		...(resolvedStructured !== undefined
			? { structuredContent: resolvedStructured.structured }
			: {}),
		details: {
			...baseDetails(ctx, proc.exitCode),
			...(hasText(effectivePath) ? { outputPath: effectivePath } : {}),
			...(hasText(spill.errorCode) ? { errorCode: spill.errorCode } : {}),
			...(paths.length > 0 ? { screenshotPaths: paths } : {}),
			...(ctx.parsed.isInspection ? { inspection: true } : {}),
		},
	};
}

export function buildPlainTextResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const rawText = redactText(pickNonEmpty(proc.stdout, proc.stderr).trim());
	const isError = proc.exitCode !== 0;
	const { visibleText, savedPath } = applyOutputPathOrTruncate(rawText, ctx.outputPath, ctx.cwd);
	const resolvedStructured = isError
		? undefined
		: finalizeBoundedStructured(
				buildStructuredBase(ctx, proc.exitCode, false),
				{ text: rawText },
				savedPath,
				() => writeSpillFile(rawText),
			);
	const effectivePath = resolvedStructured?.spillPath ?? savedPath;
	const finalVisibleText = withStructuredSpillNoticeIfAdded(visibleText, savedPath, effectivePath);
	const fallbackText = isError ? `Command exited ${proc.exitCode}` : "OK";
	return {
		isError,
		content: [{ type: "text", text: pickNonEmpty(finalVisibleText, fallbackText) }],
		...(resolvedStructured !== undefined
			? { structuredContent: resolvedStructured.structured }
			: {}),
		details: {
			...(hasText(ctx.parsed.command) ? { command: ctx.parsed.command } : {}),
			mode: ctx.route.effectiveMode,
			exitCode: proc.exitCode,
			...(ctx.parsed.isInspection ? { inspection: true } : {}),
			...(hasText(effectivePath) ? { outputPath: effectivePath } : {}),
			args: ctx.redactedArgs,
		},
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
	readonly firstScreenshot: string | undefined;
}

function resolveEnvelopeStructured(
	ctx: BrowserOutputContext,
	input: EnvelopeStructuredInput,
): StructuredResolution | undefined {
	if (!input.ok) {
		return undefined;
	}
	const inlinePayload: InlineStructuredPayload =
		input.redactedData !== undefined
			? { data: toJsonValue(input.redactedData) }
			: { text: input.fullText };
	return finalizeBoundedStructured(
		buildStructuredBase(ctx, input.exitCode, true, input.firstScreenshot),
		inlinePayload,
		input.savedPath,
		() => writeSpillFile(input.fullText),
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

export function buildJsonEnvelopeResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const envelope = parseUpstreamJson(proc);
	const ok = proc.exitCode === 0 && (envelope ? envelope.ok : true);
	const redactedData = envelope ? redactValue(envelope.data) : undefined;
	const screenshotPaths = ok
		? collectScreenshotPaths(ctx.parsed.command, ctx.parsed.screenshotPath, envelope, ctx.cwd)
		: [];
	const fullText = formatJsonEnvelopeText(proc, ctx.parsed, envelope, ok, redactedData);
	const { visibleText, savedPath } = applyOutputPathOrTruncate(fullText, ctx.outputPath, ctx.cwd);
	const resolvedStructured = resolveEnvelopeStructured(ctx, {
		ok,
		exitCode: proc.exitCode,
		redactedData,
		fullText,
		savedPath,
		firstScreenshot: screenshotPaths[0],
	});
	const effectivePath = resolvedStructured?.spillPath ?? savedPath;
	const compact = canCompactSnapshots(ctx.parsed, envelope, ok, effectivePath);
	const text = formatFinalJsonEnvelopeText(
		ctx.parsed.explicitJson,
		ok,
		compact ? inlineSnapshotText(ctx.parsed.command, redactedData, visibleText) : visibleText,
		savedPath,
		effectivePath,
	);
	const content: (TextContent | ImageContent)[] = [
		{ type: "text", text },
		...loadImageAttachments(screenshotPaths),
	];
	return {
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
}
