import type { BrowserFetcher } from "./env-types.js";
import { isRecord } from "./schemas.js";
import { nonEmptyString as nonEmptyTrimmed } from "./config-sources.js";
import { EXA_MAX_DOMAINS, EXA_MAX_RESULTS, type ExaSearchType } from "./config-keys.js";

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

interface ExaSearchRequest {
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

const MAX_SEARCH_ERROR_BODY_BYTES = 64 * 1024;
const MAX_SEARCH_TIMEOUT_MS = 2_147_483_647;

export function normalizeSearchTimeoutMs(
	timeoutMs: number | undefined,
	fallbackMs: number,
): number {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
		return fallbackMs;
	}
	return Math.max(1, Math.min(MAX_SEARCH_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function normalizeSearchErrorCode(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return /^[A-Za-z0-9_.-]{1,64}$/u.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

function extractSearchErrorCode(rawText: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) {
		return undefined;
	}
	const error = isRecord(parsed["error"]) ? parsed["error"] : undefined;
	return (
		normalizeSearchErrorCode(error?.["code"]) ??
		normalizeSearchErrorCode(error?.["type"]) ??
		normalizeSearchErrorCode(parsed["tag"]) ??
		normalizeSearchErrorCode(parsed["code"]) ??
		normalizeSearchErrorCode(parsed["type"])
	);
}

/** Read only the machine-readable error code/tag from an HTTP error body without retaining text. */
export async function readSearchHttpErrorCode(response: Response): Promise<string | undefined> {
	if (response.body === null || response.body.locked) {
		return undefined;
	}
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	try {
		reader = response.body.getReader();
		while (bytes < MAX_SEARCH_ERROR_BODY_BYTES) {
			const next = await reader.read();
			if (next.done) {
				text += decoder.decode();
				break;
			}
			const chunk = next.value.subarray(0, MAX_SEARCH_ERROR_BODY_BYTES - bytes);
			bytes += chunk.byteLength;
			text += decoder.decode(chunk, { stream: true });
		}
	} catch {
		return undefined;
	} finally {
		await reader?.cancel().catch(() => undefined);
	}
	return extractSearchErrorCode(text);
}

// Only distinguish provider codes that change the next action. Never echo response text.
function searchErrorHint(
	provider: "Exa" | "Brave",
	status: number,
	code?: string,
): string | undefined {
	switch (`${provider}:${status}:${code ?? ""}`) {
		case "Brave:400:OPTION_NOT_IN_PLAN":
		case "Exa:403:FEATURE_DISABLED":
			return "This search type or option isn't available on your plan.";
		case "Brave:422:SUBSCRIPTION_TOKEN_INVALID":
		case "Brave:422:SUBSCRIPTION_NOT_FOUND":
			return "API key was rejected. Check BRAVE_API_KEY.";
		case "Brave:429:QUOTA_LIMITED":
			return "Monthly quota exceeded. Check your plan or wait for the quota to reset.";
		case "Exa:402:NO_MORE_CREDITS":
			return "insufficient Exa credits. Check your team balance.";
		case "Exa:402:X402_PAYMENT_REQUIRED":
			return "Payment required. Check EXA_API_KEY or add credits.";
		case "Exa:403:REGION_UNAVAILABLE":
			return "Choose an Exa endpoint for your region.";
		case "Exa:403:TEAM_BLOCKED":
			return "Exa team access is blocked. Check your Exa account or contact support.";
		case "Exa:403:PROHIBITED_CONTENT":
		case "Exa:403:CONTENT_FILTER_ERROR":
			return "Exa content policy blocked the request. Adjust the query.";
		case "Exa:429:CONCURRENCY_LIMIT_REACHED":
			return "The concurrency limit was reached. Wait for in-flight searches to finish.";
	}
	switch (status) {
		case 400:
		case 422:
			return `Search parameters were rejected by ${provider}. Check your query and options.`;
		case 401:
		case 403:
			return `Check ${provider.toUpperCase()}_API_KEY and plan access.`;
		case 402:
			return `Check your ${provider} credits, budget, or billing.`;
		case 429:
			return "The rate limit was exceeded. Wait before retrying.";
		default:
			return status >= 500
				? `${provider} service error. Try again later or switch providers.`
				: undefined;
	}
}

export function formatSearchHttpError(
	provider: "Exa" | "Brave",
	status: number,
	errorCode?: string,
): string {
	const hint = searchErrorHint(provider, status, normalizeSearchErrorCode(errorCode));
	const prefix = `${provider} search failed (HTTP ${status})`;
	return hint === undefined ? `${prefix}.` : `${prefix}: ${hint}`;
}

function freshnessToStartDate(freshness: FreshnessWindow): string {
	const days = FRESHNESS_DAYS[freshness];
	return new Date(Date.now() - days * 86_400_000).toISOString();
}

function sliceUtf16Safe(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	let cut = maxChars;
	if (cut > 0) {
		const lastCode = text.charCodeAt(cut - 1);
		const nextCode = text.charCodeAt(cut);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
			cut -= 1;
		}
	}
	return text.slice(0, cut);
}

function extractHighlights(entry: Record<string, unknown>): string {
	if (Array.isArray(entry["highlights"])) {
		const parts = entry["highlights"]
			.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
			.map((h) => h.trim());
		if (parts.length > 0) {
			return parts.join("\n");
		}
	}
	if (typeof entry["summary"] === "string" && entry["summary"].trim().length > 0) {
		return entry["summary"].trim();
	}
	if (typeof entry["text"] === "string" && entry["text"].trim().length > 0) {
		return sliceUtf16Safe(entry["text"].trim(), DEFAULT_HIGHLIGHT_CHARS);
	}
	return "";
}

export function isSearchText(value: unknown): value is string | null | undefined {
	return value === undefined || value === null || typeof value === "string";
}

export function isSearchList(value: unknown): value is readonly unknown[] | null | undefined {
	return value === undefined || value === null || Array.isArray(value);
}

function parseGroundingCitation(cite: unknown, seen: Set<string>): WebSearchGrounding | undefined {
	if (!isRecord(cite) || !isSearchText(cite["title"])) {
		return undefined;
	}
	const url = nonEmptyTrimmed(cite["url"]);
	if (url === undefined || seen.has(url)) {
		return undefined;
	}
	seen.add(url);
	const title = nonEmptyTrimmed(cite["title"]);
	return { url, ...(title !== undefined ? { title } : {}) };
}

function parseGrounding(raw: readonly unknown[] | null | undefined): WebSearchGrounding[] {
	if (!raw) {
		return [];
	}
	const seen = new Set<string>();
	const out: WebSearchGrounding[] = [];
	for (const entry of raw) {
		if (
			!isRecord(entry) ||
			!isSearchText(entry["url"]) ||
			!isSearchText(entry["title"]) ||
			!isSearchList(entry["citations"])
		) {
			continue;
		}
		const citations = entry["citations"] ?? [entry];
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
function parseExaNotices(raw: readonly unknown[] | null | undefined): string[] {
	if (!raw) {
		return [];
	}
	const notices: string[] = [];
	for (const entry of raw) {
		if (
			isRecord(entry) &&
			typeof entry["message"] === "string" &&
			isSearchText(entry["code"]) &&
			isSearchText(entry["path"])
		) {
			const msg = entry["message"].trim();
			if (msg.length === 0) {
				continue;
			}
			const code = nonEmptyTrimmed(entry["code"]);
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
		fields["includeDomains"] = req.includeDomains.slice(0, EXA_MAX_DOMAINS);
	}
	if (req.excludeDomains && req.excludeDomains.length > 0) {
		fields["excludeDomains"] = req.excludeDomains.slice(0, EXA_MAX_DOMAINS);
	}
	if (req.freshness !== undefined) {
		fields["startPublishedDate"] = freshnessToStartDate(req.freshness);
	}
	const country = nonEmptyTrimmed(req.country);
	if (country !== undefined && country.length === 2) {
		fields["userLocation"] = country.toUpperCase();
	}
	if (req.safesearch === "moderate" || req.safesearch === "strict") {
		fields["moderation"] = true;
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

	const safeCount = Number.isFinite(req.count) ? Math.floor(req.count) : 1;
	const payload: Record<string, unknown> = {
		query: req.query,
		type: req.searchType,
		numResults: Math.min(Math.max(1, safeCount), EXA_MAX_RESULTS),
		contents: { highlights },
		...buildExaFilterFields(req),
	};

	if (isDeep && req.synthesize !== false) {
		payload["outputSchema"] = { type: "text" };
	}
	if (isDeep && req.additionalQueries && req.additionalQueries.length > 0) {
		payload["additionalQueries"] = req.additionalQueries.slice(0, 10);
	}

	return payload;
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function wrapExaRequestError(
	error: unknown,
	callerSignal: AbortSignal | undefined,
	timeoutSignal: AbortSignal,
	timeoutMs: number,
	fallbackMessage: string,
): Error {
	if (isSignalAborted(callerSignal)) {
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
	if (isSignalAborted(callerSignal)) {
		throw new Error("Exa search aborted.", { cause: callerSignal?.reason });
	}
	const effectiveTimeoutMs = normalizeSearchTimeoutMs(timeoutMs, 15_000);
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
		const code = await readSearchHttpErrorCode(response);
		if (isSignalAborted(callerSignal) || timeoutSignal.aborted) {
			throw wrapExaRequestError(
				isSignalAborted(callerSignal) ? callerSignal?.reason : timeoutSignal.reason,
				callerSignal,
				timeoutSignal,
				effectiveTimeoutMs,
				formatSearchHttpError("Exa", response.status, code),
			);
		}
		throw new Error(formatSearchHttpError("Exa", response.status, code));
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
		!isSearchList(item["highlights"]) ||
		![item["title"], item["publishedDate"], item["author"], item["summary"], item["text"]].every(
			isSearchText,
		)
	) {
		return undefined;
	}
	const url = nonEmptyTrimmed(item["url"]);
	if (url === undefined) {
		return undefined;
	}
	const title = nonEmptyTrimmed(item["title"]) ?? url;
	const publishedDate = nonEmptyTrimmed(item["publishedDate"]);
	const author = nonEmptyTrimmed(item["author"]);
	return {
		title,
		url,
		...(publishedDate !== undefined ? { publishedDate } : {}),
		...(author !== undefined ? { author } : {}),
		snippet: extractHighlights(item),
	};
}

function parseExaResults(rawResults: readonly unknown[] | null | undefined): WebSearchResultItem[] {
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
): value is { content?: string | null; grounding?: readonly unknown[] | null } | null | undefined {
	return (
		value === undefined ||
		value === null ||
		(isRecord(value) && isSearchText(value["content"]) && isSearchList(value["grounding"]))
	);
}

function isExaCost(value: unknown): value is { total?: number | null } | null | undefined {
	return (
		value === undefined ||
		value === null ||
		(isRecord(value) &&
			(value["total"] === undefined || value["total"] === null || Number.isFinite(value["total"])))
	);
}

function parseExaResponse(raw: unknown, searchType: ExaSearchType): WebSearchResponse {
	if (
		!isRecord(raw) ||
		!isSearchList(raw["results"]) ||
		!isSearchList(raw["notices"]) ||
		!isExaOutput(raw["output"]) ||
		!isExaCost(raw["costDollars"])
	) {
		throw new Error("Exa search returned an unexpected response shape.");
	}
	const results = parseExaResults(raw["results"]);
	const synthesis = nonEmptyTrimmed(raw["output"]?.content);
	const grounding = parseGrounding(raw["output"]?.grounding);
	const notices = parseExaNotices(raw["notices"]);
	const costUsd = raw["costDollars"]?.total ?? undefined;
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
	const timeoutMs = normalizeSearchTimeoutMs(req.timeoutMs, defaultExaTimeoutMs(req.searchType));
	const raw = await fetchExaJson(req.fetcher, endpoint, req.apiKey, payload, timeoutMs, req.signal);
	return parseExaResponse(raw, req.searchType);
}
