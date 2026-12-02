import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type AgentToolResult,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { normalizeBraveSearchLang, searchBrave } from "./brave.js";
import {
	loadConfig,
	resolveSecretValueAsync,
	type ExaSearchType,
	type WebSearchConfig,
	type WebSearchProvider,
} from "./config.js";
import { EXA_MAX_DOMAINS, EXA_MAX_RESULTS, searchExa, type WebSearchResponse } from "./exa.js";
import {
	WEB_SEARCH_PROMPT_GUIDELINES,
	WEB_SEARCH_PROMPT_SNIPPET,
	WEB_SEARCH_TOOL_DESCRIPTION,
} from "./guidance.js";
import {
	buildStructured,
	dedupeResults,
	formatWebSearchText,
	normalizeResultUrl,
	sanitizeDisplayText,
	sanitizeResponse,
	writeSearchSpillFile,
} from "./web-search-format.js";

export { dedupeResults, formatWebSearchText, normalizeResultUrl, sanitizeDisplayText };

const DEFAULT_COUNT = 5;

export const WebSearchParamsSchema = Type.Object({
	query: Type.String({
		minLength: 1,
		description: "Search query.",
	}),
	searchType: Type.Optional(
		Type.Union(
			[Type.Literal("deep"), Type.Literal("deep-lite"), Type.Literal("auto"), Type.Literal("lite")],
			{
				description:
					'Exa search mode (default: configured defaultSearchType, else `"deep"`). ' +
					"`deep` (~4–15s, $0.012): multi-step iterative research + cited synthesis; " +
					"`deep-lite` (~2–4s, $0.012): fast single-pass synthesis for focused docs/API questions; " +
					"`auto` (~1s, $0.007): balanced ranked pages without synthesis; " +
					"`lite` (~0.25s, $0.004): cache-only ultra-fast lookup.",
			},
		),
	),
	objective: Type.Optional(
		Type.String({
			description: "Exa only: focus highlights on a specific question or extraction goal.",
		}),
	),
	synthesize: Type.Optional(
		Type.Boolean({
			description:
				"Exa `deep`/`deep-lite` only: include Exa's free grounded synthesis + citations (default: true).",
		}),
	),
	additionalQueries: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			maxItems: 10,
			description: "Exa `deep`/`deep-lite` only: extra query variations (up to 10).",
		}),
	),
	count: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: EXA_MAX_RESULTS,
			description: "Maximum results to return (default: 5; Exa max: 100, Brave clamped to max 20).",
		}),
	),
	includeDomains: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			maxItems: EXA_MAX_DOMAINS,
			description:
				"Exa only: hostnames, path prefixes (`exa.ai/docs`), or wildcard subdomains to include (up to 1,200).",
		}),
	),
	excludeDomains: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			maxItems: EXA_MAX_DOMAINS,
			description:
				"Exa only: hostnames, path prefixes, or wildcard subdomains to skip (up to 1,200).",
		}),
	),
	freshness: Type.Optional(
		Type.Union([Type.Literal("pd"), Type.Literal("pw"), Type.Literal("pm"), Type.Literal("py")], {
			description: "Recency filter: `pd` (past day), `pw` (week), `pm` (month), or `py` (year).",
		}),
	),
	country: Type.Optional(
		Type.String({
			pattern: "^[A-Za-z]{2}$",
			description: "2-letter ISO country code, e.g. `US`.",
		}),
	),
	safesearch: Type.Optional(
		Type.Union([Type.Literal("off"), Type.Literal("moderate"), Type.Literal("strict")], {
			description: "Safe search filtering (`off`, `moderate`, `strict`).",
		}),
	),
	provider: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("exa"), Type.Literal("brave")], {
			description:
				"Provider override (`auto` uses preferredProvider when both Exa and Brave keys are configured).",
		}),
	),
	offset: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: 9,
			description: "Brave only: pagination offset (0–9).",
		}),
	),
	searchLang: Type.Optional(
		Type.String({
			description:
				"Brave only: Brave `search_lang` code such as `en`, `en-gb`, `de`, `ja`, or `zh-hans`.",
		}),
	),
});

export const WebSearchOutputSchema = Type.Object({
	ok: Type.Boolean(),
	provider: Type.Union([Type.Literal("exa"), Type.Literal("brave")]),
	searchType: Type.Optional(Type.String()),
	synthesis: Type.Optional(Type.String()),
	grounding: Type.Optional(
		Type.Array(
			Type.Object({
				url: Type.String(),
				title: Type.Optional(Type.String()),
			}),
		),
	),
	notices: Type.Optional(Type.Array(Type.String())),
	costUsd: Type.Optional(Type.Number()),
	outputPath: Type.Optional(Type.String()),
	results: Type.Array(
		Type.Object({
			title: Type.String(),
			url: Type.String(),
			publishedDate: Type.Optional(Type.String()),
			author: Type.Optional(Type.String()),
			snippet: Type.String(),
		}),
	),
});

export type WebSearchParams = Static<typeof WebSearchParamsSchema>;

export interface WebSearchDetails {
	readonly provider?: WebSearchProvider;
	readonly searchType?: ExaSearchType;
	readonly resultCount: number;
	readonly costUsd?: number;
	readonly outputPath?: string;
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

function hasCredentialSource(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv,
): boolean {
	if (hasNonEmptyTrimmed(configured)) {
		const trimmed = configured.trim();
		// Never execute `!command` during extension registration; treat it as a configured lazy source.
		if (trimmed.startsWith("!")) {
			return trimmed.slice(1).trim().length > 0;
		}
		if (trimmed.startsWith("$")) {
			const varName = trimmed.slice(1).trim();
			const val = varName.length > 0 ? env[varName]?.trim() : undefined;
			return hasText(val);
		}
		return true;
	}
	const fallback = env[fallbackEnvName]?.trim();
	return hasText(fallback);
}

export function hasConfiguredSearchProvider(
	config: WebSearchConfig,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!config.enabled) {
		return false;
	}
	return (
		hasCredentialSource(config.exaApiKey, "EXA_API_KEY", env) ||
		hasCredentialSource(config.braveApiKey, "BRAVE_API_KEY", env)
	);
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
	readonly config: WebSearchConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly requiresExa: boolean;
	readonly requiresBrave: boolean;
	readonly signal?: AbortSignal;
}

function resolvePrimaryProvider(options: SelectProviderOptions): WebSearchProvider {
	if (options.requiresExa) {
		return "exa";
	}
	if (options.requiresBrave) {
		return "brave";
	}
	return options.config.preferredProvider === "brave" ? "brave" : "exa";
}

async function selectProviderLazy(
	options: SelectProviderOptions,
): Promise<{ readonly provider: WebSearchProvider; readonly apiKey: string }> {
	const { requested, config, env, signal } = options;
	const resolveOne = (provider: WebSearchProvider): Promise<string | undefined> =>
		provider === "exa"
			? resolveSecretValueAsync(config.exaApiKey, "EXA_API_KEY", env, signal)
			: resolveSecretValueAsync(config.braveApiKey, "BRAVE_API_KEY", env, signal);

	if (requested === "exa" || requested === "brave") {
		const key = await resolveOne(requested);
		if (!hasText(key)) {
			const label = requested === "exa" ? "Exa" : "Brave";
			const envName =
				requested === "exa"
					? "EXA_API_KEY / webSearch.exaApiKey"
					: "BRAVE_API_KEY / webSearch.braveApiKey";
			throw new Error(`${label} search requested, but ${envName} is not configured.`);
		}
		return { provider: requested, apiKey: key };
	}

	// Determine provider resolution priority first so an unselected provider's `!command` never runs.
	const primary = resolvePrimaryProvider(options);
	const fallback: WebSearchProvider = primary === "exa" ? "brave" : "exa";

	const primaryKey = await resolveOne(primary);
	if (hasText(primaryKey)) {
		return { provider: primary, apiKey: primaryKey };
	}
	const fallbackKey = await resolveOne(fallback);
	if (hasText(fallbackKey)) {
		return { provider: fallback, apiKey: fallbackKey };
	}

	throw new Error(
		"No web search API key configured. Set EXA_API_KEY (recommended) or BRAVE_API_KEY, or configure via `pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'`.",
	);
}

export interface WebSearchToolOptions {
	readonly exaEndpoint?: string;
	readonly braveEndpoint?: string;
	readonly braveRateLimitMs?: number;
	readonly timeoutMs?: number;
	readonly env?: NodeJS.ProcessEnv;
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
		return searchErrorResult(
			`Brave search does not support Exa-only parameter(s): ${exaOnlyParams.join(", ")}. Resolved provider was brave; configure EXA_API_KEY / webSearch.exaApiKey or omit those parameters.`,
			"brave",
		);
	}
	if (provider === "exa" && braveOnlyParams.length > 0) {
		const hint = explicit
			? 'pass provider: "brave" with BRAVE_API_KEY'
			: "configure BRAVE_API_KEY / webSearch.braveApiKey";
		return searchErrorResult(
			`Exa search does not support Brave-only parameter(s): ${braveOnlyParams.join(", ")}. Resolved provider was exa; ${hint} or omit those parameters.`,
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
	let spillPath: string | undefined;
	const ensureSpillPath = (): string => {
		if (!hasText(spillPath)) {
			spillPath = writeSearchSpillFile(fullText);
		}
		return spillPath;
	};

	let renderedText = truncated.content;
	if (truncated.truncated) {
		const savedPath = ensureSpillPath();
		renderedText += `\n\n[Truncated to ${truncated.outputLines}/${truncated.totalLines} lines (${formatSize(truncated.outputBytes)}/${formatSize(truncated.totalBytes)}). Full search output saved to: ${savedPath}]`;
	}

	const structuredResult = buildStructured(sanitized, spillPath, ensureSpillPath);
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
		isProjectTrusted: typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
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

export function createWebSearchTool(
	options: WebSearchToolOptions = {},
): ToolDefinition<typeof WebSearchParamsSchema, WebSearchDetails> {
	return {
		name: "agent_browser_web_search",
		label: "Web Search",
		description: WEB_SEARCH_TOOL_DESCRIPTION,
		promptSnippet: WEB_SEARCH_PROMPT_SNIPPET,
		promptGuidelines: [...WEB_SEARCH_PROMPT_GUIDELINES],
		parameters: WebSearchParamsSchema,
		outputSchema: WebSearchOutputSchema,
		executionMode: "parallel",

		async execute(
			_toolCallId: string,
			params: WebSearchParams,
			signal: AbortSignal | undefined,
			_onUpdate,
			ctx: ExtensionToolContext,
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
				return buildSearchSuccessResult(
					resolved.dispatch.query,
					resolved.dispatch.count,
					rawResponse,
				);
			} catch (error) {
				return searchErrorResult(
					error instanceof Error ? error.message : String(error),
					resolved.dispatch.provider,
				);
			}
		},
	};
}
