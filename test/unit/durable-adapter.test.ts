import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	createModels,
	fauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	createRegistry,
	Harness,
	type Storage,
	type Conversation,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { compile } from "@earendil-works/pi-schema";
import * as adapter from "../../src/durable/index.js";
import { redactValue } from "../../src/portable/redact.js";
import { stringify } from "../../src/portable/browser-output.js";
import { hash } from "../../src/env/markers.js";

const fixtures = await mkdtemp(join(tmpdir(), "piab-durable-"));

function temp(t: TestContext): Promise<string> {
	return mkdtemp(join(fixtures, t.name.slice(0, 4) + "-"));
}
function result(data: unknown, exitCode = 0): adapter.BrowserProcessResult {
	return { stdout: JSON.stringify(data), stderr: "", aborted: false, timedOut: false, exitCode };
}
function ok(data: unknown): adapter.BrowserProcessResult {
	return result({ success: true, data });
}
function plain(r: adapter.DurableToolResult): string {
	const item = r.output[0];
	assert.ok(item?.type === "text");
	return item.text;
}
function success(r: adapter.DurableToolResult): Record<string, unknown> {
	assert.equal(r.isError, false, plain(r));
	assert.ok(adapter.isRecord(r.structuredOutput));
	return r.structuredOutput;
}
function argument(argv: readonly string[], name: string): string {
	const index = argv.indexOf(name);
	assert.ok(index >= 0);
	const value = argv[index + 1];
	assert.ok(value !== undefined);
	return value;
}
function requestUrl(input: string | URL | Request): string {
	if (typeof input === "string") {
		return input;
	}
	return input instanceof URL ? input.href : input.url;
}
class Local extends NodeExecutionEnv {
	readonly calls: adapter.BrowserProcessRunOptions[] = [];
	readonly context;
	response = () => ok({ title: "Page" });
	readonly runner: adapter.BrowserProcessRunner = {
		supportsStdin: true,
		run: async (env, options) => {
			assert.equal(env, this);
			this.calls.push(options);
			return options.argv.includes("close") ? ok({ closed: true }) : this.response();
		},
	};
	constructor(cwd: string) {
		super({ cwd });
		this.context = {
			api: { env: this, conversationId: 1 },
			context,
			capabilities: { processRunner: this.runner, profileRoot: join(cwd, "private") },
		};
	}
}
function runtime(t: TestContext, options: Partial<adapter.EnvBrowserOptions> = {}) {
	const instance = adapter.createEnvBrowserRuntime({ sessionId: "store", ...options });
	t.after(() => instance.dispose());
	return instance;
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

await test("requires a stable store namespace; exposes configured tools, bounded subjects, and active guidance", () => {
	for (const sessionId of ["", "  "]) {
		assert.throws(() => adapter.createAgentBrowserDurableExtension({ sessionId }), /sessionId/u);
	}
	const options = { sessionId: "a", env: { EXA_API_KEY: "example" } };
	const tools = adapter.createAgentBrowserDurableTools({ sessionId: "a" });
	assert.equal(tools.length, 1);
	assert.equal(tools[0]?.name, "agent_browser");
	const ext = adapter.createAgentBrowserDurableExtension(options);
	assert.equal(ext.tools[0]?.executionMode, "sequential");
	assert.equal(ext.tools[1]?.executionMode, "parallel");
	assert.deepEqual(
		ext.tools.map((tool) => tool.replay),
		["unsafe", "unsafe"],
	);
	const disabled = adapter.createAgentBrowserDurableTools({ ...options, webSearch: false });
	assert.equal(disabled.length, 1);
	const enabled = adapter.createAgentBrowserDurableTools({
		sessionId: "x",
		webSearch: { enabled: true },
	});
	assert.equal(enabled.length, 2);
	assert.equal(ext.sections[0]?.render({ agent: { tools: [] } }, context), undefined);
	assert.match(
		ext.sections[0]?.render({ agent: { tools: ext.tools } }, context) ?? "",
		/snapshot/u,
	);
	const long = "\u0000".repeat(2000);
	for (const subject of [
		ext.tools[0].subject({ args: ["open", long], profile: long }),
		ext.tools[1].subject({ query: long }),
	]) {
		assert.ok(JSON.stringify(subject).length <= 1024);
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
							(await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } })).id,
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
		assert.equal(sessions[0], "pi-root-" + hash(JSON.stringify(["store", "hint", "1"])));
		const other = runtime(t, { sessionId: "store:hint" });
		assert.notEqual(sessions[0], await other.resolveRootId(1));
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
		const started = Promise.withResolvers<boolean>();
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
					started.resolve(true);
					await new Promise<void>((resolve) => {
						options.signal?.addEventListener(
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
		const opened = await setup.open(await openNodeSqliteStorage(file));
		setup.faux.setResponses([toolCall(["click", "@e1"]), fauxAssistantMessage("Recovered")]);
		await opened.root.submit({ type: "input", content: "run" }, context);
		await started.promise;
		await opened.harness.close(context);
		const reopened = await setup.open(await openNodeSqliteStorage(file));
		try {
			await reopened.harness.waitForIdle(context);
			const history = await reopened.root.entries({}, 100, undefined, context);
			assert.match(JSON.stringify(history.items), /interrupted/iu);
			assert.equal(calls, 1);
		} finally {
			await reopened.harness.close(context);
			await extension.dispose();
		}
	},
);

await test("raw CLI preserves inspection and stateless args, derives batch timeout, routes bypass and rejects unsupported stdin", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	const stdin = '[["wait","120000"],["get","title"]]';
	const batch = { args: ["batch", "--bail"], sessionMode: "fresh", stdin };
	const noPipe = await r.executeBrowser(batch, { api: env.context.api, context });
	assert.match(plain(noPipe), /supportsStdin/u);
	const stdinEnv = Object.assign(env, { supportsStdin: true });
	const noPipeRunner = { ...env.runner, supportsStdin: false };
	const blocked = await r.executeBrowser(batch, {
		api: { conversationId: 1, env: stdinEnv },
		context,
		capabilities: { processRunner: noPipeRunner },
	});
	assert.match(plain(blocked), /supportsStdin/u);
	const missing = await r.executeBrowser(batch, { api: { conversationId: 1 }, context });
	assert.match(plain(missing), /ExecutionEnv/u);
	success(await r.executeBrowser(batch, env.context));
	const call = env.calls[0];
	assert.equal(call?.stdin, stdin);
	assert.ok(call.timeoutMs >= 135000);
	assert.equal(call.env?.AGENT_BROWSER_BACKGROUND, "1");
	assert.equal(call.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "300000");
	assert.ok(call.argv.includes("--json"));
	const session = argument(call.argv, "--session");
	env.response = () => ok({ active: true });
	success(await r.executeBrowser({ args: ["snapshot"], sessionMode: "fresh" }, env.context));
	assert.equal(argument(env.calls.at(-1)?.argv ?? [], "--session"), session);
	const namespaces = ["private", "work"];
	const sessions = new Set([session]);
	for (const namespace of namespaces) {
		const args = ["--namespace", namespace, "batch", "cookies set sid 'private value'"];
		const reply = await r.executeBrowser({ args, sessionMode: "fresh" }, env.context);
		success(reply);
		assert.match(JSON.stringify(reply.details), /cookies set sid \[REDACTED\]/u);
		const name = argument(env.calls.at(-1)?.argv ?? [], "--session");
		assert.match(name, /^pi-bypass-/u);
		sessions.add(name);
	}
	assert.equal(sessions.size, 3);
	const invalid = await r.executeBrowser({ args: ["wait", "--timeout=10"] }, env.context);
	assert.match(plain(invalid), /Unsupported wait/u);
	for (const args of [["--version"], ["session", "list"]]) {
		success(await r.executeBrowser({ args }, env.context));
		assert.deepEqual(env.calls.at(-1)?.argv, ["agent-browser", ...args]);
	}
	await r.dispose();
	assert.deepEqual(
		env.calls
			.filter(({ argv }) => argv.includes("close") && argv.includes("--namespace"))
			.map(({ argv }) => argument(argv, "--namespace")),
		namespaces,
	);
});

await test("shared read of an explicit URL needs no CDP fetcher or persistent host", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["read", "https://example.org"] }, env.context));
	assert.equal(env.calls.length, 1);
	assert.match(argument(env.calls[0]?.argv ?? [], "--session"), /^pi-root-/u);
});
await test("generic ExecutionEnv.exec receives argv, timeout in seconds, stdout, and stderr channels", async (t) => {
	const cwd = await temp(t);
	const env = new NodeExecutionEnv({ cwd });
	const binary = join(cwd, "agent-browser");
	await writeFile(binary, '#!/bin/sh\nprintf "%s" "$AGENT_BROWSER_BACKGROUND:$*"\n', {
		mode: 0o700,
	});
	const r = runtime(t, { env: { PATH: cwd } });
	const output = await r.executeBrowser(
		{ args: ["--session", "custom", "get", "title"], timeoutMs: 1500 },
		{ api: { conversationId: 1, env }, context },
	);
	assert.equal(plain(output), "1:--json --session custom get title");
});

await test("inline snapshots prune only duplicate refs; saved, JSON, and structured data keep them and redact secrets", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t, { mode: "ephemeral" });
	const args = ["snapshot", "-i"];
	env.response = () =>
		ok({
			snapshot: '- button "Next" [ref=e1]',
			refs: { e1: { role: "button", name: "Next" } },
			token: "secretValue",
			cookies: [{ value: "secretCookie" }],
			capabilities: { url: "secretCapability" },
		});
	const inline = await r.executeBrowser({ args }, env.context);
	const structured = success(inline);
	assert.doesNotMatch(plain(inline), /"refs"/u);
	assert.match(plain(inline), /ref=e1/u);
	assert.match(JSON.stringify(structured), /"refs"/u);
	assert.equal(compile(adapter.BROWSER_TOOL_OUTPUT_SCHEMA).validate(structured).ok, true);
	assert.doesNotMatch(JSON.stringify(inline), /secret(Value|Cookie|Capability)/u);
	assert.match(
		plain(await r.executeBrowser({ args: ["--json", ...args] }, env.context)),
		/"refs"/u,
	);
	const saved = await r.executeBrowser({ args, outputPath: "snapshot.txt" }, env.context);
	assert.equal(success(saved).outputPath, join(env.cwd, "snapshot.txt"));
	const full = await readFile(join(env.cwd, "snapshot.txt"), "utf8");
	assert.match(full, /"refs"/u);
	assert.doesNotMatch(full, /secret/u);
	env.response = () => ok({ text: "x".repeat(75_000), password: "raw-value" });
	const spilled = success(await r.executeBrowser({ args: ["get", "text"] }, env.context));
	assert.ok(Buffer.byteLength(JSON.stringify(spilled)) <= 51200);
	assert.ok(typeof spilled.outputPath === "string");
	const text = await readFile(spilled.outputPath, "utf8");
	assert.ok(text.length > 75_000);
	assert.doesNotMatch(text, /raw-value/u);
	await rm(spilled.outputPath);
});

await test("screenshot bytes come from the target and batch eval paths never produce attachments", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t, { mode: "ephemeral" });
	await writeFile(join(env.cwd, "capture.png"), new Uint8Array([1, 2, 3]));
	const image = { type: "image", data: "AQID", mimeType: "image/png" };
	env.response = () => ok({ path: join(env.cwd, "capture.png") });
	const shot = await r.executeBrowser({ args: ["screenshot", "capture.png"] }, env.context);
	assert.deepEqual(shot.output.slice(1), [image]);
	assert.equal(
		(await r.executeBrowser({ args: ["eval", "script"] }, env.context)).output.length,
		1,
	);
	const results = [["eval", "script"], ["screenshot"]].map((command) => ({
		command,
		result: { path: "capture.png" },
		success: true,
	}));
	const failed = result(
		[...results, { command: ["click", "@e1"], success: false, error: "gone" }],
		1,
	);
	for (const response of [result(results), ok({ results }), failed]) {
		env.response = () => response;
		const both = await r.executeBrowser(
			{ args: ["batch"], stdin: '[["eval","script"],["screenshot"]]' },
			env.context,
		);
		assert.deepEqual(both.output.slice(1), [image]);
	}
});

await test("deep, cyclic, and own __proto__ values remain safe and ordinary data survives", () => {
	const raw: unknown = JSON.parse('{"__proto__":{"token":"abcd","normal":true}}');
	const safe = redactValue(raw);
	assert.ok(adapter.isRecord(safe));
	assert.equal(Object.getPrototypeOf(safe), Object.prototype);
	assert.ok(Object.hasOwn(safe, "__proto__"));
	let deep: unknown = raw;
	for (let i = 0; i < 15_000; i++) {
		deep = [deep];
	}
	const rendered = stringify(redactValue(deep));
	assert.doesNotMatch(rendered, /abcd/u);
	assert.match(rendered, /"normal":true/u);
	const cycle: unknown[] = [];
	cycle.push(cycle);
	assert.deepEqual(redactValue(cycle), ["[REDACTED]"]);
});

await test("live search checks only the trusted directory, validates parameters, and never resolves the wrong command", async (t) => {
	const env = new Local(await temp(t));
	const home = join(env.cwd, "home");
	const suffix = ".pi/config/pi-agent-browser-native";
	const project = join(env.cwd, suffix);
	await mkdir(project, { recursive: true });
	const file = join(project, "config.json");
	await writeFile(
		file,
		JSON.stringify({ webSearch: { exaApiKey: "!get-exa", braveApiKey: "!get-brave" } }),
	);
	const commands: string[] = [];
	const urls: string[] = [];
	const fetcher: adapter.BrowserFetcher = async (input, init) => {
		urls.push(requestUrl(input));
		assert.equal(new Headers(init?.headers).get("x-api-key"), "test-exa");
		return Response.json({
			output: { content: "answer", grounding: [{ url: "https://example.org" }] },
			results: [
				{ title: "\u001b[31mTitle\u001b[0m", url: "https://example.org", highlights: ["result"] },
			],
		});
	};
	const options = {
		sessionId: "search",
		homeDir: home,
		trust: (cwd: string) => cwd === env.cwd,
		fetcher,
		runSecretCommand: async (command: string) => {
			commands.push(command);
			return "test-exa";
		},
	};
	const ext = await adapter.createAgentBrowserDurableExtensionForEnv(
		env,
		env.cwd,
		options,
		context,
	);
	assert.equal(ext.tools.length, 2);
	assert.deepEqual(commands, []);
	assert.equal(await ext.runtime.hasWebSearchProvider(env, home, {}, context), false);
	const untrusted = await adapter.createAgentBrowserDurableExtensionForEnv(
		env,
		env.cwd,
		{ ...options, trust: false },
		context,
	);
	assert.equal(untrusted.tools.length, 1);
	const tool = ext.tools[1];
	assert.ok(tool);
	const search = await tool.execute(
		{ query: "question", searchType: "deep" },
		env.context.api,
		context,
	);
	assert.equal(success(search).provider, "exa");
	assert.equal(
		compile(adapter.WEB_SEARCH_TOOL_OUTPUT_SCHEMA).validate(search.structuredOutput).ok,
		true,
	);
	assert.doesNotMatch(plain(search), /\x1b/u);
	assert.deepEqual(commands, ["get-exa"]);
	const mixed = await tool.execute(
		{ query: "question", provider: "brave", searchType: "deep" },
		env.context.api,
		context,
	);
	assert.ok(mixed.isError);
	assert.equal(urls.length, 1);
	await writeFile(file, JSON.stringify({ webSearch: { enabled: false, exaApiKey: "test" } }));
	assert.match(
		plain(await tool.execute({ query: "question" }, env.context.api, context)),
		/disabled/u,
	);
	assert.deepEqual(commands, ["get-exa"]);
	assert.equal(ext.getLogicalState()?.surfaceGating?.searchVisible, false);
	await mkdir(join(home, suffix), { recursive: true });
	await writeFile(
		join(home, suffix, "config.json"),
		JSON.stringify({ webSearch: { exaApiKey: "$SECRET" } }),
	);
	const override = join(env.cwd, "override.json");
	await writeFile(
		override,
		JSON.stringify({ webSearch: { preferredProvider: "brave", braveApiKey: "$BRAVE" } }),
	);
	const configured = await adapter.createAgentBrowserDurableExtensionForEnv(
		env,
		env.cwd,
		{
			...options,
			trust: false,
			env: { SECRET: "test-exa", BRAVE: "brave", PI_AGENT_BROWSER_CONFIG: override },
		},
		context,
	);
	assert.equal(configured.tools.length, 2);
	assert.equal(
		await configured.runtime.hasWebSearchProvider(
			env,
			env.cwd,
			{ envVars: { BRAVE: undefined, PI_AGENT_BROWSER_CONFIG: undefined } },
			context,
		),
		true,
	);
});

await test("Brave throttles only Brave; HTTP errors never retry another provider or expose response bodies", async () => {
	const times: number[] = [];
	const config = { preferredProvider: "brave", braveApiKey: "b", exaApiKey: "e" } as const;
	const fetcher: adapter.BrowserFetcher = async (input, init) => {
		if (requestUrl(input).includes("brave")) {
			times.push(performance.now());
			assert.equal(new Headers(init?.headers).get("x-subscription-token"), "b");
			return Response.json({
				web: { results: [{ url: "https://example.org", description: "text" }] },
			});
		}
		return new Response("private error body", { status: 429 });
	};
	const first = await adapter.executeEnvWebSearch({ query: "q", offset: 2 }, { fetcher, config });
	assert.equal(success(first).provider, "brave");
	const second = adapter.executeEnvWebSearch(
		{ query: "next", searchLang: "en-US" },
		{ fetcher, config },
	);
	const failed = await adapter.executeEnvWebSearch(
		{ query: "question", provider: "exa" },
		{ fetcher, config },
	);
	assert.match(plain(failed), /429/u);
	assert.doesNotMatch(plain(failed), /private/u);
	assert.equal(times.length, 1);
	assert.equal(success(await second).provider, "brave");
	assert.equal(times.length, 2);
	assert.ok((times[1] ?? 0) - (times[0] ?? 0) >= 1050);
});

await test("bounded search spills preserve successful structured results even on unwritable targets", async (t) => {
	const env = new NodeExecutionEnv({ cwd: await temp(t) });
	const fetcher: adapter.BrowserFetcher = async () =>
		Response.json({
			results: [
				{ url: "https://example.org", title: "first", summary: "kept" },
				{ url: "https://example.com", summary: "x".repeat(80000) },
			],
		});
	const config = { exaApiKey: "test" };
	const call = () =>
		adapter.executeEnvWebSearch({ query: "test" }, { env, config, fetcher, context });
	const response = await call();
	const data = success(response);
	assert.ok(typeof data.outputPath === "string");
	assert.ok((await readFile(data.outputPath, "utf8")).length > 80000);
	await rm(data.outputPath);
	assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 51200);
	assert.equal(compile(adapter.WEB_SEARCH_TOOL_OUTPUT_SCHEMA).validate(data).ok, true);
	t.mock.method(env, "createTempFile", async () => ({
		ok: false,
		error: { message: "not writable" },
	}));
	const fallback = await call();
	assert.equal(success(fallback).outputPath, undefined);
	assert.match(plain(fallback), /Could not save/u);
	assert.match(JSON.stringify(fallback.structuredOutput), /kept/u);
});
await rm(fixtures, { recursive: true, force: true });
