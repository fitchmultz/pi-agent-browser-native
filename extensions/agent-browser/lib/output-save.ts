import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeStringAtomically } from "./atomic-write.js";
import { resolvePathWithinWorkingDirectory } from "./config.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "./pi-host.js";
import { redactText } from "../../../src/portable/redact.js";
import { sliceUtf8Head } from "../../../src/portable/text.js";

export interface OutputApplication {
	readonly visibleText: string;
	readonly savedPath?: string;
	readonly saveWarning?: string;
}

export interface BoundedPreview {
	readonly content: string;
	readonly bytes: number;
	readonly lines: number;
	readonly totalBytes: number;
	readonly totalLines: number;
	readonly truncated: boolean;
}

export function boundedPreviewFromText(text: string): BoundedPreview {
	const truncated = truncateHead(text, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	if (!truncated.truncated) {
		return {
			content: text,
			bytes: truncated.totalBytes,
			lines: truncated.totalLines,
			totalBytes: truncated.totalBytes,
			totalLines: truncated.totalLines,
			truncated: false,
		};
	}
	if (truncated.firstLineExceedsLimit) {
		const content = sliceUtf8Head(text, DEFAULT_MAX_BYTES);
		const bytes = Buffer.byteLength(content, "utf8");
		return {
			content,
			bytes,
			lines: 1,
			totalBytes: truncated.totalBytes,
			totalLines: truncated.totalLines,
			truncated: true,
		};
	}
	return {
		content: truncated.content,
		bytes: truncated.outputBytes,
		lines: truncated.outputLines,
		totalBytes: truncated.totalBytes,
		totalLines: truncated.totalLines,
		truncated: true,
	};
}

export function boundedPreviewText(fullText: string): string {
	const preview = boundedPreviewFromText(fullText);
	if (!preview.truncated) {
		return fullText;
	}
	return `${preview.content}\n\n[Output truncated: showing ${preview.lines} of ${preview.totalLines} lines (${formatSize(preview.bytes)} of ${formatSize(preview.totalBytes)})]`;
}

export function formatSaveFailureWarning(target: string | undefined, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const subject =
		target !== undefined && target.length > 0 ? `output to ${redactText(target)}` : "full output";
	return `Warning: Failed to save ${subject} after command execution: ${redactText(message)}. Showing bounded output instead.`;
}

export function prependWarning(warning: string | undefined, text: string): string {
	return warning === undefined ? text : `${warning}\n\n${text}`;
}

export function writeSpillFile(content: string): string {
	const dir = join(tmpdir(), "pi-agent-browser-output");
	const filePath = join(dir, `output-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
	writeStringAtomically(filePath, content);
	return filePath;
}

function saveOutputPath(fullText: string, outputPath: string, cwd: string): OutputApplication {
	let resolved: string | undefined;
	try {
		resolved = resolvePathWithinWorkingDirectory(outputPath, cwd);
		writeStringAtomically(resolved, fullText);
	} catch (error) {
		return {
			visibleText: boundedPreviewText(fullText),
			saveWarning: formatSaveFailureWarning(resolved ?? outputPath, error),
		};
	}
	const bytes = Buffer.byteLength(fullText, "utf8");
	const head = sliceUtf8Head(fullText, 800);
	const preview =
		head.length < fullText.length ? `${head}\n... (${formatSize(bytes)} total)` : fullText;
	return {
		visibleText: `Saved output (${formatSize(bytes)}) to ${resolved}\n\n${preview}`,
		savedPath: resolved,
	};
}

function truncateOrSpill(fullText: string): OutputApplication {
	const preview = boundedPreviewFromText(fullText);
	if (!preview.truncated) {
		return { visibleText: fullText };
	}
	let spillPath: string;
	try {
		spillPath = writeSpillFile(fullText);
	} catch (error) {
		return {
			visibleText: boundedPreviewText(fullText),
			saveWarning: formatSaveFailureWarning(undefined, error),
		};
	}
	return {
		visibleText: `${preview.content}\n\n[Output truncated: showing ${preview.lines} of ${preview.totalLines} lines (${formatSize(preview.bytes)} of ${formatSize(preview.totalBytes)}); full output saved to ${spillPath}]`,
		savedPath: spillPath,
	};
}

export function applyOutputPathOrTruncate(
	fullText: string,
	outputPath: string | undefined,
	cwd: string,
): OutputApplication {
	if (outputPath !== undefined && outputPath.trim().length > 0) {
		return saveOutputPath(fullText, outputPath, cwd);
	}
	return truncateOrSpill(fullText);
}
