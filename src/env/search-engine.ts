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
	hasText,
	truncateHead,
} from "../portable/text.js";
import { parseWebSearchToolArgs, type WebSearchParams } from "../portable/schemas.js";
import type { WebSearchResponse } from "../portable/exa.js";
import {
	buildStructured,
	dedupeResults,
	formatWebSearchText,
	sanitizeResponse,
} from "../portable/web-search-format.js";
import { hasConfiguredSecretSource } from "../portable/config-sources.js";
import {
	parseSearchInputs,
	validateProviderParams,
	dispatchProviderSearch,
	type ValidatedSearchInputs,
} from "../portable/search-common.js";
import {
	effectiveWebSearch,
	resolveSelectedSecret,
	type SecretCommand,
	type WebSearchConfig,
	type WebSearchProvider,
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
function isAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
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
type ProviderSelection =
	| {
			readonly ok: true;
			readonly provider: WebSearchProvider;
			readonly fallback?: WebSearchProvider;
	  }
	| { readonly ok: false; readonly result: DurableToolResult };
function selectProvider(
	inputs: ValidatedSearchInputs,
	config: WebSearchConfig,
	envVars: EnvVars,
): ProviderSelection {
	if (inputs.requestedProvider !== "auto") {
		return { ok: true, provider: inputs.requestedProvider };
	}
	const hasExa = hasConfiguredSecretSource(config.exaApiKey, "EXA_API_KEY", envVars);
	const hasBrave = hasConfiguredSecretSource(config.braveApiKey, "BRAVE_API_KEY", envVars);
	const preferred = config.preferredProvider;
	if (hasExa && hasBrave) {
		if (inputs.exaOnlyParams.length > 0) {
			return { ok: true, provider: "exa" };
		}
		if (inputs.braveOnlyParams.length > 0) {
			return { ok: true, provider: "brave" };
		}
		return { ok: true, provider: preferred, fallback: preferred === "exa" ? "brave" : "exa" };
	}
	if (hasExa || hasBrave) {
		const provider = hasExa ? "exa" : "brave";
		const incompatible = validateProviderParams(
			provider,
			inputs.exaOnlyParams,
			inputs.braveOnlyParams,
			false,
		);
		return incompatible === undefined
			? { ok: true, provider }
			: { ok: false, result: searchErrorResult(incompatible.message, incompatible.provider) };
	}
	if (inputs.exaOnlyParams.length > 0) {
		const list = inputs.exaOnlyParams.join(", ");
		return {
			ok: false,
			result: searchErrorResult(
				`These options are Exa-only (${list}), but neither EXA_API_KEY nor BRAVE_API_KEY is configured. Configure EXA_API_KEY / webSearch.exaApiKey (preferred provider: ${preferred}) or omit ${list}.`,
			),
		};
	}
	if (inputs.braveOnlyParams.length > 0) {
		const list = inputs.braveOnlyParams.join(", ");
		return {
			ok: false,
			result: searchErrorResult(
				`These options are Brave-only (${list}), but neither EXA_API_KEY nor BRAVE_API_KEY is configured. Configure BRAVE_API_KEY / webSearch.braveApiKey (preferred provider: ${preferred}) or omit ${list}.`,
			),
		};
	}
	return {
		ok: false,
		result: searchErrorResult(
			`No web search API key configured (preferred provider: ${preferred}). Set EXA_API_KEY or BRAVE_API_KEY, or configure webSearch.exaApiKey / webSearch.braveApiKey.`,
		),
	};
}
export interface EnvWebSearchDispatch {
	readonly provider: WebSearchProvider;
	readonly apiKey: string;
	readonly query: string;
	readonly count: number;
	readonly params: WebSearchParams;
	readonly normalizedSearchLang?: string;
	readonly config: WebSearchConfig;
}
type EnvWebSearchPlan =
	| { readonly ok: true; readonly dispatch: EnvWebSearchDispatch }
	| { readonly ok: false; readonly result: DurableToolResult };
function buildSearchDispatch(
	params: WebSearchParams,
	config: WebSearchConfig,
	inputs: ValidatedSearchInputs,
	provider: WebSearchProvider,
	apiKey: string,
): EnvWebSearchDispatch {
	return {
		provider,
		apiKey,
		query: inputs.query,
		count: params.count ?? 5,
		params,
		...(inputs.normalizedSearchLang !== undefined
			? { normalizedSearchLang: inputs.normalizedSearchLang }
			: {}),
		config,
	};
}
async function prepareEnvWebSearchPlan(
	args: unknown,
	options: EnvWebSearchOptions,
	setProvider: (provider: WebSearchProvider) => void,
): Promise<EnvWebSearchPlan> {
	const params = parseWebSearchToolArgs(args);
	const config = effectiveWebSearch(options.config);
	if (!config.enabled) {
		return {
			ok: false,
			result: searchErrorResult(
				"Web search is disabled in package config (webSearch.enabled: false).",
			),
		};
	}
	const parsed = parseSearchInputs(params);
	if (!parsed.ok) {
		return {
			ok: false,
			result: searchErrorResult(parsed.error.message, parsed.error.provider),
		};
	}
	const { inputs } = parsed;
	const { envVars = {}, context = {} } = options;
	const signal = context.abortSignal;
	if (isAborted(signal)) {
		return { ok: false, result: searchErrorResult("Search aborted.") };
	}
	const selection = selectProvider(inputs, config, envVars);
	if (!selection.ok) {
		return selection;
	}
	const resolveKey = async (provider: WebSearchProvider) => {
		setProvider(provider);
		const key = await resolveSelectedSecret({
			config,
			provider,
			envVars,
			context,
			...(options.runSecretCommand !== undefined
				? { runSecretCommand: options.runSecretCommand }
				: {}),
		});
		signal?.throwIfAborted();
		return key;
	};
	let { provider } = selection;
	let apiKey = await resolveKey(provider);
	if (apiKey === undefined && selection.fallback !== undefined) {
		provider = selection.fallback;
		apiKey = await resolveKey(provider);
	}
	if (apiKey === undefined) {
		const label = provider === "exa" ? "EXA_API_KEY" : "BRAVE_API_KEY";
		return {
			ok: false,
			result: searchErrorResult(
				`Could not resolve ${label} / webSearch.${provider}ApiKey with the configured secret command.`,
				provider,
			),
		};
	}
	return {
		ok: true,
		dispatch: buildSearchDispatch(params, config, inputs, provider, apiKey),
	};
}
export async function prepareEnvWebSearch(
	args: unknown,
	options: EnvWebSearchOptions,
): Promise<EnvWebSearchPlan> {
	let provider: WebSearchProvider | undefined;
	try {
		return await prepareEnvWebSearchPlan(args, options, (selected) => {
			provider = selected;
		});
	} catch (error) {
		if (options.context?.abortSignal?.aborted === true) {
			return { ok: false, result: searchErrorResult("Search aborted.", provider) };
		}
		return {
			ok: false,
			result: searchErrorResult(
				error instanceof Error ? error.message : "Search failed.",
				provider,
			),
		};
	}
}
function isAbortFailure(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" || /^abort(?:ed)?\b/iu.test(error.message))
	);
}
interface SearchOutputSpill {
	readonly structuredResult: ReturnType<typeof buildStructured>;
	readonly warning: string;
}
async function spillSearchOutput(
	options: EnvWebSearchOptions,
	sanitized: WebSearchResponse,
	fullText: string,
	structuredResult: ReturnType<typeof buildStructured>,
	needsSpill: boolean,
): Promise<SearchOutputSpill> {
	if (!options.env || !needsSpill) {
		return { structuredResult, warning: "" };
	}
	try {
		const file = await spill(options.env, options.context ?? {}, fullText, "piab-search-");
		return { structuredResult: buildStructured(sanitized, file), warning: "" };
	} catch (error) {
		if (options.context?.abortSignal?.aborted === true) {
			options.context.abortSignal.throwIfAborted();
		}
		if (isAbortFailure(error)) {
			throw error;
		}
		return { structuredResult, warning: " Could not save the full search output." };
	}
}
function renderSearchText(
	truncated: ReturnType<typeof truncateHead>,
	structuredResult: ReturnType<typeof buildStructured>,
	fullText: string,
	query: string,
	sanitized: WebSearchResponse,
	notice: string,
): string {
	if (truncated.truncated) {
		return (
			truncated.content +
			`\n\n[Truncated to ${truncated.outputLines}/${truncated.totalLines} lines (${formatSize(truncated.outputBytes)}/${formatSize(truncated.totalBytes)}).${notice}]`
		);
	}
	if (structuredResult.truncated) {
		return fullText + `\n\n[Structured output truncated to fit context budget.${notice}]`;
	}
	return formatWebSearchText(query, sanitized, "inline", { alreadySanitized: true });
}
async function buildSearchSuccessResult(
	dispatch: EnvWebSearchDispatch,
	options: EnvWebSearchOptions,
	rawResponse: WebSearchResponse,
): Promise<DurableToolResult> {
	const { query, count } = dispatch;
	const sanitized = sanitizeResponse({
		...rawResponse,
		results: dedupeResults(rawResponse.results).slice(0, count),
	});
	const fullText = formatWebSearchText(query, sanitized, "full", { alreadySanitized: true });
	const truncated = truncateHead(fullText, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	const initial = buildStructured(sanitized, undefined);
	const { structuredResult, warning } = await spillSearchOutput(
		options,
		sanitized,
		fullText,
		initial,
		truncated.truncated || initial.truncated,
	);
	const path = structuredResult.spillPath;
	const notice = hasText(path) ? ` Full search output saved to: ${path}` : warning;
	const renderedText = renderSearchText(
		truncated,
		structuredResult,
		fullText,
		query,
		sanitized,
		notice,
	);
	return {
		isError: false,
		output: [{ type: "text", text: renderedText }],
		structuredOutput: structuredResult.structured,
		details: {
			provider: sanitized.provider,
			...(sanitized.searchType !== undefined ? { searchType: sanitized.searchType } : {}),
			resultCount: sanitized.results.length,
			...(sanitized.costUsd !== undefined ? { costUsd: sanitized.costUsd } : {}),
			...(truncated.truncated || structuredResult.truncated ? { truncated: true } : {}),
			...(hasText(structuredResult.spillPath) ? { outputPath: structuredResult.spillPath } : {}),
		},
	};
}
export async function dispatchEnvWebSearch(
	dispatch: EnvWebSearchDispatch,
	options: EnvWebSearchOptions,
): Promise<DurableToolResult> {
	const signal = options.context?.abortSignal;
	if (isAborted(signal)) {
		return searchErrorResult("Search aborted.", dispatch.provider);
	}
	try {
		const raw = await dispatchProviderSearch({
			provider: dispatch.provider,
			apiKey: dispatch.apiKey,
			fetcher: options.fetcher,
			query: dispatch.query,
			count: dispatch.count,
			params: dispatch.params,
			defaultSearchType: dispatch.config.defaultSearchType,
			...(dispatch.normalizedSearchLang !== undefined
				? { normalizedSearchLang: dispatch.normalizedSearchLang }
				: {}),
			...(signal ? { signal } : {}),
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		});
		return await buildSearchSuccessResult(dispatch, options, raw);
	} catch (error) {
		if (isAborted(signal)) {
			return searchErrorResult("Search aborted.", dispatch.provider);
		}
		return searchErrorResult(
			error instanceof Error ? error.message : "Search failed.",
			dispatch.provider,
		);
	}
}
export async function executeEnvWebSearch(
	args: unknown,
	options: EnvWebSearchOptions,
): Promise<DurableToolResult> {
	const prepared = await prepareEnvWebSearch(args, options);
	if (!prepared.ok) {
		return prepared.result;
	}
	return dispatchEnvWebSearch(prepared.dispatch, options);
}
