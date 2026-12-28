import { AsyncLocalStorage } from "node:async_hooks";
import {
	type Context,
	contribute,
	defineFacet,
	forbidden,
	type JsonValue,
	obj,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	CODEMODE_TOOL_NAME,
	chord,
	defineDoc,
	type ExecutionEnv,
	type Extension,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, MachineFetches } from "@earendil-works/pi-roam/v1/worker/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import {
	againAll,
	againWhen,
	answered,
	type CodeModeReply,
	type CodeModeTool,
	defineTool,
	type DirectTool,
	getThingWith,
	HarnessPlugins,
	type HarnessTool,
	type HeldThing,
	managedPart,
	managedTools,
	SessionHarness,
	thingHarness,
	thingTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	BROWSER_TOOL_DESCRIPTION,
	BROWSER_TOOL_OUTPUT_SCHEMA,
	BROWSER_TOOL_PARAMETERS_SCHEMA,
	WEB_SEARCH_PROMPT_GUIDELINES,
	WEB_SEARCH_PROMPT_SNIPPET,
	WEB_SEARCH_TOOL_DESCRIPTION,
	WEB_SEARCH_TOOL_OUTPUT_SCHEMA,
	WEB_SEARCH_TOOL_PARAMETERS_SCHEMA,
	createEnvBrowserRuntime,
	createAgentBrowserStateDoc,
	hasConfiguredEnvSearchProvider,
	isRecord,
	type DurableToolResult,
	type EnvBrowserRuntime,
	type EnvVars,
} from "../dist/durable/index.js";
import {
	AgentBrowserKind,
	AgentBrowserId,
	BROWSER_SWITCHES,
	BrowserInput,
	profileName,
	Disabled,
	SwitchChange,
	SettingsChange,
} from "./contract.ts";
import { machineCapabilities } from "./machine.ts";
import { agentBrowserPlugin } from "./plugin.ts";

type Held = HeldThing<typeof AgentBrowserKind>;
type Tool = "browser" | "web_search";
const browser = {
	name: "agent_browser",
	description: BROWSER_TOOL_DESCRIPTION,
	parameters: BROWSER_TOOL_PARAMETERS_SCHEMA,
	structuredOutputSchema: BROWSER_TOOL_OUTPUT_SCHEMA,
	executionMode: "sequential",
} as const;
const search = {
	name: "agent_browser_web_search",
	description: WEB_SEARCH_TOOL_DESCRIPTION,
	parameters: WEB_SEARCH_TOOL_PARAMETERS_SCHEMA,
	structuredOutputSchema: WEB_SEARCH_TOOL_OUTPUT_SCHEMA,
	executionMode: "parallel",
} as const;
const BROWSER_TOOLS_EXTENSION = agentBrowserPlugin.id("tools");
export const BROWSER_NAMESPACE = {
	name: "fitchmultz__agent_browser",
	description: "Browser automation and web research.",
	instructions: [
		BROWSER_PROMPT_SNIPPET,
		...BROWSER_PROMPT_GUIDELINES,
		"Show screenshots with `for (const block of result.images ?? []) image(block)` instead of printing base64.",
	].join("\n"),
} as const;
const BROWSER_CODEMODE_POINTER =
	'Browser automation (`agent_browser`) is available via code mode: call `api("fitchmultz__agent_browser")` for usage and schema.';

function allowed(held: Held, tool: Tool): boolean {
	const use = withTicks(held.ref, "use");
	return (
		use !== undefined &&
		!use.disabled.value.includes(tool) &&
		(tool !== "web_search" || use.searchProvider.value !== "off")
	);
}

function checkAccess(tool: Tool, held: Held, inEffect: boolean) {
	if (!inEffect) {
		throw forbidden("These browser settings no longer apply here.");
	}
	const use = held.ref.state.value.kind === "live" ? withTicks(held.ref, "use") : undefined;
	if (!use || !allowed(held, tool)) {
		throw forbidden("This tool is no longer available here.");
	}
	return {
		mode: use.defaultMode.value,
		profile: profileName(use.sharedProfile.value),
		searchProvider: use.searchProvider.value,
	};
}

function codeModeReply(result: DurableToolResult): CodeModeReply<JsonValue> {
	const { structuredOutput } = result;
	if (!isRecord(structuredOutput)) {
		return { ...result, isError: true };
	}
	// Nested calls receive only structuredOutput, including for batches with multiple screenshots.
	const images = result.output.filter((block) => block.type === "image");
	const value = images.length === 0 ? structuredOutput : { ...structuredOutput, images };
	return result.isError
		? { ...result, isError: true, structuredOutput: value }
		: { ...result, isError: false, structuredOutput: value };
}

type GuardedExecute = (
	args: unknown,
	api: Parameters<DirectTool["execute"]>[1],
	context: Context,
) => Promise<DurableToolResult>;

function guarded(
	tool: "browser",
	held: Held,
	check: () => void,
	execute: GuardedExecute,
): CodeModeTool;
function guarded(
	tool: "web_search",
	held: Held,
	check: () => void,
	execute: GuardedExecute,
): DirectTool;
function guarded(tool: Tool, held: Held, check: () => void, execute: GuardedExecute): HarnessTool {
	const run: GuardedExecute = async (args, api, context) => {
		if (held.ref.state.value.kind === "loading") {
			try {
				await until(held.ref.state, (now) => now.kind !== "loading", context);
			} catch {
				context.abortSignal?.throwIfAborted();
			}
		}
		check();
		return execute(args, api, context);
	};
	if (tool === "browser") {
		return {
			...browser,
			replay: "unsafe",
			execute: async (args, api, context) => codeModeReply(await run(args, api, context)),
		};
	}
	return {
		...search,
		direct: true,
		replay: "unsafe",
		execute: run,
	};
}

// Roam passes details to transcript cards, not structuredOutput. Keep only the fields they display.
export function forTranscript(result: DurableToolResult): DurableToolResult {
	const output = result.structuredOutput;
	if (!isRecord(output)) {
		return result;
	}
	const details = isRecord(result.details) ? result.details : {};
	if (Array.isArray(output.results)) {
		// Durable already bounded the synthesis and results together to its structured payload budget.
		const synthesis = typeof output.synthesis === "string" ? { synthesis: output.synthesis } : {};
		return { ...result, details: { ...details, ...synthesis, results: output.results } };
	}
	const requiresApproval = (value: unknown) =>
		isRecord(value) && value.confirmation_required === true;
	const { data } = output;
	const steps = isRecord(data) ? data.results : data;
	if (
		requiresApproval(data) ||
		(output.command === "batch" &&
			Array.isArray(steps) &&
			steps.some(
				(step: unknown) =>
					isRecord(step) && (requiresApproval(step.result) || requiresApproval(step.data)),
			))
	) {
		return { ...result, details: { ...details, confirmationRequired: true } };
	}
	return result;
}

function searchEnv(env?: ExecutionEnv): EnvVars {
	// Roam's environments/local-mode.ts shares Node's file namespace for all This device modes.
	if (env === undefined || env.id === "node:local") {
		return process.env;
	}
	if (!("env" in env) || !isRecord(env.env)) {
		return {};
	}
	return Object.fromEntries(
		Object.entries(env.env).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

export async function searchAvailable(
	runtime: Pick<EnvBrowserRuntime, "hasWebSearchProvider">,
	locations: readonly Location[],
	resolve: (location: Location) => Promise<ExecutionEnv | undefined> | undefined,
	context: Context,
): Promise<boolean> {
	if (locations.length === 0) {
		return hasConfiguredEnvSearchProvider(undefined, searchEnv());
	}
	for (const location of locations) {
		try {
			const env = await resolve(location);
			if (!env) {
				continue;
			}
			const home = await env.absolutePath("~", context);
			if (
				home.ok &&
				(await runtime.hasWebSearchProvider(
					env,
					location.folder === "" ? env.cwd : location.folder,
					{ homeDir: home.value, envVars: searchEnv(env) },
					context,
				))
			) {
				return true;
			}
		} catch {
			context.abortSignal?.throwIfAborted();
		}
	}
	return false;
}

// A configured secret command belongs to the target machine. Only its stdout is a credential.
async function secretOn({ env, cwd, context }: Call, command: string) {
	let value = "";
	const result = await env.exec(
		command,
		{
			cwd,
			timeout: 10,
			onOutput: (text, _ctx, { stream }) => {
				if (stream === "stdout") {
					value += text;
				}
			},
		},
		context,
	);
	return result.ok && result.value.exitCode === 0 ? value.trim() : undefined;
}

type Call = ReturnType<typeof checkAccess> & { env: ExecutionEnv; cwd: string; context: Context };

export default defineFacet((host, facet) => {
	thingTools(facet, AgentBrowserKind, {
		description: "Read and change browser settings and tool availability.",
		tools: ({ here }) =>
			managedTools(here, AgentBrowserKind, [
				defineTool({
					name: "config",
					description: "Read the settings and disabled tools of a browser.",
					parameters: obj({ thing: AgentBrowserId }),
					structuredOutputSchema: BrowserInput,
					replay: "safe",
					execute: async ({ thing }, _api, context) =>
						chord(async (ctx) => {
							const read = await getThingWith(AgentBrowserKind, thing, "read", ctx);
							return answered({
								disabled: read.disabled.value,
								defaultMode: read.defaultMode.value,
								sharedProfile: read.sharedProfile.value,
								searchProvider: read.searchProvider.value,
							});
						}, context),
				}),
				defineTool({
					name: "switch",
					description: "Turn one browser tool on or off without changing the others.",
					parameters: obj({ thing: AgentBrowserId, change: SwitchChange }),
					structuredOutputSchema: Disabled,
					execute: async ({ thing, change }, _api, context) =>
						answered(
							await chord(
								async (ctx) =>
									(await getThingWith(AgentBrowserKind, thing, "edit", ctx)).switchTool(
										change,
										ctx,
									),
								context,
							),
						),
				}),
				defineTool({
					name: "configure",
					description:
						"Change the default session mode, shared profile, or preferred search provider.",
					parameters: obj({ thing: AgentBrowserId, change: SettingsChange }),
					structuredOutputSchema: obj({ thing: AgentBrowserId }),
					execute: async ({ thing, change }, _api, context) => {
						await chord(
							async (ctx) =>
								(await getThingWith(AgentBrowserKind, thing, "edit", ctx)).setSettings(change, ctx),
							context,
						);
						return answered({ thing });
					},
				}),
			]),
	});
	contribute(host, agentBrowserPlugin.id("part"), (self) => {
		const processes = self.registry(MachineProcesses);
		const fetches = self.registry(MachineFetches);
		const harness = self.registry(SessionHarness);
		const worker = self.registry(WorkerRuntime);
		let nearest: Held | undefined;
		const current = () =>
			nearest?.ref.state.value.kind === "live" ? withTicks(nearest.ref, "use") : undefined;
		const calls = new AsyncLocalStorage<Call>();
		const available = self.writable(hasConfiguredEnvSearchProvider(undefined, searchEnv()));
		const installed = self.writable<readonly Extension[]>([]);
		self.contribute(HarnessPlugins, installed);
		const opened = self.open(
			async () => {
				const owner = worker.value;
				if (owner.ending) {
					throw new Error("This session is ending.");
				}
				const active: { runtime?: EnvBrowserRuntime } = {};
				const unregister = owner.atEnd(async () => {
					await active.runtime?.dispose();
				});
				const runtime = createEnvBrowserRuntime({
					sessionId: owner.session,
					stateDoc: createAgentBrowserStateDoc(defineDoc),
					runSecretCommand: async (command) => {
						const call = calls.getStore();
						return call ? secretOn(call, command) : undefined;
					},
					get mode() {
						return current() === undefined ? "ephemeral" : (calls.getStore()?.mode ?? "ephemeral");
					},
					get profile() {
						// Empty explicitly selects this machine's configured or unnamed profile,
						// including after a named profile was previously saved in the conversation.
						return current() === undefined ? "" : (calls.getStore()?.profile ?? "");
					},
					get webSearch() {
						const use = current();
						if (!use || use.searchProvider.value === "off") {
							return false;
						}
						const preference = calls.getStore()?.searchProvider ?? use.searchProvider.value;
						if (preference === "off") {
							return false;
						}
						return preference === "auto" ? {} : { preferredProvider: preference };
					},
				});
				active.runtime = runtime;
				return { runtime, unregister };
			},
			async ({ runtime, unregister }) => {
				await runtime.dispose();
				unregister();
			},
		);
		thingHarness(self, AgentBrowserKind, (things) => {
			const held = things.at(-1);
			nearest = held;
			const use = current();
			if (!held || !use || !held.granted.has("use")) {
				installed.set([]);
				return {};
			}
			const disabled = use.disabled.value;
			const runtime = opened.value.runtime;
			const tools: HarnessTool[] = [];
			function add(tool: Tool, source: Held) {
				const check = () => checkAccess(tool, source, nearest?.thing === source.thing);
				const execute: GuardedExecute = async (args, api, context) => {
					const env = api.env;
					if (!env) {
						throw new Error("Choose a machine to use the browser.");
					}
					const capabilities = await machineCapabilities(
						env,
						context,
						processes.value,
						fetches.value,
					);
					if (tool === "browser") {
						return calls.run({ ...check(), env, cwd: env.cwd, context }, async () =>
							forTranscript(await runtime.executeBrowser(args, { api, context, capabilities })),
						);
					}
					const target = { ...capabilities, envVars: searchEnv(env) };
					const cwd =
						"cwd" in api && typeof api.cwd === "string"
							? api.cwd
							: ((await api.agent(context)).cwd ?? env.cwd);
					if (!(await runtime.hasWebSearchProvider(env, cwd, target, context))) {
						throw forbidden("Web search isn’t set up on this machine.");
					}
					return calls.run({ ...check(), env, cwd, context }, async () =>
						forTranscript(
							await runtime.executeWebSearch(args, { api, context, capabilities: target }),
						),
					);
				};
				tools.push(
					tool === "browser"
						? guarded("browser", source, check, execute)
						: guarded("web_search", source, check, execute),
				);
			}
			const hasBrowser = allowed(held, "browser");
			if (hasBrowser) {
				add("browser", held);
			}
			const searches = allowed(held, "web_search");
			if (searches && available.value) {
				add("web_search", held);
			}
			installed.set(
				tools.length === 0
					? []
					: [
							{
								name: BROWSER_TOOLS_EXTENSION,
								...(hasBrowser ? { namespace: BROWSER_NAMESPACE } : {}),
								tools,
								sections: [
									{
										key: "agent-browser",
										render: ({ agent }) => {
											const offered = new Set(agent.tools.map((tool) => tool.name));
											const callable = new Set(agent.callable.map((tool) => tool.name));
											const lines: string[] = [];
											if (offered.has(browser.name)) {
												lines.push(BROWSER_PROMPT_SNIPPET, ...BROWSER_PROMPT_GUIDELINES);
											} else if (offered.has(CODEMODE_TOOL_NAME) && callable.has(browser.name)) {
												lines.push(BROWSER_CODEMODE_POINTER);
											}
											if (offered.has(search.name)) {
												lines.push(WEB_SEARCH_PROMPT_SNIPPET, ...WEB_SEARCH_PROMPT_GUIDELINES);
											}
											return lines.length === 0 ? undefined : lines.join("\n");
										},
									},
								],
							},
						],
			);
			const open = harness.value;
			return {
				...managedPart(disabled),
				again: againAll(
					againWhen<BrowserInput[keyof BrowserInput], string>(
						[use.disabled, use.defaultMode, use.sharedProfile, use.searchProvider],
						(value) =>
							typeof value === "string"
								? value
								: BROWSER_SWITCHES.filter((name) => value.includes(name)).join(","),
					),
					againWhen([available], (value) => value),
					againWhen([harness], (value) => value),
					...(!open ? [] : [againWhen([open.locations], (value) => value)]),
				),
				ready: async (context: Context) => {
					if (!searches) {
						return;
					}
					const locations = Object.values(open?.locations.value ?? {});
					const visible = await searchAvailable(
						opened.value.runtime,
						locations,
						(location) => open?.env(location, context),
						context,
					);
					context.abortSignal?.throwIfAborted();
					if (held === nearest) {
						available.set(visible);
					}
				},
			};
		});
	});
});
