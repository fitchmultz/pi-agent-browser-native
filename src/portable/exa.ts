import type { BrowserFetcher } from "./env-types.js";
import { isRecord } from "./schemas.js";
import { nonEmptyString as nonEmptyTrimmed } from "./config-sources.js";
import { EXA_MAX_DOMAINS, EXA_MAX_RESULTS, type ExaSearchType } from "./config-keys.js";

export { EXA_MAX_DOMAINS, EXA_MAX_RESULTS };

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
	readonly fetcher: BrowserFetcher;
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

export const DEFAULT_EXA_ENDPOINT = "https://api.exa.ai/search";
const DEFAULT_HIGHLIGHT_CHARS = 2_000;
const FRESHNESS_DAYS: Readonly<Record<FreshnessWindow, number>> = {
	pd: 1,
	pw: 7,
	pm: 30,
	py: 365,
};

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
	const days = FRESHNESS_DAYS[freshness];
	return new Date(Date.now() - days * 86_400_000).toISOString();
}

function extractHighlights(entry: Record<string, unknown>): string {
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

export function isSearchText(value: unknown): value is string | null | undefined {
	return value === undefined || value === null || typeof value === "string";
}

export function isSearchList(value: unknown): value is readonly unknown[] | undefined {
	return value === undefined || Array.isArray(value);
}

function parseGroundingCitation(cite: unknown, seen: Set<string>): WebSearchGrounding | undefined {
	if (!isRecord(cite) || !isSearchText(cite.title)) {
		return undefined;
	}
	const url = nonEmptyTrimmed(cite.url);
	if (url === undefined || seen.has(url)) {
		return undefined;
	}
	seen.add(url);
	const title = nonEmptyTrimmed(cite.title);
	return { url, ...(title !== undefined ? { title } : {}) };
}

function parseGrounding(raw: readonly unknown[] | undefined): WebSearchGrounding[] {
	if (!raw) {
		return [];
	}
	const seen = new Set<string>();
	const out: WebSearchGrounding[] = [];
	for (const entry of raw) {
		if (
			!isRecord(entry) ||
			(entry.url !== undefined && typeof entry.url !== "string") ||
			!isSearchText(entry.title) ||
			!isSearchList(entry.citations)
		) {
			continue;
		}
		const citations = entry.citations ?? [entry];
		for (const cite of citations) {
			const parsed = parseGroundingCitation(cite, seen);
			if (parsed !== undefined) {
				out.push(parsed);
			}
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
		if (
			isRecord(entry) &&
			typeof entry.message === "string" &&
			(entry.code === undefined || typeof entry.code === "string") &&
			(entry.path === undefined || typeof entry.path === "string")
		) {
			const msg = entry.message.trim();
			if (msg.length === 0) {
				continue;
			}
			const code = nonEmptyTrimmed(entry.code);
			notices.push(code !== undefined ? `[${code}] ${msg}` : msg);
			continue;
		}
		if (typeof entry === "string" && entry.trim().length > 0) {
			notices.push(entry.trim());
		}
	}
	return notices;
}

type ExaPayloadOptions = Omit<ExaSearchRequest, "fetcher"> & { readonly fetcher?: BrowserFetcher };

function buildExaFilterFields(req: ExaPayloadOptions): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	if (req.includeDomains && req.includeDomains.length > 0) {
		fields.includeDomains = req.includeDomains.slice(0, EXA_MAX_DOMAINS);
	}
	if (req.excludeDomains && req.excludeDomains.length > 0) {
		fields.excludeDomains = req.excludeDomains.slice(0, EXA_MAX_DOMAINS);
	}
	if (req.freshness !== undefined) {
		fields.startPublishedDate = freshnessToStartDate(req.freshness);
	}
	const country = nonEmptyTrimmed(req.country);
	if (country !== undefined && country.length === 2) {
		fields.userLocation = country.toUpperCase();
	}
	if (req.safesearch === "moderate" || req.safesearch === "strict") {
		fields.moderation = true;
	}
	return fields;
}

/** Build the Exa `/search` request body using current 2026 Exa Search API conventions. */
export function buildExaPayload(req: ExaPayloadOptions): Record<string, unknown> {
	const isDeep = req.searchType === "deep" || req.searchType === "deep-lite";
	const objective = nonEmptyTrimmed(req.objective);
	const highlights: Record<string, unknown> = {
		maxCharacters: DEFAULT_HIGHLIGHT_CHARS,
		...(objective !== undefined ? { query: objective } : {}),
	};

	const payload: Record<string, unknown> = {
		query: req.query,
		type: req.searchType,
		numResults: Math.min(Math.max(1, req.count), EXA_MAX_RESULTS),
		contents: { highlights },
		...buildExaFilterFields(req),
	};

	if (isDeep && req.synthesize !== false) {
		payload.outputSchema = { type: "text" };
	}
	if (isDeep && req.additionalQueries && req.additionalQueries.length > 0) {
		payload.additionalQueries = req.additionalQueries.slice(0, 10);
	}

	return payload;
}

function wrapExaRequestError(
	error: unknown,
	callerSignal: AbortSignal | undefined,
	timeoutSignal: AbortSignal,
	timeoutMs: number,
	fallbackMessage: string,
): Error {
	if (callerSignal?.aborted === true) {
		return new Error("Exa search aborted.", { cause: error });
	}
	if (timeoutSignal.aborted) {
		return new Error(`Exa search timed out after ${timeoutMs}ms.`, { cause: error });
	}
	return new Error(fallbackMessage, { cause: error });
}

async function fetchExaJson(
	fetcher: BrowserFetcher,
	endpoint: string,
	apiKey: string,
	payload: Record<string, unknown>,
	timeoutMs: number,
	callerSignal?: AbortSignal,
): Promise<unknown> {
	const effectiveTimeoutMs = Math.max(1, timeoutMs);
	const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
	const combinedSignal = callerSignal
		? AbortSignal.any([callerSignal, timeoutSignal])
		: timeoutSignal;

	let response: Response;
	try {
		response = await fetcher(endpoint, {
			method: "POST",
			headers: {
				"x-api-key": apiKey,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": "pi-agent-browser-native",
			},
			body: JSON.stringify(payload),
			signal: combinedSignal,
		});
	} catch (error) {
		throw wrapExaRequestError(
			error,
			callerSignal,
			timeoutSignal,
			effectiveTimeoutMs,
			"Exa search network request failed.",
		);
	}

	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(formatSearchHttpError("Exa", response.status));
	}

	try {
		return await response.json();
	} catch (error) {
		throw wrapExaRequestError(
			error,
			callerSignal,
			timeoutSignal,
			effectiveTimeoutMs,
			"Exa search returned invalid JSON.",
		);
	}
}

function parseExaResultItem(item: unknown): WebSearchResultItem | undefined {
	if (
		!isRecord(item) ||
		!isSearchList(item.highlights) ||
		![item.title, item.publishedDate, item.author, item.summary, item.text].every(isSearchText)
	) {
		return undefined;
	}
	const url = nonEmptyTrimmed(item.url);
	if (url === undefined) {
		return undefined;
	}
	const title = nonEmptyTrimmed(item.title) ?? url;
	const publishedDate = nonEmptyTrimmed(item.publishedDate);
	const author = nonEmptyTrimmed(item.author);
	return {
		title,
		url,
		...(publishedDate !== undefined ? { publishedDate } : {}),
		...(author !== undefined ? { author } : {}),
		snippet: extractHighlights(item),
	};
}

function parseExaResults(rawResults: readonly unknown[] | undefined): WebSearchResultItem[] {
	const results: WebSearchResultItem[] = [];
	for (const item of rawResults ?? []) {
		const parsed = parseExaResultItem(item);
		if (parsed !== undefined) {
			results.push(parsed);
		}
	}
	return results;
}

function isExaOutput(
	value: unknown,
): value is { content?: string | null; grounding?: readonly unknown[] } | null | undefined {
	return (
		value === undefined ||
		value === null ||
		(isRecord(value) && isSearchText(value.content) && isSearchList(value.grounding))
	);
}

function isExaCost(value: unknown): value is { total?: number } | null | undefined {
	return (
		value === undefined ||
		value === null ||
		(isRecord(value) && (value.total === undefined || Number.isFinite(value.total)))
	);
}

function parseExaResponse(raw: unknown, searchType: ExaSearchType): WebSearchResponse {
	if (
		!isRecord(raw) ||
		!isSearchList(raw.results) ||
		!isSearchList(raw.notices) ||
		!isExaOutput(raw.output) ||
		!isExaCost(raw.costDollars)
	) {
		throw new Error("Exa search returned an unexpected response shape.");
	}
	const results = parseExaResults(raw.results);
	const synthesis = nonEmptyTrimmed(raw.output?.content);
	const grounding = parseGrounding(raw.output?.grounding);
	const notices = parseExaNotices(raw.notices);
	const costUsd = raw.costDollars?.total;
	return {
		provider: "exa",
		searchType,
		...(synthesis !== undefined ? { synthesis } : {}),
		...(grounding.length > 0 ? { grounding } : {}),
		...(notices.length > 0 ? { notices } : {}),
		...(costUsd !== undefined ? { costUsd } : {}),
		results,
	};
}

/** Execute a live search against Exa `/search` without Brave rate throttling. */
export async function searchExa(req: ExaSearchRequest): Promise<WebSearchResponse> {
	const endpoint = req.endpoint ?? DEFAULT_EXA_ENDPOINT;
	const payload = buildExaPayload(req);
	const timeoutMs = req.timeoutMs ?? defaultExaTimeoutMs(req.searchType);
	const raw = await fetchExaJson(req.fetcher, endpoint, req.apiKey, payload, timeoutMs, req.signal);
	return parseExaResponse(raw, req.searchType);
}
