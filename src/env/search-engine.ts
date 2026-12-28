import type {
	BrowserFetcher,
	DurableContext,
	DurableExecutionEnv,
	DurableToolResult,
	EnvVars,
} from "../portable/env-types.js";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	sanitizeDisplayText,
	truncateHead,
} from "../portable/text.js";
import { parseWebSearchToolArgs, type WebSearchParams } from "../portable/schemas.js";
import { normalizeBraveSearchLang, searchBrave } from "../portable/brave.js";
import { searchExa, type WebSearchResponse } from "../portable/exa.js";
import {
	buildStructured,
	dedupeResults,
	formatWebSearchText,
	sanitizeResponse,
} from "../portable/web-search-format.js";
import { hasConfiguredSecretSource } from "../portable/config-sources.js";
import {
	effectiveWebSearch,
	resolveSelectedSecret,
	type WebSearchConfig,
	type WebSearchProvider,
	type SecretCommand,
} from "./config-loader.js";
import { spill } from "./files.js";
export interface EnvWebSearchOptions {
	readonly env?: DurableExecutionEnv;
	readonly envVars?: EnvVars;
	readonly config?: Partial<WebSearchConfig> | false;
	readonly fetcher: BrowserFetcher;
	readonly context?: DurableContext;
	readonly runSecretCommand?: SecretCommand;
	readonly timeoutMs?: number;
}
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

function searchErrorResult(text: string, provider?: WebSearchProvider): DurableToolResult {
	return {
		isError: true,
		output: [{ type: "text", text }],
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
): DurableToolResult | undefined {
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
	| { readonly ok: false; readonly error: DurableToolResult } {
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
	readonly options: EnvWebSearchOptions;
	readonly signal?: AbortSignal;
}

function buildSharedSearchFilters(ctx: DispatchSearchContext) {
	const { params, options } = ctx;
	return {
		apiKey: ctx.apiKey,
		fetcher: options.fetcher,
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
	const { params } = ctx;
	return searchExa({
		...buildSharedSearchFilters(ctx),
		searchType: params.searchType ?? ctx.config.defaultSearchType,
		...(params.synthesize !== undefined ? { synthesize: params.synthesize } : {}),
		...(hasText(params.objective) ? { objective: params.objective } : {}),
		...(params.additionalQueries ? { additionalQueries: params.additionalQueries } : {}),
		...(params.includeDomains ? { includeDomains: params.includeDomains } : {}),
		...(params.excludeDomains ? { excludeDomains: params.excludeDomains } : {}),
	});
}

function dispatchBrave(ctx: DispatchSearchContext): Promise<WebSearchResponse> {
	const { params } = ctx;
	return searchBrave({
		...buildSharedSearchFilters(ctx),
		...(params.offset !== undefined ? { offset: params.offset } : {}),
		...(hasText(ctx.normalizedSearchLang) ? { searchLang: ctx.normalizedSearchLang } : {}),
	});
}

function selectProvider(
	inputs: ValidatedSearchInputs,
	config: WebSearchConfig,
	vars: EnvVars,
): WebSearchProvider {
	if (inputs.requestedProvider !== "auto") {
		return inputs.requestedProvider;
	}
	if (inputs.exaOnlyParams.length > 0) {
		return "exa";
	}
	if (inputs.braveOnlyParams.length > 0) {
		return "brave";
	}
	const preferred = config.preferredProvider;
	const configured =
		preferred === "exa"
			? hasConfiguredSecretSource(config.exaApiKey, "EXA_API_KEY", vars)
			: hasConfiguredSecretSource(config.braveApiKey, "BRAVE_API_KEY", vars);
	if (configured) {
		return preferred;
	}
	return preferred === "exa" ? "brave" : "exa";
}
async function buildSearchSuccessResult(
	ctx: DispatchSearchContext,
	rawResponse: WebSearchResponse,
): Promise<DurableToolResult> {
	const { query, count, options } = ctx;
	const sanitized = sanitizeResponse({
		...rawResponse,
		results: dedupeResults(rawResponse.results).slice(0, count),
	});
	const fullText = formatWebSearchText(query, sanitized);
	const truncated = truncateHead(fullText, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});

	let structuredResult = buildStructured(sanitized, undefined);
	let warning = "";
	if (options.env && (truncated.truncated || structuredResult.truncated)) {
		try {
			const file = await spill(options.env, options.context ?? {}, fullText, "piab-search-");
			structuredResult = buildStructured(sanitized, file);
		} catch {
			warning = " Could not save the full search output.";
		}
	}
	const path = structuredResult.spillPath;
	const notice = hasText(path) ? ` Full search output saved to: ${path}` : warning;
	let renderedText = formatWebSearchText(query, sanitized, "inline");
	if (truncated.truncated) {
		renderedText =
			truncated.content +
			`\n\n[Truncated to ${truncated.outputLines}/${truncated.totalLines} lines (${formatSize(truncated.outputBytes)}/${formatSize(truncated.totalBytes)}).${notice}]`;
	} else if (structuredResult.truncated) {
		renderedText = fullText + `\n\n[Structured output truncated to fit context budget.${notice}]`;
	}
	return {
		isError: false,
		output: [{ type: "text", text: renderedText }],
		structuredOutput: structuredResult.structured,
		details: {
			provider: sanitized.provider,
			...(sanitized.searchType !== undefined ? { searchType: sanitized.searchType } : {}),
			resultCount: sanitized.results.length,
			...(sanitized.costUsd !== undefined ? { costUsd: sanitized.costUsd } : {}),
			...(hasText(structuredResult.spillPath) ? { outputPath: structuredResult.spillPath } : {}),
		},
	};
}

export async function executeEnvWebSearch(
	args: unknown,
	options: EnvWebSearchOptions,
): Promise<DurableToolResult> {
	let provider: WebSearchProvider | undefined;
	try {
		const params = parseWebSearchToolArgs(args);
		const config = effectiveWebSearch(options.config);
		if (!config.enabled) {
			return searchErrorResult(
				"Web search is disabled in package config (webSearch.enabled: false).",
			);
		}
		const parsed = parseSearchInputs(params);
		if (!parsed.ok) {
			return parsed.error;
		}
		const { inputs } = parsed;
		const { envVars = {}, context = {} } = options;
		const signal = context.abortSignal;
		if (signal?.aborted === true) {
			return searchErrorResult("Search aborted.");
		}
		provider = selectProvider(inputs, config, envVars);
		const apiKey = await resolveSelectedSecret(
			config,
			provider,
			envVars,
			context,
			options.runSecretCommand,
		);
		const dispatch = {
			provider,
			apiKey,
			query: inputs.query,
			count: params.count ?? 5,
			params,
			normalizedSearchLang: inputs.normalizedSearchLang,
			config,
			options,
			...(signal ? { signal } : {}),
		};
		const raw = provider === "exa" ? await dispatchExa(dispatch) : await dispatchBrave(dispatch);
		return await buildSearchSuccessResult(dispatch, raw);
	} catch (error) {
		return searchErrorResult(error instanceof Error ? error.message : "Search failed.", provider);
	}
}
