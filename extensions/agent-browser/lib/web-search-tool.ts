import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static, TUnsafe } from "typebox";
import { Type } from "./pi-host.js";
import {
	EXA_MAX_DOMAINS,
	EXA_MAX_RESULTS,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	type ExaSearchType,
	type WebSearchProvider,
} from "../../../src/portable/config-keys.js";
import { hasConfiguredSecretSource } from "../../../src/portable/config-sources.js";
import type { WebSearchConfig } from "./config-layers.js";
import {
	WEB_SEARCH_PROMPT_GUIDELINES,
	WEB_SEARCH_PROMPT_SNIPPET,
	WEB_SEARCH_TOOL_DESCRIPTION,
} from "../../../src/portable/guidance.js";

function stringEnum<const T extends readonly string[]>(
	values: T,
	description: string,
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: [...values],
		description,
	});
}

export const WebSearchParamsSchema = Type.Object(
	{
		query: Type.String({ minLength: 1 }),
		searchType: Type.Optional(
			stringEnum(
				VALID_SEARCH_TYPES,
				"Exa only: configured defaultSearchType, else deep (multi-step cited synthesis). deep-lite: fast synthesis; auto: ranked URLs; lite: cached.",
			),
		),
		objective: Type.Optional(
			Type.String({
				description: "Exa highlight focus.",
			}),
		),
		synthesize: Type.Optional(
			Type.Boolean({
				description: "Exa deep/deep-lite synthesis (default true).",
			}),
		),
		additionalQueries: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				maxItems: 10,
				description: "Exa deep/deep-lite query variants.",
			}),
		),
		count: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: EXA_MAX_RESULTS,
				description: "Max results (default 5; Brave <=20).",
			}),
		),
		includeDomains: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				maxItems: EXA_MAX_DOMAINS,
				description: "Exa domain/path/wildcard allowlist.",
			}),
		),
		excludeDomains: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				maxItems: EXA_MAX_DOMAINS,
				description: "Exa domain/path/wildcard blocklist.",
			}),
		),
		freshness: Type.Optional(stringEnum(["pd", "pw", "pm", "py"], "Recency: day/week/month/year.")),
		country: Type.Optional(
			Type.String({
				pattern: "^[A-Za-z]{2}$",
				description: "ISO-2 country.",
			}),
		),
		safesearch: Type.Optional(stringEnum(["off", "moderate", "strict"], "Safe search.")),
		provider: Type.Optional(
			stringEnum(
				["auto", ...VALID_SEARCH_PROVIDERS],
				"Default: auto. For Brave omit searchType, even auto.",
			),
		),
		offset: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: 9,
				description: "Brave page offset.",
			}),
		),
		searchLang: Type.Optional(
			Type.String({
				description: "Brave search_lang (en, ja, zh-hans).",
			}),
		),
	},
	{ additionalProperties: false },
);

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

export function hasConfiguredSearchProvider(
	config: WebSearchConfig,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!config.enabled) {
		return false;
	}
	return (
		hasConfiguredSecretSource(config.exaApiKey, "EXA_API_KEY", env) ||
		hasConfiguredSecretSource(config.braveApiKey, "BRAVE_API_KEY", env)
	);
}

export interface WebSearchToolOptions {
	readonly exaEndpoint?: string;
	readonly braveEndpoint?: string;
	readonly braveRateLimitMs?: number;
	readonly timeoutMs?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly fetch?: typeof fetch;
}

export function createWebSearchTool(
	options: WebSearchToolOptions = {},
): ToolDefinition<typeof WebSearchParamsSchema, WebSearchDetails> {
	const load = () => import("./web-search-execute.js");
	let execution: Awaited<ReturnType<typeof load>> | undefined;
	return {
		name: "agent_browser_web_search",
		label: "Web Search",
		description: WEB_SEARCH_TOOL_DESCRIPTION,
		promptSnippet: WEB_SEARCH_PROMPT_SNIPPET,
		promptGuidelines: [...WEB_SEARCH_PROMPT_GUIDELINES],
		parameters: WebSearchParamsSchema,
		outputSchema: WebSearchOutputSchema,
		executionMode: "parallel",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			execution ??= await load();
			return execution.executeSearch(params, options, ctx, signal);
		},
	};
}
