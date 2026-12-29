import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as context,
	createContextKey,
	withAbortSignal,
	withContextValue,
} from "@earendil-works/chord/context";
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
import { requireStdin } from "../../src/env/browser-process.js";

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

await test("requires a stable store namespace; exposes configured tools, bounded subjects, and active guidance", async () => {
	for (const sessionId of ["", "  "]) {
		assert.throws(() => adapter.createAgentBrowserDurableExtension({ sessionId }), /sessionId/u);
	}
	const options = { sessionId: "a", env: { EXA_API_KEY: "example" } };
	const baseTools = adapter.createAgentBrowserDurableTools({ sessionId: "a" });
	try {
		assert.equal(Array.isArray(baseTools), true);
		assert.equal(baseTools.length, 1);
		assert.equal(baseTools[0]?.name, "agent_browser");
	} finally {
		await baseTools.dispose();
	}
	const ext = adapter.createAgentBrowserDurableExtension(options);
	try {
		assert.equal(ext.tools[0]?.executionMode, "sequential");
		assert.equal(ext.tools[1]?.executionMode, "parallel");
		assert.deepEqual(
			ext.tools.map((tool) => tool.replay),
			["unsafe", "unsafe"],
		);
		const disabled = adapter.createAgentBrowserDurableTools({
			...options,
			webSearch: false,
		});
		try {
			assert.equal(disabled.length, 1);
		} finally {
			await disabled.dispose();
		}
		const enabled = adapter.createAgentBrowserDurableTools({
			sessionId: "x",
			webSearch: { enabled: true },
		});
		try {
			assert.equal(enabled.length, 2);
		} finally {
			await enabled.dispose();
		}
		const section = ext.sections[0];
		assert.ok(section);
		const callable = ext.tools;
		const scriptsOnly = { tools: [{ name: "codemode" }], callable };
		const directGuidance = section.render({ agent: { tools: callable, callable } }, context) ?? "";
		assert.match(directGuidance, /snapshot/u);
		assert.match(directGuidance, /agent_browser_web_search/u);
		assert.equal(section.render({ agent: scriptsOnly }, context), directGuidance);
		assert.equal(section.render({ agent: { tools: [], callable } }, context), undefined);
		assert.doesNotMatch(
			section.render({ agent: { ...scriptsOnly, callable: callable.slice(0, 1) } }, context) ?? "",
			/agent_browser_web_search/u,
		);
		const long = "\u0000".repeat(2000);
		const confirmed = ext.tools[0].subject(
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
		assert.equal(confirmed.confirmationRequired, true);
		for (const subject of [
			ext.tools[0].subject({ args: ["open", long], profile: long }),
			confirmed,
			ext.tools[1].subject({ query: long }),
		]) {
			assert.ok(JSON.stringify(subject).length <= 1024);
		}
	} finally {
		await ext.dispose();
	}
});

await test("nested search subjects keep the truncation flag and only whole spill paths that fit", () => {
	const args = { query: 'browser "docs" '.repeat(100), provider: "exa" };
	const outputPath = `/tmp/${"x".repeat(241)}.txt`;
	const subject = adapter.searchSubject(args, {
		structuredOutput: undefined,
		details: { truncated: true, outputPath },
	});
	assert.equal(subject.truncated, true);
	assert.equal(subject.outputPath, outputPath);
	assert.ok(typeof subject.query === "string");
	assert.match(subject.query, /^browser "docs"/u);
	assert.ok(JSON.stringify(subject).length <= 950);

	const longPath = adapter.searchSubject(args, {
		structuredOutput: undefined,
		details: { truncated: true, outputPath: "/tmp/" + "x".repeat(1000) },
	});
	assert.equal(longPath.truncated, true);
	assert.equal(longPath.outputPath, undefined);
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
		assert.equal(sessions[0], "pi-fresh-" + hash(JSON.stringify(["store", "hint", "1"])));
		const other = runtime(t, { sessionId: "store:hint" });
		assert.notEqual(await ext.runtime.resolveRootId(1), await other.resolveRootId(1));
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

await test("profile paths use the target HOME and agent cwd without entering portable state", async (t) => {
	const env = new Local(await temp(t));
	const home = join(env.cwd, "home");
	const cwd = join(env.cwd, "project");
	const file = join(env.cwd, "config.json");
	const r = runtime(t, { env: { HOME: home, PI_AGENT_BROWSER_CONFIG: file } });
	const run = async (path: string) => {
		await writeFile(
			file,
			JSON.stringify({ browser: { mode: "profile", defaultProfile: { path } } }),
		);
		return r.executeBrowser({ args: ["get", "title"] }, { ...env.context, cwd });
	};
	for (const [path, base] of [
		["~/private-profile", home],
		["private-profile", cwd],
	] as const) {
		success(await run(path));
		const call = env.calls.findLast(({ argv }) => argv.includes("title"));
		assert.ok(call);
		assert.equal(argument(call.argv, "--profile"), join(base, "private-profile"));
		assert.equal(r.getLogicalState()?.mode, "profile");
		assert.equal(r.getLogicalState()?.profile, undefined);
		assert.doesNotMatch(JSON.stringify(r.getLogicalState()), /private-profile/u);
	}
	const before = env.calls.length;
	const rejected = await run("~/.config/google-chrome/Default");
	assert.equal(rejected.isError, true);
	assert.match(plain(rejected), /live system browser profile/u);
	assert.equal(env.calls.length, before);
});

await test("deep missing profile paths cannot hide a symlink to a live desktop profile", async (t) => {
	const env = new Local(await temp(t));
	const desktop = join(env.cwd, ".config", "google-chrome");
	const alias = join(env.cwd, "alias");
	await mkdir(desktop, { recursive: true });
	await symlink(desktop, alias, process.platform === "win32" ? "junction" : "dir");
	env.context.capabilities.profileRoot = join(alias, "a/".repeat(80));
	const rejected = await runtime(t).executeBrowser({ args: ["get", "title"] }, env.context);
	assert.equal(rejected.isError, true);
	assert.match(plain(rejected), /live system browser profile/u);
	assert.equal(env.calls.length, 0);
});

await test("shared read of an explicit URL needs no CDP fetcher or persistent host", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["read", "https://example.org"] }, env.context));
	assert.equal(env.calls.length, 1);
	assert.match(argument(env.calls[0]?.argv ?? [], "--session"), /^pi-root-/u);
});
const posixOnly = { skip: process.platform === "win32" };
await test(
	"generic ExecutionEnv.exec receives argv, timeout in seconds, stdout, and stderr channels",
	posixOnly,
	async (t) => {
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
	},
);

const evalStdin = {
	args: ["--session", "custom", "eval", "--stdin"],
	stdin: "const title = document.title;\ntitle",
};
const probeCommand = process.platform === "win32" ? "findstr" : "cat";
async function pipingEnv(t: TestContext) {
	const cwd = await temp(t);
	await writeFile(
		join(cwd, "agent-browser"),
		"process.stdout.write('received: '); process.stdin.pipe(process.stdout);",
	);
	const pipe: NonNullable<adapter.DurableExecutionEnv["exec"]> = async (argv, options) => {
		const [command, ...args] = argv[0] === "agent-browser" ? [process.execPath, ...argv] : argv;
		assert.ok(command !== undefined);
		const stdout = execFileSync(command, args, {
			cwd: options.cwd,
			env: options.env,
			encoding: "utf8",
			input: options.stdin,
			timeout: options.timeout * 1000,
		});
		return { ok: true, value: { exitCode: 0, stdout } };
	};
	const exec = t.mock.fn(pipe);
	const env = Object.assign(new NodeExecutionEnv({ cwd }), { exec });
	const r = runtime(t, { env: { PATH: cwd } });
	const api = { env, conversationId: 1 };
	return {
		env,
		exec,
		pipe,
		commands: () => exec.mock.calls.map(({ arguments: [argv] }) => argv[0]),
		run: (args: unknown = evalStdin, ctx: adapter.DurableContext = context) =>
			r.executeBrowser(args, { api, context: ctx }),
	};
}

for (const remote of [false, true]) {
	await test(`Official Pi 1.12.0 dropping stdin ${remote ? "with an execStdin daemon" : "locally"} rejects before locks or launch`, async (t) => {
		const cwd = await temp(t);
		const env = new NodeExecutionEnv({ cwd });
		const info = t.mock.fn(async () => ({ features: ["listFiles", "execStdin"] }));
		if (remote) {
			Object.assign(env, { connection: { info } });
		}
		const exec = t.mock.method(env, "exec");
		const createDir = t.mock.method(env, "createDir");
		const r = runtime(t, { profileRoot: cwd, env: { PATH: cwd } });
		for (let i = 0; i < 2; i++) {
			const reply = await r.executeBrowser(
				{ args: ["batch"], stdin: '[["get","title"]]' },
				{ api: { conversationId: 1, env }, context },
			);
			assert.ok(reply.isError);
			assert.match(plain(reply), /ShellExecOptions\.stdin.*supportsStdin/u);
		}
		assert.deepEqual(
			exec.mock.calls.map((call) => call.arguments[0]),
			[process.platform === "win32" ? ["findstr", "^"] : ["cat"]],
		);
		assert.equal(createDir.mock.callCount(), 0);
		assert.equal(info.mock.callCount(), remote ? 2 : 0);
	});
}

await test("ExecutionEnv pipes batch and multiline eval to the CLI after one live stdin probe", async (t) => {
	const { run, commands } = await pipingEnv(t);
	const batch = { args: ["--session", "custom", "batch"], stdin: '[["get","title"]]' };
	for (const input of [batch, evalStdin]) {
		const reply = await run(input);
		assert.equal(reply.isError, false, plain(reply));
		assert.equal(plain(reply), "received: " + input.stdin);
	}
	assert.deepEqual(commands(), [probeCommand, "agent-browser", "agent-browser"]);
});

function isChordContext(candidate: adapter.DurableContext): candidate is typeof context {
	return "value" in candidate && typeof candidate.value === "function" && "telemetry" in candidate;
}

await test(
	"two runtimes share one probe while the initiating caller cancels independently",
	{ timeout: 5_000 },
	async (t) => {
		const { env, exec, pipe, run, commands } = await pipingEnv(t);
		const entered = Promise.withResolvers<adapter.DurableContext>();
		const resume = Promise.withResolvers<boolean>();
		exec.mock.mockImplementationOnce(async (...args) => {
			entered.resolve(args[2]);
			await resume.promise;
			return pipe(...args);
		});
		const caller = new AbortController();
		const other = new AbortController();
		const key = createContextKey<string>("request");
		const ctx = withAbortSignal(caller.signal, withContextValue(key, "shared", context));
		const first = run(evalStdin, ctx);
		const probeContext = await entered.promise;
		const second = runtime(t).executeBrowser(evalStdin, {
			api: { env, conversationId: 2 },
			context: { abortSignal: other.signal },
		});
		try {
			await setImmediate();
			assert.deepEqual(commands(), [probeCommand]);
			assert.ok(isChordContext(probeContext));
			assert.equal(probeContext.value(key), "shared");
			assert.equal(probeContext.telemetry, ctx.telemetry);
			assert.equal(String(probeContext), String(ctx));
			assert.equal(probeContext.abortSignal, undefined);
			caller.abort(new Error("cancelled first call"));
			assert.equal(plain(await first), "cancelled first call");
		} finally {
			resume.resolve(true);
		}
		assert.equal(plain(await second), "received: " + evalStdin.stdin);
		assert.deepEqual(commands(), [probeCommand, "agent-browser"]);
		assert.equal(getEventListeners(caller.signal, "abort").length, 0);
		assert.equal(getEventListeners(other.signal, "abort").length, 0);

		const frozenEnv = await pipingEnv(t);
		const frozenCaller = new AbortController();
		const frozenCtx = Object.freeze({ abortSignal: frozenCaller.signal });
		let seenProbeSignal: AbortSignal | undefined = frozenCaller.signal;
		frozenEnv.exec.mock.mockImplementationOnce(async (...args) => {
			seenProbeSignal = args[2].abortSignal;
			return frozenEnv.pipe(...args);
		});
		assert.equal(plain(await frozenEnv.run(evalStdin, frozenCtx)), "received: " + evalStdin.stdin);
		assert.equal(seenProbeSignal, undefined);
		assert.equal(getEventListeners(frozenCaller.signal, "abort").length, 0);
	},
);

await test("daemon stdin rechecks the live connection and probes the client once across reconnects", async (t) => {
	const { env, run, commands } = await pipingEnv(t);
	let info: { protocol: number; features?: string[] } = { protocol: 1 };
	const connection = { info: t.mock.fn(async () => info) };
	Object.assign(env, { connection });
	await run({ args: ["--version"] });
	assert.equal(connection.info.mock.callCount(), 0);
	const legacy = async () => {
		const reply = await run();
		assert.ok(reply.isError);
		assert.match(plain(reply), /execStdin.*supportsStdin/u);
	};
	await legacy();
	assert.deepEqual(commands(), ["agent-browser"]);
	info = { protocol: 1, features: ["listFiles", "execStdin"] };
	assert.equal(plain(await run()), "received: " + evalStdin.stdin);
	const checks = connection.info.mock.callCount();
	assert.equal(plain(await run()), "received: " + evalStdin.stdin);
	assert.ok(connection.info.mock.callCount() > checks);
	info = { protocol: 1, features: ["listFiles"] };
	await legacy();
	assert.deepEqual(commands(), ["agent-browser", probeCommand, "agent-browser", "agent-browser"]);
});

await test("daemon info propagates connection failures and cancellation instead of reporting missing stdin", async (t) => {
	const { env, run, commands } = await pipingEnv(t);
	const controller = new AbortController();
	let infoCalls = 0;
	let forwarded: AbortSignal | undefined;
	Object.assign(env, {
		connection: {
			async info(ctx?: AbortSignal) {
				infoCalls++;
				forwarded = ctx;
				assert.ok(ctx !== undefined);
				if (infoCalls > 1) {
					assert.notEqual(ctx, controller.signal);
					let observedAbort = false;
					ctx.addEventListener(
						"abort",
						() => {
							observedAbort = true;
						},
						{ once: true },
					);
					controller.abort(new Error("cancelled discovery"));
					assert.equal(ctx.aborted, true);
					assert.equal(observedAbort, true);
				}
				throw new Error("connection lost");
			},
		},
	});
	assert.equal(plain(await run()), "connection lost");
	assert.equal(
		plain(await run(evalStdin, { abortSignal: controller.signal })),
		"cancelled discovery",
	);
	assert.equal(forwarded?.aborted, true);
	assert.deepEqual(commands(), []);
});

await test("explicit stdin capabilities bypass discovery and a selected runner takes precedence", async (t) => {
	const { env, run, commands } = await pipingEnv(t);
	const info = t.mock.fn(async () => ({ protocol: 1 }));
	const explicit = Object.assign(env, { supportsStdin: false, connection: { info } });
	assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
	explicit.supportsStdin = true;
	assert.equal(plain(await run()), "received: " + evalStdin.stdin);
	const runner = { supportsStdin: false, run: t.mock.fn(async () => ok(null)) };
	const blocked = await runtime(t, { processRunner: runner }).executeBrowser(evalStdin, {
		api: { env, conversationId: 1 },
		context,
	});
	assert.match(plain(blocked), /selected process runner.*supportsStdin/u);
	assert.equal(runner.run.mock.callCount(), 0);
	assert.equal(info.mock.callCount(), 0);
	assert.deepEqual(commands(), ["agent-browser"]);
});

await test("stdin probe inherits the caller watchdog timeout and isolates shorter caller deadlines", async (t) => {
	const defaultProbe = await pipingEnv(t);
	assert.equal(plain(await defaultProbe.run()), "received: " + evalStdin.stdin);
	assert.equal(defaultProbe.exec.mock.calls[0]?.arguments[1].timeout, 60);

	const longBatch = await pipingEnv(t);
	const waitBatch = {
		args: ["--session", "custom", "batch", "--bail"],
		stdin: '[["wait","120000"],["get","title"]]',
	};
	assert.equal(plain(await longBatch.run(waitBatch)), "received: " + waitBatch.stdin);
	assert.ok((longBatch.exec.mock.calls[0]?.arguments[1].timeout ?? 0) >= 135);

	const shared = await pipingEnv(t);
	const entered = Promise.withResolvers<boolean>();
	const resume = Promise.withResolvers<boolean>();
	shared.exec.mock.mockImplementationOnce(async (...args) => {
		entered.resolve(true);
		const activeExec = setTimeout(() => undefined, 5_000);
		try {
			await resume.promise;
		} finally {
			clearTimeout(activeExec);
		}
		return shared.pipe(...args);
	});
	const machine = { env: shared.env, cwd: shared.env.cwd, context };
	const abortController = new AbortController();
	const abortReason = new Error("caller aborted before deadline");
	const abortWithShortDeadline = requireStdin(
		{ ...machine, context: { abortSignal: abortController.signal } },
		"aborted-first",
		5_000,
	);
	await entered.promise;
	const shortWait = requireStdin(machine, "short", 25);
	const defaultWait = requireStdin(machine, "default");
	abortController.abort(abortReason);
	await assert.rejects(abortWithShortDeadline, (error) => error === abortReason);
	assert.equal(getEventListeners(abortController.signal, "abort").length, 0);
	await assert.rejects(shortWait, /timed out.*supportsStdin/u);
	resume.resolve(true);
	await defaultWait;
	assert.deepEqual(shared.commands(), [probeCommand]);

	// Different watchdog budgets (135s vs 60s) must stay isolated in both arrival orders.
	for (const budgets of [
		[135_000, 60_000],
		[60_000, 135_000],
	] as const) {
		const isolated = await pipingEnv(t);
		const seenTimeouts: number[] = [];
		const gates = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
		const enteredGates = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
		let callIndex = 0;
		isolated.exec.mock.mockImplementation(async (...args) => {
			const idx = callIndex++;
			seenTimeouts.push(args[1].timeout);
			enteredGates[idx]?.resolve(true);
			await gates[idx]?.promise;
			return args[1].timeout === 60
				? { ok: false, error: { code: "timeout", message: "timed out" } }
				: isolated.pipe(...args);
		});
		const m = { env: isolated.env, cwd: isolated.env.cwd, context };
		const first = requireStdin(m, "a", budgets[0]);
		await enteredGates[0]?.promise;
		const second = requireStdin(m, "b", budgets[1]);
		await enteredGates[1]?.promise;
		assert.deepEqual(
			seenTimeouts,
			budgets.map((ms) => ms / 1000),
		);
		// Resolve the 60s probe as timed out first; the 135s probe must still succeed independently.
		const shortIdx = budgets[0] === 60_000 ? 0 : 1;
		const longIdx = 1 - shortIdx;
		gates[shortIdx]?.resolve(true);
		await assert.rejects(shortIdx === 0 ? first : second, /timed out.*supportsStdin/u);
		gates[longIdx]?.resolve(true);
		await (longIdx === 0 ? first : second);
	}
});

await test("aborts, timeouts, and a daemon rejecting stdin leave the probe retryable", async (t) => {
	const { exec, run, commands } = await pipingEnv(t);
	for (const [code, message, expected] of [
		["aborted", "cancelled", /abort/iu],
		["timeout", "timed out", /supportsStdin/u],
		[
			"spawn_error",
			"The pi-env daemon does not support exec stdin; update it",
			/update it.*supportsStdin/u,
		],
	] as const) {
		exec.mock.mockImplementationOnce(async () => ({ ok: false, error: { code, message } }));
		assert.match(plain(await run()), expected);
	}
	assert.equal(plain(await run()), "received: " + evalStdin.stdin);
	assert.deepEqual(commands(), [
		probeCommand,
		probeCommand,
		probeCommand,
		probeCommand,
		"agent-browser",
	]);
});

await test(
	"a missing cat falls back to a shell and caches both stdin delivery and empty EOF",
	posixOnly,
	async (t) => {
		for (const drop of [false, true]) {
			const { exec, pipe, run, commands } = await pipingEnv(t);
			exec.mock.mockImplementationOnce(async () => ({
				ok: false,
				error: { code: "spawn_error", message: "spawn cat ENOENT" },
			}));
			if (drop) {
				exec.mock.mockImplementationOnce(
					(argv, options, ctx) => pipe(argv, { ...options, stdin: "" }, ctx),
					1,
				);
				assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
				assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
				assert.deepEqual(commands(), ["cat", "/bin/sh"]);
			} else {
				assert.equal(plain(await run()), "received: " + evalStdin.stdin);
				assert.deepEqual(commands(), ["cat", "/bin/sh", "agent-browser"]);
			}
		}
	},
);

await test("Windows findstr exit 1 with empty output caches unsupported stdin", async (t) => {
	const { env, exec, run } = await pipingEnv(t);
	Object.assign(env, { os: "win32" });
	exec.mock.mockImplementation(async () => ({
		ok: true,
		value: { exitCode: 1, stdout: "", stderr: "" },
	}));
	assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
	assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
	assert.deepEqual(
		exec.mock.calls.map((call) => call.arguments[0]),
		[["findstr", "^"]],
	);
});

await test("stdin probes use the target OS or resolve relative paths on the target", async (t) => {
	for (const [os, cwd, absolute, expected] of [
		["linux", "//tmp", "//tmp", ["cat"]],
		["linux", "C:\\work", "C:\\work", ["cat"]],
		[undefined, "//tmp", "//tmp", ["cat"]],
		[undefined, ".", "C:\\work", ["findstr", "^"]],
		[undefined, ".", "\\\\server\\share", ["findstr", "^"]],
	] as const) {
		const { env, exec, run } = await pipingEnv(t);
		Object.assign(env, { os, cwd });
		const resolve = t.mock.method(env, "absolutePath", async () => ({ ok: true, value: absolute }));
		exec.mock.mockImplementation(async () => ({ ok: true, value: { exitCode: 0, stdout: "" } }));
		assert.match(plain(await run()), /ShellExecOptions\.stdin/u);
		assert.deepEqual(
			exec.mock.calls.map((call) => call.arguments[0]),
			[expected],
		);
		assert.equal(resolve.mock.callCount(), os === undefined ? 1 : 0);
	}
});

await test("a deleted cwd reports the working directory error without retrying in a shell or caching", async (t) => {
	const cwd = await temp(t);
	const env = new NodeExecutionEnv({ cwd });
	const exec = t.mock.method(env, "exec");
	const r = runtime(t, { env: { PATH: cwd } });
	await rm(cwd, { recursive: true });
	const run = () => r.executeBrowser(evalStdin, { api: { env, conversationId: 1 }, context });
	const error = plain(await run());
	assert.match(error, /Working directory does not exist/u);
	assert.doesNotMatch(error, /supportsStdin|BrowserProcessRunner|stdin probe/u);
	assert.equal(exec.mock.callCount(), 1);
	await mkdir(cwd);
	assert.match(plain(await run()), /ShellExecOptions\.stdin/u);
	assert.equal(exec.mock.callCount(), 2);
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
			{ envVars: { SECRET: "test-exa", BRAVE: undefined, PI_AGENT_BROWSER_CONFIG: undefined } },
			context,
		),
		true,
	);
});

await test("auto search falls back to Brave before dispatch when Exa's key command returns blank", async () => {
	const commands: string[] = [];
	const search = await adapter.executeEnvWebSearch(
		{ query: "fixture", provider: "auto" },
		{
			config: { exaApiKey: "!get-exa", braveApiKey: "test-brave", preferredProvider: "exa" },
			runSecretCommand: async (command) => {
				commands.push(command);
				return "  \n";
			},
			fetcher: async (input, init) => {
				assert.equal(new URL(requestUrl(input)).hostname, "api.search.brave.com");
				assert.equal(new Headers(init?.headers).get("x-subscription-token"), "test-brave");
				return Response.json({ web: { results: [] } });
			},
		},
	);
	assert.equal(success(search).provider, "brave");
	assert.deepEqual(commands, ["get-exa"]);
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
