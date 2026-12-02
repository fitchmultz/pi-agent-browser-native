import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { WebSearchResponse, WebSearchResultItem } from "./exa.js";

const TRACKING_PARAMS = new Set([
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"fbclid",
	"gclid",
	"ref",
]);

const BIDI_OVERRIDE_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

/** Normalize URLs for exact first-wins deduplication without stripping meaningful query params. */
export function normalizeResultUrl(raw: string): string {
	try {
		const parsed = new URL(raw);
		parsed.hash = "";
		parsed.hostname = parsed.hostname.toLowerCase();
		for (const key of Array.from(parsed.searchParams.keys())) {
			if (TRACKING_PARAMS.has(key.toLowerCase())) {
				parsed.searchParams.delete(key);
			}
		}
		parsed.searchParams.sort();
		if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
			parsed.pathname = parsed.pathname.slice(0, -1);
		}
		return parsed.toString();
	} catch {
		return raw.trim();
	}
}

export function dedupeResults(items: readonly WebSearchResultItem[]): WebSearchResultItem[] {
	const seen = new Set<string>();
	const out: WebSearchResultItem[] = [];
	for (const item of items) {
		const key = normalizeResultUrl(item.url);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		out.push(item);
	}
	return out;
}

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

export function sanitizeResponse(response: WebSearchResponse): WebSearchResponse {
	return {
		...response,
		...(hasText(response.synthesis) ? { synthesis: sanitizeDisplayText(response.synthesis) } : {}),
		...(response.grounding
			? {
					grounding: response.grounding.map((g) => ({
						url: sanitizeDisplayText(g.url, true),
						...(hasText(g.title) ? { title: sanitizeDisplayText(g.title, true) } : {}),
					})),
				}
			: {}),
		...(response.notices
			? {
					notices: response.notices
						.map((n) => sanitizeDisplayText(n, true))
						.filter((n) => n.length > 0),
				}
			: {}),
		results: response.results.map((item) => ({
			title: sanitizeDisplayText(item.title, true),
			url: sanitizeDisplayText(item.url, true),
			...(hasText(item.publishedDate)
				? { publishedDate: sanitizeDisplayText(item.publishedDate, true) }
				: {}),
			...(hasText(item.author) ? { author: sanitizeDisplayText(item.author, true) } : {}),
			snippet: sanitizeDisplayText(item.snippet),
		})),
	};
}

export function formatWebSearchText(query: string, response: WebSearchResponse): string {
	const safeQuery = sanitizeDisplayText(query, true);
	const safe = sanitizeResponse(response);
	const header =
		safe.provider === "exa"
			? `Exa web search (${safe.searchType ?? "deep"}) for: ${safeQuery}`
			: `Brave web search for: ${safeQuery}`;
	const lines: string[] = [header];

	if (safe.notices && safe.notices.length > 0) {
		lines.push("", `Notices: ${safe.notices.join(" | ")}`);
	}

	if (hasText(safe.synthesis)) {
		lines.push("", "## Synthesis", safe.synthesis);
		if (safe.grounding && safe.grounding.length > 0) {
			lines.push(
				"",
				"Grounding sources:",
				...safe.grounding.map((g) => `- ${hasText(g.title) ? `${g.title}: ` : ""}${g.url}`),
			);
		}
	}

	if (safe.results.length === 0) {
		lines.push("", "No matching results returned.");
		return lines.join("\n");
	}

	lines.push("", "## Results");
	safe.results.forEach((item, index) => {
		lines.push(`${index + 1}. ${item.title}`);
		lines.push(`   URL: ${item.url}`);
		if (hasText(item.publishedDate)) {
			lines.push(`   Published: ${item.publishedDate}`);
		}
		if (item.snippet.length > 0) {
			lines.push(`   ${item.snippet.replace(/\n+/gu, "\n   ")}`);
		}
	});

	return lines.join("\n");
}

export function writeSearchSpillFile(fullText: string): string {
	const dir = mkdtempSync(join(tmpdir(), "piab-search-"));
	const filePath = join(dir, "output.txt");
	writeFileSync(filePath, fullText, { encoding: "utf8", mode: 0o600 });
	return filePath;
}

export function buildStructured(
	response: WebSearchResponse,
	existingSpillPath: string | undefined,
	ensureSpillPath: () => string,
): { readonly structured: JsonValue; readonly spillPath?: string; readonly truncated: boolean } {
	const toPayload = (
		synthesis: string | undefined,
		results: readonly WebSearchResultItem[],
		outputPath: string | undefined,
	): JsonValue => ({
		ok: true,
		provider: response.provider,
		...(hasText(response.searchType) ? { searchType: response.searchType } : {}),
		...(hasText(synthesis) ? { synthesis } : {}),
		...(response.grounding
			? {
					grounding: response.grounding.map((g) => ({
						url: g.url,
						...(hasText(g.title) ? { title: g.title } : {}),
					})),
				}
			: {}),
		...(response.notices ? { notices: [...response.notices] } : {}),
		...(response.costUsd !== undefined ? { costUsd: response.costUsd } : {}),
		...(hasText(outputPath) ? { outputPath } : {}),
		results: results.map((r) => ({
			title: r.title,
			url: r.url,
			...(hasText(r.publishedDate) ? { publishedDate: r.publishedDate } : {}),
			...(hasText(r.author) ? { author: r.author } : {}),
			snippet: r.snippet,
		})),
	});

	const full = toPayload(response.synthesis, response.results, existingSpillPath);
	if (Buffer.byteLength(JSON.stringify(full), "utf8") <= DEFAULT_MAX_BYTES) {
		return {
			structured: full,
			...(hasText(existingSpillPath) ? { spillPath: existingSpillPath } : {}),
			truncated: false,
		};
	}

	// Ensure full output is persisted before truncating structuredContent so callers always get outputPath.
	const spillPath = existingSpillPath ?? ensureSpillPath();
	let boundedSynthesis = response.synthesis;
	if (hasText(boundedSynthesis)) {
		const synthOnly = toPayload(boundedSynthesis, [], spillPath);
		const synthBytes = Buffer.byteLength(JSON.stringify(synthOnly), "utf8");
		if (synthBytes > DEFAULT_MAX_BYTES) {
			const overhead = synthBytes - Buffer.byteLength(boundedSynthesis, "utf8");
			const budget = Math.max(0, DEFAULT_MAX_BYTES - overhead);
			boundedSynthesis = truncateHead(boundedSynthesis, {
				maxBytes: budget,
				maxLines: DEFAULT_MAX_LINES,
			}).content;
		}
	}
	const kept: WebSearchResultItem[] = [];
	for (const item of response.results) {
		const candidate = toPayload(boundedSynthesis, [...kept, item], spillPath);
		if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > DEFAULT_MAX_BYTES) {
			break;
		}
		kept.push(item);
	}
	return {
		structured: toPayload(boundedSynthesis, kept, spillPath),
		spillPath,
		truncated: true,
	};
}
