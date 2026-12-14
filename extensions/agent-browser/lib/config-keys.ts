export type BrowserMode = "shared" | "auto-connect" | "profile" | "ephemeral";
export type ProfilePolicy = "always" | "opt-in";
export type ExaSearchType = "deep" | "deep-lite" | "auto" | "lite";
export type WebSearchProvider = "exa" | "brave";

/** Per `agent-browser --help`: `0` disables idle auto-shutdown so the shared auth browser stays alive until closed. */
export const DEFAULT_IDLE_TIMEOUT_MS = 0;

export const VALID_BROWSER_MODES: readonly BrowserMode[] = [
	"shared",
	"auto-connect",
	"profile",
	"ephemeral",
];
export const VALID_PROFILE_POLICIES: readonly ProfilePolicy[] = ["always", "opt-in"];
export const VALID_SEARCH_PROVIDERS: readonly WebSearchProvider[] = ["exa", "brave"];
export const VALID_SEARCH_TYPES: readonly ExaSearchType[] = ["deep", "deep-lite", "auto", "lite"];
export const EXA_MAX_RESULTS = 100;
export const EXA_MAX_DOMAINS = 1_200;

export type ConfigValueKind = "enum" | "boolean" | "nonNegativeInt" | "string" | "path" | "secret";

export type ConfigEnvRelation = "override" | "fallback" | "root-dir";

export interface ConfigKeySpec {
	readonly key: string;
	readonly kind: ConfigValueKind;
	readonly defaultDisplay: string;
	readonly allowedValues?: readonly string[];
	readonly envVar?: string;
	readonly envRelation?: ConfigEnvRelation;
	readonly description: string;
}

export const CONFIG_PRECEDENCE_LAYERS: readonly string[] = [
	"1. Built-in defaults (including environment fallbacks AGENT_BROWSER_EXECUTABLE_PATH, EXA_API_KEY, and BRAVE_API_KEY when the corresponding JSON key is unset)",
	"2. Global config: ~/.pi/config/pi-agent-browser-native/config.json (path override: PI_AGENT_BROWSER_GLOBAL_CONFIG)",
	"3. Project config: <cwd>/.pi/config/pi-agent-browser-native/config.json (in Pi sessions, loaded only when Pi trusts the project; standalone pi-agent-browser CLI loads cwd config directly)",
	"4. Explicit file layer: PI_AGENT_BROWSER_CONFIG=/path/to/config.json",
	"5. Environment overrides: PI_AGENT_BROWSER_MODE overrides browser.mode; PI_AGENT_BROWSER_PROFILE_ROOT overrides the ~/.pi/agent-browser base directory for default and named shared profiles (when no named profile is selected, explicit browser.sharedProfileDir still overrides <root>/profile)",
];

export const CONFIG_SECRET_SYNTAX: readonly string[] = [
	'Literal string (redacted in "pi-agent-browser status")',
	"$ENV_VAR or ${ENV_VAR} environment variable reference",
	"!command args... shell secret lookup (10s timeout, trimmed stdout)",
];

export const CONFIG_KEY_SPECS: readonly ConfigKeySpec[] = [
	{
		key: "browser.mode",
		kind: "enum",
		defaultDisplay: '"shared"',
		allowedValues: VALID_BROWSER_MODES,
		envVar: "PI_AGENT_BROWSER_MODE",
		envRelation: "override",
		description:
			"Routing mode; shared runs one persistent host browser with isolated per-session pinned tabs.",
	},
	{
		key: "browser.sharedProfile",
		kind: "string",
		defaultDisplay: "(unset)",
		envVar: "PI_AGENT_BROWSER_PROFILE_ROOT",
		envRelation: "root-dir",
		description: "Named shared profile under ~/.pi/agent-browser/profiles/<name>.",
	},
	{
		key: "browser.sharedProfileDir",
		kind: "path",
		defaultDisplay: "~/.pi/agent-browser/profile",
		envVar: "PI_AGENT_BROWSER_PROFILE_ROOT",
		envRelation: "root-dir",
		description:
			"Explicit isolated directory for the default shared browser (overrides PI_AGENT_BROWSER_PROFILE_ROOT/profile; live desktop Brave/Chrome paths are refused).",
	},
	{
		key: "browser.executablePath",
		kind: "path",
		defaultDisplay: "(AGENT_BROWSER_EXECUTABLE_PATH, else auto-detected Brave/Chrome/Chromium)",
		envVar: "AGENT_BROWSER_EXECUTABLE_PATH",
		envRelation: "fallback",
		description:
			"Explicit browser binary for shared, profile, and ephemeral modes (takes precedence over AGENT_BROWSER_EXECUTABLE_PATH; Linux snap shims skipped on auto-detect).",
	},
	{
		key: "browser.idleTimeoutMs",
		kind: "nonNegativeInt",
		defaultDisplay: "0",
		description:
			"0 keeps clean real-keychain /browser-auth and headless host alive indefinitely; > 0 delegates both to agent-browser.",
	},
	{
		key: "browser.defaultProfile.name",
		kind: "string",
		defaultDisplay: "(unset)",
		description:
			'Upstream --profile <name> --restore <root> injected when browser.mode is "profile".',
	},
	{
		key: "browser.defaultProfile.policy",
		kind: "enum",
		defaultDisplay: '"always"',
		allowedValues: VALID_PROFILE_POLICIES,
		description:
			'Auto-inject defaultProfile.name in profile mode ("always") or require explicit flags ("opt-in").',
	},
	{
		key: "webSearch.enabled",
		kind: "boolean",
		defaultDisplay: "true",
		description: "Set false to disable agent_browser_web_search even when API keys resolve.",
	},
	{
		key: "webSearch.preferredProvider",
		kind: "enum",
		defaultDisplay: '"exa"',
		allowedValues: VALID_SEARCH_PROVIDERS,
		description: 'Default provider when provider is "auto" and both keys resolve.',
	},
	{
		key: "webSearch.defaultSearchType",
		kind: "enum",
		defaultDisplay: '"deep"',
		allowedValues: VALID_SEARCH_TYPES,
		description: "Default Exa search mode when a call omits searchType.",
	},
	{
		key: "webSearch.exaApiKey",
		kind: "secret",
		defaultDisplay: "(unset; falls back to EXA_API_KEY)",
		envVar: "EXA_API_KEY",
		envRelation: "fallback",
		description:
			"Exa API key (literal string, $ENV_VAR / ${ENV_VAR}, or !command; falls back to EXA_API_KEY only when unset).",
	},
	{
		key: "webSearch.braveApiKey",
		kind: "secret",
		defaultDisplay: "(unset; falls back to BRAVE_API_KEY)",
		envVar: "BRAVE_API_KEY",
		envRelation: "fallback",
		description:
			"Brave Search API key (literal string, $ENV_VAR / ${ENV_VAR}, or !command; falls back to BRAVE_API_KEY only when unset).",
	},
];

const CONFIG_KEY_MAP = new Map<string, ConfigKeySpec>(
	CONFIG_KEY_SPECS.map((spec) => [spec.key, spec]),
);

export function getConfigKeySpec(dottedKey: string): ConfigKeySpec {
	const spec = CONFIG_KEY_MAP.get(dottedKey);
	if (spec === undefined) {
		throw new Error(
			`Unknown config key "${dottedKey}". Run "pi-agent-browser keys" to list supported keys.`,
		);
	}
	return spec;
}

function validateEnumValue(spec: ConfigKeySpec, value: unknown): void {
	const allowed = spec.allowedValues ?? [];
	if (typeof value !== "string" || !allowed.includes(value)) {
		throw new Error(`Invalid ${spec.key}: expected one of ${allowed.join(", ")}.`);
	}
}

function validateScalarValue(spec: ConfigKeySpec, value: unknown): void {
	if (spec.kind === "boolean") {
		if (typeof value !== "boolean") {
			throw new Error(`Invalid ${spec.key}: expected boolean true or false.`);
		}
		return;
	}
	if (spec.kind === "nonNegativeInt") {
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
			throw new Error(`Invalid ${spec.key}: expected a non-negative integer.`);
		}
		return;
	}
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Invalid ${spec.key}: expected a non-empty string.`);
	}
}

function validateDefinedValue(spec: ConfigKeySpec, value: unknown): void {
	if (spec.kind === "enum") {
		validateEnumValue(spec, value);
		return;
	}
	validateScalarValue(spec, value);
}

/** Validate dotted config key existence and typed value constraints before mutating config JSON. */
export function validateConfigValue(dottedKey: string, value: unknown): void {
	const spec = getConfigKeySpec(dottedKey);
	if (value === undefined) {
		return;
	}
	validateDefinedValue(spec, value);
}

/** Parse a raw CLI string argument according to its canonical `CONFIG_KEY_SPECS` entry. */
export function parseConfigCliValue(dottedKey: string, raw: string): unknown {
	const spec = getConfigKeySpec(dottedKey);
	if (spec.kind === "boolean") {
		if (raw === "true") {
			return true;
		}
		if (raw === "false") {
			return false;
		}
		throw new Error(`Invalid ${dottedKey}: expected "true" or "false".`);
	}
	if (spec.kind === "nonNegativeInt") {
		const parsed = Number(raw);
		if (raw.trim().length === 0 || !Number.isFinite(parsed) || parsed < 0) {
			throw new Error(`Invalid ${dottedKey}: expected a non-negative number of milliseconds.`);
		}
		return Math.floor(parsed);
	}
	validateDefinedValue(spec, raw);
	return raw;
}

function formatEnvNote(spec: ConfigKeySpec): string {
	if (spec.envVar === undefined) {
		return "";
	}
	if (spec.envRelation === "override") {
		return `, env override: ${spec.envVar}`;
	}
	if (spec.envRelation === "root-dir") {
		return `, base dir env: ${spec.envVar}`;
	}
	return `, env fallback when unset: ${spec.envVar}`;
}

function formatKeyLine(spec: ConfigKeySpec): string {
	const allowed =
		spec.allowedValues !== undefined
			? `values: ${spec.allowedValues.join(" | ")}`
			: `type: ${spec.kind}`;
	return `  ${spec.key}\n      default: ${spec.defaultDisplay} (${allowed}${formatEnvNote(spec)})\n      ${spec.description}`;
}

/** Format the complete user-facing config reference directly from `CONFIG_KEY_SPECS`. */
export function formatConfigKeysReference(): string {
	const keyLines = CONFIG_KEY_SPECS.map((spec) => formatKeyLine(spec)).join("\n\n");
	const precedenceLines = CONFIG_PRECEDENCE_LAYERS.map((line) => `  ${line}`).join("\n");
	const secretLines = CONFIG_SECRET_SYNTAX.map((line) => `  - ${line}`).join("\n");
	return `Configuration Reference (pi-agent-browser-native)

Precedence:
${precedenceLines}

Secret Syntax (webSearch.exaApiKey, webSearch.braveApiKey):
${secretLines}

Supported Keys ("pi-agent-browser set <key> <value> [--project]" / "unset <key> [--project]"):
${keyLines}`;
}
