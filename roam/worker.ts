import { AsyncLocalStorage } from "node:async_hooks";
import {
	agentKind,
	agentTool,
	awaitWithContext,
	type Context,
	contribute,
	defineFacet,
	described,
	forbidden,
	obj,
	until,
	untilAborted,
	Workspace,
	withAbortSignal,
	withCancel,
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
	type OpenHarness,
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
	webSearchEnabled,
} from "./contract.ts";
import { machineCapabilities } from "./machine.ts";
import { agentBrowserPlugin } from "./plugin.ts";

type Held = HeldThing<typeof AgentBrowserKind>;
type HeldMachine = InterfaceHeld<typeof Machine>;
type Tool = "browser" | "web_search";
type MachineReadiness = ReadonlyMap<string, string>;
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

type BrowserUse = NonNullable<ReturnType<typeof currentUse>>;

function currentUse(held: Held | undefined) {
	return held?.ref.state.value.kind === "live" ? withTicks(held.ref, "use") : undefined;
}

function allowed(use: BrowserUse, tool: Tool): boolean {
	return tool === "browser"
		? !use.disabled.value.includes(tool)
		: webSearchEnabled({ disabled: use.disabled.value, searchProvider: use.searchProvider.value });
}

function checkAccess(tool: Tool, source: Held, nearest: Held | undefined) {
	if (nearest?.thing !== source.thing) {
		throw forbidden("These browser settings no longer apply here.");
	}
	const use = currentUse(nearest);
	if (!use || !nearest.granted.has("use") || !allowed(use, tool)) {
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
	const results = output["results"];
	if (Array.isArray(results)) {
		// Durable already bounded the synthesis and results together to its structured payload budget.
		const rawNotices = output["notices"];
		const notices = Array.isArray(rawNotices)
			? rawNotices.filter((notice): notice is string => typeof notice === "string")
			: [];
		const synthesis = output["synthesis"];
		const outputPath = output["outputPath"];
		return {
			...result,
			details: {
				...details,
				...(typeof synthesis === "string" ? { synthesis } : {}),
				...(notices.length > 0 ? { notices } : {}),
				...(typeof outputPath === "string" && outputPath.length > 0 ? { outputPath } : {}),
				results,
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

async function searchCapabilities(env: ExecutionEnv, context: Context) {
	const home = await env.absolutePath("~", context);
	return { ...(home.ok ? { homeDir: home.value } : {}), envVars: searchEnv(env) };
}

function readinessOf(things: readonly HeldMachine[]): MachineReadiness {
	return new Map(
		things
			.filter((held) => held.granted.has("work"))
			.map((held) => [held.thing, `${held.ref.state.value.kind}:${held.ref.status.value}`]),
	);
}

function uniqueLocations(locations: OpenHarness["locations"]["value"] | undefined) {
	return new Map(Object.values(locations ?? {}).map((at) => [`${at.machine}\0${at.folder}`, at]));
}

function locationsKey(locations: OpenHarness["locations"]["value"]): string {
	return JSON.stringify([...uniqueLocations(locations).keys()].sort());
}

function readinessKey(readiness: MachineReadiness, locations: readonly Location[]): string {
	const machines = [...new Set(locations.map(({ machine }) => machine))].sort();
	return JSON.stringify(machines.map((machine) => readiness.get(machine)));
}

function disabledKey(disabled: BrowserInput["disabled"]): string {
	return BROWSER_SWITCHES.filter((name) => disabled.includes(name)).join(",");
}

export async function searchAvailable(
	runtime: Pick<EnvBrowserRuntime, "hasWebSearchProvider">,
	locations: readonly Location[],
	resolve: (location: Location, context: Context) => Promise<ExecutionEnv | undefined> | undefined,
	context: Context,
): Promise<boolean> {
	context.abortSignal?.throwIfAborted();
	if (locations.length === 0) {
		return false;
	}
	const probes = withCancel(context);
	const found = Promise.withResolvers<boolean>();
	const pending = locations.map(async (location) => {
		try {
			const env = await resolve(location, probes.context);
			probes.context.abortSignal?.throwIfAborted();
			if (!env) {
				return;
			}
			const capabilities = await searchCapabilities(env, probes.context);
			probes.context.abortSignal?.throwIfAborted();
			if (
				await runtime.hasWebSearchProvider(
					env,
					location.folder === "" ? env.cwd : location.folder,
					capabilities,
					probes.context,
				)
			) {
				found.resolve(true);
			}
		} catch {
			// An unavailable location does not rule out any of the others.
		}
	});
	try {
		const visible = await awaitWithContext(
			Promise.race([found.promise, Promise.all(pending).then(() => false)]),
			context,
		);
		context.abortSignal?.throwIfAborted();
		return visible;
	} catch (error) {
		context.abortSignal?.throwIfAborted();
		throw error;
	} finally {
		probes.cancel();
	}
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
			onOutput: (text, _ctx, info?: { stream: string }) => {
				if (info?.stream === "stdout") {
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

type SearchRevision = {
	ref: Held["ref"];
	open: OpenHarness | undefined;
	key: string;
};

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
		const current = () => currentUse(nearest);
		const calls = new AsyncLocalStorage<Call>();
		const available = self.writable(false);
		const machineReadiness = self.writable<MachineReadiness>(new Map());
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
				try {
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
				} catch (error) {
					unregister();
					throw error;
				}
			},
			async ({ runtime, unregister }) => {
				try {
					await runtime.dispose();
				} finally {
					unregister();
				}
			},
		);
		let probeSequence = 0;
		let revision: SearchRevision | undefined;
		let watchOwner: symbol | undefined;
		let probe: { cancel: () => void; done: Promise<void> } | undefined;
		let probeLifetime: Context | undefined;
		// The writable can be sealed before the harness stops its give.
		self.onLive((context) => {
			probeLifetime = context;
			return untilAborted(context);
		});
		function cancelProbe() {
			probeSequence++;
			probe?.cancel();
			probe = undefined;
		}
		function probeSearch(open: OpenHarness, locations: readonly Location[]): Promise<void> {
			if (probe !== undefined) {
				return probe.done;
			}
			if (probeLifetime === undefined || probeLifetime.abortSignal?.aborted === true) {
				return Promise.resolve();
			}
			const sequence = ++probeSequence;
			const { context, cancel } = withCancel(probeLifetime);
			const discover = async () => {
				try {
					const visible = await searchAvailable(
						opened.value.runtime,
						locations.filter(({ machine }) => {
							const readiness = machineReadiness.value.get(machine);
							return readiness === undefined || readiness === "live:ready";
						}),
						(location, child) => open.env(location, child),
						context,
					);
					if (context.abortSignal?.aborted !== true && sequence === probeSequence) {
						available.set(visible);
					}
				} catch (error) {
					if (context.abortSignal?.aborted !== true) {
						throw error;
					}
				} finally {
					if (sequence === probeSequence) {
						probe = undefined;
					}
				}
			};
			const done = discover();
			probe = { cancel, done };
			return done;
		}
		thingHarness(self, Machine, (things) => {
			machineReadiness.set(readinessOf(things));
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
				revision = undefined;
				cancelProbe();
				return {};
			}
			const disabled = use.disabled.value;
			const runtime = opened.value.runtime;
			const tools: DirectTool[] = [];
			function add(tool: Tool, source: Held) {
				const check = () => checkAccess(tool, source, nearest);
				tools.push(
					guarded(tool, source, async (args, api, context) => {
						check();
						const env = api.env;
						if (!env) {
							throw new Error("Choose a machine to use the browser.");
						}
						const cwd =
							"cwd" in api && typeof api.cwd === "string" && api.cwd.length > 0
								? api.cwd
								: ((await api.agent(context)).cwd ?? env.cwd);
						if (tool === "browser") {
							const capabilities = await machineCapabilities(
								env,
								context,
								processes.value,
								fetches.value,
							);
							return calls.run({ ...check(), env, cwd, context }, async () =>
								codeModeReply(
									await runtime.executeBrowser(args, {
										api,
										context,
										cwd,
										capabilities: { ...capabilities, envVars: searchEnv(env) },
									}),
								),
							);
						}
						const capabilities = {
							...(await searchCapabilities(env, context)),
							fetcher: fetches.value.fetch(env, context),
						};
						const configured = await calls.run({ ...check(), env, cwd, context }, () =>
							runtime.hasWebSearchProvider(env, cwd, capabilities, context),
						);
						const admitted = check();
						if (!configured) {
							throw forbidden("Web search isn’t set up on this machine.");
						}
						return calls.run({ ...admitted, env, cwd, context }, async () => {
							return forTranscript(
								await runtime.executeWebSearch(args, { api, context, capabilities, cwd }),
							);
						});
					}),
				);
			}
			const open = harness.value;
			const candidates = uniqueLocations(open?.locations.value);
			const locations = [...candidates.values()];
			const key = JSON.stringify([
				disabledKey(disabled),
				use.searchProvider.value,
				[...candidates.keys()].sort(),
				readinessKey(machineReadiness.value, locations),
			]);
			const changed = revision?.ref !== held.ref || revision.open !== open || revision.key !== key;
			if (changed) {
				revision = { ref: held.ref, open, key };
				cancelProbe();
				available.set(false);
			}
			const searches = allowed(use, "web_search");
			if (allowed(use, "browser")) {
				add("browser", held);
			}
			if (searches && available.value) {
				add("web_search", held);
			}
			const watch = againAll(
				againWhen([use.defaultMode, use.sharedProfile], (value) => value),
				againWhen([use.disabled], disabledKey),
				againWhen([use.searchProvider], (value) => value),
				againWhen([harness], (value) => value),
				...(open === undefined ? [] : [againWhen([open.locations], locationsKey)]),
				againWhen([machineReadiness], (value) => readinessKey(value, locations)),
				againWhen([available], (value) => value),
			);
			const given = revision;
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
					const owner = Symbol();
					watchOwner = owner;
					const stopWatches = watch(refresh);
					if (changed && open !== undefined && searches) {
						void probeSearch(open, locations).catch(() => undefined);
					}
					return () => {
						stopWatches();
						// The host attaches the new give before stopping the previous one.
						if (watchOwner === owner) {
							watchOwner = undefined;
							revision = undefined;
							cancelProbe();
						}
					};
				},
				ready: async (context: Context) => {
					context.abortSignal?.throwIfAborted();
					if (given === revision && open !== undefined && searches) {
						await awaitWithContext(probeSearch(open, locations), context);
					}
				},
			};
		});
	});
});
