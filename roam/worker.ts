import { AsyncLocalStorage } from "node:async_hooks";
import {
	agentKind,
	agentTool,
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	defineFacet,
	described,
	forbidden,
	obj,
	until,
	Workspace,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	chord,
	CODEMODE_TOOL_NAME,
	defineDoc,
	type ExecutionEnv,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, MachineFetches } from "@earendil-works/pi-roam/v1/worker/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import {
	againAll,
	againWhen,
	answered,
	defineTool,
	type DirectTool,
	getThingWith,
	type HeldThing,
	type InterfaceHeld,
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
	browserSubject,
	searchSubject,
	createEnvBrowserRuntime,
	createAgentBrowserStateDoc,
	isRecord,
	type DurableContext,
	type DurableToolResult,
	type EnvBrowserRuntime,
	type EnvVars,
} from "../src/durable/index.ts";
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
type HeldMachine = InterfaceHeld<typeof Machine>;
type Tool = "browser" | "web_search";
type MachineReadiness = {
	readonly key: string;
	readonly offline: readonly string[];
};
const BROWSER_NAMESPACE = {
	name: "fitchmultz__agent_browser",
	description: "Control a browser with `tools.agent_browser()`.",
	instructions: [
		BROWSER_PROMPT_SNIPPET,
		...BROWSER_PROMPT_GUIDELINES,
		"Show screenshots with `for (const block of result.images ?? []) image(block)` instead of printing base64.",
	].join("\n"),
} as const;
const browser = {
	// Roam keeps the bare name of a direct part tool. Durable's callers keep it script-only.
	callers: ["tools"],
	namespace: BROWSER_NAMESPACE,
	name: "agent_browser",
	description: BROWSER_TOOL_DESCRIPTION,
	parameters: BROWSER_TOOL_PARAMETERS_SCHEMA,
	structuredOutputSchema: BROWSER_TOOL_OUTPUT_SCHEMA,
	subject: browserSubject,
	executionMode: "sequential",
} as const;
const search = {
	name: "agent_browser_web_search",
	description: WEB_SEARCH_TOOL_DESCRIPTION,
	parameters: WEB_SEARCH_TOOL_PARAMETERS_SCHEMA,
	structuredOutputSchema: WEB_SEARCH_TOOL_OUTPUT_SCHEMA,
	subject: searchSubject,
	executionMode: "parallel",
} as const;
const browserThingFrom = `\`thing\` from ${agentTool(Workspace.name, "things")}({ kind: "${agentKind(AgentBrowserKind.name)}" })`;
const BrowserThing = described(AgentBrowserId, `The browser thing's id: ${browserThingFrom}.`);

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

function codeModeReply(result: DurableToolResult): DurableToolResult {
	// Nested calls receive only structuredOutput, including for batches with multiple screenshots.
	const images = result.output.filter((block) => block.type === "image");
	return images.length > 0 && isRecord(result.structuredOutput)
		? { ...result, structuredOutput: { ...result.structuredOutput, images } }
		: result;
}

type BrowserAccess = ReturnType<typeof checkAccess>;

function webSearchOption(preference: BrowserAccess["searchProvider"]) {
	if (preference === "off") {
		return false;
	}
	return preference === "auto" ? {} : { preferredProvider: preference };
}

function guarded(tool: Tool, held: Held, execute: DirectTool["execute"]): DirectTool {
	return {
		...(tool === "browser" ? browser : search),
		direct: true,
		replay: "unsafe",
		execute: async (args, api, context) => {
			if (held.ref.state.value.kind === "loading") {
				try {
					await until(held.ref.state, (now) => now.kind !== "loading", context);
				} catch {
					context.abortSignal?.throwIfAborted();
				}
			}
			return execute(args, api, context);
		},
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
		const notices = Array.isArray(output.notices)
			? output.notices.filter((notice): notice is string => typeof notice === "string")
			: [];
		return {
			...result,
			details: {
				...details,
				...(typeof output.synthesis === "string" ? { synthesis: output.synthesis } : {}),
				...(notices.length > 0 ? { notices } : {}),
				...(typeof output.outputPath === "string" && output.outputPath.length > 0
					? { outputPath: output.outputPath }
					: {}),
				results: output.results,
			},
		};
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

function readinessOf(things: readonly HeldMachine[]): MachineReadiness {
	const working = things.filter((held) => held.granted.has("work"));
	const key = working
		.map((held) => `${held.thing}:${held.ref.state.value.kind}:${held.ref.status.value}`)
		.sort((a, b) => a.localeCompare(b))
		.join("\n");
	const offline = working
		.filter((held) => held.ref.state.value.kind !== "live" || held.ref.status.value !== "ready")
		.map((held) => held.thing);
	return { key, offline };
}

export async function searchAvailable(
	runtime: Pick<EnvBrowserRuntime, "hasWebSearchProvider">,
	locations: readonly Location[],
	resolve: (location: Location) => Promise<ExecutionEnv | undefined> | undefined,
	context: Context,
): Promise<boolean> {
	if (locations.length === 0) {
		return false;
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
type SecretCall = {
	env: ExecutionEnv;
	cwd: string;
	context: Context;
};

async function secretOn(
	{ env, cwd, context }: SecretCall,
	command: string,
	commandContext: DurableContext,
) {
	commandContext.abortSignal?.throwIfAborted();
	context.abortSignal?.throwIfAborted();
	const hostContext =
		commandContext.abortSignal === undefined
			? context
			: withAbortSignal(commandContext.abortSignal, context);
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
		hostContext,
	);
	commandContext.abortSignal?.throwIfAborted();
	context.abortSignal?.throwIfAborted();
	if (!result.ok) {
		if (result.error.code === "timeout") {
			throw new Error("The secret command timed out.");
		}
		if (result.error.code === "aborted") {
			throw new Error("The secret command was aborted.");
		}
		throw new Error("The secret command failed.");
	}
	if (result.value.exitCode !== 0) {
		throw new Error(`The secret command exited with code ${result.value.exitCode}.`);
	}
	const secret = value.trim();
	return secret.length > 0 ? secret : undefined;
}

type Call = BrowserAccess & { env: ExecutionEnv; cwd: string; context: Context };

export default defineFacet((host, facet) => {
	thingTools(facet, AgentBrowserKind, {
		description: "Read and change browser settings and tool availability.",
		tools: ({ here }) =>
			managedTools(here, AgentBrowserKind, [
				defineTool({
					name: "config",
					description: `Read the settings and disabled tools of a browser (${browserThingFrom}).`,
					parameters: obj({ thing: BrowserThing }),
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
					description: `Turn one browser tool on or off without changing the others (${browserThingFrom}).`,
					parameters: obj({ thing: BrowserThing, change: SwitchChange }),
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
					description: `Change the default session mode, shared profile, or preferred search provider (${browserThingFrom}).`,
					parameters: obj({ thing: BrowserThing, change: SettingsChange }),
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
		const available = self.writable(false);
		const machineReadiness = self.writable<MachineReadiness>({ key: "", offline: [] });
		let machineKey = "";
		const machineState = (things: readonly HeldMachine[]) => {
			const readiness = readinessOf(things);
			if (readiness.key === machineKey) {
				return;
			}
			machineKey = readiness.key;
			machineReadiness.set(readiness);
		};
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
					runSecretCommand: async (command, context) => {
						const call = calls.getStore();
						if (!call) {
							throw new Error("The secret command is unavailable outside a browser call.");
						}
						return secretOn(call, command, context);
					},
					get mode() {
						const call = calls.getStore();
						if (call) {
							return call.mode;
						}
						return current()?.defaultMode.value ?? "ephemeral";
					},
					get profile() {
						// Empty explicitly selects this machine's configured or unnamed profile,
						// including after a named profile was previously saved in the conversation.
						const call = calls.getStore();
						if (call) {
							return call.profile;
						}
						return profileName(current()?.sharedProfile.value ?? "");
					},
					get webSearch() {
						const call = calls.getStore();
						if (call) {
							return webSearchOption(call.searchProvider);
						}
						const use = current();
						return use ? webSearchOption(use.searchProvider.value) : false;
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
		let probeSequence = 0;
		async function probeSearch(context: Context): Promise<void> {
			const sequence = ++probeSequence;
			const held = nearest;
			const use = current();
			if (!held || !use || !held.granted.has("use") || !allowed(held, "web_search")) {
				if (sequence === probeSequence) {
					available.set(false);
				}
				return;
			}
			const open = harness.value;
			const locations = Object.values(open?.locations.value ?? {});
			const offline = new Set(machineReadiness.value.offline);
			const visible = await searchAvailable(
				opened.value.runtime,
				locations.filter((location) => !offline.has(location.machine)),
				(location) => open?.env(location, context),
				context,
			);
			context.abortSignal?.throwIfAborted();
			if (sequence === probeSequence && held === nearest) {
				available.set(visible);
			}
		}
		thingHarness(self, Machine, (things) => {
			machineState(things);
			const working = things.filter((held) => held.granted.has("work"));
			return {
				again: againAll(
					...working.flatMap((held) => [
						againWhen([held.ref.state], (state) => state.kind),
						againWhen([held.ref.status], (status) => status),
					]),
				),
			};
		});
		thingHarness(self, AgentBrowserKind, (things) => {
			const held = things.at(-1);
			nearest = held;
			const use = current();
			if (!held || !use || !held.granted.has("use")) {
				return {};
			}
			const disabled = use.disabled.value;
			const runtime = opened.value.runtime;
			const tools: DirectTool[] = [];
			function add(tool: Tool, source: Held) {
				const check = () => checkAccess(tool, source, nearest?.thing === source.thing);
				tools.push(
					guarded(tool, source, async (args, api, context) => {
						check();
						const env = api.env;
						if (!env) {
							throw new Error("Choose a machine to use the browser.");
						}
						const capabilities = {
							...(await machineCapabilities(env, context, processes.value, fetches.value)),
							envVars: searchEnv(env),
						};
						const cwd =
							"cwd" in api && typeof api.cwd === "string" && api.cwd.length > 0
								? api.cwd
								: ((await api.agent(context)).cwd ?? env.cwd);
						const admitted = check();
						return calls.run({ ...admitted, env, cwd, context }, async () => {
							const execution = { api, context, capabilities, cwd };
							if (tool === "browser") {
								return codeModeReply(forTranscript(await runtime.executeBrowser(args, execution)));
							}
							if (!(await runtime.hasWebSearchProvider(env, cwd, capabilities, context))) {
								throw forbidden("Web search isn’t set up on this machine.");
							}
							return forTranscript(await runtime.executeWebSearch(args, execution));
						});
					}),
				);
			}
			if (allowed(held, "browser")) {
				add("browser", held);
			}
			const searches = allowed(held, "web_search");
			if (searches && available.value) {
				add("web_search", held);
			}
			const open = harness.value;
			const watch = againAll(
				againWhen<BrowserInput[keyof BrowserInput], string>(
					[use.disabled, use.defaultMode, use.sharedProfile, use.searchProvider],
					(value) =>
						typeof value === "string"
							? value
							: BROWSER_SWITCHES.filter((name) => value.includes(name)).join(","),
				),
				againWhen([harness], (value) => value),
				...(!open ? [] : [againWhen([open.locations], (value) => value)]),
				againWhen([machineReadiness], (value) => value.key),
			);
			return {
				tools,
				...managedPart(disabled),
				prompt: [
					{
						key: "agent-browser",
						render: ({ agent }) => {
							const offered = new Set(agent.tools.map((tool) => tool.name));
							const scripts = offered.has(CODEMODE_TOOL_NAME)
								? new Set(agent.callable.map((tool) => tool.name))
								: undefined;
							const active = (name: string) => offered.has(name) || scripts?.has(name) === true;
							const lines: string[] = [];
							if (active(browser.name)) {
								lines.push(BROWSER_PROMPT_SNIPPET, ...BROWSER_PROMPT_GUIDELINES);
							}
							if (active(search.name)) {
								lines.push(WEB_SEARCH_PROMPT_SNIPPET, ...WEB_SEARCH_PROMPT_GUIDELINES);
							}
							return lines.length > 0 ? lines.join("\n") : undefined;
						},
					},
				],
				again: (refresh) => {
					const stopWatches = watch(() => {
						void probeSearch(BACKGROUND_CONTEXT).catch(() => undefined);
						refresh();
					});
					const stopAvailable = againWhen([available], (value) => value)(refresh);
					return () => {
						stopWatches();
						stopAvailable();
					};
				},
				ready: async (context: Context) => {
					await probeSearch(context);
				},
			};
		});
	});
});
