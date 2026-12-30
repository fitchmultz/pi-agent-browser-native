import {
	EXA_MAX_DOMAINS,
	EXA_MAX_RESULTS,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	type ExaSearchType,
	type WebSearchProvider,
} from "./config-keys.js";

interface ToolParameterSchema<Args> {
	readonly type: "object";
	readonly required: readonly (keyof Args)[];
	readonly properties: Readonly<Record<keyof Args, Argument & { readonly description?: string }>>;
	readonly additionalProperties: false;
}

export const BROWSER_TOOL_PARAMETERS_SCHEMA = {
	type: "object",
	required: ["args"],
	properties: {
		args: {
			type: "array",
			items: { type: "string" },
			minItems: 1,
			description:
				'Raw `agent-browser` CLI arguments without the binary name, e.g. `["open", "https://example.com"]` or `["snapshot", "-i"]`.',
		},
		stdin: {
			type: "string",
			description:
				"Optional stdin payload (for `eval --stdin`, `batch`, `auth save --password-stdin`, etc.).",
		},
		sessionMode: {
			anyOf: [
				{ type: "string", const: "auto" },
				{ type: "string", const: "fresh" },
			],
			description:
				'Session routing mode: `"auto"` (default, follows configured browser mode; shared by default) or `"fresh"` (isolated unauthenticated browser; fresh calls reuse it within the root session while running, headless defaults to a five-minute idle timeout unless overridden, and close starts over sooner).',
		},
		profile: {
			type: "string",
			description:
				'Optional named shared profile (e.g. `"work"`, `"Work Account"`, `"café"`). Names with spaces and Unicode are canonicalized to a safe directory name; empty names, `.`/`..`, path separators, and control characters are rejected.',
		},
		outputPath: {
			type: "string",
			description:
				"Write the full command output to this file path (relative to cwd or absolute) and return a concise summary.",
		},
		timeoutMs: {
			type: "number",
			minimum: 1000,
			maximum: 600000,
			description: "Command timeout in milliseconds (default: 60000).",
		},
	},
	additionalProperties: false,
} as const satisfies ToolParameterSchema<BrowserToolArgs>;

export const BROWSER_TOOL_OUTPUT_SCHEMA = {
	type: "object",
	required: ["ok", "exitCode"],
	properties: {
		ok: { type: "boolean" },
		command: { type: "string" },
		session: { type: "string" },
		exitCode: { type: "number" },
		data: {},
		text: { type: "string" },
		error: { type: "string" },
		outputPath: { type: "string" },
		screenshotPath: { type: "string" },
		images: {
			type: "array",
			description: "Screenshot blocks for image() in Roam code mode.",
			items: {
				type: "object",
				required: ["type", "data", "mimeType"],
				properties: {
					type: { type: "string", const: "image" },
					data: { type: "string" },
					mimeType: { type: "string" },
				},
			},
		},
	},
} as const;

export const WEB_SEARCH_TOOL_PARAMETERS_SCHEMA = {
	type: "object",
	required: ["query"],
	properties: {
		query: { type: "string", minLength: 1 },
		searchType: {
			type: "string",
			enum: [...VALID_SEARCH_TYPES],
			description:
				"Exa only: configured defaultSearchType, else deep (multi-step cited synthesis). deep-lite: fast synthesis; auto: ranked URLs; lite: cached.",
		},
		objective: { type: "string", description: "Exa highlight focus." },
		synthesize: { type: "boolean", description: "Exa deep/deep-lite synthesis (default true)." },
		additionalQueries: {
			type: "array",
			items: { type: "string" },
			minItems: 1,
			maxItems: 10,
			description: "Exa deep/deep-lite query variants.",
		},
		count: {
			type: "integer",
			minimum: 1,
			maximum: EXA_MAX_RESULTS,
			description: "Max results (default 5; Brave <=20).",
		},
		includeDomains: {
			type: "array",
			items: { type: "string" },
			minItems: 1,
			maxItems: EXA_MAX_DOMAINS,
			description: "Exa domain/path/wildcard allowlist.",
		},
		excludeDomains: {
			type: "array",
			items: { type: "string" },
			minItems: 1,
			maxItems: EXA_MAX_DOMAINS,
			description: "Exa domain/path/wildcard blocklist.",
		},
		freshness: {
			type: "string",
			enum: ["pd", "pw", "pm", "py"],
			description: "Recency: day/week/month/year.",
		},
		country: { type: "string", pattern: "^[A-Za-z]{2}$", description: "ISO-2 country." },
		safesearch: {
			type: "string",
			enum: ["off", "moderate", "strict"],
			description: "Safe search.",
		},
		provider: {
			type: "string",
			enum: ["auto", ...VALID_SEARCH_PROVIDERS],
			description: "Default: auto. For Brave omit searchType, even auto.",
		},
		offset: { type: "integer", minimum: 0, maximum: 9, description: "Brave page offset." },
		searchLang: { type: "string", description: "Brave search_lang (en, ja, zh-hans)." },
	},
	additionalProperties: false,
} as const satisfies ToolParameterSchema<WebSearchParams>;

export const WEB_SEARCH_TOOL_OUTPUT_SCHEMA = {
	type: "object",
	required: ["ok", "provider", "results"],
	properties: {
		ok: { type: "boolean" },
		provider: {
			anyOf: [
				{ type: "string", const: "exa" },
				{ type: "string", const: "brave" },
			],
		},
		searchType: { type: "string" },
		synthesis: { type: "string" },
		grounding: {
			type: "array",
			items: {
				type: "object",
				required: ["url"],
				properties: { url: { type: "string" }, title: { type: "string" } },
			},
		},
		notices: { type: "array", items: { type: "string" } },
		costUsd: { type: "number" },
		outputPath: { type: "string" },
		results: {
			type: "array",
			items: {
				type: "object",
				required: ["title", "url", "snippet"],
				properties: {
					title: { type: "string" },
					url: { type: "string" },
					publishedDate: { type: "string" },
					author: { type: "string" },
					snippet: { type: "string" },
				},
			},
		},
	},
} as const;

export interface BrowserToolArgs {
	readonly args: readonly string[];
	readonly stdin?: string;
	readonly profile?: string;
	readonly outputPath?: string;
	readonly sessionMode?: "auto" | "fresh";
	readonly timeoutMs?: number;
}
export interface WebSearchParams {
	readonly query: string;
	readonly searchType?: ExaSearchType;
	readonly objective?: string;
	readonly synthesize?: boolean;
	readonly additionalQueries?: readonly string[];
	readonly count?: number;
	readonly includeDomains?: readonly string[];
	readonly excludeDomains?: readonly string[];
	readonly freshness?: "pd" | "pw" | "pm" | "py";
	readonly country?: string;
	readonly safesearch?: "off" | "moderate" | "strict";
	readonly provider?: "auto" | WebSearchProvider;
	readonly offset?: number;
	readonly searchLang?: string;
}
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Argument {
	readonly anyOf?: readonly { readonly type: "string"; readonly const: string }[];
	readonly type?: string;
	readonly items?: { readonly type: "string" };
	readonly enum?: readonly string[];
	readonly minLength?: number;
	readonly minimum?: number;
	readonly maximum?: number;
	readonly minItems?: number;
	readonly maxItems?: number;
	readonly pattern?: string;
}

const PATTERN_CACHE = new Map<string, RegExp>();

function isStringParam(value: unknown, spec: Argument): boolean {
	if (typeof value !== "string" || value.length < (spec.minLength ?? 0)) {
		return false;
	}
	if (spec.enum && !spec.enum.includes(value)) {
		return false;
	}
	if (spec.pattern === undefined) {
		return true;
	}
	let pattern = PATTERN_CACHE.get(spec.pattern);
	if (pattern === undefined) {
		pattern = new RegExp(spec.pattern, "u");
		PATTERN_CACHE.set(spec.pattern, pattern);
	}
	return pattern.test(value);
}
function validArray(value: unknown, spec: Argument): boolean {
	if (
		spec.items?.type !== "string" ||
		!Array.isArray(value) ||
		value.length < (spec.minItems ?? 0) ||
		value.length > (spec.maxItems ?? Infinity) ||
		Object.hasOwn(value, "every")
	) {
		return false;
	}
	for (let i = 0; i < value.length; i++) {
		if (!Object.hasOwn(value, i) || typeof value[i] !== "string") {
			return false;
		}
	}
	return true;
}
function valid(value: unknown, spec: Argument): boolean {
	if (spec.anyOf) {
		return spec.anyOf.some((entry) => entry.const === value);
	}
	switch (spec.type ?? "") {
		case "string":
			return isStringParam(value, spec);
		case "boolean":
			return typeof value === "boolean";
		case "array":
			return validArray(value, spec);
		case "number":
		case "integer":
			return (
				typeof value === "number" &&
				Number.isFinite(value) &&
				(spec.type === "number" || Number.isInteger(value)) &&
				value >= (spec.minimum ?? -Infinity) &&
				value <= (spec.maximum ?? Infinity)
			);
		default:
			return false;
	}
}
function validateArgs(
	raw: unknown,
	schema: {
		readonly required: readonly string[];
		readonly properties: Readonly<Record<string, Argument>>;
	},
): boolean {
	if (!isRecord(raw)) {
		return false;
	}
	for (const key of schema.required) {
		if (!Object.hasOwn(raw, key)) {
			throw new Error(`Missing required parameter: ${key}.`);
		}
	}
	for (const [key, value] of Object.entries(raw)) {
		const spec = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
		if (spec === undefined || !valid(value, spec)) {
			throw new Error(`Invalid parameter: ${key}. Check the tool schema.`);
		}
	}
	return true;
}
function isBrowserArgs(raw: unknown): raw is BrowserToolArgs {
	return validateArgs(raw, BROWSER_TOOL_PARAMETERS_SCHEMA);
}
function isSearchArgs(raw: unknown): raw is WebSearchParams {
	return validateArgs(raw, WEB_SEARCH_TOOL_PARAMETERS_SCHEMA);
}
export function parseBrowserToolArgs(raw: unknown): BrowserToolArgs {
	if (!isBrowserArgs(raw)) {
		throw new Error("Expected a browser arguments object.");
	}
	return raw;
}
export function parseWebSearchToolArgs(raw: unknown): WebSearchParams {
	if (!isSearchArgs(raw)) {
		throw new Error("Expected a web search arguments object.");
	}
	return raw;
}
