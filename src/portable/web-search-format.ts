import { DEFAULT_MAX_BYTES, hasText, sanitizeDisplayText, sliceUtf8Head } from "./text.js";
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

const NOTICES_WRAPPER_BYTES = Buffer.byteLength(',"notices":[]', "utf8");
const GROUNDING_WRAPPER_BYTES = Buffer.byteLength(',"grounding":[]', "utf8");
const SYNTHESIS_WRAPPER_BYTES = Buffer.byteLength(',"synthesis":""', "utf8");

function serializedByteLength(value: JsonValue): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function serializeGroundingItem(item: WebSearchGrounding): JsonValue {
	return {
		url: item.url,
		...(hasText(item.title) ? { title: item.title } : {}),
	};
}

function serializeResultItem(item: WebSearchResultItem): JsonValue {
	return {
		title: item.title,
		url: item.url,
		...(hasText(item.publishedDate) ? { publishedDate: item.publishedDate } : {}),
		...(hasText(item.author) ? { author: item.author } : {}),
		snippet: item.snippet,
	};
}

function fitPrefixWithinBudget<T>(
	items: readonly T[],
	baseBytes: number,
	wrapperBytes: number,
	itemBytes: (item: T) => number,
): T[] {
	const kept: T[] = [];
	let totalBytes = baseBytes;
	for (const item of items) {
		const addedBytes = (kept.length === 0 ? wrapperBytes : 1) + itemBytes(item);
		if (totalBytes + addedBytes > DEFAULT_MAX_BYTES) {
			break;
		}
		totalBytes += addedBytes;
		kept.push(item);
	}
	return kept;
}

function truncateSynthesisToBudget(synthesis: string, baseBytes: number): string | undefined {
	const availableJsonBytes = DEFAULT_MAX_BYTES - baseBytes - SYNTHESIS_WRAPPER_BYTES;
	if (availableJsonBytes <= 0) {
		return undefined;
	}
	let candidate = sliceUtf8Head(synthesis, availableJsonBytes);
	while (candidate.length > 0) {
		const encodedInnerBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8") - 2;
		if (encodedInnerBytes <= availableJsonBytes) {
			return candidate;
		}
		const rawBytes = Buffer.byteLength(candidate, "utf8");
		const scaledBudget = Math.floor(
			(rawBytes * availableJsonBytes) / Math.max(1, encodedInnerBytes),
		);
		const nextMaxBytes = Math.min(rawBytes - 1, Math.max(0, scaledBudget));
		if (nextMaxBytes <= 0) {
			return undefined;
		}
		candidate = sliceUtf8Head(candidate, nextMaxBytes);
	}
	return undefined;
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
			? { grounding: meta.grounding.map(serializeGroundingItem) }
			: {}),
		...(meta.notices && meta.notices.length > 0 ? { notices: [...meta.notices] } : {}),
		...(response.costUsd !== undefined ? { costUsd: response.costUsd } : {}),
		...(hasText(outputPath) ? { outputPath } : {}),
		results: results.map(serializeResultItem),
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
	const bareBytes = serializedByteLength(
		buildSearchStructuredPayload(response, undefined, [], spillPath, {}),
	);
	const notices = response.notices
		? fitPrefixWithinBudget(response.notices, bareBytes, NOTICES_WRAPPER_BYTES, (notice) =>
				serializedByteLength(notice),
			)
		: undefined;
	const afterNoticesBytes =
		notices && notices.length > 0
			? serializedByteLength(
					buildSearchStructuredPayload(response, undefined, [], spillPath, { notices }),
				)
			: bareBytes;
	const grounding = response.grounding
		? fitPrefixWithinBudget(
				response.grounding,
				afterNoticesBytes,
				GROUNDING_WRAPPER_BYTES,
				(item) => serializedByteLength(serializeGroundingItem(item)),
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
	const baseBytesWithoutSynthesis = serializedByteLength(
		buildSearchStructuredPayload(response, undefined, [], spillPath, meta),
	);
	const boundedSynthesis = hasText(response.synthesis)
		? truncateSynthesisToBudget(response.synthesis, baseBytesWithoutSynthesis)
		: undefined;
	const baseBytesWithSynthesis = serializedByteLength(
		buildSearchStructuredPayload(response, boundedSynthesis, [], spillPath, meta),
	);
	const kept = fitPrefixWithinBudget(response.results, baseBytesWithSynthesis, 0, (item) =>
		serializedByteLength(serializeResultItem(item)),
	);
	return {
		structured: buildSearchStructuredPayload(response, boundedSynthesis, kept, spillPath, meta),
		...(spillPath.length > 0 ? { spillPath } : {}),
		truncated: true,
	};
}
