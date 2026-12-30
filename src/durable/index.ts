import {
	createEnvBrowserRuntime,
	hasEnvWebSearchProvider,
	type EnvBrowserOptions,
	type EnvBrowserRuntime,
} from "../env/browser-engine.js";
import { hasConfiguredEnvSearchProvider } from "../env/config-loader.js";
import { nonEmptyString } from "../portable/config-sources.js";
import { parseArgv } from "../portable/argv.js";
import { redactText } from "../portable/redact.js";
import {
	LOGICAL_STATE_DOC_KIND,
	type AgentBrowserLogicalState,
} from "../portable/logical-state.js";
import type {
	DurableExecutionEnv,
	DurableContext,
	DurableExtension,
	DurableStateDocHandle,
	DurableToolOutcome,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
} from "../portable/env-types.js";
import {
	BROWSER_TOOL_DESCRIPTION,
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	WEB_SEARCH_TOOL_DESCRIPTION,
	WEB_SEARCH_PROMPT_GUIDELINES,
	WEB_SEARCH_PROMPT_SNIPPET,
} from "../portable/guidance.js";
import {
	BROWSER_TOOL_PARAMETERS_SCHEMA,
	BROWSER_TOOL_OUTPUT_SCHEMA,
	WEB_SEARCH_TOOL_PARAMETERS_SCHEMA,
	WEB_SEARCH_TOOL_OUTPUT_SCHEMA,
	isRecord,
	parseBrowserToolArgs,
	parseWebSearchToolArgs,
} from "../portable/schemas.js";
export * from "../portable/logical-state.js";
export * from "../portable/schemas.js";
export * from "../portable/guidance.js";
export type * from "../portable/env-types.js";
export {
	createEnvBrowserRuntime,
	hasEnvWebSearchProvider,
	type EnvBrowserOptions,
	type EnvBrowserRuntime,
	type BrowserExecutionContext,
} from "../env/browser-engine.js";
export { executeEnvWebSearch, type EnvWebSearchOptions } from "../env/search-engine.js";
export {
	hasConfiguredEnvSearchProvider,
	loadEnvConfig,
	type WebSearchConfig,
	type ConfigOptions,
} from "../env/config-loader.js";
export interface AgentBrowserDurableOptions extends EnvBrowserOptions {
	readonly name?: string;
	readonly onDispose?: (dispose: () => Promise<void>) => void;
}
export interface AgentBrowserDurableExtension extends DurableExtension {
	readonly runtime: EnvBrowserRuntime;
	readonly getLogicalState: () => AgentBrowserLogicalState | undefined;
	readonly dispose: () => Promise<void>;
}
interface StateDocDefinition {
	readonly scope: "conversation";
	readonly history: "latest";
	readonly fork: "initial";
	readonly kind: typeof LOGICAL_STATE_DOC_KIND;
	readonly version: 1;
	readonly initial: () => { state: JsonValue };
	readonly checkpointWhen: () => boolean;
}
export function createAgentBrowserStateDoc<T extends DurableStateDocHandle>(
	defineDoc: (definition: StateDocDefinition) => T,
): T {
	return defineDoc({
		scope: "conversation",
		history: "latest",
		fork: "initial",
		kind: LOGICAL_STATE_DOC_KIND,
		version: 1,
		initial: () => ({ state: null }),
		checkpointWhen: () => true,
	});
}
function utf16Prefix(value: string, end: number): string {
	const before = value.charCodeAt(end - 1);
	const after = value.charCodeAt(end);
	const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
	return value.slice(0, splitsPair ? end - 1 : end);
}
function compact(value: string, max: number): string {
	if (max < 2) {
		return "";
	}
	const safe = redactText(value);
	let prefix = utf16Prefix(safe, max);
	while (JSON.stringify(prefix).length > max) {
		prefix = utf16Prefix(prefix, Math.floor(prefix.length * 0.8));
	}
	return prefix;
}
function confirmationSubject(details: unknown): JsonObject | undefined {
	if (!isRecord(details)) {
		return undefined;
	}
	const required = details["confirmationRequired"] === true;
	const action =
		typeof details["confirmationAction"] === "string"
			? nonEmptyString(details["confirmationAction"])
			: undefined;
	const id =
		typeof details["confirmationId"] === "string"
			? nonEmptyString(details["confirmationId"])
			: undefined;
	if (!required && action === undefined && id === undefined) {
		return undefined;
	}
	const message =
		typeof details["confirmationMessage"] === "string"
			? nonEmptyString(details["confirmationMessage"])
			: undefined;
	return {
		...(required ? { confirmationRequired: true } : {}),
		...(action !== undefined ? { confirmationAction: compact(action, 100) } : {}),
		...(id !== undefined ? { confirmationId: compact(id, 70) } : {}),
		...(message !== undefined ? { confirmationMessage: compact(message, 240) } : {}),
	};
}
export function browserSubject(
	args: unknown,
	outcome?: { readonly details?: unknown },
): JsonObject {
	const { args: argv, profile, sessionMode } = parseBrowserToolArgs(args);
	const command = parseArgv(argv).command ?? "browser";
	const confirmation = confirmationSubject(outcome?.details);
	const subject = (commandLimit: number, profileLimit: number): JsonObject => {
		const base: JsonObject = {
			command: compact(command, commandLimit),
			...(profile !== undefined ? { profile: compact(profile, profileLimit) } : {}),
			...(sessionMode !== undefined ? { sessionMode } : {}),
		};
		return confirmation === undefined ? base : { ...base, ...confirmation };
	};
	const normal = subject(450, 450);
	if (confirmation === undefined || JSON.stringify(normal).length <= 1024) {
		return normal;
	}
	return subject(220, 140);
}
export function searchSubject(args: unknown, outcome?: DurableToolOutcome): JsonObject {
	const { query, provider } = parseWebSearchToolArgs(args);
	const details = isRecord(outcome?.details) ? outcome.details : undefined;
	const outputPath = nonEmptyString(details?.["outputPath"]);
	const base = {
		query: "",
		...(provider !== undefined ? { provider } : {}),
		...(details?.["truncated"] === true ? { truncated: true } : {}),
	};
	const subjectLimit = 950;
	let subject = outputPath === undefined ? base : { ...base, outputPath };
	let queryRoom = subjectLimit - JSON.stringify(subject).length;
	if (queryRoom < 2) {
		subject = base;
		queryRoom = subjectLimit - JSON.stringify(subject).length;
	}
	// The serialized subject already counts the empty query's quotes.
	subject.query = compact(query, queryRoom + 2);
	return subject;
}
export function createAgentBrowserDurableExtension(
	options: AgentBrowserDurableOptions,
): AgentBrowserDurableExtension {
	const runtime = createEnvBrowserRuntime(options);
	const tools: DurableToolRegistration[] = [
		{
			name: "agent_browser",
			description: BROWSER_TOOL_DESCRIPTION,
			replay: "unsafe",
			executionMode: "sequential",
			parameters: BROWSER_TOOL_PARAMETERS_SCHEMA,
			structuredOutputSchema: BROWSER_TOOL_OUTPUT_SCHEMA,
			subject: browserSubject,
			execute: (args, api, context) => runtime.executeBrowser(args, { api, context }),
		},
	];
	if (
		options.webSearch !== false &&
		(options.webSearch?.enabled === true ||
			hasConfiguredEnvSearchProvider(options.webSearch, options.env))
	) {
		tools.push({
			name: "agent_browser_web_search",
			description: WEB_SEARCH_TOOL_DESCRIPTION,
			replay: "unsafe",
			executionMode: "parallel",
			parameters: WEB_SEARCH_TOOL_PARAMETERS_SCHEMA,
			structuredOutputSchema: WEB_SEARCH_TOOL_OUTPUT_SCHEMA,
			subject: searchSubject,
			execute: (args, api, context) => runtime.executeWebSearch(args, { api, context }),
		});
	}
	options.onDispose?.(runtime.dispose);
	return {
		name: options.name ?? "pi-agent-browser-native",
		runtime,
		tools,
		dispose: runtime.dispose,
		getLogicalState: runtime.getLogicalState,
		sections: [
			{
				key: "agent-browser",
				render({ agent }) {
					const active = new Set(agent.tools.map((tool) => tool.name));
					if (active.has("codemode")) {
						for (const tool of agent.callable) {
							active.add(tool.name);
						}
					}
					const lines: string[] = [];
					if (active.has("agent_browser")) {
						lines.push(BROWSER_PROMPT_SNIPPET, ...BROWSER_PROMPT_GUIDELINES);
					}
					if (active.has("agent_browser_web_search") && tools.length > 1) {
						lines.push(WEB_SEARCH_PROMPT_SNIPPET, ...WEB_SEARCH_PROMPT_GUIDELINES);
					}
					return lines.length > 0 ? lines.join("\n") : undefined;
				},
			},
		],
	};
}
export type AgentBrowserDurableTools = readonly DurableToolRegistration[] & {
	readonly dispose: () => Promise<void>;
};
export function createAgentBrowserDurableTools(
	options: AgentBrowserDurableOptions,
): AgentBrowserDurableTools {
	const extension = createAgentBrowserDurableExtension(options);
	const tools = [...extension.tools];
	return Object.assign(tools, { dispose: extension.dispose.bind(extension) });
}
export async function createAgentBrowserDurableExtensionForEnv(
	env: DurableExecutionEnv,
	cwd: string,
	options: AgentBrowserDurableOptions,
	context: DurableContext = {},
): Promise<AgentBrowserDurableExtension> {
	const visible = await hasEnvWebSearchProvider(env, cwd, options, undefined, context);
	const resolvedCwd = nonEmptyString(cwd);
	return createAgentBrowserDurableExtension({
		...options,
		...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
		webSearch:
			visible && options.webSearch !== false ? { ...options.webSearch, enabled: true } : false,
	});
}
export async function shutdownAgentBrowser(
	target: AgentBrowserDurableExtension | EnvBrowserRuntime,
): Promise<void> {
	await target.dispose();
}
