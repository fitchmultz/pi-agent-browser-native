import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type AgentToolResult,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { normalizeBraveSearchLang, searchBrave } from "./brave.js";
import {
	loadConfig,
	resolveSecretValueAsync,
	type ExaSearchType,
	type WebSearchConfig,
	type WebSearchProvider,
} from "./config.js";
import {
	EXA_MAX_DOMAINS,
	EXA_MAX_RESULTS,
	searchExa,
	type WebSearchResponse,
	type WebSearchResultItem,
} from "./exa.js";
import {
	WEB_SEARCH_PROMPT_GUIDELINES,
	WEB_SEARCH_PROMPT_SNIPPET,
	WEB_SEARCH_TOOL_DESCRIPTION,
} from "./guidance.js";

const DEFAULT_COUNT = 5;
const TRACKING_PARAMS = new Set([
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"fbclid",
	"gclid",
	"ref",
]);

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

/** Normalize URLs for exact first-wins deduplication without stripping meaningful query params. */
export function normalizeResultUrl(raw: string): string {
	try {
		const parsed = new URL(raw);
		parsed.hash = "";
		parsed.hostname = parsed.hostname.toLowerCase();
		for (const key of Array.from(parsed.searchParams.keys())) {
			if (TRACKING_PARAMS.has(key.toLowerCase())) {
				parsed.searchParams.delete(key);
			}
		}
		parsed.searchParams.sort();
		if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
			parsed.pathname = parsed.pathname.slice(0, -1);
		}
		return parsed.toString();
	} catch {
		return raw.trim();
	}
}

export function dedupeResults(items: readonly WebSearchResultItem[]): WebSearchResultItem[] {
	const seen = new Set<string>();
	const out: WebSearchResultItem[] = [];
	for (const item of items) {
		const key = normalizeResultUrl(item.url);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		out.push(item);
	}
	return out;
}

const BIDI_OVERRIDE_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** Strip ANSI/OSC/DCS sequences, control characters, and bidi overrides from untrusted provider text. */
export function sanitizeDisplayText(raw: string, singleLine = false): string {
	const cleaned = stripTerminalSequences(raw).replace(BIDI_OVERRIDE_RE, "");
	if (singleLine) {
		return replaceControlCharacters(cleaned).replace(/\s+/gu, " ").trim();
	}
	return cleaned
		.split(/\r?\n/u)
		.map((line) => replaceControlCharacters(line))
		.join("\n")
		.trim();
}

function hasCredentialSource(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv,
): boolean {
	if (configured && configured.trim().length > 0) {
		const trimmed = configured.trim();
		// Never execute `!command` during extension registration; treat it as a configured lazy source.
		if (trimmed.startsWith("!")) {
			return trimmed.slice(1).trim().length > 0;
		}
		if (trimmed.startsWith("$")) {
			const varName = trimmed.slice(1).trim();
			const val = varName.length > 0 ? env[varName]?.trim() : undefined;
			return Boolean(val && val.length > 0);
		}
		return true;
	}
	const fallback = env[fallbackEnvName]?.trim();
	return Boolean(fallback && fallback.length > 0);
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
	if (params.includeDomains && params.includeDomains.length > 0) {
		supplied.push("includeDomains");
	}
	if (params.excludeDomains && params.excludeDomains.length > 0) {
		supplied.push("excludeDomains");
	}
	if (params.additionalQueries && params.additionalQueries.length > 0) {
		supplied.push("additionalQueries");
	}
	if (params.objective && params.objective.trim().length > 0) {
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
	if (params.searchLang && params.searchLang.trim().length > 0) {
		supplied.push("searchLang");
	}
	return supplied;
}

async function selectProviderLazy(
	requested: "auto" | "exa" | "brave",
	config: WebSearchConfig,
	env: NodeJS.ProcessEnv,
	requiresExa: boolean,
	requiresBrave: boolean,
	signal?: AbortSignal,
): Promise<{ readonly provider: WebSearchProvider; readonly apiKey: string }> {
	const resolveOne = (provider: WebSearchProvider): Promise<string | undefined> =>
		provider === "exa"
			? resolveSecretValueAsync(config.exaApiKey, "EXA_API_KEY", env, signal)
			: resolveSecretValueAsync(config.braveApiKey, "BRAVE_API_KEY", env, signal);

	if (requested === "exa") {
		const exaKey = await resolveOne("exa");
		if (!exaKey) {
			throw new Error(
				"Exa search requested, but EXA_API_KEY / webSearch.exaApiKey is not configured.",
			);
		}
		return { provider: "exa", apiKey: exaKey };
	}
	if (requested === "brave") {
		const braveKey = await resolveOne("brave");
		if (!braveKey) {
			throw new Error(
				"Brave search requested, but BRAVE_API_KEY / webSearch.braveApiKey is not configured.",
			);
		}
		return { provider: "brave", apiKey: braveKey };
	}

	// Determine provider resolution priority first so an unselected provider's `!command` never runs.
	const primary: WebSearchProvider = requiresExa
		? "exa"
		: requiresBrave
			? "brave"
			: config.preferredProvider === "brave"
				? "brave"
				: "exa";
	const fallback: WebSearchProvider = primary === "exa" ? "brave" : "exa";

	const primaryKey = await resolveOne(primary);
	if (primaryKey) {
		return { provider: primary, apiKey: primaryKey };
	}
	const fallbackKey = await resolveOne(fallback);
	if (fallbackKey) {
		return { provider: fallback, apiKey: fallbackKey };
	}

	throw new Error(
		"No web search API key configured. Set EXA_API_KEY (recommended) or BRAVE_API_KEY, or configure via `pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'`.",
	);
}

function sanitizeResponse(response: WebSearchResponse): WebSearchResponse {
	return {
		...response,
		...(response.synthesis ? { synthesis: sanitizeDisplayText(response.synthesis) } : {}),
		...(response.grounding
			? {
					grounding: response.grounding.map((g) => ({
						url: sanitizeDisplayText(g.url, true),
						...(g.title ? { title: sanitizeDisplayText(g.title, true) } : {}),
					})),
				}
			: {}),
		...(response.notices
			? {
					notices: response.notices
						.map((n) => sanitizeDisplayText(n, true))
						.filter((n) => n.length > 0),
				}
			: {}),
		results: response.results.map((item) => ({
			title: sanitizeDisplayText(item.title, true),
			url: sanitizeDisplayText(item.url, true),
			...(item.publishedDate
				? { publishedDate: sanitizeDisplayText(item.publishedDate, true) }
				: {}),
			...(item.author ? { author: sanitizeDisplayText(item.author, true) } : {}),
			snippet: sanitizeDisplayText(item.snippet),
		})),
	};
}

export function formatWebSearchText(query: string, response: WebSearchResponse): string {
	const safeQuery = sanitizeDisplayText(query, true);
	const safe = sanitizeResponse(response);
	const header =
		safe.provider === "exa"
			? `Exa web search (${safe.searchType ?? "deep"}) for: ${safeQuery}`
			: `Brave web search for: ${safeQuery}`;
	const lines: string[] = [header];

	if (safe.notices && safe.notices.length > 0) {
		lines.push("", `Notices: ${safe.notices.join(" | ")}`);
	}

	if (safe.synthesis) {
		lines.push("", "## Synthesis", safe.synthesis);
		if (safe.grounding && safe.grounding.length > 0) {
			lines.push(
				"",
				"Grounding sources:",
				...safe.grounding.map((g) => `- ${g.title ? `${g.title}: ` : ""}${g.url}`),
			);
		}
	}

	if (safe.results.length === 0) {
		lines.push("", "No matching results returned.");
		return lines.join("\n");
	}

	lines.push("", "## Results");
	safe.results.forEach((item, index) => {
		lines.push(`${index + 1}. ${item.title}`);
		lines.push(`   URL: ${item.url}`);
		if (item.publishedDate) {
			lines.push(`   Published: ${item.publishedDate}`);
		}
		if (item.snippet) {
			lines.push(`   ${item.snippet.replace(/\n+/gu, "\n   ")}`);
		}
	});

	return lines.join("\n");
}

function writeSearchSpillFile(fullText: string): string {
	const dir = mkdtempSync(join(tmpdir(), "piab-search-"));
	const filePath = join(dir, "output.txt");
	writeFileSync(filePath, fullText, { encoding: "utf8", mode: 0o600 });
	return filePath;
}

function buildStructured(
	response: WebSearchResponse,
	existingSpillPath: string | undefined,
	ensureSpillPath: () => string,
): { readonly structured: JsonValue; readonly spillPath?: string; readonly truncated: boolean } {
	const toPayload = (
		synthesis: string | undefined,
		results: readonly WebSearchResultItem[],
		outputPath: string | undefined,
	): JsonValue => ({
		ok: true,
		provider: response.provider,
		...(response.searchType ? { searchType: response.searchType } : {}),
		...(synthesis ? { synthesis } : {}),
		...(response.grounding
			? {
					grounding: response.grounding.map((g) => ({
						url: g.url,
						...(g.title ? { title: g.title } : {}),
					})),
				}
			: {}),
		...(response.notices ? { notices: [...response.notices] } : {}),
		...(response.costUsd !== undefined ? { costUsd: response.costUsd } : {}),
		...(outputPath ? { outputPath } : {}),
		results: results.map((r) => ({
			title: r.title,
			url: r.url,
			...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
			...(r.author ? { author: r.author } : {}),
			snippet: r.snippet,
		})),
	});

	const full = toPayload(response.synthesis, response.results, existingSpillPath);
	if (Buffer.byteLength(JSON.stringify(full), "utf8") <= DEFAULT_MAX_BYTES) {
		return {
			structured: full,
			...(existingSpillPath ? { spillPath: existingSpillPath } : {}),
			truncated: false,
		};
	}

	// Ensure full output is persisted before truncating structuredContent so callers always get outputPath.
	const spillPath = existingSpillPath ?? ensureSpillPath();
	let boundedSynthesis = response.synthesis;
	if (boundedSynthesis) {
		const synthOnly = toPayload(boundedSynthesis, [], spillPath);
		const synthBytes = Buffer.byteLength(JSON.stringify(synthOnly), "utf8");
		if (synthBytes > DEFAULT_MAX_BYTES) {
			const overhead = synthBytes - Buffer.byteLength(boundedSynthesis, "utf8");
			const budget = Math.max(0, DEFAULT_MAX_BYTES - overhead);
			boundedSynthesis = truncateHead(boundedSynthesis, {
				maxBytes: budget,
				maxLines: DEFAULT_MAX_LINES,
			}).content;
		}
	}
	const kept: WebSearchResultItem[] = [];
	for (const item of response.results) {
		const candidate = toPayload(boundedSynthesis, [...kept, item], spillPath);
		if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > DEFAULT_MAX_BYTES) {
			break;
		}
		kept.push(item);
	}
	return {
		structured: toPayload(boundedSynthesis, kept, spillPath),
		spillPath,
		truncated: true,
	};
}

export interface WebSearchToolOptions {
	readonly exaEndpoint?: string;
	readonly braveEndpoint?: string;
	readonly braveRateLimitMs?: number;
	readonly timeoutMs?: number;
	readonly env?: NodeJS.ProcessEnv;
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
			const env = options.env ?? process.env;
			const config = loadConfig({
				cwd: ctx.cwd,
				isProjectTrusted:
					typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
				env,
			});

			if (!config.webSearch.enabled) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: "Web search is disabled in package config (`webSearch.enabled: false`).",
						},
					],
					details: { resultCount: 0 },
				};
			}

			const query = params.query.trim();
			if (query.length === 0) {
				return {
					isError: true,
					content: [{ type: "text", text: "Search query must not be empty." }],
					details: { resultCount: 0 },
				};
			}

			const count = params.count ?? DEFAULT_COUNT;
			const exaOnlyParams = getSuppliedExaOnlyParams(params);
			const braveOnlyParams = getSuppliedBraveOnlyParams(params);
			const requestedProvider = params.provider ?? "auto";
			const trimmedSearchLang = params.searchLang?.trim();
			const normalizedSearchLang =
				trimmedSearchLang && trimmedSearchLang.length > 0
					? normalizeBraveSearchLang(trimmedSearchLang)
					: undefined;

			// Validate incompatible provider-specific params before executing any `!command` secret.
			if (exaOnlyParams.length > 0 && braveOnlyParams.length > 0) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Cannot combine Exa-only parameter(s) (${exaOnlyParams.join(", ")}) with Brave-only parameter(s) (${braveOnlyParams.join(", ")}) in one search call.`,
						},
					],
					details: { resultCount: 0 },
				};
			}
			if (trimmedSearchLang && trimmedSearchLang.length > 0 && !normalizedSearchLang) {
				const safeLang = sanitizeDisplayText(trimmedSearchLang, true);
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Unsupported Brave searchLang "${safeLang}". Use a Brave search_lang code such as "en", "en-gb", "de", "ja", or "zh-hans".`,
						},
					],
					details: { resultCount: 0 },
				};
			}
			if (requestedProvider === "brave" && exaOnlyParams.length > 0) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Brave search does not support Exa-only parameter(s): ${exaOnlyParams.join(", ")}. Resolved provider was brave; configure EXA_API_KEY / webSearch.exaApiKey or omit those parameters.`,
						},
					],
					details: { provider: "brave", resultCount: 0 },
				};
			}
			if (requestedProvider === "exa" && braveOnlyParams.length > 0) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Exa search does not support Brave-only parameter(s): ${braveOnlyParams.join(", ")}. Resolved provider was exa; pass provider: "brave" with BRAVE_API_KEY or omit those parameters.`,
						},
					],
					details: { provider: "exa", resultCount: 0 },
				};
			}

			let selected: { readonly provider: WebSearchProvider; readonly apiKey: string };
			try {
				selected = await selectProviderLazy(
					requestedProvider,
					config.webSearch,
					env,
					exaOnlyParams.length > 0,
					braveOnlyParams.length > 0,
					signal,
				);
			} catch (error) {
				return {
					isError: true,
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: { resultCount: 0 },
				};
			}

			if (selected.provider === "brave" && exaOnlyParams.length > 0) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Brave search does not support Exa-only parameter(s): ${exaOnlyParams.join(", ")}. Resolved provider was brave; configure EXA_API_KEY / webSearch.exaApiKey or omit those parameters.`,
						},
					],
					details: { provider: "brave", resultCount: 0 },
				};
			}
			if (selected.provider === "exa" && braveOnlyParams.length > 0) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Exa search does not support Brave-only parameter(s): ${braveOnlyParams.join(", ")}. Resolved provider was exa; configure BRAVE_API_KEY / webSearch.braveApiKey or omit those parameters.`,
						},
					],
					details: { provider: "exa", resultCount: 0 },
				};
			}

			try {
				let rawResponse: WebSearchResponse;
				if (selected.provider === "exa") {
					const searchType: ExaSearchType = params.searchType ?? config.webSearch.defaultSearchType;
					rawResponse = await searchExa({
						apiKey: selected.apiKey,
						query,
						searchType,
						count,
						...(params.synthesize !== undefined ? { synthesize: params.synthesize } : {}),
						...(params.objective ? { objective: params.objective } : {}),
						...(params.additionalQueries ? { additionalQueries: params.additionalQueries } : {}),
						...(params.includeDomains ? { includeDomains: params.includeDomains } : {}),
						...(params.excludeDomains ? { excludeDomains: params.excludeDomains } : {}),
						...(params.freshness ? { freshness: params.freshness } : {}),
						...(params.country ? { country: params.country } : {}),
						...(params.safesearch ? { safesearch: params.safesearch } : {}),
						...(signal ? { signal } : {}),
						...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
						...(options.exaEndpoint ? { endpoint: options.exaEndpoint } : {}),
					});
				} else {
					rawResponse = await searchBrave({
						apiKey: selected.apiKey,
						query,
						count,
						...(params.offset !== undefined ? { offset: params.offset } : {}),
						...(params.country ? { country: params.country } : {}),
						...(normalizedSearchLang ? { searchLang: normalizedSearchLang } : {}),
						...(params.freshness ? { freshness: params.freshness } : {}),
						...(params.safesearch ? { safesearch: params.safesearch } : {}),
						...(signal ? { signal } : {}),
						...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
						...(options.braveEndpoint ? { endpoint: options.braveEndpoint } : {}),
						...(options.braveRateLimitMs !== undefined
							? { rateLimitMs: options.braveRateLimitMs }
							: {}),
					});
				}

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
					if (!spillPath) {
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
				if (structuredResult.truncated && !truncated.truncated && structuredResult.spillPath) {
					renderedText += `\n\n[Structured output truncated to fit context budget. Full search output saved to: ${structuredResult.spillPath}]`;
				}

				return {
					isError: false,
					content: [{ type: "text", text: renderedText }],
					structuredContent: structuredResult.structured,
					details: {
						provider: sanitized.provider,
						...(sanitized.searchType ? { searchType: sanitized.searchType } : {}),
						resultCount: sanitized.results.length,
						...(sanitized.costUsd !== undefined ? { costUsd: sanitized.costUsd } : {}),
						...(structuredResult.spillPath ? { outputPath: structuredResult.spillPath } : {}),
					},
				};
			} catch (error) {
				return {
					isError: true,
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: {
						provider: selected.provider,
						resultCount: 0,
					},
				};
			}
		},
	};
}
