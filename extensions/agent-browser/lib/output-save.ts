import { randomUUID } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFileQuietly, writeStringAtomically } from "./atomic-write.js";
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

const SPILL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SPILL_ENTRIES_TO_SCAN = 256;

function tempSpillDirectory(): string {
	return join(tmpdir(), "pi-agent-browser-output");
}

export function newTempSpillPath(): string {
	return join(tempSpillDirectory(), `output-${randomUUID()}.txt`);
}

function pruneSpillEntry(path: string, cutoff: number): void {
	try {
		const stats = lstatSync(path, { throwIfNoEntry: false });
		if (stats?.isFile() === true && stats.mtimeMs < cutoff) {
			removeFileQuietly(path);
		}
	} catch {
		// Retention is best effort, including when another process removes a file.
	}
}

export function pruneTempSpills(activePath: string): void {
	try {
		const dir = opendirSync(tempSpillDirectory());
		const cutoff = Date.now() - SPILL_RETENTION_MS;
		try {
			for (let i = 0; i < MAX_SPILL_ENTRIES_TO_SCAN; i++) {
				const entry = dir.readSync();
				if (entry === null) {
					break;
				}
				const path = join(dir.path, entry.name);
				if (path !== activePath && entry.isFile() && /^output-.*\.txt$/u.test(entry.name)) {
					pruneSpillEntry(path, cutoff);
				}
			}
		} finally {
			dir.closeSync();
		}
	} catch {
		// Retention must not turn a successful save into a warning.
	}
}

export function writeSpillFile(content: string): string {
	const filePath = newTempSpillPath();
	writeStringAtomically(filePath, content);
	pruneTempSpills(filePath);
	return filePath;
}

export function formatSavedOutputPreview(path: string, text: string, bytes: number): string {
	const head = sliceUtf8Head(text, 800);
	const size = formatSize(bytes);
	const preview = head.length < text.length ? `${head}\n... (${size} total)` : text;
	return `Saved output (${size}) to ${path}\n\n${preview}`;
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
	return {
		visibleText: formatSavedOutputPreview(resolved, fullText, Buffer.byteLength(fullText, "utf8")),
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
	if (outputPath !== undefined) {
		return saveOutputPath(fullText, outputPath, cwd);
	}
	return truncateOrSpill(fullText);
}
