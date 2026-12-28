import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	hasText,
	sanitizeDisplayText,
	sliceUtf8Head,
	truncateHead,
} from "./text.js";
import type { JsonValue } from "./env-types.js";
import type { WebSearchGrounding, WebSearchResponse, WebSearchResultItem } from "./exa.js";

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

function groundingLine(
	source: WebSearchGrounding,
	results: readonly WebSearchResultItem[],
): string {
	const index = results.findIndex((item) => item.title === source.title && item.url === source.url);
	const full = hasText(source.title) ? `${source.title}: ${source.url}` : source.url;
	const reference = `Result ${index + 1}`;
	return `- ${index >= 0 && reference.length < full.length ? reference : full}`;
}

export function formatWebSearchText(
	query: string,
	response: WebSearchResponse,
	mode: "full" | "inline" = "full",
	options?: { readonly alreadySanitized?: boolean },
): string {
	const safeQuery = sanitizeDisplayText(query, true);
	const safe = options?.alreadySanitized === true ? response : sanitizeResponse(response);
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
				...safe.grounding.map((g) => groundingLine(g, mode === "inline" ? safe.results : [])),
			);
		}
	}

	if (safe.results.length === 0) {
		lines.push("", "No matching results returned.");
		return lines.join("\n");
	}

	lines.push("", "## Results", ...resultLines(safe.results, mode));
	return lines.join("\n");
}

function resultLines(results: readonly WebSearchResultItem[], mode: "full" | "inline"): string[] {
	const lines: string[] = [];
	const firstSnippet = mode === "inline" ? new Map<string, number>() : undefined;
	results.forEach((item, index) => {
		lines.push(`${index + 1}. ${item.title}`);
		if (mode === "full" || item.title !== item.url) {
			lines.push(`   URL: ${item.url}`);
		}
		if (hasText(item.publishedDate)) {
			lines.push(`   Published: ${item.publishedDate}`);
		}
		if (item.snippet.length > 0) {
			const snippet = item.snippet.replace(/\n+/gu, "\n   ");
			const first = firstSnippet?.get(item.snippet);
			if (first === undefined) {
				firstSnippet?.set(item.snippet, index + 1);
				lines.push(`   ${snippet}`);
			} else {
				const reference = `[Same snippet as Result ${first}]`;
				lines.push(`   ${reference.length < snippet.length ? reference : snippet}`);
			}
		}
	});

	return lines;
}

function serializedByteLength(value: JsonValue): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitPrefixWithinBudget<T>(
	items: readonly T[],
	measure: (subset: readonly T[]) => number,
): T[] {
	const kept: T[] = [];
	for (const item of items) {
		const next = [...kept, item];
		if (measure(next) > DEFAULT_MAX_BYTES) {
			break;
		}
		kept.push(item);
	}
	return kept;
}

function truncateSynthesisToBudget(
	synthesis: string,
	measureWithSynthesis: (candidate: string | undefined) => number,
): string | undefined {
	let candidate = clampTextHead(synthesis, DEFAULT_MAX_BYTES);
	let currentTotalBytes = measureWithSynthesis(candidate);
	if (currentTotalBytes <= DEFAULT_MAX_BYTES) {
		return candidate.length > 0 ? candidate : undefined;
	}
	const baseBytes = measureWithSynthesis(undefined);
	// `,"synthesis":""` adds 15 bytes around the JSON-escaped inner string content.
	const availableJsonBytes = DEFAULT_MAX_BYTES - baseBytes - 15;
	if (availableJsonBytes <= 0) {
		return undefined;
	}
	while (candidate.length > 0 && currentTotalBytes > DEFAULT_MAX_BYTES) {
		const rawBytes = Buffer.byteLength(candidate, "utf8");
		const encodedBytes = Math.max(1, Buffer.byteLength(JSON.stringify(candidate), "utf8") - 2);
		const scaledBudget = Math.floor((rawBytes * availableJsonBytes) / encodedBytes);
		const nextMaxBytes = Math.min(rawBytes - 1, Math.max(0, scaledBudget));
		if (nextMaxBytes <= 0) {
			return undefined;
		}
		candidate = clampTextHead(candidate, nextMaxBytes);
		currentTotalBytes = measureWithSynthesis(candidate);
	}
	return candidate.length > 0 ? candidate : undefined;
}

function clampTextHead(text: string, maxBytes: number): string {
	const truncated = truncateHead(text, {
		maxBytes,
		maxLines: DEFAULT_MAX_LINES,
	});
	if (truncated.content.length > 0) {
		return truncated.content;
	}
	return truncated.firstLineExceedsLimit ? sliceUtf8Head(text, maxBytes) : "";
}

interface PayloadMetadata {
	readonly grounding?: readonly WebSearchGrounding[];
	readonly notices?: readonly string[];
}

function buildSearchStructuredPayload(
	response: WebSearchResponse,
	synthesis: string | undefined,
	results: readonly WebSearchResultItem[],
	outputPath: string | undefined,
	meta: PayloadMetadata,
): JsonValue {
	return {
		ok: true,
		provider: response.provider,
		...(hasText(response.searchType) ? { searchType: response.searchType } : {}),
		...(hasText(synthesis) ? { synthesis } : {}),
		...(meta.grounding && meta.grounding.length > 0
			? {
					grounding: meta.grounding.map((g) => ({
						url: g.url,
						...(hasText(g.title) ? { title: g.title } : {}),
					})),
				}
			: {}),
		...(meta.notices && meta.notices.length > 0 ? { notices: [...meta.notices] } : {}),
		...(response.costUsd !== undefined ? { costUsd: response.costUsd } : {}),
		...(hasText(outputPath) ? { outputPath } : {}),
		results: results.map((r) => ({
			title: r.title,
			url: r.url,
			...(hasText(r.publishedDate) ? { publishedDate: r.publishedDate } : {}),
			...(hasText(r.author) ? { author: r.author } : {}),
			snippet: r.snippet,
		})),
	};
}

function boundMetadataToBudget(response: WebSearchResponse, spillPath: string): PayloadMetadata {
	const initial: PayloadMetadata = {
		...(response.grounding ? { grounding: response.grounding } : {}),
		...(response.notices ? { notices: response.notices } : {}),
	};
	const emptyBytes = serializedByteLength(
		buildSearchStructuredPayload(response, undefined, [], spillPath, initial),
	);
	if (emptyBytes <= DEFAULT_MAX_BYTES) {
		return initial;
	}
	const notices = response.notices
		? fitPrefixWithinBudget(response.notices, (subset) =>
				serializedByteLength(
					buildSearchStructuredPayload(response, undefined, [], spillPath, { notices: subset }),
				),
			)
		: undefined;
	const grounding = response.grounding
		? fitPrefixWithinBudget(response.grounding, (subset) =>
				serializedByteLength(
					buildSearchStructuredPayload(response, undefined, [], spillPath, {
						...(notices ? { notices } : {}),
						grounding: subset,
					}),
				),
			)
		: undefined;
	return {
		...(grounding ? { grounding } : {}),
		...(notices ? { notices } : {}),
	};
}

export function buildStructured(
	response: WebSearchResponse,
	existingSpillPath: string | undefined,
): { readonly structured: JsonValue; readonly spillPath?: string; readonly truncated: boolean } {
	const initialMeta: PayloadMetadata = {
		...(response.grounding ? { grounding: response.grounding } : {}),
		...(response.notices ? { notices: response.notices } : {}),
	};
	const full = buildSearchStructuredPayload(
		response,
		response.synthesis,
		response.results,
		existingSpillPath,
		initialMeta,
	);
	if (serializedByteLength(full) <= DEFAULT_MAX_BYTES) {
		return {
			structured: full,
			...(hasText(existingSpillPath) ? { spillPath: existingSpillPath } : {}),
			truncated: false,
		};
	}

	const spillPath = existingSpillPath ?? "";
	const meta = boundMetadataToBudget(response, spillPath);
	const boundedSynthesis = hasText(response.synthesis)
		? truncateSynthesisToBudget(response.synthesis, (candidate) =>
				serializedByteLength(
					buildSearchStructuredPayload(response, candidate, [], spillPath, meta),
				),
			)
		: undefined;
	const kept = fitPrefixWithinBudget(response.results, (subset) =>
		serializedByteLength(
			buildSearchStructuredPayload(response, boundedSynthesis, subset, spillPath, meta),
		),
	);
	return {
		structured: buildSearchStructuredPayload(response, boundedSynthesis, kept, spillPath, meta),
		...(spillPath.length > 0 ? { spillPath } : {}),
		truncated: true,
	};
}
