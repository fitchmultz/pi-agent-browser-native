import assert from "node:assert/strict";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createHost, defineFacet as hostFacet } from "@earendil-works/chord";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ExecutionError, FileError } from "@earendil-works/pi-durable/env";
import {
	BACKGROUND_CONTEXT as context,
	awaitWithContext,
	collectedByKey,
	collectedByPlugin,
	contribute,
	defineFacet,
	type InterfaceRef,
	type PiRoamPrincipal,
	type RefState,
	Session,
	type Watchable,
	type Writable,
	until,
	Workspace,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, MachineFetches } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	type HarnessPart,
	HeldThings,
	type HeldThing,
	type InterfaceHeld,
	type OpenHarness,
	type SessionObjects,
	InterfaceHarnessParts,
	KindTools,
	SessionHarness,
	ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import type { NestedCall, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { createElement as h } from "react";
import * as durable from "../../dist/durable/index.js";
import { AgentBrowserKind as Kind, DEFAULTS } from "../../roam/contract.ts";
import browserWorker, { searchAvailable } from "../../roam/worker.ts";
import { installedTool } from "../../node_modules/@earendil-works/pi-roam/dist/plugins/harness/installed-tool.js";
import {
	browserCard,
	card,
	fixture,
	loopback,
	machines,
	name,
	page,
	Remote,
	root,
	session,
	words,
	world,
} from "../roam-plugin-fixtures.ts";

function environment(t: TestContext, values: Record<string, string | undefined>) {
	function apply(key: string, value: string | undefined) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	for (const [key, value] of Object.entries(values)) {
		const previous = process.env[key];
		t.after(() => apply(key, previous));
		apply(key, value);
	}
}

function unusedHarnessField(): never {
	throw new Error("Unused test harness field");
}

type MachineControl = {
	readonly name: Writable<string>;
	readonly status: Writable<"ready" | "unavailable">;
	readonly state: Writable<RefState>;
	readonly locations: Writable<OpenHarness["locations"]["value"]>;
	readonly env: sdk.NodeExecutionEnv;
	readonly watched: {
		readonly name: Watchable<string>;
		readonly status: Watchable<"ready" | "unavailable">;
	};
};

async function packagedBrowser(t: TestContext) {
	const dir = await fixture(t);
	const config = join(dir, "config.json");
	environment(t, {
		HOME: dir,
		TMPDIR: dir,
		EXA_API_KEY: "fixture",
		BRAVE_API_KEY: undefined,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: config,
		PI_AGENT_BROWSER_CONFIG: undefined,
	});
	// As installed: the host's API is outside the plugin source root, beside the consumer package.
	const packageDir = join(dir, "package");
	const plugin = join(packageDir, "roam");
	await cp(root, plugin, { recursive: true });
	await cp(join(root, "../package.json"), join(packageDir, "package.json"));
	await cp(join(root, "../src"), join(packageDir, "src"), { recursive: true });
	return { packageDir, plugin, dir, config };
}

async function loadedWorker(
	t: TestContext,
	resolveEnv?: (
		env: sdk.NodeExecutionEnv,
		...args: Parameters<OpenHarness["env"]>
	) => ReturnType<OpenHarness["env"]>,
) {
	const { plugin, dir, config } = await packagedBrowser(t);
	const machine = machines(dir);
	let machineControl: MachineControl | undefined;
	const facet = defineFacet((host) => {
		host.serve(MachineProcesses, { compose: () => machine.processes });
		host.serve(MachineFetches, { compose: () => machine.fetches });
		host.serve(SessionHarness, { compose: (table) => table[0]?.value });
		contribute(host, "test.harness", (self) => {
			const env = new sdk.NodeExecutionEnv({ cwd: dir });
			const machineName = self.writable("Local");
			const machineStatus = self.writable<"ready" | "unavailable">("ready");
			const machineRefState = self.writable<RefState>({ kind: "live" });
			const locationValues = self.writable<OpenHarness["locations"]["value"]>({
				[kit.ROOT_CONVERSATION]: {
					machine: kit.ids.thing("local", Machine),
					folder: kit.ids.folder(dir),
				},
			});
			machineControl = {
				name: machineName,
				status: machineStatus,
				state: machineRefState,
				locations: locationValues,
				env,
				watched: {
					name: self.derive([machineName], ([value]) => value),
					status: self.derive([machineStatus], ([value]) => value),
				},
			};
			const locations = self.derive([locationValues], ([value]) => value);
			self.contribute(SessionHarness, {
				get durable(): OpenHarness["durable"] {
					return unusedHarnessField();
				},
				closing: false,
				get deadline(): OpenHarness["deadline"] {
					return unusedHarnessField();
				},
				get active(): OpenHarness["active"] {
					return unusedHarnessField();
				},
				objects: undefined,
				location: async () => undefined,
				locations,
				env: async (at, ctx) => (resolveEnv === undefined ? env : resolveEnv(env, at, ctx)),
				ready: async () => {},
				submit: () => unusedHarnessField(),
			} satisfies OpenHarness);
		});
		host.serve(InterfaceHarnessParts, {
			compose: (table, ctx) =>
				collectedByPlugin(table, (part) => part.interface.name, ctx.report.bind(ctx)),
		});
		host.serve(ThingHarnessParts, {
			compose: (table, ctx) => collectedByKey(table, (part) => part.kind, ctx.report.bind(ctx)),
		});
		host.serve(KindTools, {
			compose: (table, ctx) => collectedByKey(table, (entry) => entry.kind, ctx.report.bind(ctx)),
		});
	});
	const start = () =>
		kit.testPlugin(
			plugin,
			{ kind: "worker", session, stubs: [{ name: "test.machine", facet }] },
			context,
		);
	return {
		machine,
		start,
		dir,
		config,
		control: () => {
			if (machineControl === undefined) {
				throw new Error("The worker test harness has not loaded");
			}
			return machineControl;
		},
	};
}

async function sessionWorker(host: kit.TestServer, packageDir: string) {
	const environments = fileURLToPath(
		new URL("../../node_modules/@earendil-works/pi-roam/plugins/environments/", import.meta.url),
	);
	const machine = await host.host.root(async (ctx) => {
		const device = await ctx.get(OneThing, { kind: ThisDevice.name });
		return kit.ids.thing(await until(device.thing, (id) => id !== "", ctx), ThisDevice);
	}, context);
	return kit.testHarness(
		host,
		{
			plugins: [packageDir, environments],
			location: { machine, folder: kit.ids.folder(host.home) },
		},
		context,
	);
}

await test("the session offers one script-only browser on its first request and withdraws it with the holding", async (t) => {
	const { packageDir } = await packagedBrowser(t);
	const host = await kit.testServer({ plugins: [packageDir, kit.TEST_MODEL_PROVIDER] }, context);
	try {
		const worker = await sessionWorker(host, packageDir);
		try {
			const open = await worker.harness(context);
			const conversation = await open.durable.root(context);
			worker.respond([
				sdk.fauxAssistantMessage(
					sdk.fauxToolCall("codemode", {
						code: `const namespace = "fitchmultz__agent_browser";
							text(await api(namespace));
							return (await describeNamespace(namespace)).instructions;`,
					}),
					{ stopReason: "toolUse" },
				),
				sdk.fauxAssistantMessage("done"),
			]);
			await worker.ask("Inspect the browser", context);
			const docs = worker.results()[0]?.text ?? "";
			assert.match(docs, /tools\.agent_browser\(args:/u);
			assert.match(docs, /snapshot -i/u);
			assert.match(docs, /batch --bail/u);
			assert.match(docs, /result\.images.*image\(block\)/u);
			const sections = worker.sections();
			assert.match(sections.get("codemode") ?? "", /fitchmultz__agent_browser:/u);
			assert.match(sections.get("agent-browser") ?? "", /agent_browser_web_search/u);
			assert.doesNotMatch(
				sections.get("agent-browser") ?? "",
				/fitchmultz__agent_browser|\/browser-auth/u,
			);
			const agent = await conversation.agent(context);
			const names = (tools: typeof agent.callable) =>
				tools.map((tool) => tool.name).filter((key) => key.startsWith("agent_browser"));
			assert.deepEqual(names(agent.tools), ["agent_browser_web_search"]);
			assert.deepEqual(names(agent.callable), ["agent_browser", "agent_browser_web_search"]);
			const holding = (await worker.host.registry(HeldThings, context)).value;
			assert.ok(holding && open.objects);
			const declaration = (await worker.host.registry(KindTools, context)).value.get(
				Kind.name,
			)?.value;
			assert.ok(declaration);
			const tools = { tools: declaration.tools(open.objects) };
			assert.deepEqual(kit.toolNames(tools), ["config", "configure", "switch"]);
			const activeSession = (await worker.host.registry(sdk.WorkerRuntime, context)).value.session;
			const things = await kit.thingsStore(host.host, context);
			const { person } = await kit.owner(host, context);
			const by = { kind: "person", person } as const;
			const thing = await things.make(
				{
					workspace: activeSession,
					name: "Test browser",
					kind: Kind.name,
					input: DEFAULTS,
					by,
				},
				context,
			);
			await things.setRole(
				{
					workspace: activeSession,
					thing,
					party: { kind: "agent", session: activeSession },
					role: "admin",
					by,
					source: by,
				},
				context,
			);
			const chordContext = sdk.withChordHost(worker.host, context);
			const run = async (tool: string, args: object = {}): Promise<unknown> =>
				JSON.parse(await kit.runTool(tools, tool, { thing, ...args }, chordContext));
			assert.deepEqual(await run("config"), DEFAULTS);
			assert.deepEqual(
				await run("configure", { change: { sharedProfile: " Test", searchProvider: "off" } }),
				{ thing },
			);
			assert.deepEqual(await run("switch", { change: { tool: "web_search", on: true } }), []);
			assert.deepEqual(await run("config"), { ...DEFAULTS, sharedProfile: "Test" });
			// End the real session pair, not just an individual browser grant.
			holding.agent.release();
			await nextTurn();
			assert.equal(open.objects, undefined);
			const withdrawn = await conversation.agent(context);
			assert.deepEqual(names(withdrawn.tools), []);
			assert.deepEqual(names(withdrawn.callable), []);
			assert.deepEqual(worker.errors, []);
		} finally {
			await worker.close(context);
		}
	} finally {
		await host.close(context);
	}
});

await test("closing a worker with browser tools installed reports no harness errors", async (t) => {
	const { packageDir } = await packagedBrowser(t);
	const host = await kit.testServer({ plugins: [packageDir, kit.TEST_MODEL_PROVIDER] }, context);
	try {
		const worker = await sessionWorker(host, packageDir);
		const errors = t.mock.method(console, "error");
		try {
			const open = await worker.harness(context);
			await open.ready(context);
			const conversation = await open.durable.root(context);
			const agent = await conversation.agent(context);
			assert.ok(agent.callable.some((tool) => tool.name === "agent_browser_web_search"));
		} finally {
			await worker.close(context);
		}
		assert.equal(errors.mock.callCount(), 0);
		assert.deepEqual(worker.errors, []);
	} finally {
		await host.close(context);
	}
});

function browserPart(
	value: unknown,
): value is (held: readonly HeldThing<typeof Kind>[], objects: SessionObjects) => HarnessPart {
	return typeof value === "function";
}

type MachineHarness = (
	held: readonly InterfaceHeld<typeof Machine>[],
	objects: SessionObjects,
) => HarnessPart;

function machinePart(value: unknown): value is MachineHarness {
	return typeof value === "function";
}

function followPart(give: () => HarnessPart, onGive: (part: HarnessPart) => void) {
	let stop: (() => void) | undefined;
	const refresh = () => {
		const part = give();
		const before = stop;
		stop = part.again?.(refresh);
		before?.();
		onGive(part);
	};
	refresh();
	return () => stop?.();
}

for (const starts of [false, true]) {
	await test(`the worker releases its end callback after ${starts ? "normal disposal" : "failed initialization"}`, async () => {
		const host = createHost({
			address: Session({ session }),
			principal: { kind: "worker", session } as const,
			onError: () => {},
		});
		const ended = new Set<Parameters<sdk.WorkerRuntime["atEnd"]>[0]>();
		const registered = Promise.withResolvers<undefined>();
		const unregistered = Promise.withResolvers<undefined>();
		const runtimeStub = defineFacet((registries) => {
			registries.serve(sdk.WorkerRuntime, {
				compose: () => ({
					session: starts ? session : kit.ids.session(""),
					get host(): never {
						return unusedHarnessField();
					},
					get store(): never {
						return unusedHarnessField();
					},
					get images(): never {
						return unusedHarnessField();
					},
					dir: "",
					idleMs: 0,
					codemode: { worker: undefined },
					ending: false,
					close: () => {},
					end: () => {},
					atEnd: (step) => {
						ended.add(step);
						registered.resolve(undefined);
						return () => {
							ended.delete(step);
							unregistered.resolve(undefined);
						};
					},
				}),
			});
			registries.serve(MachineProcesses, { compose: () => machines().processes });
			registries.serve(MachineFetches, { compose: () => machines().fetches });
			registries.serve(SessionHarness, { compose: () => undefined });
			registries.serve(ThingHarnessParts, { compose: () => new Map() });
			registries.serve(InterfaceHarnessParts, { compose: () => new Map() });
			registries.serve(KindTools, { compose: () => new Map() });
		});
		try {
			type WorkerPrincipal = Extract<PiRoamPrincipal, { kind: "worker" }>;
			await host.load(
				[
					{ name: "test.runtime", facet: hostFacet<WorkerPrincipal>(runtimeStub.setup) },
					{ name, facet: hostFacet<WorkerPrincipal>(browserWorker.setup) },
				],
				context,
			);
			const deadline = kit.within("browser worker lifecycle", context);
			await awaitWithContext(registered.promise, deadline);
			if (starts) {
				assert.equal(ended.size, 1);
				await host.close(context);
			}
			await awaitWithContext(unregistered.promise, deadline);
			assert.equal(ended.size, 0);
		} finally {
			await host.close(context);
		}
	});
}

async function invoke(
	part: HarnessPart,
	location: string | sdk.NodeExecutionEnv,
	tool: "codemode" | "agent_browser_web_search",
	args: Record<string, string>,
	cwd?: string,
	restart?: { file: string; remote: boolean },
) {
	const models = sdk.createModels();
	const faux = sdk.fauxProvider({ provider: "roam-test", tokensPerSecond: 1_000_000 });
	models.setProvider(faux.provider);
	const registry = sdk.createRegistry();
	const sandbox = tool === "codemode" ? new sdk.CodemodeSandbox() : undefined;
	if (sandbox) {
		registry.install(sdk.createCodemodeExtension({ sandbox, models: false }));
	}
	const tools: NonNullable<sdk.Extension["tools"]> = part.tools ?? [];
	registry.install({
		name: Kind.name,
		tools: tools.map(installedTool),
		sections: part.prompt ?? [],
	});
	const Env = restart?.remote === true ? Remote : sdk.NodeExecutionEnv;
	const env = typeof location === "string" ? new Env({ cwd: location }) : location;
	const harness = await sdk.Harness.open(
		restart ? await openNodeSqliteStorage(restart.file) : new sdk.MemoryStorage(),
		{ models, registry, env: () => env },
		context,
	);
	try {
		const model = faux.getModel();
		const conversation = await harness.root(context, {
			agent: { cwd: cwd ?? env.cwd, model: { provider: model.provider, modelId: model.id } },
		});
		faux.setResponses([
			sdk.fauxAssistantMessage(sdk.fauxToolCall(tool, args), { stopReason: "toolUse" }),
			sdk.fauxAssistantMessage("done"),
		]);
		const submission = await conversation.submit({ type: "input", content: "run" }, context);
		await submission.wait(context);
		const doc = durable.createAgentBrowserStateDoc((definition) => sdk.defineDoc(definition));
		const saved = await harness.snapshot(doc, conversation.id, context);
		const entries = await conversation.entries({}, 100, undefined, context);
		const system = entries.items.find((item) => sdk.SystemEntry.is(item))?.model?.[0];
		const result = entries.items.find((item) => sdk.ToolResultEntry.is(item))?.model?.[0];
		assert.equal(result?.role, "toolResult");
		return {
			id: conversation.id,
			output: result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join(""),
			images: result.content.filter((block) => block.type === "image"),
			details: result.details,
			sections: system?.role === "system" ? system.sections : undefined,
			state: durable.parseLogicalState(saved?.state),
		};
	} finally {
		await harness.close(context);
		await sandbox?.close();
	}
}

async function assertMatchesDurableTools(part: HarnessPart, sessionId: string) {
	const extension = durable.createAgentBrowserDurableExtension({
		sessionId,
		webSearch: { enabled: true },
	});
	try {
		for (const { execute: _execute, subject, ...tool } of extension.tools) {
			const actual = part.tools?.find((item) => item.name === tool.name);
			assert.partialDeepStrictEqual(actual, tool);
			assert.ok(typeof actual?.subject === "function");
			const sample =
				tool.name === "agent_browser"
					? { args: ["open", "https://example.org"] }
					: { query: "pi roam", provider: "exa" };
			assert.deepEqual(actual.subject(sample), subject(sample));
		}
	} finally {
		await extension.dispose();
	}
}

await test("real worker facet follows live switches, routes Durable calls to the machine, and disposes the browser", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", { ...DEFAULTS, defaultMode: "ephemeral" });
	const { machine, start, dir, config } = await loadedWorker(t);
	let beforeClosing: number;
	let worker = await start();
	async function currentPart() {
		const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
			Kind.name,
		)?.value;
		assert.ok(entry && entry.kind === Kind.name && browserPart(entry.part));
		return entry.part;
	}
	try {
		let part = await currentPart();
		await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
			const here = await ctx.get(Workspace, { workspace });
			const objects = {
				here,
				get agent(): never {
					throw new Error("no agent");
				},
				given: async (): Promise<never> => {
					throw new Error("no harness");
				},
			};
			const held = {
				thing,
				workspace,
				ref,
				depth: 0,
				kind: Kind.name,
				implements: AgentTools.name,
				granted: ref.granted,
			};
			const give = () => part([held], objects);
			let initial = give();
			assert.deepEqual(kit.toolNames(initial), ["agent_browser"]);
			await initial.ready?.(ctx);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser", "agent_browser_web_search"]);
			initial = give();
			delete process.env["EXA_API_KEY"];
			await initial.ready?.(ctx);
			const disconnected = give();
			assert.deepEqual(kit.toolNames(disconnected), ["agent_browser"]);
			process.env["EXA_API_KEY"] = "fixture";
			await disconnected.ready?.(ctx);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser", "agent_browser_web_search"]);
			assert.deepEqual(kit.toolNames(part([], objects)), []);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser"]);
			await give().ready?.(ctx);
			initial = give();
			await assertMatchesDurableTools(initial, session);
			const stdin = "document.title";
			const file = join(dir, "session.sqlite");
			const evaluate = {
				code: `return await tools.agent_browser({ args: ["eval", "--stdin"], stdin: ${JSON.stringify(stdin)} });`,
			};
			const local = { file, remote: false };
			const first = await invoke(initial, dir, "codemode", evaluate, dir, local);
			assert.equal(
				first.sections?.["agent-browser"],
				[
					"<agent-browser>",
					durable.BROWSER_PROMPT_SNIPPET,
					...durable.BROWSER_PROMPT_GUIDELINES,
					durable.WEB_SEARCH_PROMPT_SNIPPET,
					...durable.WEB_SEARCH_PROMPT_GUIDELINES,
					"</agent-browser>",
				].join("\n"),
			);
			assert.match(first.output, /Browser fixture/u);
			assert.doesNotMatch(first.output, /"images":/u);
			assert.equal(first.state?.sessionNamespace, session);
			assert.deepEqual(machine.writes, [stdin]);
			const browserOnly = await invoke(disconnected, dir, "codemode", { code: "return 1;" }, dir);
			assert.equal(
				browserOnly.sections?.["agent-browser"],
				[
					"<agent-browser>",
					durable.BROWSER_PROMPT_SNIPPET,
					...durable.BROWSER_PROMPT_GUIDELINES,
					"</agent-browser>",
				].join("\n"),
			);
			await worker.close(context);
			worker = await start();
			part = await currentPart();
			initial = give();
			await initial.ready?.(ctx);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser", "agent_browser_web_search"]);
			initial = give();
			const project = join(dir, "project");
			await mkdir(project);
			const shot = "project/page.png";
			const png =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
			await writeFile(join(dir, shot), Buffer.from(png, "base64"));
			const screenshot = (path: string) => ({
				code: `const result = await tools.agent_browser({ args: ["screenshot", ${JSON.stringify(path)}] });
					for (const block of result.images) image(block);
					return result.screenshotPath;`,
			});
			const relative = await invoke(initial, dir, "codemode", screenshot("page.png"), project);
			assert.deepEqual(
				relative.images,
				[{ type: "image", data: png, mimeType: "image/png" }],
				relative.output,
			);
			await writeFile(join(project, "second.png"), Buffer.from(png, "base64"));
			const batch = [
				"batch",
				JSON.stringify([
					["screenshot", "page.png"],
					["screenshot", "second.png"],
				]),
			];
			const images = await invoke(
				initial,
				dir,
				"codemode",
				{
					code: `const result = await tools.agent_browser({ args: ${JSON.stringify(batch)} });
					for (const block of result.images) image(block);
					return result.images.length;`,
				},
				project,
			);
			assert.deepEqual(images.images, [relative.images[0], relative.images[0]], images.output);
			const moved = { file, remote: true };
			const image = await invoke(initial, dir, "codemode", screenshot(shot), dir, moved);
			assert.equal(image.id, first.id);
			assert.match(image.output, /project\/page\.png/u);
			assert.equal(image.state?.rootId, first.state.rootId);
			assert.equal(image.state.lastMachineId, "remote");
			assert.equal(image.state.routeGeneration, first.state.routeGeneration + 1);
			assert.deepEqual(
				image.images,
				[{ type: "image", data: png, mimeType: "image/png" }],
				image.output,
			);
			await writeFile(
				config,
				JSON.stringify({ webSearch: { exaApiKey: "!test -f page.png && printf fixture" } }),
			);
			delete process.env["EXA_API_KEY"];
			assert.ok(machine.calls.some((argv) => argv.includes("--session") && argv.includes("eval")));
			const query = { query: "fixture", searchType: "auto" };
			const search = await invoke(initial, dir, "agent_browser_web_search", query, project);
			assert.match(search.output, /Search fixture/u);
			assert.equal(
				search.sections?.["agent-browser"],
				[
					"<agent-browser>",
					durable.WEB_SEARCH_PROMPT_SNIPPET,
					...durable.WEB_SEARCH_PROMPT_GUIDELINES,
					"</agent-browser>",
				].join("\n"),
			);
			assert.match(machine.requests[0] ?? "", /exa\.ai/u);
			await writeFile(
				config,
				JSON.stringify({
					webSearch: {
						exaApiKey: "!printf secret-on-stderr >&2; printf secret-on-stdout; exit 7",
					},
				}),
			);
			const failedSearch = await invoke(initial, dir, "agent_browser_web_search", query, project);
			assert.match(failedSearch.output, /Could not resolve EXA_API_KEY/u);
			assert.doesNotMatch(failedSearch.output, /secret-on-|is not configured|isn’t set up/u);
			assert.equal(machine.requests.length, 1);
			await writeFile(config, JSON.stringify({ webSearch: { enabled: false } }));
			const blocked = await invoke(initial, dir, "agent_browser_web_search", { query: "blocked" });
			assert.match(blocked.output, /isn’t set up/u);
			assert.equal(machine.requests.length, 1);

			const refreshed = Promise.withResolvers<boolean>();
			const stop = initial.again?.(() => refreshed.resolve(true));
			try {
				await store.setSettings({ thing, change: { searchProvider: "off" } }, ctx);
				await refreshed.promise;
			} finally {
				stop?.();
			}
			await kit.refused(kit.runTool(initial, "agent_browser_web_search", {}, ctx));
			assert.deepEqual(kit.toolNames(give()), ["agent_browser"]);
			await t.test(
				"browser calls honor mode changes and revocation during machine setup",
				async () => {
					const duringSetup = (change: () => Promise<unknown>) => {
						const env = new sdk.NodeExecutionEnv({ cwd: dir });
						const resolve = env.absolutePath.bind(env);
						env.absolutePath = async (path, callContext) => {
							if (path === "~") {
								env.absolutePath = resolve;
								await change();
							}
							return resolve(path, callContext);
						};
						return invoke(give(), env, "codemode", {
							code: 'return await tools.agent_browser({ args: ["get", "title"] });',
						});
					};
					await store.setSettings({ thing, change: { defaultMode: "shared" } }, ctx);
					const switched = await duringSetup(() =>
						store.setSettings({ thing, change: { defaultMode: "ephemeral" } }, ctx),
					);
					assert.equal(switched.state?.mode, "ephemeral");
					const before = machine.calls.length;
					const revoked = await duringSetup(() =>
						store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx),
					);
					assert.match(revoked.output, /no longer available/u);
					assert.equal(machine.calls.length, before);
					await store.switchTool({ thing, change: { tool: "browser", on: true } }, ctx);
				},
			);
			for (const sharedProfile of ["work", ""]) {
				const home = join(dir, ".pi", "agent-browser");
				const profile =
					sharedProfile === "" ? join(home, "profile") : join(home, "profiles", sharedProfile);
				await mkdir(profile, { recursive: true });
				await writeFile(join(profile, "DevToolsActivePort"), "9888\n/devtools/browser/fixture");
				await store.setSettings({ thing, change: { defaultMode: "shared", sharedProfile } }, ctx);
				const getTitle = { code: 'return await tools.agent_browser({ args: ["get", "title"] });' };
				const shared = await invoke(give(), dir, "codemode", getTitle, dir, local);
				assert.match(shared.output, /Browser fixture/u);
				assert.ok(shared.state);
				assert.equal(shared.state.profile, sharedProfile === "" ? undefined : sharedProfile);
				if (sharedProfile !== "") {
					assert.ok(!machine.requests.includes(loopback + "close/target"));
					const sharedSession = shared.state.rootId;
					assert.ok(
						machine.calls.some((args) => args.includes(sharedSession) && args.includes("title")),
					);
					await store.setSettings({ thing, change: { defaultMode: "ephemeral" } }, ctx);
					const fresh = await invoke(give(), dir, "codemode", getTitle, dir, local);
					assert.ok(fresh.state);
					const sessionName = fresh.state.activeFreshSession;
					assert.ok(sessionName !== undefined);
					assert.notEqual(sessionName, sharedSession);
					const dispatched = machine.calls.findLast((args) => args.includes("title"));
					assert.ok(dispatched);
					assert.ok(dispatched.includes(sessionName));
					assert.equal(fresh.state.tabMarker, undefined);
					assert.equal(fresh.state.profile, undefined);
					assert.ok(machine.requests.includes(loopback + "close/target"));
					assert.ok(
						machine.calls.some((args) => args.includes(sharedSession) && args.includes("close")),
					);
				}
			}
			assert.ok(machine.requests.includes(loopback + "version"));
			assert.ok(machine.requests.includes(loopback + "list"));
			await store.switchTool({ thing, change: { tool: "manage", on: false } }, ctx);
			await store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx);
			await kit.refused(kit.runTool(initial, "agent_browser", {}, ctx));
			assert.equal(give().kindTools, "withheld");
			assert.deepEqual(kit.toolNames(give()), []);
			await store.switchTool({ thing, change: { tool: "browser", on: true } }, ctx);
			const before = give();
			const overrideWorkspace = await n.workspace(session);
			const override = await n.thingIn(overrideWorkspace, "Nearest", {
				...DEFAULTS,
				sharedProfile: "nearest",
			});
			await n.holding(
				{ kind: "worker", session },
				overrideWorkspace,
				override,
				async (overrideRef) => {
					const switched = part(
						[
							held,
							{
								...held,
								workspace: overrideWorkspace,
								thing: override,
								ref: overrideRef,
								granted: overrideRef.granted,
							},
						],
						objects,
					);
					assert.deepEqual(kit.toolNames(switched), ["agent_browser"]);
					await assert.rejects(
						kit.runTool(before, "agent_browser", {}, ctx),
						/settings no longer apply/u,
					);
				},
			);
			assert.deepEqual(kit.toolNames(part([], objects)), []);
			await kit.refused(kit.runTool(before, "agent_browser", {}, ctx));
			const granted = give();
			assert.deepEqual(kit.toolNames(granted), ["agent_browser"]);
			await n.role(workspace, thing, { kind: "agent", session }, "none");
			await kit.refused(kit.runTool(granted, "agent_browser", {}, ctx));
		});
	} finally {
		beforeClosing = machine.cleanup.length;
		await worker.close(context);
	}
	assert.deepEqual(worker.errors, []);
	assert.ok(machine.cleanup.slice(beforeClosing).includes(loopback + "close/target"));
	assert.ok(machine.calls.some((argv) => argv.includes("close")));
});

await test("search rechecks settings after machine configuration and only reads secret stdout", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	const { start, dir, config, machine } = await loadedWorker(t);
	const fetch = t.mock.method(machine.fetches, "fetch");
	const worker = await start();
	t.after(() => worker.close(context));
	const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(entry && browserPart(entry.part));
	const part = entry.part;
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				return unusedHarnessField();
			},
			given: async () => unusedHarnessField(),
		};
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const give = () => part([held], objects);
		await give().ready?.(ctx);
		const read = withTicks(ref, "use");
		assert.ok(read);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const query = { query: "fixture" };
		const run = () => invoke(give(), env, "agent_browser_web_search", query);
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const readTextFile = env.readTextFile.bind(env);
		const gating = t.mock.method(
			env,
			"readTextFile",
			async (...[path, callContext]: Parameters<typeof env.readTextFile>) => {
				if (path === config) {
					entered.resolve(undefined);
					await release.promise;
				}
				return readTextFile(path, callContext);
			},
		);
		await writeFile(config, JSON.stringify({ webSearch: { exaApiKey: "!fixture" } }));
		const inFlight = run();
		try {
			await awaitWithContext(entered.promise, kit.within("remote config setup", ctx));
			await store.setSettings({ thing, change: { searchProvider: "off" } }, ctx);
			await until(
				read.searchProvider,
				(provider) => provider === "off",
				kit.within("search disabled", ctx),
			);
		} finally {
			release.resolve(undefined);
		}
		assert.match((await inFlight).output, /tool is no longer available/u);
		assert.deepEqual(machine.requests, []);
		assert.equal(fetch.mock.callCount(), 1, "search must not allocate a cleanup fetcher");
		gating.mock.restore();
		await store.setSettings({ thing, change: { searchProvider: "auto" } }, ctx);
		await until(
			read.searchProvider,
			(provider) => provider === "auto",
			kit.within("search restored", ctx),
		);
		delete process.env["EXA_API_KEY"];
		await give().ready?.(ctx);
		for (const outcome of ["timeout", "aborted", "empty", "stdout"] as const) {
			const command = t.mock.method(
				env,
				"exec",
				async (...[_command, options, callContext]: Parameters<typeof env.exec>) => {
					assert.equal(options?.timeout, 10);
					if (outcome === "timeout" || outcome === "aborted") {
						return {
							ok: false,
							error: new ExecutionError(outcome, "private command detail"),
						} as const;
					}
					assert.ok(options.onOutput);
					Reflect.apply(options.onOutput, undefined, ["unattributed", callContext]);
					options.onOutput("private stderr", callContext, { stream: "stderr" });
					if (outcome === "stdout") {
						options.onOutput("  fixture\n", callContext, { stream: "stdout" });
					}
					return { ok: true, value: { exitCode: 0 } } as const;
				},
			);
			try {
				const result = await run();
				assert.equal(command.mock.callCount(), 1);
				assert.doesNotMatch(result.output, /unattributed|private stderr|private command detail/u);
				if (outcome === "stdout") {
					assert.match(result.output, /Search fixture/u);
					assert.equal(machine.requests.length, 1);
				} else {
					assert.match(result.output, /secret command/u);
					assert.deepEqual(machine.requests, []);
				}
			} finally {
				command.mock.restore();
			}
		}
	});
});

await test("settled nested browser approval keeps its pending approval card", async (t) => {
	const { n, workspace } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", { ...DEFAULTS, defaultMode: "ephemeral" });
	const { start, dir } = await loadedWorker(t);
	const worker = await start();
	t.after(() => worker.close(context));
	const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(entry && entry.kind === Kind.name && browserPart(entry.part));
	const part = entry.part;
	const { render } = await page(t);
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				throw new Error("no agent");
			},
			given: async (): Promise<never> => {
				throw new Error("no harness");
			},
		};
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const initial = part([held], objects);
		await initial.ready?.(ctx);
		const result = await invoke(initial, dir, "codemode", {
			code: 'return await tools.agent_browser({ args: ["click", "@e3"] });',
		});
		assert.ok(durable.isRecord(result.details));
		const listed = result.details["calls"];
		assert.ok(Array.isArray(listed) && listed.length === 1);
		const call: unknown = listed[0];
		assert.ok(durable.isRecord(call));
		assert.equal(call["name"], "agent_browser");
		assert.equal(call["status"], "ok");
		assert.equal(call["args"], '{"args":["click","@e3"]}');
		assert.match(result.output, /Confirmation required/u);
		const subject = call["subject"];
		assert.ok(durable.isRecord(subject));
		assert.equal(subject["confirmationRequired"], true);
		assert.equal(subject["confirmationAction"], "click");
		assert.equal(subject["confirmationId"], "approval-3");
		assert.ok(typeof subject["confirmationMessage"] === "string");
		assert.match(subject["confirmationMessage"], /confirm approval-3.*deny approval-3/u);
		// A settled card fixture with only subject verifies the confirmation fallback.
		const nested: NestedCall = {
			...card({ kind: "object", value: { args: ["click", "@e3"] } }),
			toolCall: "call/c1",
			depth: 1,
			subject: {
				command: "click",
				confirmationRequired: true,
				confirmationAction: "click",
				confirmationId: "approval-3",
				confirmationMessage: subject["confirmationMessage"],
			},
		};
		const toolCall: ToolCall = { ...nested, output: "", images: [], diagnostics: [] };
		const label = browserCard.describe(nested);
		assert.equal(words(label), "Waiting for approval to run “click”");
		assert.notEqual(words(label), "Clicked an element");
		assert.equal(browserCard.hasResult(toolCall), true);
		assert.equal(
			words(browserCard.describe({ ...nested, subject: { command: "click" } })),
			"Clicked an element",
		);
		const html = render(h(browserCard.callDetail, { call: nested }));
		assert.match(html, /Waiting for approval/u);
		assert.match(html, /Action: click/u);
		assert.match(html, /confirm approval-3/u);
		assert.match(html, /did not run/u);
	});
});

await test("failed browser spills keep fallback text and in-budget structured data for code-mode callers", async (t) => {
	const { n, workspace } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", { ...DEFAULTS, defaultMode: "ephemeral" });
	const { start, dir } = await loadedWorker(t);
	const worker = await start();
	t.after(() => worker.close(context));
	const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(entry && entry.kind === Kind.name && browserPart(entry.part));
	const part = entry.part;
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				throw new Error("no agent");
			},
			given: async (): Promise<never> => {
				throw new Error("no harness");
			},
		};
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const initial = part([held], objects);
		await initial.ready?.(ctx);
		const blocker = join(dir, "unwritable-output");
		await writeFile(blocker, "blocks the output directory");
		const result = await invoke(initial, dir, "codemode", {
			code: `return await tools.agent_browser({ args: ["snapshot"], outputPath: ${JSON.stringify(join(blocker, "snapshot.txt"))} });`,
		});
		assert.match(result.output, /Could not save the full browser output/u);
		assert.match(result.output, /button/u);
		assert.ok(Buffer.byteLength(result.output) <= 52 * 1024, "fallback text must stay bounded");
		assert.doesNotMatch(result.output, /"outputPath"/u);
		const dataResult = await invoke(initial, dir, "codemode", {
			code: `const r = await tools.agent_browser({ args: ["get", "report"], outputPath: ${JSON.stringify(join(blocker, "report.json"))} });
				const report = r.data && r.data.report;
				return { hasData: r.data !== undefined, reportLength: report ? report.length : 0, text: r.text || "" };`,
		});
		assert.match(dataResult.output, /"hasData":true/u);
		assert.match(dataResult.output, /"reportLength":30720/u);
		assert.match(dataResult.output, /Could not save the full browser output/u);
	});
});

await test("search probes follow relevant revisions and stop with their give or worker", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	let resolved = 0;
	let pause: ((signal: AbortSignal) => Promise<sdk.ExecutionEnv | undefined>) | undefined;
	const { start, control } = await loadedWorker(t, async (env, _at, ctx) => {
		resolved++;
		assert.ok(ctx.abortSignal);
		return pause === undefined ? env : pause(ctx.abortSignal);
	});
	const worker = await start();
	t.after(() => worker.close(context));
	const kindEntry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(kindEntry && kindEntry.kind === Kind.name);
	const kindFn = kindEntry.part;
	if (!browserPart(kindFn)) {
		throw new Error("The browser harness part is not callable");
	}
	const browserHarness = kindFn;
	const machineEntry = (await worker.host.registry(InterfaceHarnessParts, context)).value
		.get(Machine.name)
		?.at(0)?.value;
	assert.ok(machineEntry);
	const machineFn = machineEntry.part;
	if (!machinePart(machineFn)) {
		throw new Error("The machine harness part is not callable");
	}
	const machineHarness: MachineHarness = machineFn;
	const machineThing = kit.ids.thing("local", Machine);
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				throw new Error("no agent");
			},
			given: async (): Promise<never> => {
				throw new Error("no harness");
			},
		};
		const signals = control();
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const heldMachine = {
			thing: machineThing,
			workspace,
			depth: 0,
			kind: kit.ids.kind("test.machine"),
			implements: Machine.name,
			granted: new Set(["work"]),
			ref: {
				name: signals.watched.name,
				status: signals.watched.status,
				state: signals.state,
				granted: new Set(["work"]),
				retry: () => {},
				release: () => {},
			} satisfies InterfaceRef<typeof Machine>,
		} satisfies InterfaceHeld<typeof Machine>;
		const give = () => browserHarness([held], objects);
		let heldMachines = [heldMachine];
		const publishMachines = () => machineHarness(heldMachines, objects);
		const stops = new Set<() => void>();
		let latest: HarnessPart = {};
		let observed = Promise.withResolvers<undefined>();
		const waitForTools = async (count: number) => {
			const deadline = kit.within(`browser exposes ${count} tools`, ctx);
			while (kit.toolNames(latest).length !== count) {
				await awaitWithContext(observed.promise, deadline);
			}
		};
		try {
			stops.add(followPart(publishMachines, () => {}));
			const stopBrowser = followPart(give, (part) => {
				latest = part;
				observed.resolve(undefined);
				observed = Promise.withResolvers<undefined>();
			});
			stops.add(stopBrowser);
			await waitForTools(2);
			const first = resolved;
			const duplicate = kit.ids.conversation("duplicate");
			signals.locations.set({
				...signals.locations.value,
				[duplicate]: {
					machine: machineThing,
					folder: kit.ids.folder(signals.env.cwd),
				},
			});
			const other = { ...heldMachine, thing: kit.ids.thing("unrelated", Machine) };
			heldMachines = [heldMachine, other];
			publishMachines();
			const refreshed = observed.promise;
			await store.setSettings(
				{ thing, change: { defaultMode: "ephemeral", sharedProfile: "Team" } },
				ctx,
			);
			await awaitWithContext(refreshed, kit.within("refresh-only settings", ctx));
			assert.equal(resolved, first);
			heldMachines = [heldMachine];
			signals.status.set("unavailable");
			await waitForTools(1);
			signals.status.set("ready");
			await waitForTools(2);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser", "agent_browser_web_search"]);
			const entered = Promise.withResolvers<AbortSignal>();
			const result = Promise.withResolvers<sdk.ExecutionEnv | undefined>();
			pause = (signal) => {
				entered.resolve(signal);
				return result.promise;
			};
			signals.locations.set({
				[kit.ROOT_CONVERSATION]: {
					machine: machineThing,
					folder: kit.ids.folder(join(signals.env.cwd, "changed")),
				},
			});
			const pending = await awaitWithContext(
				entered.promise,
				kit.within("moved location probe", ctx),
			);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser"]);
			const cancelled = new AbortController();
			const readiness = latest.ready?.(withAbortSignal(cancelled.signal, ctx));
			assert.ok(readiness);
			cancelled.abort();
			await assert.rejects(readiness);
			assert.equal(pending.aborted, false);
			const next = Promise.withResolvers<AbortSignal>();
			pause = (signal) => {
				next.resolve(signal);
				return new Promise(() => {});
			};
			await store.setSettings({ thing, change: { searchProvider: "exa" } }, ctx);
			const superseding = await awaitWithContext(
				next.promise,
				kit.within("provider change probe", ctx),
			);
			assert.equal(pending.aborted, true);
			result.resolve(signals.env);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser"]);
			stopBrowser();
			assert.equal(superseding.aborted, true);

			const closing = Promise.withResolvers<AbortSignal>();
			pause = (signal) => {
				closing.resolve(signal);
				return new Promise(() => {});
			};
			stops.add(followPart(give, () => {}));
			const outstanding = await awaitWithContext(closing.promise, kit.within("closing probe", ctx));
			await worker.close(context);
			// The object ends before the give's stop runs.
			assert.equal(outstanding.aborted, true);
		} finally {
			for (const stop of stops) {
				stop();
			}
		}
	});
});

await test("provider discovery skips offline machines and isolates remote environment credentials", async (t) => {
	const dir = await fixture(t);
	environment(t, { HOME: dir, EXA_API_KEY: "worker-only" });
	const env = new Remote({ cwd: dir });
	const at = { machine: kit.ids.thing("remote", Machine), folder: kit.ids.folder(dir) };
	const runtime = durable.createEnvBrowserRuntime({ sessionId: session });
	t.after(() => runtime.dispose());
	assert.equal(await searchAvailable(runtime, [at], async () => env, context), false);
	const config = join(dir, ".pi", "config", "pi-agent-browser-native");
	await mkdir(config, { recursive: true });
	await writeFile(
		join(config, "config.json"),
		JSON.stringify({ webSearch: { exaApiKey: "machine" } }),
	);
	let attempts = 0;
	assert.equal(
		await searchAvailable(
			runtime,
			[at, at],
			async () => {
				if (attempts++ === 0) {
					throw new Error("offline");
				}
				return env;
			},
			context,
		),
		true,
	);
});

await test("provider discovery uses HOME or an explicit config when the machine cannot expand tilde", async (t) => {
	const dir = await fixture(t);
	const home = join(dir, "home");
	const homeConfig = join(home, ".pi", "config", "pi-agent-browser-native");
	const explicitConfig = join(dir, "search.json");
	const providerConfig = JSON.stringify({ webSearch: { exaApiKey: "fixture" } });
	await mkdir(homeConfig, { recursive: true });
	await writeFile(join(homeConfig, "config.json"), providerConfig);
	await writeFile(explicitConfig, providerConfig);

	const at = { machine: kit.ids.thing("remote", Machine), folder: kit.ids.folder(dir) };
	const runtime = durable.createEnvBrowserRuntime({ sessionId: session });
	t.after(() => runtime.dispose());
	for (const [envVars, expected] of [
		[{}, false],
		[{ HOME: home }, true],
		[{ PI_AGENT_BROWSER_CONFIG: explicitConfig }, true],
	] as const) {
		const env = Object.assign(new Remote({ cwd: dir }), { env: envVars });
		const absolutePath = env.absolutePath.bind(env);
		t.mock.method(
			env,
			"absolutePath",
			async (...[path, ctx]: Parameters<typeof env.absolutePath>) =>
				path === "~"
					? { ok: false, error: new FileError("not_supported", "Cannot expand tilde") }
					: absolutePath(path, ctx),
		);
		assert.equal(await searchAvailable(runtime, [at], async () => env, context), expected);
	}
});

await test("provider discovery cancels losing locations and preserves caller aborts", async () => {
	const env = new Remote({ cwd: "/" });
	const slow = { machine: kit.ids.thing("slow", Machine), folder: kit.ids.folder("/slow") };
	const fast = { machine: kit.ids.thing("fast", Machine), folder: kit.ids.folder("/fast") };
	const pending = Promise.withResolvers<boolean>();
	const entered = Promise.withResolvers<AbortSignal>();
	const runtime = {
		hasWebSearchProvider: async (
			_env: unknown,
			cwd: string,
			_caps: unknown,
			ctx?: durable.DurableContext,
		) => {
			if (cwd === fast.folder) {
				// Both machine probes must be running before either can complete.
				await entered.promise;
				return true;
			}
			assert.ok(ctx?.abortSignal);
			entered.resolve(ctx.abortSignal);
			return pending.promise;
		},
	};
	const limit = kit.within("parallel discovery", context);
	assert.equal(await searchAvailable(runtime, [slow, fast], async () => env, limit), true);
	assert.equal((await entered.promise).aborted, true);
	pending.resolve(false);

	const waiting = Promise.withResolvers<undefined>();
	const finish = Promise.withResolvers<boolean>();
	const failed = searchAvailable(
		{
			hasWebSearchProvider: async () => {
				waiting.resolve(undefined);
				return finish.promise;
			},
		},
		[fast],
		async () => env,
		limit,
	);
	await awaitWithContext(waiting.promise, limit);
	finish.resolve(false);
	assert.equal(await failed, false);

	const abort = new AbortController();
	const cancelled = searchAvailable(
		runtime,
		[slow],
		() => new Promise(() => {}),
		withAbortSignal(abort.signal, context),
	);
	const reason = new Error("caller cancelled");
	abort.abort(reason);
	await assert.rejects(cancelled, (error) => error === reason);
});
