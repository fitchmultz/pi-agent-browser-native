import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "./pi-host.js";
import type { WebSearchDetails, WebSearchParams, WebSearchToolOptions } from "./web-search-tool.js";
import { DEFAULT_BRAVE_ENDPOINT } from "../../../src/portable/brave.js";
import { DEFAULT_EXA_ENDPOINT, type WebSearchResponse } from "../../../src/portable/exa.js";
import {
	dispatchProviderSearch,
	parseSearchInputs,
	validateProviderParams,
	type ValidatedSearchInputs,
} from "../../../src/portable/search-common.js";
import {
	getSecretSourceState,
	isUncachedCommandSecret,
	loadConfig,
	resolveSecretValueAsync,
	type SecretSourceState,
	type WebSearchConfig,
	type WebSearchProvider,
} from "./config.js";
import { hasText } from "../../../src/portable/text.js";
import {
	dedupeResults,
	formatWebSearchText,
	sanitizeResponse,
} from "../../../src/portable/web-search-format.js";
import { buildStructuredWithSpill } from "./web-search-format.js";

const DEFAULT_COUNT = 5;
const DEFAULT_SEARCH_ENDPOINTS: Record<WebSearchProvider, string> = {
	exa: DEFAULT_EXA_ENDPOINT,
	brave: DEFAULT_BRAVE_ENDPOINT,
};

interface SelectProviderOptions {
	readonly requested: "auto" | "exa" | "brave";
	readonly toolOptions: WebSearchToolOptions;
	readonly config: WebSearchConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly exaOnlyParams: readonly string[];
	readonly braveOnlyParams: readonly string[];
	readonly signal?: AbortSignal;
}

function resolvePrimaryProvider(options: SelectProviderOptions): WebSearchProvider {
	if (options.requested !== "auto") {
		return options.requested;
	}
	if (options.exaOnlyParams.length > 0) {
		return "exa";
	}
	if (options.braveOnlyParams.length > 0) {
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
		if (options.fetch !== undefined) {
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

function secretFailureMessage(
	provider: WebSearchProvider,
	state: SecretSourceState,
): string | undefined {
	if (!state.configured || state.resolved || state.problem === undefined) {
		return undefined;
	}
	const envName = provider === "exa" ? "EXA_API_KEY" : "BRAVE_API_KEY";
	const configKey = provider === "exa" ? "webSearch.exaApiKey" : "webSearch.braveApiKey";
	if (state.source === "command") {
		return `Could not resolve ${envName} with the configured secret command (${state.problem}).`;
	}
	if (state.source === "env" && state.problem.startsWith("environment variable")) {
		return `Could not resolve ${envName}: ${state.problem}.`;
	}
	return `Could not resolve ${envName} (${configKey}): ${state.problem}.`;
}

async function selectProviderLazy(
	options: SelectProviderOptions,
): Promise<{ readonly provider: WebSearchProvider; readonly apiKey: string }> {
	const { requested, config, env, signal } = options;
	const primary = resolvePrimaryProvider(options);
	const resolveOne = async (
		provider: WebSearchProvider,
	): Promise<{ readonly apiKey: string | undefined; readonly state: SecretSourceState }> => {
		const raw = provider === "exa" ? config.exaApiKey : config.braveApiKey;
		const envName = provider === "exa" ? "EXA_API_KEY" : "BRAVE_API_KEY";
		if (signal?.aborted !== true && isUncachedCommandSecret(raw, env)) {
			preconnectSearch(provider, options.toolOptions);
		}
		const apiKey = await resolveSecretValueAsync(raw, envName, env, signal);
		return {
			apiKey: hasText(apiKey) ? apiKey : undefined,
			state: getSecretSourceState(raw, envName, env),
		};
	};
	const missingConfiguredError = (
		provider: WebSearchProvider,
		state: SecretSourceState,
	): Error | undefined => {
		const failure = secretFailureMessage(provider, state);
		return failure === undefined ? undefined : new Error(failure);
	};

	const primaryResult = await resolveOne(primary);
	if (primaryResult.apiKey !== undefined) {
		return { provider: primary, apiKey: primaryResult.apiKey };
	}
	const primaryError = missingConfiguredError(primary, primaryResult.state);
	if (requested !== "auto") {
		if (primaryError !== undefined) {
			throw primaryError;
		}
		const label = requested === "exa" ? "Exa" : "Brave";
		const envName =
			requested === "exa"
				? "EXA_API_KEY / webSearch.exaApiKey"
				: "BRAVE_API_KEY / webSearch.braveApiKey";
		throw new Error(`${label} search requested, but ${envName} is not configured.`);
	}
	const fallback: WebSearchProvider = primary === "exa" ? "brave" : "exa";
	const compatError = validateProviderParams(
		fallback,
		options.exaOnlyParams,
		options.braveOnlyParams,
		false,
	);
	if (compatError !== undefined) {
		throw primaryError ?? new Error(compatError.message);
	}
	const fallbackResult = await resolveOne(fallback);
	if (fallbackResult.apiKey !== undefined) {
		return { provider: fallback, apiKey: fallbackResult.apiKey };
	}
	const fallbackError = missingConfiguredError(fallback, fallbackResult.state);
	if (primaryError !== undefined) {
		throw primaryError;
	}
	if (fallbackError !== undefined) {
		throw fallbackError;
	}
	throw new Error(
		`No web search API key configured (preferred provider: ${config.preferredProvider}). Set EXA_API_KEY (recommended) or BRAVE_API_KEY, or configure via \`npx --package pi-agent-browser-native pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'\`.`,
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

function buildSearchSuccessResult(
	query: string,
	count: number,
	rawResponse: WebSearchResponse,
): AgentToolResult<WebSearchDetails> {
	const sanitized = sanitizeResponse({
		...rawResponse,
		results: dedupeResults(rawResponse.results).slice(0, count),
	});
	const fullText = formatWebSearchText(query, sanitized, "full", { alreadySanitized: true });
	const truncated = truncateHead(fullText, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	const { structured: structuredResult, spillFailed } = buildStructuredWithSpill(
		sanitized,
		fullText,
		truncated.truncated,
	);
	const savedPath = structuredResult.spillPath;
	let notice = "";
	if (hasText(savedPath)) {
		notice = ` Full search output saved to: ${savedPath}`;
	} else if (spillFailed) {
		notice = " Could not save the full search output.";
	}
	let renderedText: string;
	if (truncated.truncated) {
		renderedText =
			truncated.content +
			`\n\n[Truncated to ${truncated.outputLines}/${truncated.totalLines} lines (${formatSize(truncated.outputBytes)}/${formatSize(truncated.totalBytes)}).${notice}]`;
	} else if (structuredResult.truncated) {
		renderedText = `${fullText}\n\n[Structured output truncated to fit context budget.${notice}]`;
	} else {
		renderedText = formatWebSearchText(query, sanitized, "inline", { alreadySanitized: true });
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
			...(hasText(savedPath) ? { outputPath: savedPath } : {}),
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
			exaOnlyParams: inputs.exaOnlyParams,
			braveOnlyParams: inputs.braveOnlyParams,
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
		return { ok: false, error: searchErrorResult(compatError.message, compatError.provider) };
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
		return {
			ok: false,
			error: searchErrorResult(parsed.error.message, parsed.error.provider),
		};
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
	const { dispatch } = resolved;
	try {
		const rawResponse = await dispatchProviderSearch({
			provider: dispatch.provider,
			apiKey: dispatch.apiKey,
			fetcher: dispatch.options.fetch ?? fetch,
			query: dispatch.query,
			count: dispatch.count,
			params: dispatch.params,
			defaultSearchType: dispatch.config.defaultSearchType,
			...(dispatch.normalizedSearchLang !== undefined
				? { normalizedSearchLang: dispatch.normalizedSearchLang }
				: {}),
			...(dispatch.signal ? { signal: dispatch.signal } : {}),
			...(dispatch.options.timeoutMs !== undefined
				? { timeoutMs: dispatch.options.timeoutMs }
				: {}),
			...(hasText(dispatch.options.exaEndpoint)
				? { exaEndpoint: dispatch.options.exaEndpoint }
				: {}),
			...(hasText(dispatch.options.braveEndpoint)
				? { braveEndpoint: dispatch.options.braveEndpoint }
				: {}),
			...(dispatch.options.braveRateLimitMs !== undefined
				? { braveRateLimitMs: dispatch.options.braveRateLimitMs }
				: {}),
		});
		return buildSearchSuccessResult(dispatch.query, dispatch.count, rawResponse);
	} catch (error) {
		return searchErrorResult(
			error instanceof Error ? error.message : String(error),
			dispatch.provider,
		);
	}
}
