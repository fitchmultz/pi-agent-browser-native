import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	createModels,
	fauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDoc,
	Harness,
	type Storage,
	type Conversation,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as adapter from "../../src/durable/index.js";
import { isJson } from "../../src/portable/browser-output.js";
import {
	argument,
	createFixtures,
	ok,
	plain,
	Remote,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";
import { Local } from "./durable-adapter-local-fixture.js";

await describe("Durable browser adapter", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

	const stateDoc: adapter.DurableStateDocHandle = {
		definition: { kind: adapter.LOGICAL_STATE_DOC_KIND, scope: "conversation" },
	};
	function stateApi(env: Local) {
		const document: { state?: adapter.JsonValue } = {};
		const api: adapter.DurableToolExecutionApi = {
			...env.context.api,
			async commit(change) {
				return change({ conversation: async (id) => ({ id }), doc: async () => document });
			},
		};
		return { document, api, execution: { ...env.context, api } };
	}
	function harnessSetup(env: NodeExecutionEnv, extension: adapter.AgentBrowserDurableExtension) {
		const models = createModels();
		const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
		models.setProvider(faux.provider);
		const registry = createRegistry();
		registry.install(extension);
		const model = faux.getModel();
		async function open(storage: Storage) {
			const harness = await Harness.open(storage, { models, registry, env: () => env }, context);
			const root = await harness.root(context, {
				agent: { model: { provider: model.provider, modelId: model.id } },
			});
			return { harness, root };
		}
		return { registry, faux, open };
	}
	async function conversationRun(conversation: Conversation): Promise<string> {
		const submission = await conversation.submit({ type: "input", content: "run" }, context);
		await submission.wait(context);
		const page = await conversation.entries({}, 100, undefined, context);
		return JSON.stringify(page.items);
	}
	function toolCall(args: string[]) {
		return fauxAssistantMessage(fauxToolCall("agent_browser", { args }), { stopReason: "toolUse" });
	}

	await test("Durable registers only configured tools, with replay and scheduling policies and matching guidance", (t) => {
		assert.throws(
			() => adapter.createAgentBrowserDurableExtension({ sessionId: "  " }),
			/sessionId/u,
		);
		const options = { sessionId: "a", env: { EXA_API_KEY: "example" } };
		for (const [settings, search] of [
			[{ sessionId: "a" }, false],
			[{ ...options, webSearch: false }, false],
			[{ sessionId: "a", webSearch: { enabled: true } }, true],
		] as const) {
			const tools = adapter.createAgentBrowserDurableTools(settings);
			t.after(() => tools.dispose());
			assert.deepEqual(
				tools.map(({ name }) => name),
				search ? ["agent_browser", "agent_browser_web_search"] : ["agent_browser"],
			);
		}
		const extension = adapter.createAgentBrowserDurableExtension(options);
		t.after(() => extension.dispose());
		const callable = extension.tools;
		const [browser, search] = callable;
		assert.ok(browser && search);
		assert.deepEqual(
			callable.map(({ name, executionMode, replay }) => [name, executionMode, replay]),
			[
				["agent_browser", "sequential", "unsafe"],
				["agent_browser_web_search", "parallel", "unsafe"],
			],
		);
		const section = extension.sections[0];
		assert.ok(section);
		const scriptsOnly = { tools: [{ name: "codemode" }], callable };
		const guidance = section.render({ agent: { tools: callable, callable } }, context);
		assert.ok(typeof guidance === "string");
		assert.match(guidance, /snapshot/u);
		assert.match(guidance, /agent_browser_web_search/u);
		assert.equal(section.render({ agent: scriptsOnly }, context), guidance);
		assert.equal(section.render({ agent: { tools: [], callable } }, context), undefined);
		assert.doesNotMatch(
			section.render({ agent: { ...scriptsOnly, callable: callable.slice(0, 1) } }, context) ?? "",
			/agent_browser_web_search/u,
		);

		const long = "\u0000".repeat(2000);
		const confirmed = browser.subject(
			{ args: ["click", long], profile: long },
			{
				structuredOutput: undefined,
				details: {
					confirmationRequired: true,
					confirmationAction: long,
					confirmationId: long,
					confirmationMessage: long,
				},
			},
		);
		assert.equal(confirmed["confirmationRequired"], true);
		for (const subject of [
			browser.subject({ args: ["open", long], profile: long }),
			confirmed,
			search.subject({ query: long }),
		]) {
			assert.ok(JSON.stringify(subject).length <= 1024);
		}
	});

	await test("durable subjects use whole surrogate pairs at both compaction boundaries", () => {
		for (const offset of [79, 99]) {
			const action = "a".repeat(offset) + "😀" + "z".repeat(200);
			const subject = adapter.browserSubject(
				{ args: ["click"] },
				{ details: { confirmationAction: action } },
			);
			assert.equal(subject["confirmationAction"], "a".repeat(79));
		}
	});

	await test("task-owned children share the owner, an ownerless history fork is independent even with rootSessionId", async (t) => {
		const env = new Local(await temp(t));
		const ext = adapter.createAgentBrowserDurableExtension({
			sessionId: "store",
			rootSessionId: "hint",
			mode: "ephemeral",
			profileRoot: env.cwd,
			processRunner: env.runner,
		});
		const setup = harnessSetup(env, ext);
		setup.registry.install({
			name: "family",
			tools: [
				{
					name: "child",
					description: "task-owned conversation",
					parameters: { type: "object", properties: {} },
					async execute(_args, api, ctx) {
						const id = await api.commit(
							async (tx) =>
								(await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } }))
									.id,
							ctx,
						);
						const child = await api.conversation(id, ctx);
						assert.ok(child);
						await (await child.submit({ type: "input", content: "child" }, ctx)).wait(ctx);
						return { output: [{ type: "text", text: "ready" }] };
					},
				},
			],
		});
		const { harness, root } = await setup.open(new MemoryStorage());
		try {
			setup.faux.setResponses([
				toolCall(["get", "title"]),
				fauxAssistantMessage(fauxToolCall("child", {}), { stopReason: "toolUse" }),
				toolCall(["get", "title"]),
				fauxAssistantMessage("child done"),
				fauxAssistantMessage("root done"),
			]);
			const history = await conversationRun(root);
			assert.match(history, /root done/u);
			const head = (await root.entries({}, 1, undefined, context)).items[0];
			assert.ok(head);
			const fork = await root.fork(head.id, { ownership: { kind: "ownerless" } }, context);
			setup.faux.setResponses([toolCall(["get", "title"]), fauxAssistantMessage("fork done")]);
			await conversationRun(fork);
			const sessions = env.calls
				.filter((c) => c.argv.includes("title"))
				.map((c) => argument(c.argv, "--session"));
			assert.equal(sessions.length, 3);
			assert.equal(sessions[0], sessions[1]);
			assert.notEqual(sessions[0], sessions[2]);
			const owner = await ext.runtime.resolveRootId(1);
			for (const identity of [
				{ sessionId: "store", rootSessionId: "other" },
				{ sessionId: "store:hint" },
			]) {
				assert.notEqual(await runtime(t, identity).resolveRootId(1), owner);
			}
		} finally {
			await harness.close(context);
			await ext.dispose();
		}
	});

	await test(
		"SQLite recovery marks an interrupted unsafe intent without repeating the browser command",
		{ timeout: 10_000 },
		async (t) => {
			const cwd = await temp(t);
			const env = new NodeExecutionEnv({ cwd });
			const started = Promise.withResolvers<undefined>();
			let calls = 0;
			const extension = adapter.createAgentBrowserDurableExtension({
				sessionId: "durable",
				mode: "ephemeral",
				profileRoot: cwd,
				processRunner: {
					run: async (_env, options) => {
						if (options.argv.includes("close")) {
							return ok({ closed: true });
						}
						calls++;
						const signal = options.signal;
						assert.ok(signal);
						started.resolve(undefined);
						await new Promise<void>((resolve) => {
							signal.addEventListener(
								"abort",
								() => {
									resolve();
								},
								{ once: true },
							);
						});
						return { ...ok(null), aborted: true };
					},
				},
			});
			const setup = harnessSetup(env, extension);
			const file = join(cwd, "harness.sqlite");
			let activeHarness: Harness | undefined;
			t.after(async () => {
				await activeHarness?.close(context);
				await extension.dispose();
			});
			const opened = await setup.open(await openNodeSqliteStorage(file));
			activeHarness = opened.harness;
			setup.faux.setResponses([toolCall(["click", "@e1"]), fauxAssistantMessage("Recovered")]);
			await opened.root.submit({ type: "input", content: "run" }, context);
			await started.promise;
			await activeHarness.close(context);
			activeHarness = undefined;
			const reopened = await setup.open(await openNodeSqliteStorage(file));
			activeHarness = reopened.harness;
			await activeHarness.waitForIdle(context);
			const history = await reopened.root.entries({}, 100, undefined, context);
			assert.match(JSON.stringify(history.items), /interrupted/iu);
			assert.equal(calls, 1);
		},
	);

	await test("two real MemoryStorage roots with ID 1 share one host without sharing a tab", async (t) => {
		const env = new Remote(await temp(t));
		const stores = await Promise.allSettled(
			["one", "two"].map(async (sessionId) => {
				const extension = adapter.createAgentBrowserDurableExtension({
					sessionId,
					processRunner: env.runner,
					fetcher: env.fetcher,
					profileRoot: env.profileRoot,
					stateDoc: adapter.createAgentBrowserStateDoc(defineDoc),
				});
				const setup = harnessSetup(env, extension);
				t.after(() => extension.dispose());
				const { harness, root } = await setup.open(new MemoryStorage());
				t.after(() => harness.close(context));
				assert.equal(root.id, ROOT_CONVERSATION_ID);
				setup.faux.setResponses([toolCall(["get", "title"]), fauxAssistantMessage("Done")]);
				assert.match(await conversationRun(root), /Page/u);
				return extension;
			}),
		);
		const extensions = stores.map((store) => {
			if (store.status === "rejected") {
				throw new Error("Harness failed", { cause: store.reason });
			}
			return store.value;
		});
		const [a, b] = extensions;
		assert.ok(a && b);
		assert.notEqual(a.getLogicalState()?.rootId, b.getLogicalState()?.rootId);
		assert.equal((await env.markerFiles()).length, 2);
		assert.equal(env.tabs.size, 2);
		await adapter.shutdownAgentBrowser(a);
		await a.dispose();
		assert.equal(env.tabs.size, 1);
		assert.equal(env.hostCloses, 0);
		await b.dispose();
		assert.equal(env.tabs.size, 0);
		assert.equal(env.hostCloses, 1);
	});

	await test("only committed logical state is visible, including a state loaded by resolveRootId", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { stateDoc });
		const { document, execution, api } = stateApi(env);
		const rootId = await r.resolveRootId(1);
		const initial = adapter.createInitialLogicalState({
			sessionNamespace: "store",
			rootId,
			mode: "shared",
			profile: "saved",
		});
		assert.ok(isJson(initial));
		document.state = initial;
		await r.resolveRootId(1, api);
		assert.deepEqual(r.getLogicalState(), initial);

		const failing: adapter.DurableToolExecutionApi = {
			...api,
			async commit(change) {
				const draft = { ...document };
				const outcome = await change({
					conversation: async (id) => ({ id }),
					doc: async () => draft,
				});
				if (draft.state !== document.state) {
					assert.deepEqual(r.getLogicalState(), initial);
					throw new Error("transaction rolled back");
				}
				return outcome;
			},
		};
		const reply = await r.executeBrowser({ args: ["--version"] }, { ...execution, api: failing });
		assert.equal(plain(reply), "transaction rolled back");
		assert.deepEqual(r.getLogicalState(), initial);
		success(await r.executeBrowser({ args: ["--version"] }, execution));
		assert.equal(r.getLogicalState()?.lastMachineId, env.id);
		assert.deepEqual(document.state, r.getLogicalState());
	});

	await test("global close clears persisted browser state and forgets closed bindings", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { mode: "ephemeral", stateDoc });
		const { document, execution } = stateApi(env);
		success(await r.executeBrowser({ args: ["get", "title"] }, execution));
		const before = r.getLogicalState();
		assert.ok(before?.activeFreshSession !== undefined);
		const populated = adapter.reduceLogicalState(before, {
			tabMarker: { sessionName: before.rootId, tabCount: 1, hasAttachedTab: true },
			approval: { id: "current", action: "click", machineId: env.id },
			expiredApprovalId: "expired",
		});
		assert.ok(isJson(populated));
		document.state = populated;
		success(
			await r.executeBrowser({ args: ["--session", "explicit", "close", "--all"] }, execution),
		);
		assert.equal(r.getLogicalState()?.approval?.id, "current");
		success(await r.executeBrowser({ args: ["close", "--all"] }, execution));
		const afterClose = r.getLogicalState();
		assert.ok(afterClose);
		for (const key of [
			"activeFreshSession",
			"tabMarker",
			"approval",
			"expiredApprovalId",
		] as const) {
			assert.equal(afterClose[key], undefined, key);
		}
		assert.deepEqual(document.state, afterClose);
		await r.dispose();
		assert.equal(env.calls.filter(({ argv }) => argv.includes("close")).length, 2);
	});
});
