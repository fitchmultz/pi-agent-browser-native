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
	const globalPath = trimmed(envVars.PI_AGENT_BROWSER_GLOBAL_CONFIG);
	if (globalPath !== undefined) {
		paths.push(await resolveTargetPath(env, context, cwd, globalPath, home));
	} else if (home !== undefined) {
		paths.push(await join(env, context, home, ...suffix));
	}
	if (projectTrusted(cwd, options.trust)) {
		paths.push(await join(env, context, cwd, ...suffix));
	}
	const explicit = trimmed(envVars.PI_AGENT_BROWSER_CONFIG);
	if (explicit !== undefined) {
		paths.push(await resolveTargetPath(env, context, cwd, explicit, home));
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
	base: WebSearchConfig = DEFAULT_WEB_SEARCH_CONFIG,
): WebSearchConfig {
	return config === false
		? { ...base, enabled: false }
		: { ...base, ...config, enabled: base.enabled && config?.enabled !== false };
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
	const descriptor = resolveSecretDescriptor(
		provider === "exa" ? config.exaApiKey : config.braveApiKey,
		name,
		envVars,
	);
	if (descriptor.kind === "value") {
		if (descriptor.value === undefined) {
			throw new Error(`${name} / webSearch.${provider}ApiKey is not configured.`);
		}
		return descriptor.value;
	}
	context.abortSignal?.throwIfAborted();
	if (!runSecretCommand) {
		throw new Error(`Configure runSecretCommand or supply ${name} directly.`);
	}
	const label = `${name} / webSearch.${provider}ApiKey`;
	return resolveCommandSecret(label, descriptor.command, context, runSecretCommand);
}
