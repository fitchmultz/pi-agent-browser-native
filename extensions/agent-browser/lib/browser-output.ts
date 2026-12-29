import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { formatSize } from "./pi-host.js";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { resolvePathWithinWorkingDirectory } from "./config.js";
import {
	applyOutputPathOrTruncate,
	boundedPreviewFromText,
	formatSaveFailureWarning,
	prependWarning,
	writeSpillFile,
} from "./output-save.js";
import type { RunProcessResult } from "./process.js";
import { redactText } from "../../../src/portable/redact.js";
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
import { isRecord } from "../../../src/portable/schemas.js";
import { sliceUtf8Head } from "../../../src/portable/text.js";
import {
	IMAGE_MIME_BY_EXT,
	MAX_BATCH_IMAGES,
	MAX_IMAGE_BYTES,
	canCompactSnapshots,
	hasText,
	inlineSnapshotText,
	renderEnvelope,
	pickNonEmpty,
	type ParsedEnvelope,
} from "../../../src/portable/browser-output.js";
import {
	approvalGuidanceFields,
	type ApprovalGuidanceOptions,
	type PresentedApproval,
} from "../../../src/portable/approval.js";
import { appendLoginWallHint } from "../../../src/portable/login-hint.js";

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
	readonly sharedProfile?: string;
	readonly outputPath?: string;
	readonly redactedArgs: readonly string[];
	readonly timeoutMs: number;
}

function approvalOptions(ctx: BrowserOutputContext): ApprovalGuidanceOptions {
	const sessionArg =
		ctx.parsed.explicitSession ??
		(ctx.route.effectiveMode === "bypass" ? ctx.route.sessionName : undefined);
	return {
		...(hasText(ctx.parsed.configPath) ? { configArg: ctx.parsed.configPath } : {}),
		...(hasText(ctx.parsed.namespace) ? { namespaceArg: ctx.parsed.namespace } : {}),
		...(hasText(sessionArg) ? { sessionArg } : {}),
	};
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

export function buildAbortedOrTimedOutResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const reason = proc.aborted
		? "Browser command aborted."
		: `Browser wrapper timed out after ${ctx.timeoutMs}ms (CLI terminated; the command may still have run in the daemon).`;
	const spill = proc.spill;
	const spillPath = spill?.path;
	let output: string;
	if (spill !== undefined) {
		const preview = formatSpillPreviewText(spill, spillPath);
		output =
			hasText(spillPath) && !preview.includes(spillPath)
				? `${preview}\nFull output saved to ${spillPath}.`
				: preview;
	} else {
		output = redactText(pickNonEmpty(proc.stderr, proc.stdout).trim());
	}
	const warning = spill === undefined ? undefined : spillSaveWarning(spill);
	const body = output.length > 0 ? `${reason}\n${output}` : reason;
	const text = prependWarning(warning, body);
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
	approval: PresentedApproval | undefined,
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
			approval,
		});
	}
	if (hasText(ctx.outputPath) && hasText(effectivePath)) {
		const head = sliceUtf8Head(spill.head, 800);
		const preview =
			head.length < spill.head.length
				? `${head}\n... (${formatSize(spill.bytes)} total)`
				: spill.head;
		return `Saved output (${formatSize(spill.bytes)}) to ${effectivePath}\n\n${preview}`;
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
	approval: PresentedApproval | undefined,
): StructuredResolution | undefined {
	if (!spill.ok && approval === undefined) {
		return undefined;
	}
	return finalizeBoundedStructured(
		{
			...buildStructuredBase(ctx, proc.exitCode, true, paths[0]),
			ok: spill.ok,
			...(approval ? { approval: { ...approval } } : {}),
		},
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

function trimIncompleteTrailingEscape(raw: string): string {
	const unicodeTail = /(\\*)(?:\\u[0-9a-fA-F]{0,3})$/u.exec(raw);
	if (unicodeTail !== null && (unicodeTail[1]?.length ?? 0) % 2 === 0) {
		return raw.slice(0, raw.length - (unicodeTail[0].length - (unicodeTail[1]?.length ?? 0)));
	}
	let trailingBackslashes = 0;
	for (let i = raw.length - 1; i >= 0 && raw[i] === "\\"; i -= 1) {
		trailingBackslashes += 1;
	}
	return trailingBackslashes % 2 === 1 ? raw.slice(0, -1) : raw;
}

function unescapeTruncatedJsonString(raw: string): string {
	const trimmed = trimIncompleteTrailingEscape(raw);
	try {
		const decoded: unknown = JSON.parse(`"${trimmed}"`);
		return typeof decoded === "string" ? decoded : trimmed;
	} catch {
		return trimmed.replaceAll('\\"', '"').replaceAll("\\n", "\n");
	}
}

function extractTruncatedJsonStringField(
	head: string,
	keys: readonly string[],
): string | undefined {
	const pattern = new RegExp(`"(?:${keys.join("|")})"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`, "u");
	const match = pattern.exec(head);
	return match?.[1] !== undefined && match[1].length > 0
		? unescapeTruncatedJsonString(match[1])
		: undefined;
}

function spillLoginData(spill: NonNullable<RunProcessResult["spill"]>): unknown {
	if (!spill.ok) {
		return undefined;
	}
	if (spill.hasStructuredData === true) {
		return spill.structuredData;
	}
	if (!spill.head.trimStart().startsWith("{")) {
		return undefined;
	}
	const url = extractTruncatedJsonStringField(spill.head, ["url", "origin"]);
	const title = extractTruncatedJsonStringField(spill.head, ["title"]);
	const snapshot = extractTruncatedJsonStringField(spill.head, ["snapshot"]);
	if (url === undefined && title === undefined && snapshot === undefined) {
		return undefined;
	}
	return {
		...(url !== undefined ? { url } : {}),
		...(title !== undefined ? { title } : {}),
		...(snapshot !== undefined ? { snapshot } : {}),
	};
}

export function buildSpillResult(
	proc: RunProcessResult,
	spill: NonNullable<RunProcessResult["spill"]>,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const paths = spill.screenshots ?? [];
	const saveWarning = spillSaveWarning(spill);
	const pending = spill.approval;
	const approval =
		pending === undefined
			? undefined
			: { ...pending, ...approvalGuidanceFields(pending, approvalOptions(ctx)) };
	const resolvedStructured = resolveSpillStructured(proc, spill, ctx, paths, saveWarning, approval);
	const effectivePath = resolvedStructured?.spillPath ?? spill.path;
	const warning = saveWarning ?? resolvedStructured?.spillWarning;
	const formatted = formatSpillText(spill, ctx, effectivePath, approval);
	const body =
		approval !== undefined && ctx.parsed.explicitJson !== true
			? `${formatted}\n\n${approval.message}`
			: formatted;
	const text = appendLoginWallHint(prependWarning(warning, body), {
		surface: "coding-agent",
		command: ctx.parsed.command,
		subcommand: ctx.parsed.subcommand,
		rawArgs: ctx.redactedArgs,
		...(ctx.parsed.explicitJson !== undefined ? { explicitJson: ctx.parsed.explicitJson } : {}),
		isInspection: ctx.parsed.isInspection,
		isStatelessLocal: ctx.parsed.isStatelessLocal,
		isClose: ctx.parsed.isClose,
		isCloseAll: ctx.parsed.isCloseAll,
		hasApproval: approval !== undefined,
		data: spillLoginData(spill),
		ok: spill.ok,
		...(hasText(ctx.sharedProfile) ? { profile: ctx.sharedProfile } : {}),
	});
	return {
		isError: !spill.ok,
		content: [{ type: "text", text }, ...loadImageAttachments(paths)],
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
	const text = appendLoginWallHint(pickNonEmpty(finalVisibleText, fallbackText), {
		surface: "coding-agent",
		command: ctx.parsed.command,
		subcommand: ctx.parsed.subcommand,
		rawArgs: ctx.redactedArgs,
		...(ctx.parsed.explicitJson !== undefined ? { explicitJson: ctx.parsed.explicitJson } : {}),
		isInspection: ctx.parsed.isInspection,
		isStatelessLocal: ctx.parsed.isStatelessLocal,
		isClose: ctx.parsed.isClose,
		isCloseAll: ctx.parsed.isCloseAll,
		data: undefined,
		ok: !isError,
		...(hasText(ctx.sharedProfile) ? { profile: ctx.sharedProfile } : {}),
	});
	return {
		isError,
		content: [{ type: "text", text }],
		...(resolvedStructured !== undefined
			? { structuredContent: resolvedStructured.structured }
			: {}),
		details: buildPlainTextDetails(proc, ctx, effectivePath),
	};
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
	approval: PresentedApproval | undefined,
): string {
	if (explicitJson === true && hasText(effectivePath)) {
		return JSON.stringify({ success: ok, outputPath: effectivePath, approval });
	}
	const decorated = withStructuredSpillNoticeIfAdded(visibleText, savedPath, effectivePath);
	if (approval !== undefined && hasText(effectivePath) && !decorated.includes(approval.confirm)) {
		return `${decorated}\n\n${approval.message}`;
	}
	return pickNonEmpty(decorated, "(empty)");
}

interface EnvelopeStructuredInput {
	readonly ok: boolean;
	readonly approval: PresentedApproval | undefined;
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
	if (!input.ok && input.approval === undefined) {
		return undefined;
	}
	return finalizeBoundedStructured(
		{
			...buildStructuredBase(ctx, input.exitCode, true, input.firstScreenshot),
			ok: input.ok,
			...(input.approval !== undefined && input.savedPath !== undefined
				? { approval: { ...input.approval } }
				: {}),
		},
		buildInlineStructuredPayload(input.redactedData, input.fullText),
		input.savedPath,
		input.allowSpill ? () => writeSpillFile(input.fullText) : undefined,
	);
}

interface FinalEnvelopeTextInput {
	readonly ctx: BrowserOutputContext;
	readonly approval: PresentedApproval | undefined;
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
		input.effectivePath === undefined &&
		input.ok &&
		canCompactSnapshots(input.ctx.parsed, input.envelope);
	const composedText = prependWarning(input.warning, input.visibleText);
	return formatFinalJsonEnvelopeText(
		input.ctx.parsed.explicitJson,
		input.ok,
		compact ? inlineSnapshotText(input.envelope, input.redactedData, composedText) : composedText,
		input.savedPath,
		input.effectivePath,
		input.approval,
	);
}

export function buildJsonEnvelopeResult(
	proc: RunProcessResult,
	ctx: BrowserOutputContext,
): AgentToolResult<AgentBrowserDetails> {
	const {
		envelope,
		ok,
		data: redactedData,
		full: fullText,
		approval,
	} = renderEnvelope(proc, ctx.parsed, {
		...approvalOptions(ctx),
		stripLifecycle: true,
	});
	const screenshotPaths = ok
		? collectScreenshotPaths(ctx.parsed.command, ctx.parsed.screenshotPath, envelope, ctx.cwd)
		: [];
	const { visibleText, savedPath, saveWarning } = applyOutputPathOrTruncate(
		fullText,
		ctx.outputPath,
		ctx.cwd,
	);
	const resolvedStructured = resolveEnvelopeStructured(ctx, {
		ok,
		approval,
		exitCode: proc.exitCode,
		redactedData,
		fullText,
		savedPath,
		allowSpill: saveWarning === undefined,
		firstScreenshot: screenshotPaths[0],
	});
	const effectivePath = resolvedStructured?.spillPath ?? savedPath;
	const warning = saveWarning ?? resolvedStructured?.spillWarning;
	const formattedText = formatFinalEnvelopeText({
		ctx,
		approval,
		envelope,
		ok,
		redactedData,
		visibleText,
		savedPath,
		effectivePath,
		warning,
	});
	const text = appendLoginWallHint(formattedText, {
		surface: "coding-agent",
		command: ctx.parsed.command,
		subcommand: ctx.parsed.subcommand,
		rawArgs: ctx.redactedArgs,
		...(ctx.parsed.explicitJson !== undefined ? { explicitJson: ctx.parsed.explicitJson } : {}),
		isInspection: ctx.parsed.isInspection,
		isStatelessLocal: ctx.parsed.isStatelessLocal,
		isClose: ctx.parsed.isClose,
		isCloseAll: ctx.parsed.isCloseAll,
		hasApproval: approval !== undefined,
		data: redactedData,
		ok,
		...(hasText(ctx.sharedProfile) ? { profile: ctx.sharedProfile } : {}),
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
