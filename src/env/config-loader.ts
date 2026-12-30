import {
	DEFAULT_BROWSER_CONFIG,
	DEFAULT_WEB_SEARCH_CONFIG,
	mergeBrowserLayer,
	mergeWebSearchLayer,
	parseMode,
	type BrowserConfig,
	type ResolvedConfig,
	type WebSearchConfig,
} from "../portable/config-shared.js";
import type {
	DurableContext,
	DurableExecutionEnv,
	EnvVars,
	SecretCommand,
} from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import {
	hasConfiguredSecretSource,
	resolveSecretDescriptor,
	nonEmptyString as trimmed,
	validateSecretSourceSyntax,
} from "../portable/config-sources.js";
import { join, resolveTargetPath, targetHome } from "./files.js";

export type {
	BrowserConfig,
	DefaultProfileConfig,
	DefaultProfileConfig as BrowserProfileConfig,
	ResolvedConfig,
	WebSearchConfig,
} from "../portable/config-shared.js";
export type { SecretCommand } from "../portable/env-types.js";
export type { WebSearchProvider } from "../portable/config-keys.js";
export type Trust = boolean | ((cwd: string) => boolean);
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
async function configPaths(options: ConfigOptions): Promise<string[]> {
	const { env, context = {}, envVars = {}, cwd = env.cwd } = options;
	const suffix = [".pi", "config", "pi-agent-browser-native", "config.json"];
	const paths: string[] = [];
	const home = await targetHome(env, context, options.homeDir, envVars);
	const globalPath = trimmed(envVars["PI_AGENT_BROWSER_GLOBAL_CONFIG"]);
	if (globalPath !== undefined) {
		paths.push(await resolveTargetPath(env, context, cwd, globalPath, home));
	} else if (home !== undefined) {
		paths.push(await join(env, context, home, ...suffix));
	}
	if (projectTrusted(cwd, options.trust)) {
		paths.push(await join(env, context, cwd, ...suffix));
	}
	const explicit = trimmed(envVars["PI_AGENT_BROWSER_CONFIG"]);
	if (explicit !== undefined) {
		paths.push(await resolveTargetPath(env, context, cwd, explicit, home));
	}
	// Keep the last occurrence so an explicit path still overrides the project layer.
	return [...new Set(paths.reverse())].reverse();
}
async function readLayer(
	path: string,
	{ env, context = {} }: ConfigOptions,
): Promise<Record<string, unknown> | undefined> {
	context.abortSignal?.throwIfAborted();
	const result = await env.readTextFile(path, context);
	context.abortSignal?.throwIfAborted();
	if (!result.ok) {
		if (result.error.code === "aborted") {
			throw new Error(result.error.message);
		}
		return undefined;
	}
	try {
		const layer: unknown = JSON.parse(result.value);
		return isRecord(layer) ? layer : undefined;
	} catch (error: unknown) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
		return undefined;
	}
}
export function effectiveWebSearch(
	config?: ConfigOptions["webSearch"],
	base: WebSearchConfig = DEFAULT_WEB_SEARCH_CONFIG,
): WebSearchConfig {
	if (config === false) {
		return { ...base, enabled: false };
	}
	const entries: [string, unknown][] = Object.entries(config ?? {});
	const overrides = Object.fromEntries(entries.filter(([, value]) => value !== undefined));
	return { ...base, ...overrides, enabled: base.enabled && config?.enabled !== false };
}
export async function loadEnvConfig(options: ConfigOptions): Promise<ResolvedConfig> {
	let browser: BrowserConfig = DEFAULT_BROWSER_CONFIG;
	let webSearch = effectiveWebSearch();
	const sources: string[] = [];
	for (const path of await configPaths(options)) {
		const layer = await readLayer(path, options);
		if (layer === undefined) {
			continue;
		}
		sources.push(path);
		if (isRecord(layer["browser"])) {
			browser = mergeBrowserLayer(browser, layer["browser"]);
		}
		if (isRecord(layer["webSearch"])) {
			webSearch = mergeWebSearchLayer(webSearch, layer["webSearch"]);
		}
	}
	const mode = parseMode(options.envVars?.["PI_AGENT_BROWSER_MODE"]) ?? browser.mode;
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

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new Error("Secret resolution aborted.", { cause: signal.reason });
}
export interface ResolveSelectedSecretOptions {
	readonly config: WebSearchConfig;
	readonly provider: "exa" | "brave";
	readonly envVars: EnvVars;
	readonly context: DurableContext;
	readonly runSecretCommand?: SecretCommand;
}
function isAbortFailure(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" || /^abort(?:ed)?\b/iu.test(error.message))
	);
}
async function resolveCommandSecret(
	label: string,
	command: string,
	context: DurableContext,
	runSecretCommand: SecretCommand,
): Promise<string | undefined> {
	let raw: string | undefined;
	let failure: "aborted" | "failed" | undefined;
	try {
		raw = await runSecretCommand(command, context);
	} catch (error) {
		if (context.abortSignal?.aborted === true) {
			throw abortReason(context.abortSignal);
		}
		failure = isAbortFailure(error) ? "aborted" : "failed";
	}
	if (context.abortSignal?.aborted === true) {
		throw abortReason(context.abortSignal);
	}
	if (failure === "aborted") {
		throw new Error(`${label} secret command was aborted.`);
	}
	if (failure === "failed") {
		throw new Error(`Could not resolve ${label} with the configured secret command.`);
	}
	return trimmed(raw);
}
export async function resolveSelectedSecret(
	options: ResolveSelectedSecretOptions,
): Promise<string | undefined> {
	const { config, provider, envVars, context, runSecretCommand } = options;
	const name = provider === "exa" ? "EXA_API_KEY" : "BRAVE_API_KEY";
	const label = `${name} / webSearch.${provider}ApiKey`;
	const configured = provider === "exa" ? config.exaApiKey : config.braveApiKey;
	context.abortSignal?.throwIfAborted();
	if (configured !== undefined) {
		const problem = validateSecretSourceSyntax(configured);
		if (problem !== undefined) {
			throw new Error(`${label}: ${problem}`);
		}
	}
	const descriptor = resolveSecretDescriptor(configured, name, envVars);
	if (descriptor.kind === "value") {
		if (descriptor.value === undefined) {
			throw new Error(`${label} is not configured.`);
		}
		return descriptor.value;
	}
	if (!runSecretCommand) {
		throw new Error(`Configure runSecretCommand or supply ${name} directly.`);
	}
	return resolveCommandSecret(label, descriptor.command, context, runSecretCommand);
}
