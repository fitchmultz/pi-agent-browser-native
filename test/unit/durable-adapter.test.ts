import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import {
	mkdtemp,
	rm,
	mkdir,
	readFile,
	readdir,
	stat,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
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
import { FileError } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { compile } from "@earendil-works/pi-schema";
import * as adapter from "../../src/durable/index.js";
import { redactValue } from "../../src/portable/redact.js";
import { isJson, MAX_IMAGE_BYTES, stringify } from "../../src/portable/browser-output.js";
import { parseArgv } from "../../src/portable/argv.js";
import { DEFAULT_MAX_BYTES } from "../../src/portable/text.js";
import {
	current,
	DURABLE_TABS_DIR,
	hash,
	markerAddress,
	type Marker,
} from "../../src/env/markers.js";
import {
	exec as execTarget,
	requireStdin,
	withContextSignal,
	type Machine,
} from "../../src/env/browser-process.js";
import * as browserOutput from "../../src/env/browser-result.js";
import { resolveMachinePath, spill, targetHome, unwrap } from "../../src/env/files.js";
import { LOCK_LEASE_LOST } from "../../src/env/locks.js";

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
function localMachine(env: Local, ctx: adapter.DurableContext = context): Machine {
	return { env, cwd: env.cwd, context: ctx };
}
async function seedMarker(env: Local, rootId: string, overrides: Partial<Marker> = {}) {
	const session = overrides.sessionName ?? rootId;
	const address = await markerAddress(
		localMachine(env),
		env.context.capabilities.profileRoot,
		rootId,
		session,
		"fixture-owner",
	);
	await mkdir(address.directory, { recursive: true });
	await writeFile(
		address.path,
		JSON.stringify({
			rootId,
			sessionName: session,
			machineId: env.id,
			ownerInstanceId: "crashed",
			leases: [],
			ownedTargetIds: [],
			...overrides,
		}),
	);
	return address;
}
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
	t.after(() => ext.dispose());
	assert.equal(ext.tools.length, 2);
	assert.deepEqual(commands, []);
	assert.equal(await ext.runtime.hasWebSearchProvider(env, home, {}, context), false);
	const untrusted = await adapter.createAgentBrowserDurableExtensionForEnv(
		env,
		env.cwd,
		{ ...options, trust: false },
		context,
	);
	t.after(() => untrusted.dispose());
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
	t.after(() => configured.dispose());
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
await test("persisted cleanup retains surviving peer tabs without acquiring an untracked lease", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t, { mode: "ephemeral" });
	const id = await r.resolveRootId(1);
	const endpoint = "ws://127.0.0.1:9999/devtools/browser/fixture";
	const peer = await seedMarker(env, id, {
		sessionName: "pi-old-peer",
		pendingCleanup: true,
		rootTargetClosed: true,
		ownedTargetIds: ["other-tab"],
		endpoint,
	});
	const fetcher: adapter.BrowserFetcher = async () =>
		Response.json({ webSocketDebuggerUrl: endpoint });
	success(
		await r.executeBrowser(
			{ args: ["get", "title"] },
			{ ...env.context, capabilities: { ...env.context.capabilities, fetcher } },
		),
	);
	const retained = await current(peer);
	assert.ok(retained);
	assert.deepEqual(retained.ownedTargetIds, ["other-tab"]);
	assert.deepEqual(retained.leases, []);
	assert.equal(retained.pendingCleanup, false);
});

await test("managed calls only scan pending cleanup once when there are no peers", async (t) => {
	const env = new Local(await temp(t));
	const directory = join(env.context.capabilities.profileRoot, DURABLE_TABS_DIR);
	const scans = t.mock.method(env, "listDir");
	const createDir = env.createDir.bind(env);
	const beforeLock = Promise.withResolvers<number>();
	t.mock.method(env, "createDir", async (...args: Parameters<typeof createDir>) => {
		beforeLock.resolve(scans.mock.calls.filter((call) => call.arguments[0] === directory).length);
		return createDir(...args);
	});
	success(
		await runtime(t, { mode: "ephemeral" }).executeBrowser({ args: ["get", "title"] }, env.context),
	);
	assert.equal(await beforeLock.promise, 1);
});

await test("heartbeat unlink failure cannot fail a close or keep an already released binding", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t, { mode: "ephemeral" });
	const remove = env.remove.bind(env);
	const removedHeartbeat = t.mock.fn();
	t.mock.method(env, "remove", async (...args: Parameters<typeof remove>) => {
		if (args[0].includes(".hb-")) {
			removedHeartbeat();
			return { ok: false, error: new FileError("unknown", "transient unlink failure") };
		}
		return remove(...args);
	});
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	success(await r.executeBrowser({ args: ["close"] }, env.context));
	assert.equal(removedHeartbeat.mock.callCount(), 1);
	const createDir = t.mock.method(env, "createDir");
	await r.dispose();
	assert.equal(createDir.mock.callCount(), 0);
});

await test("an abort before acquiring a lease does not let disposal close an orphan", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	const rootId = await r.resolveRootId(1);
	const orphan = await seedMarker(env, rootId);
	const abort = new AbortController();
	const createDir = env.createDir.bind(env);
	t.mock.method(env, "createDir", (...args: Parameters<typeof createDir>) => {
		abort.abort(new Error("cancelled before ownership"));
		return createDir(...args);
	});
	const reply = await r.executeBrowser(
		{ args: ["read", "https://example.org"] },
		{ ...env.context, context: { abortSignal: abort.signal } },
	);
	assert.match(plain(reply), /cancelled before ownership/u);
	await r.dispose();
	assert.equal(env.calls.length, 0);
	assert.ok(await current(orphan));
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

await test("disposal can record cleanup failure even if the first call never saved state", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t, { mode: "ephemeral" });
	let refuseClose = true;
	env.context.capabilities.processRunner = {
		run: async (_env, { argv }) => {
			if (!argv.includes("close")) {
				throw new Error("browser runner failed after acquiring");
			}
			return { ...ok(null), timedOut: refuseClose };
		},
	};
	assert.match(
		plain(await r.executeBrowser({ args: ["get", "title"] }, env.context)),
		/failed after acquiring/u,
	);
	await r.dispose();
	assert.equal(r.getLogicalState()?.pendingCleanup, true);
	refuseClose = false;
	await r.dispose();
	assert.equal(r.getLogicalState()?.pendingCleanup, undefined);
});

await test("successful explicit close clears a persisted cleanup failure from earlier in the same call", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	await seedMarker(env, await r.resolveRootId(1), { pendingCleanup: true, rootTargetClosed: true });
	let closes = 0;
	env.context.capabilities.processRunner = {
		run: async (_env, { argv }) => {
			assert.ok(argv.includes("close"));
			return { ...ok(null), timedOut: ++closes === 1 };
		},
	};
	success(await r.executeBrowser({ args: ["close"] }, env.context));
	assert.equal(closes, 2);
	assert.equal(r.getLogicalState()?.pendingCleanup, undefined);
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
	success(await r.executeBrowser({ args: ["--session", "explicit", "close", "--all"] }, execution));
	assert.equal(r.getLogicalState()?.approval?.id, "current");
	success(await r.executeBrowser({ args: ["close", "--all"] }, execution));
	const afterClose = r.getLogicalState();
	assert.ok(afterClose);
	for (const key of ["activeFreshSession", "tabMarker", "approval", "expiredApprovalId"] as const) {
		assert.equal(afterClose[key], undefined, key);
	}
	assert.deepEqual(document.state, afterClose);
	await r.dispose();
	assert.equal(env.calls.filter(({ argv }) => argv.includes("close")).length, 2);
});
function homeUnavailable(env: Local, t: TestContext): void {
	const absolute = env.absolutePath.bind(env);
	t.mock.method(env, "absolutePath", (path: string, ctx: typeof context) =>
		path === "~"
			? Promise.resolve({ ok: false as const, error: new FileError("not_found", "no home") })
			: absolute(path, ctx),
	);
}

for (const code of ["EROFS", "not_directory", "is_directory", "unknown"]) {
	await test(`temporary profile falls back to its private stage when the shared root reports ${code}`, async (t) => {
		const env = new Local(await temp(t));
		homeUnavailable(env, t);
		const stage = await mkdtemp(join(env.cwd, "stage-"));
		t.mock.method(env, "createTempDir", async () => ({ ok: true as const, value: stage }));
		const rename = env.renameFile.bind(env);
		t.mock.method(env, "renameFile", (from: string, to: string, ctx: typeof context) =>
			from === stage
				? Promise.resolve({ ok: false as const, error: new FileError("unknown", "cannot promote") })
				: rename(from, to, ctx),
		);
		const exists = env.exists.bind(env);
		const base = join(env.cwd, "pi-agent-browser-state-" + hash(env.id));
		Object.assign(env, {
			exists: async (path: string, ctx: typeof context) =>
				path === base
					? { ok: false, error: { code, message: "unwritable root" } }
					: exists(path, ctx),
		} satisfies Pick<adapter.DurableExecutionEnv, "exists">);
		const r = runtime(t, { mode: "ephemeral", env: { XDG_RUNTIME_DIR: env.cwd } });
		success(
			await r.executeBrowser(
				{ args: ["get", "title"] },
				{ ...env.context, capabilities: { processRunner: env.runner } },
			),
		);
		assert.ok((await stat(join(stage, DURABLE_TABS_DIR))).isDirectory());
	});
}

await test("an aborted account probe or stage promotion cannot fall back to opening a browser", async (t) => {
	const env = new Local(await temp(t));
	homeUnavailable(env, t);
	const query = { args: ["get", "title"] };
	const execution = { ...env.context, capabilities: { processRunner: env.runner } };
	const stage = await mkdtemp(join(env.cwd, "stage-"));
	const create = t.mock.method(env, "createTempDir", async () => ({
		ok: true as const,
		value: stage,
	}));
	Object.assign(env, {
		exec: async () => ({
			ok: false,
			error: { code: "aborted", message: "remote account probe aborted" },
		}),
	} satisfies Pick<adapter.DurableExecutionEnv, "exec">);
	const account = await runtime(t, { mode: "ephemeral" }).executeBrowser(query, execution);
	assert.ok(account.isError);
	assert.match(plain(account), /aborted/u);
	assert.equal(create.mock.callCount(), 0);

	const abort = new AbortController();
	t.mock.method(env, "renameFile", async () => {
		abort.abort(new Error("cancelled moving private stage"));
		return { ok: false as const, error: new FileError("aborted", "stage move aborted") };
	});
	const remove = t.mock.method(env, "remove", async () => {
		throw new Error("stage unlink failed");
	});
	const r = runtime(t, { mode: "ephemeral", env: { XDG_RUNTIME_DIR: env.cwd } });
	const staged = await r.executeBrowser(query, {
		...execution,
		context: { abortSignal: abort.signal },
	});
	assert.equal(plain(staged), "cancelled moving private stage");
	await r.dispose();
	assert.equal(remove.mock.calls[0]?.arguments[2]?.abortSignal, undefined);
	assert.equal(remove.mock.calls[0]?.arguments[0], stage);
	assert.deepEqual(env.calls, []);
});

await test("blank per-call profiles clear the saved override and blank root hints hash like omission", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	const id = await r.resolveRootId(1);
	const args = ["read", "https://example.org"];
	for (const blank of ["", "  "]) {
		assert.equal(await runtime(t, { rootSessionId: blank }).resolveRootId(1), id);
		success(await r.executeBrowser({ args, profile: "work" }, env.context));
		assert.equal(r.getLogicalState()?.profile, "work");
		success(await r.executeBrowser({ args, profile: blank }, env.context));
		assert.equal(r.getLogicalState()?.profile, undefined);
	}
});

async function approvalExecution(env: Local, rootId: string, sessionName: string) {
	const pidFile = join(env.cwd, sessionName + ".pid");
	await writeFile(pidFile, "42");
	const info = await stat(pidFile);
	await seedMarker(env, rootId, {
		sessionName,
		pendingApproval: {
			id: "choice",
			action: "click",
			machineId: env.id,
			daemonPid: 42,
			daemonStamp: `${info.mtimeMs}:${info.size}`,
		},
	});
	const runner: adapter.BrowserProcessRunner = {
		run: async (...args) => {
			if (args[1].argv.includes("info")) {
				return ok({ active: true, pid: 42, socketDir: env.cwd });
			}
			return env.runner.run(...args);
		},
	};
	return {
		...env.context,
		capabilities: { ...env.context.capabilities, processRunner: runner },
	};
}

await test("bare non-JSON confirmation follows its bypass daemon rather than the shared default", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	const sessionName = "pi-bypass-approval";
	const execution = await approvalExecution(env, await r.resolveRootId(1), sessionName);
	env.response = () => ok({ action: "click", approved: true });
	success(await r.executeBrowser({ args: ["--json", "false", "confirm", "choice"] }, execution));
	assert.equal(argument(env.calls[0]?.argv ?? [], "--session"), sessionName);
	const shared = await r.executeBrowser({ args: ["--json", "false", "get", "title"] }, execution);
	assert.match(plain(shared), /require JSON/u);
});

await test("fresh confirm or deny without a pending approval does not invent an active daemon", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	for (const verb of ["confirm", "deny"]) {
		const reply = await r.executeBrowser(
			{ args: [verb, "missing"], sessionMode: "fresh" },
			env.context,
		);
		assert.ok(reply.isError);
		assert.match(plain(reply), /No pending confirmation/u);
		assert.equal(r.getLogicalState()?.activeFreshSession, undefined);
		assert.deepEqual(env.calls, []);
	}
});

await test("a real fresh confirmation stays tracked even when its error matches the synthetic response", async (t) => {
	const env = new Local(await temp(t));
	const r = runtime(t);
	const rootId = await r.resolveRootId(1);
	const sessionName = "pi-fresh-" + rootId.replace(/^pi-root-/u, "");
	const execution = await approvalExecution(env, rootId, sessionName);
	env.response = () =>
		result(
			{
				success: false,
				error: "No pending confirmation on this machine. Retry the original command.",
			},
			1,
		);
	const reply = await r.executeBrowser(
		{ args: ["confirm", "choice"], sessionMode: "fresh" },
		execution,
	);
	assert.ok(reply.isError);
	assert.equal(env.calls[0]?.argv.includes("confirm"), true);
	assert.equal(r.getLogicalState()?.activeFreshSession, sessionName);
});

await test("provider visibility honors both pre-aborted calls and cancellation during config resolution", async (t) => {
	const env = new Local(await temp(t));
	const reason = new Error("provider discovery cancelled");
	await assert.rejects(
		adapter.hasEnvWebSearchProvider(
			env,
			env.cwd,
			{ sessionId: "store", webSearch: false },
			{},
			{ abortSignal: AbortSignal.abort(reason) },
		),
		{ message: reason.message },
	);
	const abort = new AbortController();
	t.mock.method(env, "readTextFile", async () => {
		abort.abort(reason);
		return { ok: true as const, value: '{"webSearch":{"exaApiKey":"fixture"}}' };
	});
	await assert.rejects(
		adapter.hasEnvWebSearchProvider(
			env,
			env.cwd,
			{ sessionId: "store" },
			{},
			{ abortSignal: abort.signal },
		),
		{ message: reason.message },
	);
});

await test("context signal proxies flatten to their frozen Chord context and bind methods once", () => {
	const key = createContextKey<string>("value");
	const original = Object.freeze(withContextValue(key, "retained", context));
	const a = withContextSignal(original, new AbortController().signal);
	const b = withContextSignal(a, new AbortController().signal);
	assert.equal(Object.getPrototypeOf(b), original);
	assert.equal(withContextSignal(b, original.abortSignal), original);
	assert.ok(isChordContext(b));
	assert.equal(Reflect.get(b, "value"), Reflect.get(b, "value"));
	assert.equal(b.value(key), "retained");
});

await test(
	"stdin probes isolate missing working directories and report null abort reasons as cancellation",
	{ timeout: 5_000 },
	async (t) => {
		const { env, exec: shellExec, pipe } = await pipingEnv(t);
		const missing = join(env.cwd, "missing");
		const entered = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		shellExec.mock.mockImplementation(async (...args) => {
			if (args[1].cwd !== missing) {
				return pipe(...args);
			}
			entered.resolve(undefined);
			await resume.promise;
			return { ok: false, error: { code: "spawn", message: "missing probe cwd" } };
		});
		const abort = new AbortController();
		const failed = requireStdin(
			{ env, cwd: missing, context: { abortSignal: abort.signal } },
			"input",
		);
		await entered.promise;
		const good = requireStdin({ env, cwd: env.cwd, context }, "input");
		try {
			abort.abort(null);
			await assert.rejects(failed, { message: "The browser operation was aborted.", cause: null });
		} finally {
			resume.resolve(undefined);
			await good;
		}
		assert.deepEqual(
			shellExec.mock.calls.map((call) => call.arguments[1].cwd),
			[missing, env.cwd],
		);
	},
);

await test("target exec retains streaming-only output and distinguishes aborts, timeouts, and spawn failures", async (t) => {
	const env = new Local(await temp(t));
	const run = () =>
		execTarget(localMachine(env), { argv: ["tool"], cwd: env.cwd, timeoutMs: 1000 });
	const streamed: NonNullable<adapter.DurableExecutionEnv["exec"]> = async (_argv, opts, ctx) => {
		opts.onOutput("out", ctx, { stream: "stdout" });
		opts.onOutput("err", ctx, { stream: "stderr" });
		return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
	};
	Object.assign(env, { exec: streamed });
	assert.deepEqual(await run(), {
		stdout: "out",
		stderr: "err",
		exitCode: 0,
		aborted: false,
		timedOut: false,
	});
	for (const [code, message, aborted, timedOut] of [
		["AbortError", "cancelled", true, false],
		[undefined, "Aborted by host", true, false],
		["timeout", "deadline", false, true],
		["spawn", "Aborted startup script", false, false],
	] as const) {
		const shellExec: NonNullable<adapter.DurableExecutionEnv["exec"]> = async () => ({
			ok: false,
			error: { ...(code === undefined ? {} : { code }), message },
		});
		Object.assign(env, { exec: shellExec });
		assert.deepEqual(await run(), {
			stdout: "",
			stderr: "",
			exitCode: null,
			aborted,
			timedOut,
			...(aborted || timedOut ? {} : { spawnError: message }),
		});
	}
});
function render(
	env: Local,
	params: adapter.BrowserToolArgs,
	proc: adapter.BrowserProcessResult,
	ctx: adapter.DurableContext = context,
) {
	return browserOutput.browserResult(
		{ machine: localMachine(env, ctx), rootId: "fixture", params, parsed: parseArgv(params.args) },
		proc,
	);
}

await test("single screenshots fall back to the CLI path and skip unreadable files", async (t) => {
	const env = new Local(await temp(t));
	const shot = join(env.cwd, "shot.png");
	const args = ["screenshot", "shot.png"];
	await writeFile(shot, new Uint8Array([1, 2, 3]));
	await writeFile(join(env.cwd, "empty.png"), "");
	const info = env.fileInfo.bind(env);
	t.mock.method(env, "fileInfo", (path: string, ctx: typeof context) =>
		path === join(env.cwd, "denied.png")
			? Promise.resolve({
					ok: false as const,
					error: new FileError("permission_denied", "can't stat"),
				})
			: info(path, ctx),
	);
	const read = t.mock.method(env, "readBinaryFile", async () => ({
		ok: true as const,
		// The view, rather than its entire backing buffer, is the image.
		value: new Uint8Array([0, 1, 2, 3, 0]).subarray(1, 4),
	}));
	for (const response of [
		ok(null),
		ok({ path: "missing.png" }),
		ok({ path: "denied.png" }),
		ok({ path: "empty.png" }),
	]) {
		const reply = await render(env, { args }, response);
		assert.equal(success(reply).screenshotPath, shot);
		assert.deepEqual(reply.output[1], { type: "image", mimeType: "image/png", data: "AQID" });
	}
	const suppressed = await render(env, { args }, ok({ changed: false, path: "missing.png" }));
	assert.equal(suppressed.output.length, 1);
	assert.deepEqual(
		read.mock.calls.map((call) => call.arguments[0]),
		Array.from({ length: 4 }, () => shot),
	);
});

await test(
	"symlinked screenshots check target type and size before reading",
	posixOnly,
	async (t) => {
		const env = new Local(await temp(t));
		const shot = join(env.cwd, "shot.png");
		const oversized = join(env.cwd, "oversized.png");
		const empty = join(env.cwd, "empty.png");
		await writeFile(shot, new Uint8Array([1, 2, 3]));
		await writeFile(oversized, "");
		await truncate(oversized, MAX_IMAGE_BYTES + 1);
		await writeFile(empty, "");
		const read = t.mock.method(env, "readBinaryFile");
		for (const target of [oversized, empty, env.cwd, join(env.cwd, "missing.png")]) {
			const link = join(env.cwd, "unchecked.png");
			await symlink(target, link);
			const reply = await render(env, { args: ["screenshot", link] }, ok({ path: link }));
			assert.equal(reply.output.length, 1);
			assert.equal(read.mock.callCount(), 0);
			await rm(link);
		}
		const link = join(env.cwd, "linked.png");
		await symlink(shot, link);
		const reply = await render(env, { args: ["screenshot", link] }, ok({ path: link }));
		assert.equal(success(reply).screenshotPath, link);
		assert.deepEqual(reply.output[1], { type: "image", mimeType: "image/png", data: "AQID" });
		assert.equal(read.mock.callCount(), 1);

		t.mock.method(env, "canonicalPath", async () => ({
			ok: false as const,
			error: new FileError("aborted", "cancelled resolving screenshot link"),
		}));
		await assert.rejects(render(env, { args: ["screenshot", link] }, ok({ path: link })), {
			code: "aborted",
			message: "cancelled resolving screenshot link",
		});
		assert.equal(read.mock.callCount(), 1);
	},
);

await test(
	"batch screenshots load concurrently in input order and propagate host aborts",
	{ timeout: 5_000 },
	async (t) => {
		const env = new Local(await temp(t));
		const first = join(env.cwd, "first.png");
		const second = join(env.cwd, "second.png");
		await writeFile(first, "\x01");
		await writeFile(second, "\x02");
		const read = env.readBinaryFile.bind(env);
		const later = Promise.withResolvers<undefined>();
		const mocked = t.mock.method(
			env,
			"readBinaryFile",
			async (path: string, ctx: typeof context) => {
				if (path === first) {
					await later.promise;
				}
				const image = await read(path, ctx);
				if (path === second) {
					later.resolve(undefined);
				}
				return image;
			},
		);
		const args = ["batch", "screenshot first.png", "screenshot second.png"];
		const data = [first, second].map((path) => ({
			command: ["screenshot"],
			success: true,
			data: { path },
		}));
		const reply = await render(env, { args }, ok({ results: data }));
		assert.equal(success(reply).screenshotPath, first);
		assert.deepEqual(
			reply.output.slice(1).map((item) => item.type === "image" && item.data),
			["AQ==", "Ag=="],
		);
		mocked.mock.mockImplementation(async () => ({
			ok: false as const,
			error: new FileError("aborted", "host cancelled screenshot read"),
		}));
		await assert.rejects(render(env, { args: ["screenshot", first] }, ok(null)), {
			code: "aborted",
			message: "host cancelled screenshot read",
		});
	},
);

await test("explicit browser output is atomic and cleans temporary siblings after aborted or fenced writes", async (t) => {
	const env = new Local(await temp(t));
	const outputPath = join(env.cwd, "browser.txt");
	await writeFile(outputPath, "original");
	const params = { args: ["get", "title"], outputPath };
	const proc = ok({ title: "replacement" });
	const reason = new Error("cancelled during rename");
	const abort = new AbortController();
	const rename = env.renameFile.bind(env);
	const hostRename = t.mock.method(env, "renameFile", async (from: string, to: string) => {
		assert.equal(to, outputPath);
		assert.ok(from.startsWith(outputPath + ".") && from.endsWith(".tmp"));
		assert.equal(await readFile(to, "utf8"), "original");
		assert.equal(await readFile(from, "utf8"), "replacement");
		abort.abort(reason);
		return { ok: false as const, error: new FileError("aborted", "atomic rename aborted") };
	});
	const remove = t.mock.method(env, "remove");
	await assert.rejects(render(env, params, proc, { abortSignal: abort.signal }), {
		message: reason.message,
	});
	assert.equal(remove.mock.callCount(), 1);
	assert.equal(remove.mock.calls[0]?.arguments[2].abortSignal, undefined);
	assert.deepEqual(await readdir(env.cwd), ["browser.txt"]);
	assert.equal(await readFile(outputPath, "utf8"), "original");
	hostRename.mock.mockImplementation(async () => {
		throw new Error(LOCK_LEASE_LOST);
	});
	await assert.rejects(render(env, params, proc), { message: LOCK_LEASE_LOST });
	assert.deepEqual(await readdir(env.cwd), ["browser.txt"]);

	hostRename.mock.mockImplementation(rename);
	assert.equal(success(await render(env, params, proc)).outputPath, outputPath);
	assert.equal(await readFile(outputPath, "utf8"), "replacement");
});

await test("nonblank output filenames preserve literal trailing spaces", posixOnly, async (t) => {
	const env = new Local(await temp(t));
	await writeFile(join(env.cwd, "report.txt"), "original");
	env.response = () => ok({ title: "new report" });
	const r = runtime(t, { mode: "ephemeral" });
	const reply = await r.executeBrowser(
		{ args: ["get", "title"], outputPath: "report.txt " },
		env.context,
	);
	assert.equal(success(reply).outputPath, join(env.cwd, "report.txt "));
	assert.equal(await readFile(join(env.cwd, "report.txt "), "utf8"), "new report");
	assert.equal(await readFile(join(env.cwd, "report.txt"), "utf8"), "original");
});

await test("long single lines get a UTF-8-safe preview on both spill success and spill failure", async (t) => {
	const env = new Local(await temp(t));
	const args = ["get", "text"];
	const value = "a" + "🌎".repeat(DEFAULT_MAX_BYTES);
	const proc = ok({ text: value });
	const spilled = await render(env, { args, outputPath: "  " }, proc);
	const saved = success(spilled).outputPath;
	assert.ok(typeof saved === "string");
	try {
		assert.ok(plain(spilled).startsWith("a🌎"));
		assert.match(plain(spilled), /Full output saved/u);
		assert.equal(await readFile(saved, "utf8"), value);
	} finally {
		await rm(saved);
	}
	await mkdir(join(env.cwd, "directory"));
	const unwritable = await render(env, { args, outputPath: "directory" }, proc);
	const fallback = plain(unwritable);
	assert.ok(fallback.startsWith("a🌎"));
	assert.match(fallback, /Could not save/u);
	assert.doesNotMatch(fallback, /�/u);
	assert.ok(Buffer.byteLength(fallback) <= DEFAULT_MAX_BYTES);
});

await test("inline structured output is bounded once and the obsolete batch-image export is gone", async (t) => {
	const env = new Local(await temp(t));
	const serialization = t.mock.method(JSON, "stringify");
	const reply = await render(
		env,
		{ args: ["get", "title"], outputPath: "  " },
		ok({ title: "Page" }),
	);
	assert.equal(plain(reply), "Page");
	assert.equal(success(reply).outputPath, undefined);
	const structures = serialization.mock.calls.filter(
		({ arguments: [input] }) =>
			adapter.isRecord(input) &&
			input.command === "get" &&
			input.ok === true &&
			input.exitCode === 0,
	);
	assert.equal(structures.length, 1);
	assert.equal(Object.hasOwn(browserOutput, "MAX_BATCH_IMAGES"), false);
});

await test("file results preserve causes and codes, and literal tilde prefixes do not look up home", async (t) => {
	const env = new Local(await temp(t));
	const hostError = new FileError("aborted", "home lookup interrupted");
	const absolute = env.absolutePath.bind(env);
	const mocked = t.mock.method(env, "absolutePath", (path: string, ctx: typeof context) =>
		path === "~" ? Promise.resolve({ ok: false as const, error: hostError }) : absolute(path, ctx),
	);
	assert.throws(() => unwrap({ ok: false, error: hostError }), {
		code: "aborted",
		cause: hostError,
	});
	await assert.rejects(targetHome(env, context, undefined, {}), {
		code: "aborted",
		cause: hostError,
	});
	assert.equal(
		await resolveMachinePath(localMachine(env), "~draft.txt"),
		join(env.cwd, "~draft.txt"),
	);
	assert.deepEqual(
		mocked.mock.calls.map((call) => call.arguments[0]),
		["~", join(env.cwd, "~draft.txt")],
	);
	for (const path of ["~/draft.txt", "~\\draft.txt"]) {
		const home = join(env.cwd, "home");
		assert.equal(
			await resolveMachinePath({ ...localMachine(env), homeDir: home }, path),
			join(home, "draft.txt"),
		);
	}
});

await test("spill deletes partially written files on failure and clears the signal for abort cleanup", async (t) => {
	const env = new Local(await temp(t));
	const output = join(env.cwd, "spill.txt");
	t.mock.method(env, "createTempFile", async () => ({ ok: true as const, value: output }));
	const remove = t.mock.method(env, "remove");
	const hostError = new FileError("unknown", "Aborted conversion, disk is full");
	const abort = new AbortController();
	const reason = new Error("stopped saving spill");
	const written = t.mock.method(env, "writeFile", async () => {
		await writeFile(output, "partial");
		return { ok: false as const, error: hostError };
	});
	await assert.rejects(spill(env, context, "payload", "fixture-"), {
		code: hostError.code,
		cause: hostError,
	});
	assert.deepEqual(await readdir(env.cwd), []);
	written.mock.mockImplementation(async () => {
		await writeFile(output, "partial");
		abort.abort(reason);
		throw reason;
	});
	await assert.rejects(spill(env, { abortSignal: abort.signal }, "payload", "fixture-"), {
		message: reason.message,
	});
	assert.equal(remove.mock.calls[1]?.arguments[2].abortSignal, undefined);
	assert.deepEqual(await readdir(env.cwd), []);
});

await test("durable subjects use whole surrogate pairs at both compaction boundaries", () => {
	for (const offset of [79, 99]) {
		const action = "a".repeat(offset) + "😀" + "z".repeat(200);
		const subject = adapter.browserSubject(
			{ args: ["click"] },
			{ details: { confirmationAction: action } },
		);
		assert.equal(subject.confirmationAction, "a".repeat(79));
	}
});

await test("dispose waits for in-flight web search to settle", { timeout: 5_000 }, async (t) => {
	const env = new Local(await temp(t));
	const entered = Promise.withResolvers<undefined>();
	const finish = Promise.withResolvers<undefined>();
	const r = runtime(t, {
		homeDir: env.cwd,
		webSearch: { enabled: true, exaApiKey: "test-exa" },
		fetcher: async () => {
			entered.resolve(undefined);
			await finish.promise;
			return Response.json({ results: [] });
		},
	});
	const search = r.executeWebSearch({ query: "question" }, env.context);
	await Promise.race([
		entered.promise,
		search.then((reply) => {
			throw new Error(`Search settled before fetch: ${plain(reply)}`);
		}),
	]);
	let disposed = false;
	const disposal = r.dispose().then(() => {
		disposed = true;
		return disposed;
	});
	try {
		await setImmediate();
		assert.equal(disposed, false);
	} finally {
		finish.resolve(undefined);
	}
	assert.equal(success(await search).provider, "exa");
	await disposal;
	assert.equal(disposed, true);
});

after(() => rm(fixtures, { recursive: true, force: true }));
