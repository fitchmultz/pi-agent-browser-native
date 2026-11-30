import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ExaSearchType } from "./config.js";

export type FreshnessWindow = "pd" | "pw" | "pm" | "py";
export type SafeSearchLevel = "off" | "moderate" | "strict";

export interface WebSearchResultItem {
	readonly title: string;
	readonly url: string;
	readonly publishedDate?: string;
	readonly author?: string;
	readonly snippet: string;
}

export interface WebSearchGrounding {
	readonly url: string;
	readonly title?: string;
}

export interface WebSearchResponse {
	readonly provider: "exa" | "brave";
	readonly searchType?: ExaSearchType;
	readonly synthesis?: string;
	readonly grounding?: readonly WebSearchGrounding[];
	readonly notices?: readonly string[];
	readonly costUsd?: number;
	readonly results: readonly WebSearchResultItem[];
}

export interface ExaSearchRequest {
	readonly apiKey: string;
	readonly query: string;
	readonly searchType: ExaSearchType;
	readonly count: number;
	readonly synthesize?: boolean;
	readonly objective?: string;
	readonly additionalQueries?: readonly string[];
	readonly includeDomains?: readonly string[];
	readonly excludeDomains?: readonly string[];
	readonly freshness?: FreshnessWindow;
	readonly country?: string;
	readonly safesearch?: SafeSearchLevel;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly endpoint?: string;
}

const DEFAULT_EXA_ENDPOINT = "https://api.exa.ai/search";
const DEFAULT_HIGHLIGHT_CHARS = 2_000;
/** Documented Exa `/search` limits (`https://docs.exa.ai/reference/search`). */
export const EXA_MAX_RESULTS = 100;
export const EXA_MAX_DOMAINS = 1_200;

/**
 * Request timeouts sized at ~5x Exa's published `/search` latency ranges
 * (`https://docs.exa.ai/reference/search`: `deep` 4-12s, `deep-lite` ~4s, `auto` ~1s, `lite` <0.5s)
 * so normal slow responses finish while stalled connections still fail boundedly.
 */
function defaultExaTimeoutMs(searchType: ExaSearchType): number {
	if (searchType === "deep") {
		return 60_000;
	}
	if (searchType === "deep-lite") {
		return 30_000;
	}
	return 15_000;
}

const ExaNoticeObjectSchema = Type.Object({
	code: Type.Optional(Type.String()),
	path: Type.Optional(Type.String()),
	message: Type.String(),
});

const ExaCitationSchema = Type.Object({
	url: Type.String(),
	title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const ExaGroundingEntrySchema = Type.Object({
	url: Type.Optional(Type.String()),
	title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	citations: Type.Optional(Type.Array(Type.Unknown())),
});

const ExaResultItemSchema = Type.Object({
	url: Type.String(),
	title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	publishedDate: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	author: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	highlights: Type.Optional(Type.Array(Type.Unknown())),
	summary: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	text: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const ExaResponseSchema = Type.Object({
	results: Type.Optional(Type.Array(Type.Unknown())),
	output: Type.Optional(
		Type.Union([
			Type.Object({
				content: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				grounding: Type.Optional(Type.Array(Type.Unknown())),
			}),
			Type.Null(),
		]),
	),
	notices: Type.Optional(Type.Array(Type.Unknown())),
	costDollars: Type.Optional(
		Type.Union([
			Type.Object({
				total: Type.Optional(Type.Number()),
			}),
			Type.Null(),
		]),
	),
});

/** Deterministic, source-free HTTP error message (never echoes provider response bodies). */
export function formatSearchHttpError(provider: "Exa" | "Brave", status: number): string {
	if (status === 401 || status === 403) {
		return `${provider} search failed (HTTP ${status}): API key rejected or unauthorized. Check your configured API key.`;
	}
	if (status === 429) {
		return `${provider} search failed (HTTP 429): rate limit exceeded. Wait before retrying rather than retrying in a tight loop.`;
	}
	if (status === 400 || status === 422) {
		return `${provider} search failed (HTTP ${status}): request parameters were rejected by ${provider}.`;
	}
	if (status >= 500) {
		return `${provider} search failed (HTTP ${status}): ${provider} service error. Try again later or switch providers.`;
	}
	return `${provider} search failed (HTTP ${status}).`;
}

function freshnessToStartDate(freshness: FreshnessWindow): string {
	const days = freshness === "pd" ? 1 : freshness === "pw" ? 7 : freshness === "pm" ? 30 : 365;
	return new Date(Date.now() - days * 86_400_000).toISOString();
}

function extractHighlights(entry: {
	readonly highlights?: readonly unknown[];
	readonly summary?: string | null;
	readonly text?: string | null;
}): string {
	if (Array.isArray(entry.highlights)) {
		const parts = entry.highlights
			.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
			.map((h) => h.trim());
		if (parts.length > 0) {
			return parts.join("\n");
		}
	}
	if (typeof entry.summary === "string" && entry.summary.trim().length > 0) {
		return entry.summary.trim();
	}
	if (typeof entry.text === "string" && entry.text.trim().length > 0) {
		return entry.text.trim().slice(0, DEFAULT_HIGHLIGHT_CHARS);
	}
	return "";
}

function parseGrounding(raw: readonly unknown[] | undefined): WebSearchGrounding[] {
	if (!raw) {
		return [];
	}
	const seen = new Set<string>();
	const out: WebSearchGrounding[] = [];
	for (const entry of raw) {
		if (!Check(ExaGroundingEntrySchema, entry)) {
			continue;
		}
		const citations = Array.isArray(entry.citations) ? entry.citations : [entry];
		for (const cite of citations) {
			if (!Check(ExaCitationSchema, cite) || cite.url.trim().length === 0) {
				continue;
			}
			const url = cite.url.trim();
			if (seen.has(url)) {
				continue;
			}
			seen.add(url);
			const title =
				typeof cite.title === "string" && cite.title.trim().length > 0
					? cite.title.trim()
					: undefined;
			out.push({ url, ...(title ? { title } : {}) });
		}
	}
	return out;
}

/** Parse Exa OpenAPI `SearchNoticeOutput` (`{ code, path, message }`) and string fallbacks. */
export function parseExaNotices(raw: readonly unknown[] | undefined): string[] {
	if (!raw) {
		return [];
	}
	const notices: string[] = [];
	for (const entry of raw) {
		if (Check(ExaNoticeObjectSchema, entry)) {
			const msg = entry.message.trim();
			if (msg.length === 0) {
				continue;
			}
			const code = entry.code?.trim();
			notices.push(code ? `[${code}] ${msg}` : msg);
			continue;
		}
		if (typeof entry === "string" && entry.trim().length > 0) {
			notices.push(entry.trim());
		}
	}
	return notices;
}

/** Build the Exa `/search` request body using current 2026 Exa Search API conventions. */
export function buildExaPayload(req: ExaSearchRequest): Record<string, unknown> {
	const isDeep = req.searchType === "deep" || req.searchType === "deep-lite";
	const highlights: Record<string, unknown> = {
		maxCharacters: DEFAULT_HIGHLIGHT_CHARS,
	};
	if (req.objective && req.objective.trim().length > 0) {
		highlights.query = req.objective.trim();
	}

	const payload: Record<string, unknown> = {
		query: req.query,
		type: req.searchType,
		numResults: Math.min(Math.max(1, req.count), EXA_MAX_RESULTS),
		contents: { highlights },
	};

	if (isDeep && req.synthesize !== false) {
		payload.outputSchema = { type: "text" };
	}
	if (isDeep && req.additionalQueries && req.additionalQueries.length > 0) {
		payload.additionalQueries = req.additionalQueries.slice(0, 10);
	}
	if (req.includeDomains && req.includeDomains.length > 0) {
		payload.includeDomains = req.includeDomains.slice(0, EXA_MAX_DOMAINS);
	}
	if (req.excludeDomains && req.excludeDomains.length > 0) {
		payload.excludeDomains = req.excludeDomains.slice(0, EXA_MAX_DOMAINS);
	}
	if (req.freshness) {
		payload.startPublishedDate = freshnessToStartDate(req.freshness);
	}
	if (req.country && req.country.trim().length === 2) {
		payload.userLocation = req.country.trim().toUpperCase();
	}
	if (req.safesearch === "moderate" || req.safesearch === "strict") {
		payload.moderation = true;
	}

	return payload;
}

/** Execute a live search against Exa `/search` without Brave rate throttling. */
export async function searchExa(req: ExaSearchRequest): Promise<WebSearchResponse> {
	const endpoint = req.endpoint ?? DEFAULT_EXA_ENDPOINT;
	const payload = buildExaPayload(req);
	const timeoutMs = req.timeoutMs ?? defaultExaTimeoutMs(req.searchType);
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const combinedSignal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

	let response: Response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"x-api-key": req.apiKey,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": "pi-agent-browser-native",
			},
			body: JSON.stringify(payload),
			signal: combinedSignal,
		});
	} catch (error) {
		if (req.signal?.aborted) {
			throw new Error("Exa search aborted.", { cause: error });
		}
		if (timeoutSignal.aborted) {
			throw new Error(`Exa search timed out after ${timeoutMs}ms.`, { cause: error });
		}
		throw new Error("Exa search network request failed.", { cause: error });
	}

	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(formatSearchHttpError("Exa", response.status));
	}

	let raw: unknown;
	try {
		raw = await response.json();
	} catch (error) {
		if (req.signal?.aborted) {
			throw new Error("Exa search aborted.", { cause: error });
		}
		if (timeoutSignal.aborted) {
			throw new Error(`Exa search timed out after ${timeoutMs}ms.`, { cause: error });
		}
		throw new Error("Exa search returned invalid JSON.", { cause: error });
	}

	if (!Check(ExaResponseSchema, raw)) {
		throw new Error("Exa search returned an unexpected response shape.");
	}

	const results: WebSearchResultItem[] = [];
	if (raw.results) {
		for (const item of raw.results) {
			if (!Check(ExaResultItemSchema, item) || item.url.trim().length === 0) {
				continue;
			}
			const url = item.url.trim();
			const title =
				typeof item.title === "string" && item.title.trim().length > 0 ? item.title.trim() : url;
			const publishedDate =
				typeof item.publishedDate === "string" && item.publishedDate.trim().length > 0
					? item.publishedDate.trim()
					: undefined;
			const author =
				typeof item.author === "string" && item.author.trim().length > 0
					? item.author.trim()
					: undefined;
			results.push({
				title,
				url,
				...(publishedDate ? { publishedDate } : {}),
				...(author ? { author } : {}),
				snippet: extractHighlights(item),
			});
		}
	}

	const synthesis =
		raw.output && typeof raw.output.content === "string" && raw.output.content.trim().length > 0
			? raw.output.content.trim()
			: undefined;
	const grounding = raw.output ? parseGrounding(raw.output.grounding) : [];
	const notices = parseExaNotices(raw.notices);
	const costUsd = raw.costDollars?.total;

	return {
		provider: "exa",
		searchType: req.searchType,
		...(synthesis ? { synthesis } : {}),
		...(grounding.length > 0 ? { grounding } : {}),
		...(notices.length > 0 ? { notices } : {}),
		...(costUsd !== undefined ? { costUsd } : {}),
		results,
	};
}
