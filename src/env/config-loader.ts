import {
	DEFAULT_IDLE_TIMEOUT_MS,
	VALID_BROWSER_MODES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	type BrowserMode,
	type ExaSearchType,
	type ProfilePolicy,
	type WebSearchProvider,
} from "../portable/config-keys.js";

export interface BrowserProfileConfig {
	readonly name?: string;
	readonly path?: string;
	readonly policy: ProfilePolicy;
}

export interface BrowserConfig {
	readonly mode: BrowserMode;
	readonly sharedProfile?: string;
	readonly sharedProfileDir?: string;
	readonly executablePath?: string;
	readonly idleTimeoutMs: number;
	readonly defaultProfile?: BrowserProfileConfig;
}

export interface WebSearchConfig {
	readonly enabled: boolean;
	readonly preferredProvider: WebSearchProvider;
	readonly defaultSearchType: ExaSearchType;
	readonly exaApiKey?: string;
	readonly braveApiKey?: string;
}

export interface ResolvedConfig {
	readonly browser: BrowserConfig;
	readonly webSearch: WebSearchConfig;
	readonly sources: readonly string[];
}

import type { DurableExecutionEnv, DurableContext, EnvVars } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import {
	hasConfiguredSecretSource,
	resolveSecretDescriptor,
	nonEmptyString as trimmed,
} from "../portable/config-sources.js";
import { join, unwrap } from "./files.js";
export type { WebSearchProvider } from "../portable/config-keys.js";
export type Trust = boolean | ((cwd: string) => boolean);
export type SecretCommand = (
	command: string,
	context: DurableContext,
) => Promise<string | undefined>;
export interface ConfigOptions {
	readonly cwd?: string;
	readonly env: DurableExecutionEnv;
	readonly envVars?: EnvVars;
	readonly context?: DurableContext;
	readonly homeDir?: string;
	readonly trust?: Trust;
	readonly webSearch?: false | Partial<WebSearchConfig>;
}
export function projectTrusted(cwd: string, trust?: Trust): boolean {
	return typeof trust === "function" ? trust(cwd) : trust === true;
}
const VALID_PROVIDERS = new Set<WebSearchProvider>(VALID_SEARCH_PROVIDERS);
const VALID_SEARCH_TYPE_SET = new Set<ExaSearchType>(VALID_SEARCH_TYPES);

function parseMode(value: unknown): BrowserMode | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of VALID_BROWSER_MODES) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function parseProvider(value: unknown): WebSearchProvider | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of VALID_PROVIDERS) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function parseSearchType(value: unknown): ExaSearchType | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of VALID_SEARCH_TYPE_SET) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseDefaultProfile(raw: Record<string, unknown>): BrowserProfileConfig {
	const name = nonEmptyString(raw.name);
	const path = nonEmptyString(raw.path);
	return {
		...(name !== undefined ? { name } : {}),
		...(path !== undefined ? { path } : {}),
		// Only an omitted policy gets the default. Legacy "explicit-only" and typos stay opt-in.
		policy: raw.policy === undefined || raw.policy === "always" ? "always" : "opt-in",
	};
}

function parseIdleTimeoutMs(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}

function mergeBrowserLayer(current: BrowserConfig, raw: Record<string, unknown>): BrowserConfig {
	const mode = parseMode(raw.mode) ?? current.mode;
	const sharedProfile = nonEmptyString(raw.sharedProfile) ?? current.sharedProfile;
	const sharedProfileDir = nonEmptyString(raw.sharedProfileDir) ?? current.sharedProfileDir;
	const executablePath = nonEmptyString(raw.executablePath) ?? current.executablePath;
	const idleTimeoutMs = parseIdleTimeoutMs(raw.idleTimeoutMs, current.idleTimeoutMs);
	const defaultProfile = isRecord(raw.defaultProfile)
		? parseDefaultProfile(raw.defaultProfile)
		: current.defaultProfile;
	return {
		mode,
		idleTimeoutMs,
		...(sharedProfile !== undefined ? { sharedProfile } : {}),
		...(sharedProfileDir !== undefined ? { sharedProfileDir } : {}),
		...(executablePath !== undefined ? { executablePath } : {}),
		...(defaultProfile !== undefined ? { defaultProfile } : {}),
	};
}

function mergeWebSearchLayer(
	current: WebSearchConfig,
	raw: Record<string, unknown>,
): WebSearchConfig {
	const enabled = typeof raw.enabled === "boolean" ? raw.enabled : current.enabled;
	const preferredProvider = parseProvider(raw.preferredProvider) ?? current.preferredProvider;
	const defaultSearchType = parseSearchType(raw.defaultSearchType) ?? current.defaultSearchType;
	const exaApiKey = nonEmptyString(raw.exaApiKey) ?? current.exaApiKey;
	const braveApiKey = nonEmptyString(raw.braveApiKey) ?? current.braveApiKey;
	return {
		enabled,
		preferredProvider,
		defaultSearchType,
		...(exaApiKey !== undefined ? { exaApiKey } : {}),
		...(braveApiKey !== undefined ? { braveApiKey } : {}),
	};
}

async function configPaths(options: ConfigOptions): Promise<string[]> {
	const { env, context = {}, envVars = {}, cwd = env.cwd } = options;
	const suffix = [".pi", "config", "pi-agent-browser-native", "config.json"];
	const paths: string[] = [];
	const home = options.homeDir ?? trimmed(envVars.HOME);
	const globalPath = trimmed(envVars.PI_AGENT_BROWSER_GLOBAL_CONFIG);
	if (globalPath !== undefined) {
		paths.push(globalPath);
	} else if (home !== undefined) {
		paths.push(await join(env, context, home, ...suffix));
	}
	if (projectTrusted(cwd, options.trust)) {
		paths.push(await join(env, context, cwd, ...suffix));
	}
	const explicit = trimmed(envVars.PI_AGENT_BROWSER_CONFIG);
	if (explicit !== undefined) {
		const path =
			home !== undefined && explicit.startsWith("~/")
				? await join(env, context, home, explicit.slice(2))
				: explicit;
		paths.push(unwrap(await env.absolutePath(path, context)));
	}
	return paths;
}
async function readLayer(
	path: string,
	{ env, context = {} }: ConfigOptions,
): Promise<Record<string, unknown> | undefined> {
	const result = await env.readTextFile(path, context);
	if (!result.ok) {
		return undefined;
	}
	try {
		const layer: unknown = JSON.parse(result.value);
		return isRecord(layer) ? layer : undefined;
	} catch {
		return undefined;
	}
}
export function effectiveWebSearch(
	config?: ConfigOptions["webSearch"],
	base: WebSearchConfig = { enabled: true, preferredProvider: "exa", defaultSearchType: "deep" },
): WebSearchConfig {
	return config === false
		? { ...base, enabled: false }
		: { ...base, ...config, enabled: base.enabled && config?.enabled !== false };
}
export async function loadEnvConfig(options: ConfigOptions): Promise<ResolvedConfig> {
	let browser: BrowserConfig = { mode: "shared", idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS };
	let webSearch = effectiveWebSearch();
	const sources: string[] = [];
	for (const path of await configPaths(options)) {
		const layer = await readLayer(path, options);
		if (layer === undefined) {
			continue;
		}
		sources.push(path);
		if (isRecord(layer.browser)) {
			browser = mergeBrowserLayer(browser, layer.browser);
		}
		if (isRecord(layer.webSearch)) {
			webSearch = mergeWebSearchLayer(webSearch, layer.webSearch);
		}
	}
	const mode = parseMode(options.envVars?.PI_AGENT_BROWSER_MODE) ?? browser.mode;
	return {
		browser: { ...browser, mode },
		webSearch: effectiveWebSearch(options.webSearch, webSearch),
		sources,
	};
}

export function hasConfiguredEnvSearchProvider(
	config: ConfigOptions["webSearch"],
	envVars: EnvVars = {},
): boolean {
	const resolved = effectiveWebSearch(config);
	return (
		resolved.enabled &&
		(hasConfiguredSecretSource(resolved.exaApiKey, "EXA_API_KEY", envVars) ||
			hasConfiguredSecretSource(resolved.braveApiKey, "BRAVE_API_KEY", envVars))
	);
}
export async function resolveSelectedSecret(
	config: WebSearchConfig,
	provider: WebSearchProvider,
	envVars: EnvVars,
	context: DurableContext,
	runSecretCommand?: SecretCommand,
): Promise<string> {
	const name = provider === "exa" ? "EXA_API_KEY" : "BRAVE_API_KEY";
	const key = provider === "exa" ? config.exaApiKey : config.braveApiKey;
	const descriptor = resolveSecretDescriptor(key, name, envVars);
	let value: string | undefined;
	if (descriptor.kind === "command") {
		if (!runSecretCommand) {
			throw new Error(`Configure runSecretCommand or supply ${name} directly.`);
		}
		try {
			value = trimmed(await runSecretCommand(descriptor.command, context));
		} catch {
			throw new Error(`Could not resolve ${name} with the configured secret command.`);
		}
	} else {
		value = descriptor.value;
	}
	if (value === undefined) {
		throw new Error(`${name} / webSearch.${provider}ApiKey is not configured.`);
	}
	return value;
}
