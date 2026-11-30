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
	readonly endpoint?: string;
}

const DEFAULT_EXA_ENDPOINT = "https://api.exa.ai/search";
const DEFAULT_HIGHLIGHT_CHARS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function freshnessToStartDate(freshness: FreshnessWindow): string {
	const days = freshness === "pd" ? 1 : freshness === "pw" ? 7 : freshness === "pm" ? 30 : 365;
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

function parseGrounding(raw: unknown): WebSearchGrounding[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const seen = new Set<string>();
	const out: WebSearchGrounding[] = [];
	for (const item of raw) {
		if (!isRecord(item)) {
			continue;
		}
		const citations = Array.isArray(item.citations) ? item.citations : [item];
		for (const cite of citations) {
			if (!isRecord(cite) || typeof cite.url !== "string" || cite.url.trim().length === 0) {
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
		numResults: req.count,
		contents: { highlights },
	};

	if (isDeep && req.synthesize !== false) {
		payload.outputSchema = { type: "text" };
	}
	if (isDeep && req.additionalQueries && req.additionalQueries.length > 0) {
		payload.additionalQueries = req.additionalQueries.slice(0, 10);
	}
	if (req.includeDomains && req.includeDomains.length > 0) {
		payload.includeDomains = req.includeDomains.slice(0, 20);
	}
	if (req.excludeDomains && req.excludeDomains.length > 0) {
		payload.excludeDomains = req.excludeDomains.slice(0, 20);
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

	const response = await fetch(endpoint, {
		method: "POST",
		headers: {
			"x-api-key": req.apiKey,
			"content-type": "application/json",
			accept: "application/json",
			"user-agent": "pi-agent-browser-native",
		},
		body: JSON.stringify(payload),
		...(req.signal ? { signal: req.signal } : {}),
	});

	if (!response.ok) {
		const body = (await response.text()).trim();
		throw new Error(
			`Exa search failed (HTTP ${response.status})${body ? `: ${body.slice(0, 400)}` : ""}`,
		);
	}

	const raw: unknown = await response.json();
	if (!isRecord(raw)) {
		throw new Error("Exa search returned an unexpected non-object response.");
	}

	const results: WebSearchResultItem[] = [];
	if (Array.isArray(raw.results)) {
		for (const item of raw.results) {
			if (!isRecord(item) || typeof item.url !== "string" || item.url.trim().length === 0) {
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

	let synthesis: string | undefined;
	let grounding: WebSearchGrounding[] | undefined;
	if (isRecord(raw.output)) {
		if (typeof raw.output.content === "string" && raw.output.content.trim().length > 0) {
			synthesis = raw.output.content.trim();
		}
		const parsedGrounding = parseGrounding(raw.output.grounding);
		if (parsedGrounding.length > 0) {
			grounding = parsedGrounding;
		}
	}

	const notices = Array.isArray(raw.notices)
		? raw.notices.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
		: undefined;

	const costUsd =
		isRecord(raw.costDollars) && typeof raw.costDollars.total === "number"
			? raw.costDollars.total
			: undefined;

	return {
		provider: "exa",
		searchType: req.searchType,
		...(synthesis ? { synthesis } : {}),
		...(grounding ? { grounding } : {}),
		...(notices && notices.length > 0 ? { notices } : {}),
		...(costUsd !== undefined ? { costUsd } : {}),
		results,
	};
}
