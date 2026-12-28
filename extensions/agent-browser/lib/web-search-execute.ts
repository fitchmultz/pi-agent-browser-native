import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "./pi-host.js";
import type { WebSearchDetails, WebSearchParams, WebSearchToolOptions } from "./web-search-tool.js";
import {
	DEFAULT_BRAVE_ENDPOINT,
	normalizeBraveSearchLang,
	searchBrave,
} from "../../../src/portable/brave.js";
import {
	isUncachedCommandSecret,
	loadConfig,
	resolveSecretValueAsync,
	type WebSearchConfig,
	type WebSearchProvider,
} from "./config.js";
import {
	DEFAULT_EXA_ENDPOINT,
	searchExa,
	type WebSearchResponse,
} from "../../../src/portable/exa.js";
import {
	dedupeResults,
	formatWebSearchText,
	sanitizeResponse,
} from "../../../src/portable/web-search-format.js";

import { sanitizeDisplayText } from "../../../src/portable/text.js";
import { buildStructuredWithSpill } from "./web-search-format.js";

const DEFAULT_COUNT = 5;
const DEFAULT_SEARCH_ENDPOINTS: Record<WebSearchProvider, string> = {
	exa: DEFAULT_EXA_ENDPOINT,
	brave: DEFAULT_BRAVE_ENDPOINT,
};

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

function hasNonEmptyTrimmed(value: string | undefined): value is string {
	return value !== undefined && value.trim().length > 0;
}

function hasItems(value: readonly unknown[] | undefined): boolean {
	return value !== undefined && value.length > 0;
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

interface SelectProviderOptions {
	readonly requested: "auto" | "exa" | "brave";
	readonly toolOptions: WebSearchToolOptions;
	readonly config: WebSearchConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly requiresExa: boolean;
	readonly requiresBrave: boolean;
	readonly signal?: AbortSignal;
}

function resolvePrimaryProvider(options: SelectProviderOptions): WebSearchProvider {
	if (options.requested !== "auto") {
		return options.requested;
	}
	if (options.requiresExa) {
		return "exa";
	}
	if (options.requiresBrave) {
		return "brave";
	}
	return options.config.preferredProvider === "brave" ? "brave" : "exa";
}

interface PreconnectDispatcher {
	readonly preconnect: (url: URL) => unknown;
	readonly preconnected?: unknown;
}

function supportsPreconnect(candidate: unknown): candidate is PreconnectDispatcher {
	return (
		typeof candidate === "object" &&
		candidate !== null &&
		"preconnect" in candidate &&
		typeof candidate.preconnect === "function"
	);
}

function preconnectSearch(provider: WebSearchProvider, options: WebSearchToolOptions): void {
	try {
		if ("fetch" in options && options.fetch !== undefined) {
			return;
		}
		const endpoint = provider === "exa" ? options.exaEndpoint : options.braveEndpoint;
		const url = new URL(hasText(endpoint) ? endpoint : DEFAULT_SEARCH_ENDPOINTS[provider]);
		if (url.protocol !== "https:") {
			return;
		}
		for (const key of ["undici.globalDispatcher.2", "undici.globalDispatcher.1"]) {
			const dispatcher: unknown = Reflect.get(globalThis, Symbol.for(key));
			if (!supportsPreconnect(dispatcher)) {
				continue;
			}
			// Fitch Pi has one staged socket, which may already be reserved for the model.
			if (dispatcher.preconnected === undefined) {
				Promise.resolve(dispatcher.preconnect(url)).catch(() => undefined);
			}
			return;
		}
	} catch {
		// Preconnect is optional; only the search request can report transport errors.
	}
}

async function selectProviderLazy(
	options: SelectProviderOptions,
): Promise<{ readonly provider: WebSearchProvider; readonly apiKey: string }> {
	const { requested, config, env, signal } = options;
	const primary = resolvePrimaryProvider(options);
	const resolveOne = (provider: WebSearchProvider): Promise<string | undefined> => {
		const raw = provider === "exa" ? config.exaApiKey : config.braveApiKey;
		const envName = provider === "exa" ? "EXA_API_KEY" : "BRAVE_API_KEY";
		if (provider === primary && signal?.aborted !== true && isUncachedCommandSecret(raw, env)) {
			preconnectSearch(provider, options.toolOptions);
		}
		return resolveSecretValueAsync(raw, envName, env, signal);
	};

	const primaryKey = await resolveOne(primary);
	if (hasText(primaryKey)) {
		return { provider: primary, apiKey: primaryKey };
	}
	if (requested !== "auto") {
		const label = requested === "exa" ? "Exa" : "Brave";
		const envName =
			requested === "exa"
				? "EXA_API_KEY / webSearch.exaApiKey"
				: "BRAVE_API_KEY / webSearch.braveApiKey";
		throw new Error(`${label} search requested, but ${envName} is not configured.`);
	}
	const fallback: WebSearchProvider = primary === "exa" ? "brave" : "exa";
	const fallbackKey = await resolveOne(fallback);
	if (hasText(fallbackKey)) {
		return { provider: fallback, apiKey: fallbackKey };
	}

	throw new Error(
		"No web search API key configured. Set EXA_API_KEY (recommended) or BRAVE_API_KEY, or configure via `pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'`.",
	);
}

function searchErrorResult(
	text: string,
	provider?: WebSearchProvider,
): AgentToolResult<WebSearchDetails> {
	return {
		isError: true,
		content: [{ type: "text", text }],
		details: {
			...(provider !== undefined ? { provider } : {}),
			resultCount: 0,
		},
	};
}

function validateProviderParams(
	provider: "auto" | WebSearchProvider,
	exaOnlyParams: readonly string[],
	braveOnlyParams: readonly string[],
	explicit: boolean,
): AgentToolResult<WebSearchDetails> | undefined {
	if (provider === "brave" && exaOnlyParams.length > 0) {
		const hint = explicit ? 'use provider: "exa"' : "configure EXA_API_KEY / webSearch.exaApiKey";
		return searchErrorResult(
			`These options are Exa-only: omit ${exaOnlyParams.join(", ")} for Brave or ${hint}.`,
			"brave",
		);
	}
	if (provider === "exa" && braveOnlyParams.length > 0) {
		const hint = explicit
			? 'use provider: "brave"'
			: "configure BRAVE_API_KEY / webSearch.braveApiKey";
		return searchErrorResult(
			`These options are Brave-only: omit ${braveOnlyParams.join(", ")} for Exa or ${hint}.`,
			"exa",
		);
	}
	return undefined;
}

interface ValidatedSearchInputs {
	readonly query: string;
	readonly requestedProvider: "auto" | WebSearchProvider;
	readonly exaOnlyParams: readonly string[];
	readonly braveOnlyParams: readonly string[];
	readonly normalizedSearchLang: string | undefined;
}

function parseSearchInputs(
	params: WebSearchParams,
):
	| { readonly ok: true; readonly inputs: ValidatedSearchInputs }
	| { readonly ok: false; readonly error: AgentToolResult<WebSearchDetails> } {
	const query = params.query.trim();
	if (query.length === 0) {
		return { ok: false, error: searchErrorResult("Search query must not be empty.") };
	}
	const exaOnlyParams = getSuppliedExaOnlyParams(params);
	const braveOnlyParams = getSuppliedBraveOnlyParams(params);
	if (exaOnlyParams.length > 0 && braveOnlyParams.length > 0) {
		return {
			ok: false,
			error: searchErrorResult(
				`Cannot combine Exa-only parameter(s) (${exaOnlyParams.join(", ")}) with Brave-only parameter(s) (${braveOnlyParams.join(", ")}) in one search call.`,
			),
		};
	}
	const trimmedSearchLang = params.searchLang?.trim();
	const normalizedSearchLang = hasText(trimmedSearchLang)
		? normalizeBraveSearchLang(trimmedSearchLang)
		: undefined;
	if (hasText(trimmedSearchLang) && normalizedSearchLang === undefined) {
		const safeLang = sanitizeDisplayText(trimmedSearchLang, true);
		return {
			ok: false,
			error: searchErrorResult(
				`Unsupported Brave searchLang "${safeLang}". Use a Brave search_lang code such as "en", "en-gb", "de", "ja", or "zh-hans".`,
			),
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
	return {
		ok: true,
		inputs: { query, requestedProvider, exaOnlyParams, braveOnlyParams, normalizedSearchLang },
	};
}

interface DispatchSearchContext {
	readonly provider: WebSearchProvider;
	readonly apiKey: string;
	readonly query: string;
	readonly count: number;
	readonly params: WebSearchParams;
	readonly normalizedSearchLang: string | undefined;
	readonly config: WebSearchConfig;
	readonly options: WebSearchToolOptions;
	readonly signal?: AbortSignal;
}

function buildSharedSearchFilters(ctx: DispatchSearchContext) {
	const { params, options } = ctx;
	return {
		apiKey: ctx.apiKey,
		fetcher: fetch,
		query: ctx.query,
		count: ctx.count,
		...(params.freshness !== undefined ? { freshness: params.freshness } : {}),
		...(hasText(params.country) ? { country: params.country } : {}),
		...(params.safesearch !== undefined ? { safesearch: params.safesearch } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {}),
		...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
	};
}

function dispatchExa(ctx: DispatchSearchContext): Promise<WebSearchResponse> {
	const { params, options } = ctx;
	return searchExa({
		...buildSharedSearchFilters(ctx),
		searchType: params.searchType ?? ctx.config.defaultSearchType,
		...(params.synthesize !== undefined ? { synthesize: params.synthesize } : {}),
		...(hasText(params.objective) ? { objective: params.objective } : {}),
		...(params.additionalQueries ? { additionalQueries: params.additionalQueries } : {}),
		...(params.includeDomains ? { includeDomains: params.includeDomains } : {}),
		...(params.excludeDomains ? { excludeDomains: params.excludeDomains } : {}),
		...(hasText(options.exaEndpoint) ? { endpoint: options.exaEndpoint } : {}),
	});
}

function dispatchBrave(ctx: DispatchSearchContext): Promise<WebSearchResponse> {
	const { params, options } = ctx;
	return searchBrave({
		...buildSharedSearchFilters(ctx),
		...(params.offset !== undefined ? { offset: params.offset } : {}),
		...(hasText(ctx.normalizedSearchLang) ? { searchLang: ctx.normalizedSearchLang } : {}),
		...(hasText(options.braveEndpoint) ? { endpoint: options.braveEndpoint } : {}),
		...(options.braveRateLimitMs !== undefined ? { rateLimitMs: options.braveRateLimitMs } : {}),
	});
}

function buildSearchSuccessResult(
	query: string,
	count: number,
	rawResponse: WebSearchResponse,
): AgentToolResult<WebSearchDetails> {
	const sanitized = sanitizeResponse({
		...rawResponse,
		results: dedupeResults(rawResponse.results).slice(0, count),
	});
	const fullText = formatWebSearchText(query, sanitized);
	const truncated = truncateHead(fullText, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	const structuredResult = buildStructuredWithSpill(sanitized, fullText, truncated.truncated);
	let renderedText = truncated.content;
	if (truncated.truncated && structuredResult.spillPath !== undefined) {
		const savedPath = structuredResult.spillPath;
		renderedText += `\n\n[Truncated to ${truncated.outputLines}/${truncated.totalLines} lines (${formatSize(truncated.outputBytes)}/${formatSize(truncated.totalBytes)}). Full search output saved to: ${savedPath}]`;
	}

	// Never point to a result that may be cut off, or change a saved output.
	if (structuredResult.spillPath === undefined) {
		renderedText = formatWebSearchText(query, sanitized, "inline");
	}
	if (structuredResult.truncated && !truncated.truncated && hasText(structuredResult.spillPath)) {
		renderedText += `\n\n[Structured output truncated to fit context budget. Full search output saved to: ${structuredResult.spillPath}]`;
	}

	return {
		isError: false,
		content: [{ type: "text", text: renderedText }],
		structuredContent: structuredResult.structured,
		details: {
			provider: sanitized.provider,
			...(sanitized.searchType !== undefined ? { searchType: sanitized.searchType } : {}),
			resultCount: sanitized.results.length,
			...(sanitized.costUsd !== undefined ? { costUsd: sanitized.costUsd } : {}),
			...(hasText(structuredResult.spillPath) ? { outputPath: structuredResult.spillPath } : {}),
		},
	};
}

async function selectAndValidateProvider(options: {
	readonly inputs: ValidatedSearchInputs;
	readonly toolOptions: WebSearchToolOptions;
	readonly config: WebSearchConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<
	| { readonly ok: true; readonly provider: WebSearchProvider; readonly apiKey: string }
	| { readonly ok: false; readonly error: AgentToolResult<WebSearchDetails> }
> {
	const { inputs } = options;
	let selected: { readonly provider: WebSearchProvider; readonly apiKey: string };
	try {
		selected = await selectProviderLazy({
			requested: inputs.requestedProvider,
			toolOptions: options.toolOptions,
			config: options.config,
			env: options.env,
			requiresExa: inputs.exaOnlyParams.length > 0,
			requiresBrave: inputs.braveOnlyParams.length > 0,
			...(options.signal ? { signal: options.signal } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			error: searchErrorResult(error instanceof Error ? error.message : String(error)),
		};
	}
	const compatError = validateProviderParams(
		selected.provider,
		inputs.exaOnlyParams,
		inputs.braveOnlyParams,
		false,
	);
	if (compatError !== undefined) {
		return { ok: false, error: compatError };
	}
	return { ok: true, provider: selected.provider, apiKey: selected.apiKey };
}

async function resolveSearchDispatchContext(
	params: WebSearchParams,
	options: WebSearchToolOptions,
	ctx: ExtensionToolContext,
	signal?: AbortSignal,
): Promise<
	| { readonly ok: true; readonly dispatch: DispatchSearchContext }
	| { readonly ok: false; readonly error: AgentToolResult<WebSearchDetails> }
> {
	const env = options.env ?? process.env;
	const config = loadConfig({
		cwd: ctx.cwd,
		isProjectTrusted: ctx.isProjectTrusted(),
		env,
	});
	if (!config.webSearch.enabled) {
		return {
			ok: false,
			error: searchErrorResult(
				"Web search is disabled in package config (`webSearch.enabled: false`).",
			),
		};
	}
	const parsed = parseSearchInputs(params);
	if (!parsed.ok) {
		return parsed;
	}
	const { inputs } = parsed;
	const selected = await selectAndValidateProvider({
		inputs,
		toolOptions: options,
		config: config.webSearch,
		env,
		...(signal ? { signal } : {}),
	});
	if (!selected.ok) {
		return selected;
	}

	return {
		ok: true,
		dispatch: {
			provider: selected.provider,
			apiKey: selected.apiKey,
			query: inputs.query,
			count: params.count ?? DEFAULT_COUNT,
			params,
			normalizedSearchLang: inputs.normalizedSearchLang,
			config: config.webSearch,
			options,
			...(signal ? { signal } : {}),
		},
	};
}

export async function executeSearch(
	params: WebSearchParams,
	options: WebSearchToolOptions,
	ctx: ExtensionToolContext,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<WebSearchDetails>> {
	const resolved = await resolveSearchDispatchContext(params, options, ctx, signal);
	if (!resolved.ok) {
		return resolved.error;
	}
	try {
		const rawResponse =
			resolved.dispatch.provider === "exa"
				? await dispatchExa(resolved.dispatch)
				: await dispatchBrave(resolved.dispatch);
		return buildSearchSuccessResult(resolved.dispatch.query, resolved.dispatch.count, rawResponse);
	} catch (error) {
		return searchErrorResult(
			error instanceof Error ? error.message : String(error),
			resolved.dispatch.provider,
		);
	}
}
