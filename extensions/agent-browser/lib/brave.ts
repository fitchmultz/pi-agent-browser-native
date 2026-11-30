import { Type } from "typebox";
import { Check } from "typebox/value";
import {
	formatSearchHttpError,
	type FreshnessWindow,
	type SafeSearchLevel,
	type WebSearchResponse,
	type WebSearchResultItem,
} from "./exa.js";

export interface BraveSearchRequest {
	readonly apiKey: string;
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

const DEFAULT_BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const DEFAULT_BRAVE_MIN_GAP_MS = 1_100;
/**
 * Request timeout sized above Brave's published search latency
 * (`https://brave.com/search/api/`: "Over 95% of queries return in under 1 second")
 * so normal slow responses finish while stalled connections still fail boundedly.
 */
const DEFAULT_BRAVE_TIMEOUT_MS = 15_000;
/** Documented Brave Web Search API maximum `count`. */
export const BRAVE_MAX_RESULTS = 20;

/** Documented Brave Web Search `search_lang` enum (`https://api-dashboard.search.brave.com/api-reference/web/search/get`). */
export const BRAVE_SEARCH_LANGS = new Set([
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

/** Normalize user-supplied `searchLang` (including BCP-47 tags like `en-US` -> `en`) against Brave's enum. */
export function normalizeBraveSearchLang(raw: string): string | undefined {
	const normalized = raw.trim().toLowerCase().replace(/_/gu, "-");
	if (normalized.length === 0) {
		return undefined;
	}
	if (BRAVE_SEARCH_LANGS.has(normalized)) {
		return normalized;
	}
	if (normalized === "zh-cn" || normalized === "zh-sg") {
		return "zh-hans";
	}
	if (normalized === "zh-tw" || normalized === "zh-hk" || normalized === "zh-mo") {
		return "zh-hant";
	}
	const primary = normalized.split("-")[0];
	if (primary && BRAVE_SEARCH_LANGS.has(primary)) {
		return primary;
	}
	return undefined;
}

const BraveResultItemSchema = Type.Object({
	url: Type.String(),
	title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	page_age: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	age: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	extra_snippets: Type.Optional(Type.Array(Type.Unknown())),
});

const BraveResponseSchema = Type.Object({
	web: Type.Optional(
		Type.Union([
			Type.Object({
				results: Type.Optional(Type.Array(Type.Unknown())),
			}),
			Type.Null(),
		]),
	),
});

let braveQueue: Promise<void> = Promise.resolve();
let lastBraveRequestAt: number | undefined;

/** Brave free/base tier enforces ~1 req/s; serialize Brave calls only using a monotonic clock so wall-clock steps never skip or stretch spacing. */
function scheduleBraveSlot(minGapMs: number): Promise<void> {
	if (minGapMs <= 0) {
		return Promise.resolve();
	}
	const run = braveQueue.then(async () => {
		if (lastBraveRequestAt !== undefined) {
			const elapsed = performance.now() - lastBraveRequestAt;
			const waitMs = Math.max(0, minGapMs - elapsed);
			if (waitMs > 0) {
				await new Promise<void>((resolvePromise) => {
					const timer = setTimeout(resolvePromise, waitMs);
					timer.unref();
				});
			}
		}
		lastBraveRequestAt = performance.now();
		return undefined;
	});
	braveQueue = run.catch(() => undefined);
	return run;
}

export function resetBraveRateLimiter(): void {
	lastBraveRequestAt = undefined;
	braveQueue = Promise.resolve();
}

/**
 * Decode standard HTML-escaped characters returned by Brave Search API `description` / `extra_snippets`
 * even when `text_decorations=false` (live Brave responses return UTF-8 punctuation like `—`/`…` directly
 * while HTML-escaping `&amp;`, `&#x27;`, `&quot;`, `&lt;`, `&gt;`). Kept dependency-free to preserve zero
 * runtime dependencies.
 */
function decodeBraveHtmlEntities(raw: string): string {
	return raw
		.replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code > 0 && code <= 0x10_ffff
				? String.fromCodePoint(code)
				: _;
		})
		.replace(/&#([0-9]+);/gu, (_, dec: string) => {
			const code = Number.parseInt(dec, 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10_ffff
				? String.fromCodePoint(code)
				: _;
		})
		.replace(/&quot;/giu, '"')
		.replace(/&apos;/giu, "'")
		.replace(/&lt;/giu, "<")
		.replace(/&gt;/giu, ">")
		.replace(/&amp;/giu, "&")
		.trim();
}

export async function searchBrave(req: BraveSearchRequest): Promise<WebSearchResponse> {
	await scheduleBraveSlot(req.rateLimitMs ?? DEFAULT_BRAVE_MIN_GAP_MS);

	const clampedCount = Math.min(Math.max(1, req.count), BRAVE_MAX_RESULTS);
	const url = new URL(req.endpoint ?? DEFAULT_BRAVE_ENDPOINT);
	url.searchParams.set("q", req.query);
	url.searchParams.set("count", String(clampedCount));
	// Request plain text without Brave's default `<strong>` highlight markup for LLM consumption.
	url.searchParams.set("text_decorations", "false");
	if (req.offset !== undefined && req.offset > 0) {
		url.searchParams.set("offset", String(req.offset));
	}
	if (req.country && req.country.trim().length === 2) {
		url.searchParams.set("country", req.country.trim().toUpperCase());
	}
	if (req.searchLang && req.searchLang.trim().length > 0) {
		const normalizedLang = normalizeBraveSearchLang(req.searchLang);
		if (!normalizedLang) {
			throw new Error(
				`Unsupported Brave searchLang "${req.searchLang.trim()}". Use a Brave search_lang code such as "en", "en-gb", "de", "ja", or "zh-hans".`,
			);
		}
		url.searchParams.set("search_lang", normalizedLang);
	}
	if (req.freshness) {
		url.searchParams.set("freshness", req.freshness);
	}
	if (req.safesearch) {
		url.searchParams.set("safesearch", req.safesearch);
	}

	const timeoutMs = req.timeoutMs ?? DEFAULT_BRAVE_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const combinedSignal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

	let response: Response;
	try {
		response = await fetch(url, {
			method: "GET",
			headers: {
				"x-subscription-token": req.apiKey,
				accept: "application/json",
				"user-agent": "pi-agent-browser-native",
			},
			signal: combinedSignal,
		});
	} catch (error) {
		if (req.signal?.aborted) {
			throw new Error("Brave search aborted.", { cause: error });
		}
		if (timeoutSignal.aborted) {
			throw new Error(`Brave search timed out after ${timeoutMs}ms.`, { cause: error });
		}
		throw new Error("Brave search network request failed.", { cause: error });
	}

	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(formatSearchHttpError("Brave", response.status));
	}

	let raw: unknown;
	try {
		raw = await response.json();
	} catch (error) {
		if (req.signal?.aborted) {
			throw new Error("Brave search aborted.", { cause: error });
		}
		if (timeoutSignal.aborted) {
			throw new Error(`Brave search timed out after ${timeoutMs}ms.`, { cause: error });
		}
		throw new Error("Brave search returned invalid JSON.", { cause: error });
	}

	if (!Check(BraveResponseSchema, raw)) {
		throw new Error("Brave search returned an unexpected response shape.");
	}

	const results: WebSearchResultItem[] = [];
	const webResults = raw.web?.results ?? [];

	for (const item of webResults) {
		if (!Check(BraveResultItemSchema, item) || item.url.trim().length === 0) {
			continue;
		}
		const itemUrl = item.url.trim();
		const cleanedTitle = typeof item.title === "string" ? decodeBraveHtmlEntities(item.title) : "";
		const title = cleanedTitle.length > 0 ? cleanedTitle : itemUrl;
		const publishedDate =
			typeof item.page_age === "string" && item.page_age.trim().length > 0
				? item.page_age.trim()
				: typeof item.age === "string" && item.age.trim().length > 0
					? item.age.trim()
					: undefined;
		const parts: string[] = [];
		if (typeof item.description === "string") {
			const cleanedDesc = decodeBraveHtmlEntities(item.description);
			if (cleanedDesc.length > 0) {
				parts.push(cleanedDesc);
			}
		}
		if (Array.isArray(item.extra_snippets)) {
			for (const extra of item.extra_snippets) {
				if (typeof extra === "string") {
					const cleanedExtra = decodeBraveHtmlEntities(extra);
					if (cleanedExtra.length > 0) {
						parts.push(cleanedExtra);
					}
				}
			}
		}
		results.push({
			title,
			url: itemUrl,
			...(publishedDate ? { publishedDate } : {}),
			snippet: parts.join("\n"),
		});
	}

	return {
		provider: "brave",
		results,
	};
}
