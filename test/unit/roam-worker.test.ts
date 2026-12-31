import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createHost, defineFacet as hostFacet } from "@earendil-works/chord";
import {
	BACKGROUND_CONTEXT as context,
	awaitWithContext,
	defineFacet,
	type PiRoamPrincipal,
	Session,
	until,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, MachineFetches } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	HeldThings,
	InterfaceHarnessParts,
	KindTools,
	SessionHarness,
	ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { AgentBrowserKind as Kind, DEFAULTS } from "../../roam/contract.ts";
import browserWorker from "../../roam/worker.ts";
import { machines, name, session } from "../roam-plugin-fixtures.ts";
import { loadedWorker, packagedBrowser, withBrowser } from "./roam-worker-test-support.ts";

async function sessionWorker(host: kit.TestServer, packageDir: string) {
	const environments = kit.builtInPlugin("environments");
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

await test("browser tools cannot outlive their switch, nearest settings, or grant", async (t) => {
	await withBrowser(t, DEFAULTS, async ({ n, workspace, thing, store, held, objects, ctx }) => {
		const { start } = await loadedWorker(t);
		const worker = await start();
		const part = await worker.browser();
		const give = () => part([held], objects);
		const stale = give();

		await store.switchTool({ thing, change: { tool: "manage", on: false } }, ctx);
		await store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx);
		const disabled = give();
		assert.equal(disabled.kindTools, "withheld");
		assert.deepEqual(kit.toolNames(disabled), []);
		await kit.refused(kit.runTool(stale, "agent_browser", {}, ctx));

		await store.switchTool({ thing, change: { tool: "browser", on: true } }, ctx);
		const previous = give();
		const overrideWorkspace = await n.workspace(session);
		const nearest = await n.thingIn(overrideWorkspace, "Nearest browser", {
			...DEFAULTS,
			sharedProfile: "nearest",
		});
		await n.holding({ kind: "worker", session }, overrideWorkspace, nearest, async (ref) => {
			const switched = part(
				[
					held,
					{ ...held, workspace: overrideWorkspace, thing: nearest, ref, granted: ref.granted },
				],
				objects,
			);
			assert.deepEqual(kit.toolNames(switched), ["agent_browser"]);
			await assert.rejects(
				kit.runTool(previous, "agent_browser", {}, ctx),
				/settings no longer apply/u,
			);
		});

		const granted = give();
		await n.role(workspace, thing, { kind: "agent", session }, "none");
		await kit.refused(kit.runTool(granted, "agent_browser", {}, ctx));
	});
});

function unsupported(): never {
	throw new Error("Unused worker runtime capability");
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
						return unsupported();
					},
					get store(): never {
						return unsupported();
					},
					get images(): never {
						return unsupported();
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
