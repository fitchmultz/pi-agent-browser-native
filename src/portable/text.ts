import { stripVTControlCharacters } from "node:util";
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_MAX_LINES = 2000;
export function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
interface Truncation {
	content: string;
	truncated: boolean;
	truncatedBy: "bytes" | "lines" | null;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	firstLineExceedsLimit: boolean;
}
export function truncateHead(
	text: string,
	{
		maxBytes = DEFAULT_MAX_BYTES,
		maxLines = DEFAULT_MAX_LINES,
	}: { maxBytes?: number; maxLines?: number } = {},
): Truncation {
	const lines = text.split("\n");
	if (lines.at(-1) === "") {
		lines.pop();
	}
	const totalBytes = Buffer.byteLength(text),
		totalLines = lines.length;
	if (totalBytes <= maxBytes && totalLines <= maxLines) {
		return {
			content: text,
			truncated: false,
			truncatedBy: null,
			totalBytes,
			totalLines,
			outputBytes: totalBytes,
			outputLines: totalLines,
			firstLineExceedsLimit: false,
		};
	}
	let outputBytes = 0,
		outputLines = 0;
	for (const line of lines) {
		const size = Buffer.byteLength(line) + (outputLines > 0 ? 1 : 0);
		if (outputLines >= maxLines || outputBytes + size > maxBytes) {
			break;
		}
		outputBytes += size;
		outputLines++;
	}
	return {
		content: lines.slice(0, outputLines).join("\n"),
		truncated: true,
		truncatedBy: outputLines >= maxLines && outputLines < totalLines ? "lines" : "bytes",
		totalBytes,
		totalLines,
		outputBytes,
		outputLines,
		firstLineExceedsLimit: Buffer.byteLength(lines[0] ?? "") > maxBytes,
	};
}
/** Slice a string to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function sliceUtf8Head(text: string, maxBytes: number): string {
	const limit = Math.max(0, Math.floor(maxBytes));
	if (limit === 0 || text.length === 0) {
		return "";
	}
	if (Buffer.byteLength(text, "utf8") <= limit) {
		return text;
	}
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const codePoint = char.codePointAt(0) ?? 0;
		let width = 4;
		if (codePoint <= 0x7f) {
			width = 1;
		} else if (codePoint <= 0x7ff) {
			width = 2;
		} else if (codePoint <= 0xffff) {
			width = 3;
		}
		if (bytes + width > limit) {
			break;
		}
		bytes += width;
		end += char.length;
	}
	return text.slice(0, end);
}
export function stripTerminalSequences(text: string): string {
	return stripVTControlCharacters(
		text.replace(/(?:\x1b[PX^_\]]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/gu, ""),
	);
}
export function replaceControlCharacters(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
}
const BIDI_OVERRIDE_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
/** Strip ANSI/OSC/DCS sequences, control characters, and bidi overrides from untrusted provider text. */
export function sanitizeDisplayText(raw: string, singleLine = false): string {
	const cleaned = stripTerminalSequences(raw).replace(BIDI_OVERRIDE_RE, "");
	if (singleLine) {
		return replaceControlCharacters(cleaned).replace(/\s+/gu, " ").trim();
	}
	return cleaned
		.split(/\r?\n/u)
		.map((line) => replaceControlCharacters(line))
		.join("\n")
		.trim();
}
