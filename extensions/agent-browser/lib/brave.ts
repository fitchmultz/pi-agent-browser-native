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
/** Headroom above typical <2s Brave Web Search REST responses to bound stalled sockets. */
const DEFAULT_BRAVE_TIMEOUT_MS = 15_000;
/** Documented Brave Web Search API maximum `count`. */
export const BRAVE_MAX_RESULTS = 20;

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

export async function searchBrave(req: BraveSearchRequest): Promise<WebSearchResponse> {
	await scheduleBraveSlot(req.rateLimitMs ?? DEFAULT_BRAVE_MIN_GAP_MS);

	const clampedCount = Math.min(Math.max(1, req.count), BRAVE_MAX_RESULTS);
	const url = new URL(req.endpoint ?? DEFAULT_BRAVE_ENDPOINT);
	url.searchParams.set("q", req.query);
	url.searchParams.set("count", String(clampedCount));
	if (req.offset !== undefined && req.offset > 0) {
		url.searchParams.set("offset", String(req.offset));
	}
	if (req.country && req.country.trim().length === 2) {
		url.searchParams.set("country", req.country.trim().toUpperCase());
	}
	if (req.searchLang && req.searchLang.trim().length > 0) {
		url.searchParams.set("search_lang", req.searchLang.trim());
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
		const title =
			typeof item.title === "string" && item.title.trim().length > 0 ? item.title.trim() : itemUrl;
		const publishedDate =
			typeof item.page_age === "string" && item.page_age.trim().length > 0
				? item.page_age.trim()
				: typeof item.age === "string" && item.age.trim().length > 0
					? item.age.trim()
					: undefined;
		const parts: string[] = [];
		if (typeof item.description === "string" && item.description.trim().length > 0) {
			parts.push(item.description.trim());
		}
		if (Array.isArray(item.extra_snippets)) {
			for (const extra of item.extra_snippets) {
				if (typeof extra === "string" && extra.trim().length > 0) {
					parts.push(extra.trim());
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
