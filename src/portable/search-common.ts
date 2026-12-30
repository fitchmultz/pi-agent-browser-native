import type { BrowserFetcher } from "./env-types.js";
import type { ExaSearchType, WebSearchProvider } from "./config-keys.js";
import type { WebSearchParams } from "./schemas.js";
import { normalizeBraveSearchLang, searchBrave } from "./brave.js";
import {
	searchExa,
	type FreshnessWindow,
	type SafeSearchLevel,
	type WebSearchResponse,
} from "./exa.js";
import { hasText, sanitizeDisplayText } from "./text.js";

interface SearchValidationError {
	readonly message: string;
	readonly provider?: WebSearchProvider;
}

export interface ValidatedSearchInputs {
	readonly query: string;
	readonly requestedProvider: "auto" | WebSearchProvider;
	readonly exaOnlyParams: readonly string[];
	readonly braveOnlyParams: readonly string[];
	readonly normalizedSearchLang: string | undefined;
}

type ParseSearchInputsResult =
	| { readonly ok: true; readonly inputs: ValidatedSearchInputs }
	| { readonly ok: false; readonly error: SearchValidationError };

function hasNonEmptyTrimmed(value: string | undefined): value is string {
	return value !== undefined && value.trim().length > 0;
}

function hasItems(value: readonly string[] | undefined): boolean {
	return value !== undefined && value.some((item) => item.trim().length > 0);
}

function getSuppliedExaOnlyParams(params: WebSearchParams): string[] {
	const supplied: string[] = [];
	if (hasItems(params.includeDomains)) {
		supplied.push("includeDomains");
	}
	if (hasItems(params.excludeDomains)) {
		supplied.push("excludeDomains");
	}
	if (hasItems(params.additionalQueries)) {
		supplied.push("additionalQueries");
	}
	if (hasNonEmptyTrimmed(params.objective)) {
		supplied.push("objective");
	}
	if (params.searchType !== undefined) {
		supplied.push("searchType");
	}
	if (params.synthesize !== undefined) {
		supplied.push("synthesize");
	}
	return supplied;
}

function getSuppliedBraveOnlyParams(params: WebSearchParams): string[] {
	const supplied: string[] = [];
	if (params.offset !== undefined) {
		supplied.push("offset");
	}
	if (hasNonEmptyTrimmed(params.searchLang)) {
		supplied.push("searchLang");
	}
	return supplied;
}

export function validateProviderParams(
	provider: "auto" | WebSearchProvider,
	exaOnlyParams: readonly string[],
	braveOnlyParams: readonly string[],
	explicit: boolean,
): SearchValidationError | undefined {
	if (provider === "brave" && exaOnlyParams.length > 0) {
		const hint = explicit ? 'use provider: "exa"' : "configure EXA_API_KEY / webSearch.exaApiKey";
		return {
			message: `These options are Exa-only: omit ${exaOnlyParams.join(", ")} for Brave or ${hint}.`,
			provider: "brave",
		};
	}
	if (provider === "exa" && braveOnlyParams.length > 0) {
		const hint = explicit
			? 'use provider: "brave"'
			: "configure BRAVE_API_KEY / webSearch.braveApiKey";
		return {
			message: `These options are Brave-only: omit ${braveOnlyParams.join(", ")} for Exa or ${hint}.`,
			provider: "exa",
		};
	}
	return undefined;
}

export function parseSearchInputs(params: WebSearchParams): ParseSearchInputsResult {
	const query = params.query.trim();
	if (query.length === 0) {
		return { ok: false, error: { message: "Search query must not be empty." } };
	}
	const exaOnlyParams = getSuppliedExaOnlyParams(params);
	const braveOnlyParams = getSuppliedBraveOnlyParams(params);
	if (exaOnlyParams.length > 0 && braveOnlyParams.length > 0) {
		return {
			ok: false,
			error: {
				message: `Cannot combine Exa-only parameter(s) (${exaOnlyParams.join(", ")}) with Brave-only parameter(s) (${braveOnlyParams.join(", ")}) in one search call.`,
			},
		};
	}
	const requestedProvider = params.provider ?? "auto";
	const providerError = validateProviderParams(
		requestedProvider,
		exaOnlyParams,
		braveOnlyParams,
		true,
	);
	if (providerError !== undefined) {
		return { ok: false, error: providerError };
	}
	const trimmedSearchLang = params.searchLang?.trim();
	const normalizedSearchLang = hasText(trimmedSearchLang)
		? normalizeBraveSearchLang(trimmedSearchLang)
		: undefined;
	if (hasText(trimmedSearchLang) && normalizedSearchLang === undefined) {
		const safeLang = sanitizeDisplayText(trimmedSearchLang, true);
		return {
			ok: false,
			error: {
				message: `Unsupported Brave searchLang "${safeLang}". Use a Brave search_lang code such as "en", "en-gb", "de", "ja", or "zh-hans".`,
			},
		};
	}
	return {
		ok: true,
		inputs: { query, requestedProvider, exaOnlyParams, braveOnlyParams, normalizedSearchLang },
	};
}

interface SharedSearchFilters {
	readonly apiKey: string;
	readonly fetcher: BrowserFetcher;
	readonly query: string;
	readonly count: number;
	readonly freshness?: FreshnessWindow;
	readonly country?: string;
	readonly safesearch?: SafeSearchLevel;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

function buildSharedSearchFilters(ctx: DispatchProviderSearchInput): SharedSearchFilters {
	const { params } = ctx;
	return {
		apiKey: ctx.apiKey,
		fetcher: ctx.fetcher,
		query: ctx.query,
		count: ctx.count,
		...(params.freshness !== undefined ? { freshness: params.freshness } : {}),
		...(hasNonEmptyTrimmed(params.country) ? { country: params.country.trim() } : {}),
		...(params.safesearch !== undefined ? { safesearch: params.safesearch } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {}),
		...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
	};
}

interface DispatchProviderSearchInput {
	readonly provider: WebSearchProvider;
	readonly apiKey: string;
	readonly fetcher: BrowserFetcher;
	readonly query: string;
	readonly count: number;
	readonly params: WebSearchParams;
	readonly defaultSearchType: ExaSearchType;
	readonly normalizedSearchLang?: string;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly exaEndpoint?: string;
	readonly braveEndpoint?: string;
	readonly braveRateLimitMs?: number;
}

function resolveBraveSearchLang(input: DispatchProviderSearchInput): string | undefined {
	if (hasNonEmptyTrimmed(input.normalizedSearchLang)) {
		return input.normalizedSearchLang.trim();
	}
	if (hasNonEmptyTrimmed(input.params.searchLang)) {
		return normalizeBraveSearchLang(input.params.searchLang);
	}
	return undefined;
}

export function dispatchProviderSearch(
	input: DispatchProviderSearchInput,
): Promise<WebSearchResponse> {
	const shared = buildSharedSearchFilters(input);
	const { params } = input;
	if (input.provider === "exa") {
		return searchExa({
			...shared,
			searchType: params.searchType ?? input.defaultSearchType,
			...(params.synthesize !== undefined ? { synthesize: params.synthesize } : {}),
			...(hasNonEmptyTrimmed(params.objective) ? { objective: params.objective.trim() } : {}),
			...(params.additionalQueries ? { additionalQueries: params.additionalQueries } : {}),
			...(params.includeDomains ? { includeDomains: params.includeDomains } : {}),
			...(params.excludeDomains ? { excludeDomains: params.excludeDomains } : {}),
			...(hasNonEmptyTrimmed(input.exaEndpoint) ? { endpoint: input.exaEndpoint.trim() } : {}),
		});
	}
	const searchLang = resolveBraveSearchLang(input);
	return searchBrave({
		...shared,
		...(params.offset !== undefined ? { offset: params.offset } : {}),
		...(hasNonEmptyTrimmed(searchLang) ? { searchLang } : {}),
		...(hasNonEmptyTrimmed(input.braveEndpoint) ? { endpoint: input.braveEndpoint.trim() } : {}),
		...(input.braveRateLimitMs !== undefined ? { rateLimitMs: input.braveRateLimitMs } : {}),
	});
}
