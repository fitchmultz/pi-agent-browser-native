import type { BrowserFetcher } from "./env-types.js";
import { isRecord } from "./schemas.js";
import { nonEmptyString as nonEmptyTrimmed } from "./config-sources.js";
import {
	formatSearchHttpError,
	isSearchList,
	isSearchText,
	normalizeSearchTimeoutMs,
	readSearchHttpErrorCode,
	type FreshnessWindow,
	type SafeSearchLevel,
	type WebSearchResponse,
	type WebSearchResultItem,
} from "./exa.js";

interface BraveSearchRequest {
	readonly apiKey: string;
	readonly fetcher: BrowserFetcher;
	readonly query: string;
	readonly count: number;
	readonly offset?: number;
	readonly country?: string;
	readonly searchLang?: string;
	readonly freshness?: FreshnessWindow;
	readonly safesearch?: SafeSearchLevel;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly endpoint?: string;
	readonly rateLimitMs?: number;
}

export const DEFAULT_BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const DEFAULT_BRAVE_MIN_GAP_MS = 1_100;
/**
 * Request timeout sized above Brave's published search latency
 * (`https://brave.com/search/api/`: "Over 95% of queries return in under 1 second")
 * so normal slow responses finish while stalled connections still fail boundedly.
 */
const DEFAULT_BRAVE_TIMEOUT_MS = 15_000;
const BRAVE_MAX_RESULTS = 20;

/** Documented Brave Web Search `search_lang` enum (`https://api-dashboard.search.brave.com/api-reference/web/search/get`). */
const BRAVE_SEARCH_LANGS = new Set([
	"ar",
	"eu",
	"bn",
	"bg",
	"ca",
	"zh-hans",
	"zh-hant",
	"hr",
	"cs",
	"da",
	"nl",
	"en",
	"en-gb",
	"et",
	"fi",
	"fr",
	"gl",
	"de",
	"el",
	"gu",
	"he",
	"hi",
	"hu",
	"is",
	"it",
	"ja",
	"jp",
	"kn",
	"ko",
	"lv",
	"lt",
	"ms",
	"ml",
	"mr",
	"nb",
	"pl",
	"pt-br",
	"pt-pt",
	"pa",
	"ro",
	"ru",
	"sr",
	"sk",
	"sl",
	"es",
	"sv",
	"ta",
	"te",
	"th",
	"tr",
	"uk",
	"vi",
]);

function resolveBraveLocaleLang(cleaned: string): string | undefined {
	try {
		const locale = new Intl.Locale(cleaned);
		const lang = locale.language.toLowerCase();
		if (lang === "zh") {
			return locale.maximize().script?.toLowerCase() === "hant" ? "zh-hant" : "zh-hans";
		}
		const region = locale.region?.toLowerCase();
		if (region !== undefined && region.length > 0 && BRAVE_SEARCH_LANGS.has(`${lang}-${region}`)) {
			return `${lang}-${region}`;
		}
		return BRAVE_SEARCH_LANGS.has(lang) ? lang : undefined;
	} catch {
		return undefined;
	}
}

/** Normalize user-supplied `searchLang` (including BCP-47 tags like `en-US` -> `en`, `zh-TW` -> `zh-hant`) via native `Intl.Locale`. */
export function normalizeBraveSearchLang(raw: string): string | undefined {
	const cleaned = raw.trim().replace(/_/gu, "-");
	if (cleaned.length === 0) {
		return undefined;
	}
	const lower = cleaned.toLowerCase();
	if (BRAVE_SEARCH_LANGS.has(lower)) {
		return lower;
	}
	return resolveBraveLocaleLang(cleaned);
}

let braveQueue: Promise<void> = Promise.resolve();
let lastBraveRequestAt: number | undefined;

function isAborted(signal?: AbortSignal): boolean {
	return signal?.aborted === true;
}

function createBraveAbortError(cause?: unknown): Error {
	return new Error("Brave search aborted.", cause !== undefined ? { cause } : undefined);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (isAborted(signal)) {
		return Promise.reject(createBraveAbortError(signal?.reason));
	}
	return new Promise<void>((resolvePromise, rejectPromise) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			rejectPromise(createBraveAbortError(signal?.reason));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);

		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) {
		await promise;
		return;
	}
	if (signal.aborted) {
		throw createBraveAbortError(signal.reason);
	}
	let onAbort: (() => void) | undefined;
	const abortPromise = new Promise<never>((_resolve, rejectPromise) => {
		onAbort = () => {
			rejectPromise(createBraveAbortError(signal.reason));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		await Promise.race([promise, abortPromise]);
	} finally {
		if (onAbort !== undefined) {
			signal.removeEventListener("abort", onAbort);
		}
	}
}

/** Brave free/base tier enforces ~1 req/s; serialize Brave calls only using a monotonic clock so wall-clock steps never skip or stretch spacing. */
async function scheduleBraveSlot(minGapMs: number, signal?: AbortSignal): Promise<void> {
	if (isAborted(signal)) {
		throw createBraveAbortError(signal?.reason);
	}
	if (minGapMs <= 0) {
		return;
	}
	const previous = braveQueue;
	const slot = (async (): Promise<void> => {
		await previous;
		if (isAborted(signal)) {
			return;
		}
		if (lastBraveRequestAt !== undefined) {
			const elapsed = performance.now() - lastBraveRequestAt;
			const waitMs = Math.max(0, minGapMs - elapsed);
			if (waitMs > 0) {
				await sleepWithAbort(waitMs, signal);
			}
		}
		if (isAborted(signal)) {
			return;
		}
		lastBraveRequestAt = performance.now();
	})();
	braveQueue = slot.catch(() => undefined);
	await awaitWithAbort(slot, signal);
	if (isAborted(signal)) {
		throw createBraveAbortError(signal?.reason);
	}
}

export function resetBraveRateLimiter(): void {
	lastBraveRequestAt = undefined;
	braveQueue = Promise.resolve();
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
	quot: '"',
	apos: "'",
	lt: "<",
	gt: ">",
	amp: "&",
};

function decodeHtmlEntity(
	match: string,
	hex: string | undefined,
	dec: string | undefined,
	named: string | undefined,
): string {
	if (named !== undefined) {
		return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
	}
	const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
	if (
		!Number.isFinite(code) ||
		code <= 0 ||
		code > 0x10_ffff ||
		(code >= 0xd800 && code <= 0xdfff)
	) {
		return match;
	}
	return String.fromCodePoint(code);
}

/**
 * Decode standard HTML-escaped characters returned by Brave Search API `description` / `extra_snippets`
 * even when `text_decorations=false` (live Brave responses return UTF-8 punctuation like `—`/`…` directly
 * while HTML-escaping `&amp;`, `&#x27;`, `&quot;`, `&lt;`, `&gt;`). Kept dependency-free to preserve zero
 * runtime dependencies.
 */
function decodeBraveHtmlEntities(raw: string): string {
	return raw
		.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(quot|apos|lt|gt|amp));/giu, decodeHtmlEntity)
		.trim();
}

function buildBraveSearchUrl(req: BraveSearchRequest): URL {
	const safeCount = Number.isFinite(req.count) ? Math.floor(req.count) : 1;
	const clampedCount = Math.min(Math.max(1, safeCount), BRAVE_MAX_RESULTS);
	const url = new URL(req.endpoint ?? DEFAULT_BRAVE_ENDPOINT);
	url.searchParams.set("q", req.query);
	url.searchParams.set("count", String(clampedCount));
	// Request plain text without Brave's default `<strong>` highlight markup for LLM consumption.
	url.searchParams.set("text_decorations", "false");
	if (req.offset !== undefined && req.offset > 0) {
		url.searchParams.set("offset", String(req.offset));
	}
	const country = nonEmptyTrimmed(req.country);
	if (country !== undefined && country.length === 2) {
		url.searchParams.set("country", country.toUpperCase());
	}
	const searchLang = nonEmptyTrimmed(req.searchLang);
	if (searchLang !== undefined) {
		url.searchParams.set("search_lang", searchLang);
	}
	if (req.freshness !== undefined) {
		url.searchParams.set("freshness", req.freshness);
	}
	if (req.safesearch !== undefined) {
		url.searchParams.set("safesearch", req.safesearch);
	}
	return url;
}

function wrapBraveRequestError(
	error: unknown,
	callerSignal: AbortSignal | undefined,
	timeoutSignal: AbortSignal,
	timeoutMs: number,
	fallbackMessage: string,
): Error {
	if (callerSignal?.aborted === true) {
		return new Error("Brave search aborted.", { cause: error });
	}
	if (timeoutSignal.aborted) {
		return new Error(`Brave search timed out after ${timeoutMs}ms.`, { cause: error });
	}
	return new Error(fallbackMessage, { cause: error });
}

async function fetchBraveJson(
	fetcher: BrowserFetcher,
	url: URL,
	apiKey: string,
	timeoutMs: number,
	callerSignal?: AbortSignal,
): Promise<unknown> {
	if (isAborted(callerSignal)) {
		throw createBraveAbortError(callerSignal?.reason);
	}
	const effectiveTimeoutMs = normalizeSearchTimeoutMs(timeoutMs, DEFAULT_BRAVE_TIMEOUT_MS);
	const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
	const combinedSignal = callerSignal
		? AbortSignal.any([callerSignal, timeoutSignal])
		: timeoutSignal;

	let response: Response;
	try {
		response = await fetcher(url, {
			method: "GET",
			headers: {
				"x-subscription-token": apiKey,
				accept: "application/json",
				"user-agent": "pi-agent-browser-native",
			},
			signal: combinedSignal,
		});
	} catch (error) {
		throw wrapBraveRequestError(
			error,
			callerSignal,
			timeoutSignal,
			effectiveTimeoutMs,
			"Brave search network request failed.",
		);
	}

	if (!response.ok) {
		const code = await readSearchHttpErrorCode(response);
		if (isAborted(callerSignal) || timeoutSignal.aborted) {
			throw wrapBraveRequestError(
				isAborted(callerSignal) ? callerSignal?.reason : timeoutSignal.reason,
				callerSignal,
				timeoutSignal,
				effectiveTimeoutMs,
				formatSearchHttpError("Brave", response.status, code),
			);
		}
		throw new Error(formatSearchHttpError("Brave", response.status, code));
	}

	try {
		return await response.json();
	} catch (error) {
		throw wrapBraveRequestError(
			error,
			callerSignal,
			timeoutSignal,
			effectiveTimeoutMs,
			"Brave search returned invalid JSON.",
		);
	}
}

function extractBraveSnippet(
	description: unknown,
	extraSnippets: readonly unknown[] | null | undefined,
): string {
	const parts: string[] = [];
	if (typeof description === "string") {
		const cleanedDesc = decodeBraveHtmlEntities(description);
		if (cleanedDesc.length > 0) {
			parts.push(cleanedDesc);
		}
	}
	for (const extra of extraSnippets ?? []) {
		if (typeof extra !== "string") {
			continue;
		}
		const cleanedExtra = decodeBraveHtmlEntities(extra);
		if (cleanedExtra.length > 0) {
			parts.push(cleanedExtra);
		}
	}
	return parts.join("\n");
}

function parseBraveResultItem(item: unknown): WebSearchResultItem | undefined {
	if (
		!isRecord(item) ||
		!isSearchList(item["extra_snippets"]) ||
		![item["title"], item["page_age"], item["age"], item["description"]].every(isSearchText)
	) {
		return undefined;
	}
	const itemUrl = nonEmptyTrimmed(item["url"]);
	if (itemUrl === undefined) {
		return undefined;
	}
	const cleanedTitle =
		typeof item["title"] === "string" ? decodeBraveHtmlEntities(item["title"]) : "";
	const title = cleanedTitle.length > 0 ? cleanedTitle : itemUrl;
	const publishedDate = nonEmptyTrimmed(item["page_age"]) ?? nonEmptyTrimmed(item["age"]);
	return {
		title,
		url: itemUrl,
		...(publishedDate !== undefined ? { publishedDate } : {}),
		snippet: extractBraveSnippet(item["description"], item["extra_snippets"]),
	};
}

export async function searchBrave(req: BraveSearchRequest): Promise<WebSearchResponse> {
	const url = buildBraveSearchUrl(req);
	const timeoutMs = normalizeSearchTimeoutMs(req.timeoutMs, DEFAULT_BRAVE_TIMEOUT_MS);
	await scheduleBraveSlot(req.rateLimitMs ?? DEFAULT_BRAVE_MIN_GAP_MS, req.signal);
	const raw = await fetchBraveJson(req.fetcher, url, req.apiKey, timeoutMs, req.signal);
	if (
		!isRecord(raw) ||
		raw["type"] === "ErrorResponse" ||
		Object.hasOwn(raw, "error") ||
		(raw["web"] !== undefined && raw["web"] !== null && !isRecord(raw["web"])) ||
		!isSearchList(raw["web"]?.["results"])
	) {
		throw new Error("Brave search returned an unexpected response shape.");
	}
	const results: WebSearchResultItem[] = [];
	for (const item of raw["web"]?.["results"] ?? []) {
		const parsed = parseBraveResultItem(item);
		if (parsed !== undefined) {
			results.push(parsed);
		}
	}
	return {
		provider: "brave",
		results,
	};
}
