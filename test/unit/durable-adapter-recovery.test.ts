import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readdir, readFile, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
	MemoryStorage,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import * as adapter from "../../src/durable/index.js";
import { canReattach, reportsUnexpectedLaunch } from "../../src/portable/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import { plan, routeApproval, runSession } from "../../src/env/browser-session.js";
import { boundedDiagnostic, hostFor, verify } from "../../src/env/host-profile.js";
import { withLock } from "../../src/env/locks.js";
import {
	cleanupOrphanedHost,
	daemonIdentity,
	ensureHost,
	release,
} from "../../src/env/shared-host.js";
import {
	current,
	DURABLE_TABS_DIR,
	hash,
	heartbeat,
	markerAddress,
	otherMarkers,
	pendingCleanupPeers,
	withInventory,
	withSessionLock,
	type Marker,
	type SessionLease,
} from "../../src/env/markers.js";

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
class Remote extends NodeExecutionEnv {
	override readonly id: string;
	readonly calls: adapter.BrowserProcessRunOptions[] = [];

	readonly tabs = new Set<string>();
	readonly endpoint = "ws://127.0.0.1:9888/devtools/browser/fixture";
	cdpUrl = this.endpoint;
	readonly closed: string[] = [];
	readonly profileRoot: string;
	readonly context;
	next = 0;
	refuse = false;
	dead = false;
	failClose = false;
	timeoutDaemonClose = false;
	launchError = false;
	response: (args: readonly string[]) => adapter.BrowserProcessResult = () => ok({ title: "Page" });
	constructor(cwd: string, id = "machine:a") {
		super({ cwd });
		this.id = id;
		this.profileRoot = join(cwd, "private");
		this.context = {
			api: { env: this, conversationId: 1 },
			context,
			capabilities: {
				processRunner: this.runner,
				fetcher: this.fetcher,
				profileRoot: this.profileRoot,
			},
		};
	}
	readonly fetcher: adapter.BrowserFetcher = async (input) => {
		if (this.dead) {
			throw new Error("Connection refused", { cause: { code: "ECONNREFUSED" } });
		}
		const url = input instanceof Request ? input.url : String(input);

		if (this.refuse) {
			return new Response(null, { status: 503 });
		}
		if (url.endsWith("/json/version")) {
			return Response.json({ webSocketDebuggerUrl: this.endpoint });
		}
		if (url.endsWith("/json/list")) {
			return Response.json([...this.tabs].map((id) => ({ id })));
		}
		if (url.includes("/json/close/")) {
			if (this.failClose) {
				return new Response(null, { status: 503 });
			}
			const id = url.split("/").at(-1);
			assert.ok(id !== undefined);
			this.tabs.delete(id);
			this.closed.push(id);
			return new Response("closing");
		}
		throw new Error("Unexpected request");
	};
	readonly runner: adapter.BrowserProcessRunner = {
		supportsStdin: true,
		run: async (env, options) => {
			assert.equal(env, this);
			this.calls.push(options);
			return this.dispatch(options.argv);
		},
	};
	private async dispatch(argv: readonly string[]): Promise<adapter.BrowserProcessResult> {
		if (argv.includes("--profile")) {
			if (this.launchError) {
				throw new Error("Process runner interrupted");
			}
			const path = argument(argv, "--profile");
			await mkdir(path, { recursive: true });
			await writeFile(join(path, "DevToolsActivePort"), "9888\n/devtools/browser/fixture");
			return ok({});
		}
		if (argv.includes("--cdp")) {
			const requested = argument(argv, "tab");
			if (requested !== "new") {
				assert.ok(this.tabs.has(requested));
				return ok({ targetId: requested });
			}
			const targetId = "T" + String(++this.next);
			this.tabs.add(targetId);
			return ok({ targetId });
		}
		if (argv.includes("cdp-url")) {
			return ok({ cdpUrl: this.cdpUrl });
		}
		if (argv.includes("info")) {
			return ok({ active: true, pid: 1234, socketDir: this.cwd });
		}
		if (argv.includes("close") && !argv.includes("tab")) {
			return { ...ok({ closed: true }), timedOut: this.timeoutDaemonClose };
		}
		return this.response(argv);
	}
	get hostCloses(): number {
		return this.calls.filter(
			({ argv }) =>
				argv.includes("close") && argv.some((arg) => arg.startsWith("pi-shared-browser-")),
		).length;
	}
	get directory(): string {
		return join(this.profileRoot, DURABLE_TABS_DIR);
	}
	async markerFiles(): Promise<string[]> {
		return (await readdir(this.directory))
			.filter((n) => n.endsWith(".json") && !n.endsWith(".tombstone.json"))
			.sort((a, b) => a.localeCompare(b));
	}
	async activeArtifacts(): Promise<string[]> {
		return (await readdir(this.directory)).filter(
			(n) =>
				(n.endsWith(".json") && !n.endsWith(".tombstone.json")) ||
				n.includes(".hb-") ||
				n.endsWith(".lock") ||
				n.includes(".lock.pending-"),
		);
	}
	async marker(): Promise<string> {
		const name = (await this.markerFiles()).at(-1);
		assert.ok(name !== undefined);
		return join(this.directory, name);
	}
}
function runtime(t: TestContext, options: Partial<adapter.EnvBrowserOptions> = {}) {
	const instance = adapter.createEnvBrowserRuntime({ sessionId: "store", ...options });
	t.after(() => instance.dispose());
	return instance;
}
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
			const models = createModels();
			const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
			models.setProvider(faux.provider);
			const registry = createRegistry();
			registry.install(extension);
			const model = faux.getModel();
			const config = { models, registry, env: () => env };
			const harness = await Harness.open(new MemoryStorage(), config, context);
			const root = await harness.root(context, {
				agent: { model: { provider: model.provider, modelId: model.id } },
			});
			t.after(() => harness.close(context));
			t.after(() => extension.dispose());
			assert.equal(root.id, ROOT_CONVERSATION_ID);
			const call = fauxToolCall("agent_browser", { args: ["get", "title"] });
			const first = fauxAssistantMessage(call, { stopReason: "toolUse" });
			faux.setResponses([first, fauxAssistantMessage("Done")]);
			await (await root.submit({ type: "input", content: "run" }, context)).wait(context);
			assert.match(
				JSON.stringify((await root.entries({}, 100, undefined, context)).items),
				/Page/u,
			);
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

await test("machine movement detaches with the old capability, forgets fresh and pending handles, and rechecks trust", async (t) => {
	const a = new Remote(await temp(t));
	const b = new Remote(await temp(t), "machine:b");
	const r = runtime(t, { trust: (cwd) => cwd === a.cwd, env: { EXA_API_KEY: "configured" } });
	success(await r.executeBrowser({ args: ["get", "title"], profile: "work" }, a.context));
	const state = r.getLogicalState();
	assert.equal(state?.tabMarker?.hasAttachedTab, true);
	assert.deepEqual(state.surfaceGating, { projectTrusted: true, searchVisible: true });
	success(await r.executeBrowser({ args: ["get", "title"], sessionMode: "fresh" }, a.context));
	assert.ok(r.getLogicalState()?.activeFreshSession !== undefined);
	success(await r.executeBrowser({ args: ["get", "title"] }, b.context));
	const moved = r.getLogicalState();
	assert.ok(moved);
	assert.deepEqual(adapter.parseLogicalState(moved), moved);
	assert.equal(moved.routeGeneration, 2);
	assert.equal(moved.lastMachineId, "machine:b");
	assert.equal(moved.activeFreshSession, undefined);
	assert.equal(moved.surfaceGating?.projectTrusted, false);
	assert.equal(moved.profile, "work");
	assert.ok(b.calls.some((c) => c.argv.includes(join(b.profileRoot, "profiles", "work"))));
	assert.doesNotMatch(
		JSON.stringify(moved),
		/ownedTargetIds|targetId|profileDir|daemonPid|browserId|port|socketDir|credentials|T1|configured/u,
	);
	assert.equal(a.hostCloses, 1);
	assert.equal(b.hostCloses, 0);
	await r.releaseMachine(a.id);
	await r.releaseMachine(a.id);
	assert.equal(a.hostCloses, 1);
	await r.dispose();
	assert.equal(b.hostCloses, 1);
});

await test("failed capability preflights on another machine leave the active machine's browser and state intact", async (t) => {
	const a = new Remote(await temp(t), "machine:a");
	const b = new Remote(await temp(t), "machine:b");
	const r = runtime(t, { trust: (cwd) => cwd === a.cwd, env: { EXA_API_KEY: "configured" } });
	success(await r.executeBrowser({ args: ["get", "title"], profile: "work" }, a.context));
	success(await r.executeBrowser({ args: ["get", "title"], sessionMode: "fresh" }, a.context));
	const before = r.getLogicalState();
	assert.equal(before?.lastMachineId, "machine:a");
	assert.equal(before.tabMarker?.hasAttachedTab, true);
	assert.ok(before.activeFreshSession !== undefined);
	assert.equal(a.hostCloses, 0);

	// 1. Official Pi 1.12.0 NodeExecutionEnv on machine B (no processRunner) rejects stdin before load()/cleanup().
	const officialDrop = await r.executeBrowser(
		{ args: ["batch", "--bail"], stdin: '[["get","title"]]' },
		{ api: { env: b, conversationId: 1 }, context },
	);
	assert.equal(officialDrop.isError, true);
	assert.match(plain(officialDrop), /ShellExecOptions\.stdin.*supportsStdin/u);
	assert.equal(a.hostCloses, 0);
	assert.deepEqual(r.getLogicalState(), before);

	// 2. Runner with supportsStdin: false on machine B rejects stdin before load()/cleanup().
	const noStdinRunner = await r.executeBrowser(
		{ args: ["eval", "--stdin"], stdin: "document.title" },
		{
			...b.context,
			capabilities: {
				...b.context.capabilities,
				processRunner: { ...b.runner, supportsStdin: false },
			},
		},
	);
	assert.equal(noStdinRunner.isError, true);
	assert.match(plain(noStdinRunner), /supportsStdin/u);
	assert.equal(a.hostCloses, 0);
	assert.deepEqual(r.getLogicalState(), before);

	// 3. Machine B lacking both processRunner and env.exec rejects before load()/cleanup().
	const noExecEnv = Object.assign(new Remote(await temp(t), "machine:c"), { exec: undefined });
	const noExec = await r.executeBrowser(
		{ args: ["get", "title"] },
		{ api: { env: noExecEnv, conversationId: 1 }, context },
	);
	assert.equal(noExec.isError, true);
	assert.match(plain(noExec), /ExecutionEnv with exec/u);
	assert.equal(a.hostCloses, 0);
	assert.deepEqual(r.getLogicalState(), before);

	// 4. Web search on machine B without a BrowserFetcher rejects before load()/cleanup().
	const noFetcher = await r.executeWebSearch(
		{ query: "pi" },
		{ api: { env: b, conversationId: 1 }, context },
	);
	assert.equal(noFetcher.isError, true);
	assert.match(plain(noFetcher), /BrowserFetcher/u);
	assert.equal(a.hostCloses, 0);
	assert.deepEqual(r.getLogicalState(), before);

	// 5. Cancellation during target config loading (even when the config read resolves normally)
	//    rejects before detaching machine A.
	const cancelController = new AbortController();
	const cancelReason = new Error("cancelled during target config load");
	const originalReadTextFile = b.readTextFile.bind(b);
	b.readTextFile = async (path, ctx) => {
		if (!cancelController.signal.aborted) {
			cancelController.abort(cancelReason);
			return { ok: true, value: "{}" };
		}
		return originalReadTextFile(path, ctx);
	};
	try {
		const cancelled = await r.executeBrowser(
			{ args: ["get", "title"] },
			{
				...b.context,
				context: { abortSignal: cancelController.signal },
				capabilities: { ...b.context.capabilities, homeDir: b.cwd },
			},
		);
		assert.equal(cancelled.isError, true);
		assert.equal(plain(cancelled), cancelReason.message);
		assert.equal(a.hostCloses, 0);
		assert.deepEqual(r.getLogicalState(), before);
	} finally {
		b.readTextFile = originalReadTextFile;
	}

	// 6. Machine A's session is still alive and reusable; a valid move to machine B detaches machine A once.
	success(await r.executeBrowser({ args: ["get", "title"] }, a.context));
	assert.equal(a.hostCloses, 0);
	success(await r.executeBrowser({ args: ["get", "title"] }, b.context));
	assert.equal(a.hostCloses, 1);
	assert.equal(r.getLogicalState()?.lastMachineId, "machine:b");
});

await test("tab_gone and pre-dispatch stale CDP failures replay exactly once for read-only calls, never ambiguous failures", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	const gone = result({ success: false, code: "tab_gone", error: "gone" }, 1);
	let runs = 0;
	env.response = () => {
		runs++;
		return gone;
	};
	await r.executeBrowser({ args: ["get", "title"] }, env.context);
	assert.equal(runs, 2);
	assert.equal(env.next, 1);
	assert.ok(env.calls.some(({ argv }) => argv.includes("--cdp") && argv.at(-1) === "T1"));
	await r.executeBrowser({ args: ["click", "@e1"] }, env.context);
	assert.equal(runs, 3);
	const parsed = parseArgv(["get", "title"]);
	assert.ok(
		canReattach(parsed, result({ success: false, error: "Failed to connect to CDP: failure" }, 1)),
	);
	const partial = result([{ success: true }, { success: false, code: "tab_gone" }], 1);
	for (const proc of [
		{ ...gone, aborted: true },
		{ ...gone, timedOut: true },
		partial,
		result({ code: "outcome_unknown", error: "tab_gone" }, 1),
		result({ code: "other", error: "tab_gone" }, 1),
		result({ success: false, error: "Page mentioned tab_gone in text" }, 1),
	]) {
		assert.equal(canReattach(parsed, proc), false);
	}
});

await test("only read-only batches can retry a successful step from a stray local browser", () => {
	const launched = { lifecycle: { launched: true } };
	for (const payload of [{ result: launched }, { data: launched }]) {
		const results = [{ success: true, ...payload }];
		const wrapped = { success: true, data: { results } };
		assert.ok(reportsUnexpectedLaunch(wrapped));
		for (const proc of [result(results), result(wrapped)]) {
			assert.ok(canReattach(parseArgv(["batch", "get title"]), proc));
			assert.ok(!canReattach(parseArgv(["batch", "click @e1"]), proc));
		}
	}
});

await test("tab_gone replaces a vanished root only after checking the live targets", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	env.response = () => {
		env.tabs.delete("T1");
		env.response = () => ok({ title: "replacement" });
		return result({ success: false, code: "tab_gone", error: "gone" }, 1);
	};
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	const marker: unknown = JSON.parse(await readFile(await env.marker(), "utf8"));
	assert.ok(adapter.isRecord(marker));
	assert.equal(marker.rootTargetId, "T2");
	assert.deepEqual(marker.ownedTargetIds, ["T2"]);
});
await test("stale CDP reuses the page, and a profile switch first releases the old host", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	const args = ["get", "title"];
	success(await r.executeBrowser({ args }, env.context));
	let retries = 0;
	env.response = () =>
		++retries === 1
			? result({ success: false, error: "Failed to connect to CDP: disconnected" }, 1)
			: ok({ title: "Original" });
	assert.equal(plain(await r.executeBrowser({ args }, env.context)), "Original");
	assert.equal(env.next, 1);
	assert.ok(env.calls.some(({ argv }) => argv.includes("--cdp") && argv.at(-1) === "T1"));
	success(await r.executeBrowser({ args, profile: "v1..2" }, env.context));
	assert.equal(r.getLogicalState()?.profile, "v1..2");
	assert.deepEqual(env.closed, ["T1"]);
	assert.equal(env.hostCloses, 1);
	assert.equal(env.next, 2);
});
await test("clearing the profile setting stops reusing a persisted per-call profile", async (t) => {
	const env = new Remote(await temp(t));
	const config = join(env.cwd, "config.json");
	await writeFile(config, "{}");
	const r = runtime(t, { profile: "", env: { PI_AGENT_BROWSER_CONFIG: config } });
	const args = ["get", "title"];
	success(await r.executeBrowser({ args, profile: "work" }, env.context));
	assert.equal(r.getLogicalState()?.profile, "work");
	success(await r.executeBrowser({ args }, env.context));
	assert.equal(r.getLogicalState()?.profile, undefined);
	assert.ok(env.calls.some(({ argv }) => argv.includes(join(env.profileRoot, "profile"))));
	await writeFile(config, JSON.stringify({ browser: { sharedProfile: "machine" } }));
	success(await r.executeBrowser({ args }, env.context));
	assert.equal(r.getLogicalState()?.profile, undefined);
	assert.ok(
		env.calls.some(({ argv }) => argv.includes(join(env.profileRoot, "profiles", "machine"))),
	);
});
await test("a failed --omit-command batch still tracks opened tabs, screenshots, and parked approvals", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	await writeFile(join(env.cwd, (await r.resolveRootId(1)) + ".pid"), "1234");
	await writeFile(join(env.cwd, "shot.png"), new Uint8Array([1, 2, 3]));
	env.response = () =>
		result(
			[
				{ index: 0, success: false, error: "No such element" },
				{ index: 1, success: true, result: { targetId: "new-tab" } },
				{ index: 2, success: true, result: { path: "shot.png" } },
				{
					index: 3,
					success: true,
					result: { confirmation_required: true, confirmation_id: "p", action: "tab_close" },
				},
			],
			1,
		);
	const batch = await r.executeBrowser(
		{
			args: [
				"batch",
				"--omit-command",
				"get text #missing",
				"tab new",
				"screenshot shot.png",
				"tab close",
			],
		},
		env.context,
	);
	assert.equal(batch.isError, true);
	assert.deepEqual(batch.output.slice(1), [{ type: "image", data: "AQID", mimeType: "image/png" }]);
	assert.ok(adapter.isRecord(batch.details));
	assert.equal(batch.details.confirmationRequired, true);
	assert.equal(batch.details.confirmationId, "p");
	assert.equal(batch.details.confirmationAction, "tab_close");
	assert.ok(typeof batch.details.confirmationMessage === "string");
	assert.match(batch.details.confirmationMessage, /confirm p.*deny p/u);
	assert.equal(r.getLogicalState()?.tabMarker?.tabCount, 2);
	assert.equal(r.getLogicalState()?.approval?.tabAction, "close");
});

await test("a batch-level vanished tab does not erase the replacement opened in that batch", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	env.tabs.delete("T1");
	env.tabs.add("replacement");
	env.response = () =>
		result(
			{
				success: false,
				code: "tab_gone",
				data: { results: [{ index: 0, success: true, result: { targetId: "replacement" } }] },
			},
			1,
		);
	assert.equal((await r.executeBrowser({ args: ["batch", "tab new"] }, env.context)).isError, true);
	const marker = await liveMarker(env, await r.resolveRootId(1));
	assert.equal(marker?.targetId, "replacement");
	assert.deepEqual(marker.ownedTargetIds, ["replacement"]);
});

await test("a parked attachment does not publish an attached daemon stamp", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	const root = await r.resolveRootId(1);
	await writeFile(join(env.cwd, root + ".pid"), "1234");
	const processRunner: adapter.BrowserProcessRunner = {
		run: (machine, options, ctx) =>
			options.argv.includes("--cdp")
				? Promise.resolve(
						ok({
							confirmation_required: true,
							confirmation_id: "attach",
							action: "tab_new",
						}),
					)
				: env.runner.run(machine, options, ctx),
	};
	success(
		await r.executeBrowser(
			{ args: ["get", "title"] },
			{
				...env.context,
				capabilities: { ...env.context.capabilities, processRunner },
			},
		),
	);
	const marker = await liveMarker(env, root);
	assert.equal(marker?.pendingApproval?.id, "attach");
	assert.equal(marker.attachedBy, undefined);
	assert.equal(marker.daemonStamp, undefined);
});

await test("approval replay is daemon-bound and uncertain confirmation preserves the pending command", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t, { env: { AGENT_BROWSER_SOCKET_DIR: env.cwd } });
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	const pidPath = join(env.cwd, (await r.resolveRootId(1)) + ".pid");
	await writeFile(pidPath, "1234");
	const parked = ok({ confirmation_required: true, confirmation_id: "abc", action: "tab_new" });
	env.response = () => parked;
	success(await r.executeBrowser({ args: ["tab", "new", "https://example.org"] }, env.context));
	assert.deepEqual(r.getLogicalState()?.approval, {
		action: "tab_new",
		id: "abc",
		machineId: env.id,
		tabAction: "new",
	});
	const replay = success(await r.executeBrowser({ args: ["click", "@e1"] }, env.context));
	assert.ok(adapter.isRecord(replay.data) && replay.data.confirmation_id === "abc");
	assert.equal(env.calls.filter((c) => c.argv.includes("click")).length, 0);
	const nested = ok({
		action: "tab_new",
		confirmed: true,
		result: {
			id: "abc",
			success: true,
			data: {
				confirmation_required: true,
				confirmation_id: "abc",
				action: "navigate",
				targetId: "",
			},
		},
	});
	const confirm = () => r.executeBrowser({ args: ["confirm", "abc"] }, env.context);
	env.refuse = true;
	assert.match(plain(await confirm()), /inconclusive/iu);
	env.refuse = false;
	env.response = () => ({ ...nested, timedOut: true });
	assert.ok((await confirm()).isError);
	assert.equal(r.getLogicalState()?.approval?.id, "abc");
	env.response = () => result({ success: true, error: "No pending confirmation" });
	await confirm();
	assert.equal(r.getLogicalState()?.approval?.id, "abc");
	env.response = () => nested;
	success(await confirm());
	assert.deepEqual(r.getLogicalState()?.approval, {
		id: "abc",
		action: "navigate",
		machineId: env.id,
		tabAction: "new",
	});
	assert.equal(r.getLogicalState()?.expiredApprovalId, undefined);
	assert.equal(r.getLogicalState()?.tabMarker?.tabCount, 1);
	assert.deepEqual((await liveMarker(env, await r.resolveRootId(1)))?.ownedTargetIds, ["T1"]);
	env.tabs.add("approved");
	env.response = () =>
		ok({
			action: "navigate",
			confirmed: true,
			result: { id: "abc", success: true, data: { targetId: "approved" } },
		});
	success(await confirm());
	assert.equal(r.getLogicalState()?.approval, undefined);
	assert.equal(r.getLogicalState()?.tabMarker?.tabCount, 2);
	assert.equal(r.getLogicalState()?.tabMarker?.tabAction, "new");
	env.response = () => parked;
	success(await r.executeBrowser({ args: ["tab", "new"] }, env.context));
	await utimes(pidPath, new Date(0), new Date(0));
	assert.match(plain(await confirm()), /No pending confirmation/u);
	assert.equal(r.getLogicalState()?.approval, undefined);
	assert.equal(env.calls.filter((c) => c.argv.includes("confirm")).length, 4);
});

await test("fresh approval cleanup survives a machine move and a dead daemon", async (t) => {
	const env = new Remote(await temp(t));
	const other = new Remote(await temp(t), "other");
	const socketEnv = { env: { AGENT_BROWSER_SOCKET_DIR: env.cwd } };
	const r = runtime(t, socketEnv);
	const fresh = (args: string[]) => r.executeBrowser({ args, sessionMode: "fresh" }, env.context);
	const title = ["get", "title"];
	success(await fresh(title));
	success(
		await runtime(t, socketEnv).executeBrowser({ args: title, sessionMode: "fresh" }, env.context),
	);
	const session = r.getLogicalState()?.activeFreshSession;
	assert.ok(session !== undefined);
	const pid = join(env.cwd, session + ".pid");
	await writeFile(pid, "1234");
	const park = async () => {
		env.response = () =>
			ok({ confirmation_required: true, confirmation_id: "fresh-id", action: "click" });
		success(await fresh(["click", "@e1"]));
		assert.equal(r.getLogicalState()?.approval?.id, "fresh-id");
	};
	await park();
	env.response = () => ok({ title: "New process" });
	await utimes(pid, new Date(0), new Date(0));
	success(await fresh(title));
	assert.equal(r.getLogicalState()?.approval, undefined);
	await park();
	success(await r.executeBrowser({ args: ["--version"] }, other.context));
	assert.equal(r.getLogicalState()?.expiredApprovalId, "fresh-id");
	assert.equal(r.getLogicalState()?.approval, undefined);
	env.response = () => ok({ denied: true, action: "click" });
	success(await fresh(["deny", "fresh-id"]));
	assert.equal(r.getLogicalState()?.expiredApprovalId, undefined);
});

await test("auto-connect ignores the executable configured for browser launches", async (t) => {
	const env = new Remote(await temp(t));
	const config = join(env.cwd, "config.json");
	await writeFile(config, JSON.stringify({ browser: { executablePath: "/launch-only" } }));
	const r = runtime(t, { mode: "auto-connect", env: { PI_AGENT_BROWSER_CONFIG: config } });
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	const command = env.calls.find(({ argv }) => argv.includes("title"));
	assert.ok(command);
	assert.ok(command.argv.includes("--auto-connect"));
	assert.ok(command.argv.includes("--pin-tab"));
	assert.ok(!command.argv.includes("--executable-path"));
});

await test("approval discovery releases the inventory lock before probing CDP", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	const root = await r.resolveRootId(1);
	await writeFile(join(env.cwd, root + ".pid"), "1234");
	env.response = () =>
		ok({ confirmation_required: true, confirmation_id: "pending", action: "click" });
	success(await r.executeBrowser({ args: ["click", "@e1"] }, env.context));
	env.response = () => ok({ denied: true, action: "click" });
	let firstProbe = true;
	const fetcher: adapter.BrowserFetcher = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (firstProbe && url.endsWith("/json/version")) {
			firstProbe = false;
			await assert.rejects(readdir(join(env.directory, hash(env.id) + ".lock")), {
				code: "ENOENT",
			});
		}
		return env.fetcher(input, init);
	};
	success(
		await r.executeBrowser(
			{ args: ["deny", "pending"] },
			{
				...env.context,
				capabilities: { ...env.context.capabilities, fetcher },
			},
		),
	);
	assert.equal(firstProbe, false);
});

await test("explicit close targets the root only; peer pins and retryable cleanup protect live hosts", async (t) => {
	const env = new Remote(await temp(t));
	const a = runtime(t),
		b = runtime(t, { sessionId: "other" });
	success(await a.executeBrowser({ args: ["get", "title"] }, env.context));
	env.tabs.add("extra");
	env.response = () => ok({ targetId: "extra" });
	success(await a.executeBrowser({ args: ["tab", "new"] }, env.context));
	env.timeoutDaemonClose = true;
	assert.equal((await a.executeBrowser({ args: ["close"] }, env.context)).isError, true);
	env.timeoutDaemonClose = false;
	const markerPath = await env.marker();
	const marker: unknown = JSON.parse(await readFile(markerPath, "utf8"));
	assert.ok(
		adapter.isRecord(marker) && marker.rootTargetClosed === true && marker.pendingCleanup === true,
	);
	await writeFile(markerPath, JSON.stringify({ ...marker, targetId: "extra" }));
	success(await a.executeBrowser({ args: ["close"] }, env.context));
	success(await a.executeBrowser({ args: ["close"] }, env.context));
	assert.deepEqual(env.closed, ["T1"]);
	assert.ok(env.tabs.has("extra"));
	success(await b.executeBrowser({ args: ["tab", "extra"] }, env.context));
	await a.dispose();
	assert.ok(env.tabs.has("extra"));
	assert.equal(env.hostCloses, 0);
	env.refuse = true;
	await b.dispose();
	assert.equal(b.getLogicalState()?.pendingCleanup, true);
	assert.equal(env.hostCloses, 0);
	await env.marker();
	env.refuse = false;
	env.failClose = true;
	await b.dispose();
	assert.equal(env.hostCloses, 0);
	await env.marker();
	env.failClose = false;
	await b.dispose();
	await b.dispose();
	assert.equal(b.getLogicalState()?.pendingCleanup, undefined);
	assert.equal(env.hostCloses, 1);
	assert.ok(env.closed.includes("extra"));
	assert.match(plain(await b.executeBrowser({ args: ["get", "title"] }, env.context)), /disposed/u);
});

await test("leased disposal after an inconclusive close releases all owned tabs", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	env.tabs.add("extra");
	env.response = () => ok({ targetId: "extra" });
	success(await r.executeBrowser({ args: ["tab", "new"] }, env.context));
	env.refuse = true;
	assert.equal((await r.executeBrowser({ args: ["close"] }, env.context)).isError, true);
	env.refuse = false;
	await r.dispose();
	assert.deepEqual(env.closed, ["T1", "extra"]);
	assert.equal(env.hostCloses, 1);
});
await test("simultaneous owners attach once; heartbeat, an expired verified owner, and PID reuse are fenced", async (t) => {
	const env = new Remote(await temp(t));
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const published = Promise.withResolvers<boolean>();
	const rename = env.renameFile.bind(env);
	t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) => {
		const moved = await rename(...args);
		if (moved.ok && args[1].includes(".hb-")) {
			published.resolve(true);
		}
		return moved;
	});
	const a = runtime(t, { leaseTtlMs: 600, ownerPid: 44, ownerCreationTime: "old" });
	const b = runtime(t);
	const call = (r: ReturnType<typeof runtime>) =>
		r.executeBrowser({ args: ["get", "title"] }, env.context);
	for (const run of await Promise.allSettled([call(a), call(b)])) {
		if (run.status === "rejected") {
			throw new Error("Browser failed", { cause: run.reason });
		}
		success(run.value);
	}
	assert.equal(env.next, 1);
	const path = await env.marker();
	const before = await readFile(path, "utf8");
	t.mock.timers.tick(750);
	await published.promise;
	assert.equal(await readFile(path, "utf8"), before);
	assert.ok((await readdir(env.directory)).some((name) => name.includes(".hb-")));
	await b.dispose();
	assert.equal(env.hostCloses, 0);
	await a.dispose();
	assert.equal(env.hostCloses, 1);
	assert.deepEqual(await env.activeArtifacts(), []);
	assert.equal(await liveMarker(env, await a.resolveRootId(1)), undefined);
	const peer = runtime(t, {
		sessionId: "peer",
		isLeaseAlive: (lease) => lease.ownerPid === 44 && lease.ownerCreationTime === "live",
	});
	success(await call(peer));
	const record = await env.marker();
	const marker: unknown = JSON.parse(await readFile(record, "utf8"));
	assert.ok(adapter.isRecord(marker) && Array.isArray(marker.leases));
	// A stalled heartbeat expires the live caller's lease, too.
	const own: unknown = marker.leases[0];
	assert.ok(adapter.isRecord(own));
	own.expiresAt = 1;
	marker.leases.push({ id: "crashed", ownerPid: 44, ownerCreationTime: "old", expiresAt: 1 });
	await writeFile(record, JSON.stringify(marker));
	await peer.dispose();
	assert.equal(env.hostCloses, 2);
});

await test("a co-owner can release its lease while an expired peer's CDP is unreachable", async (t) => {
	const env = new Remote(await temp(t));
	const a = runtime(t),
		b = runtime(t);
	for (const owner of [a, b]) {
		success(await owner.executeBrowser({ args: ["get", "title"] }, env.context));
	}
	const path = await env.marker();
	const marker: unknown = JSON.parse(await readFile(path, "utf8"));
	assert.ok(adapter.isRecord(marker));
	const sessionName = "pi-root-expired";
	const expired = join(env.directory, sessionName + "." + hash(env.id) + ".json");
	await writeFile(
		expired,
		JSON.stringify({ ...marker, rootId: sessionName, sessionName, leases: [] }),
	);
	env.refuse = true;
	await b.dispose();
	env.refuse = false;
	const live = await liveMarker(env, await a.resolveRootId(1));
	assert.ok(live !== undefined);
	assert.equal(live.leases.length, 1);
	assert.equal(b.getLogicalState()?.pendingCleanup, undefined);
});

await test("explicit close releases only its lease and a restored first close reconciles crashed leases", async (t) => {
	const env = new Remote(await temp(t));
	const original = runtime(t);
	const peer = runtime(t);
	for (const owner of [original, peer]) {
		success(await owner.executeBrowser({ args: ["get", "title"] }, env.context));
	}
	assert.ok(env.calls.some(({ argv }) => argv.includes("--cdp") && argv.at(-1) === "T1"));
	assert.equal(env.next, 1);
	success(await original.executeBrowser({ args: ["close"] }, env.context));
	assert.deepEqual(env.closed, []);
	assert.equal(env.hostCloses, 0);
	const path = await env.marker();
	const raw: unknown = JSON.parse(await readFile(path, "utf8"));
	assert.ok(adapter.isRecord(raw) && Array.isArray(raw.leases));
	assert.equal(raw.leases.length, 1);
	raw.leases = [{ id: "crash", expiresAt: 1 }];
	await writeFile(path, JSON.stringify(raw));
	const restored = runtime(t);
	success(await restored.executeBrowser({ args: ["close"] }, env.context));
	assert.deepEqual(env.closed, ["T1"]);
	await restored.dispose();
	assert.equal(env.hostCloses, 1);
});
await test("a failed host launch retains the daemon for disposal when immediate cleanup times out", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	env.launchError = true;
	env.timeoutDaemonClose = true;
	assert.equal((await r.executeBrowser({ args: ["get", "title"] }, env.context)).isError, true);
	assert.equal(env.hostCloses, 1);
	const marker: unknown = JSON.parse(await readFile(await env.marker(), "utf8"));
	assert.ok(adapter.isRecord(marker) && typeof marker.hostSession === "string");
	assert.equal(marker.profileKey, marker.hostSession);
	assert.equal(marker.profileDir, join(env.profileRoot, "profile"));
	env.timeoutDaemonClose = false;
	env.launchError = false;
	success(await r.executeBrowser({ args: ["get", "title"], profile: "next" }, env.context));
	assert.equal(env.hostCloses, 2);
	await r.dispose();
	assert.equal(env.hostCloses, 3);
	assert.deepEqual(await env.activeArtifacts(), []);
});
await test("a dead endpoint cannot retire a host daemon leased by another root", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	const peer = runtime(t, { sessionId: "peer" });
	const args = ["get", "title"];
	success(await peer.executeBrowser({ args }, env.context));
	env.dead = true;
	assert.equal((await r.executeBrowser({ args }, env.context)).isError, true);
	assert.equal(env.hostCloses, 0);
});
await test("a stale endpoint is cleared from the marker even when the replacement fails", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	env.dead = true;
	env.launchError = true;
	assert.equal((await r.executeBrowser({ args: ["get", "title"] }, env.context)).isError, true);
	assert.equal((await liveMarker(env, await r.resolveRootId(1)))?.endpoint, undefined);
});
await test("a failed initial probe and a confirmed dead browser both release their host daemon", async (t) => {
	for (const dead of [false, true]) {
		const env = new Remote(await temp(t));
		const r = runtime(t);
		env.refuse = !dead;
		const call = await r.executeBrowser({ args: ["get", "title"] }, env.context);
		assert.equal(call.isError, !dead);
		if (!dead) {
			await assert.rejects(readFile(join(env.profileRoot, "profile", "DevToolsActivePort")), {
				code: "ENOENT",
			});
		}
		env.dead = dead;
		await r.dispose();
		assert.equal(env.hostCloses, 1);
	}
});
await test("root dispatch serializes across runtimes and preserves a newly parked approval", async (t) => {
	const env = new Remote(await temp(t));
	const socketEnv = { env: { AGENT_BROWSER_SOCKET_DIR: env.cwd } };
	const a = runtime(t, socketEnv),
		b = runtime(t, socketEnv);
	const entered = Promise.withResolvers<boolean>();
	const unblock = Promise.withResolvers<boolean>();
	const processRunner: adapter.BrowserProcessRunner = {
		run: async (machine, options, ctx) => {
			if (options.argv.includes("click")) {
				entered.resolve(true);
				await unblock.promise;
				return ok({ confirmation_required: true, confirmation_id: "approval", action: "click" });
			}
			return env.runner.run(machine, options, ctx);
		},
	};
	const execution = {
		...env.context,
		capabilities: { ...env.context.capabilities, processRunner },
	};
	await writeFile(join(env.cwd, (await a.resolveRootId(1)) + ".pid"), "1234");
	const click = a.executeBrowser({ args: ["click", "@e1"] }, execution);
	await entered.promise;
	const waiting = Promise.withResolvers<boolean>();
	const rootLock = join(env.directory, (await a.resolveRootId(1)) + "." + hash(env.id) + ".lock");
	const rename = env.renameFile.bind(env);
	t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) => {
		const moved = await rename(...args);
		if (args[1] === rootLock && !moved.ok) {
			waiting.resolve(true);
		}
		return moved;
	});
	const fill = b.executeBrowser({ args: ["fill", "@e2", "text"] }, env.context);
	await waiting.promise;
	unblock.resolve(true);
	success(await click);
	assert.match(plain(await fill), /confirmation_required/u);
	assert.ok(!env.calls.some((c) => c.argv.includes("fill")));
	const deny = { args: ["deny", "approval"] };
	env.response = () => ok({ denied: true, action: "click" });
	success(await b.executeBrowser(deny, env.context));
	env.response = () =>
		ok({ confirmation_required: true, confirmation_id: "approval", action: "fill" });
	success(await b.executeBrowser({ args: ["fill", "@e2", "text"] }, env.context));
	success(await a.executeBrowser({ args: ["snapshot"] }, env.context));
	assert.equal(a.getLogicalState()?.approval?.action, "click");
	assert.equal(a.getLogicalState()?.expiredApprovalId, "approval");
	const blocked = await a.executeBrowser({ args: ["confirm", "approval"] }, env.context);
	assert.match(plain(blocked), /expired/u);
	env.response = () => ok({ denied: true, action: "fill" });
	success(await a.executeBrowser(deny, env.context));
	assert.equal(a.getLogicalState()?.expiredApprovalId, undefined);
});
async function liveMarker(env: Remote, root: string) {
	const address = await markerAddress(
		{ env, context, cwd: env.cwd },
		env.profileRoot,
		root,
		root,
		"reader",
	);
	return current(address);
}
async function markerFixture(env: Remote, sessionName: string, properties: Partial<Marker> = {}) {
	const machine = { env, context, cwd: env.cwd, processRunner: env.runner, fetcher: env.fetcher };
	const address = await markerAddress(machine, env.profileRoot, sessionName, sessionName, "owner");
	const marker = {
		machineId: env.id,
		rootId: sessionName,
		sessionName,
		ownerInstanceId: "owner",
		leases: [],
		ownedTargetIds: [],
		...properties,
	} satisfies Marker;
	await mkdir(address.directory, { recursive: true });
	await writeFile(address.path, JSON.stringify(marker));
	return { address, marker };
}

await test("a valid local confirmation dispatches without reading an unrelated peer marker", async (t) => {
	const env = new Remote(await temp(t));
	const { address, marker } = await markerFixture(env, "local");
	const { address: peer } = await markerFixture(env, "unrelated");
	const { machine, rootId } = address;
	await writeFile(join(env.cwd, rootId + ".pid"), "1234");
	const approval = { id: "local-id", action: "click", machineId: env.id };
	const identity = await daemonIdentity(machine, marker);
	assert.ok(identity);
	await writeFile(
		address.path,
		JSON.stringify({ ...marker, pendingApproval: { ...approval, ...identity } }),
	);
	const read = env.readTextFile.bind(env);
	let peerReads = 0;
	t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) => {
		if (args[0] === peer.path) {
			peerReads += 1;
			return Promise.resolve({ ok: false, error: { code: "EACCES", message: "Peer unreadable" } });
		}
		return read(...args);
	});
	const params = { args: ["confirm", approval.id] };
	const call = { machine, rootId, params, parsed: parseArgv(params.args) };
	const config = { mode: "profile", idleTimeoutMs: 1000 } as const;
	const routed = await routeApproval(call, plan(call, config), address);
	assert.equal(routed.address, address);
	env.response = () =>
		ok({ action: "click", confirmed: true, result: { id: approval.id, success: true } });
	const confirmed = await runSession({
		...call,
		address: routed.address,
		plan: routed.route,
		config,
		profileRoot: env.profileRoot,
		onLeaseAcquired() {},
		logicalState: adapter.createInitialLogicalState({ sessionNamespace: "fixture", rootId }),
	});
	assert.equal(confirmed.proc.exitCode, 0);
	assert.equal(confirmed.marker.pendingApproval, undefined);
	assert.ok(env.calls.some(({ argv }) => argv.includes("confirm") && argv.includes(approval.id)));
	assert.equal(peerReads, 0);
});

await test("an inconclusive local approval checks peer routes and retains its error when none can be verified", async (t) => {
	const env = new Remote(await temp(t));
	const { address, marker } = await markerFixture(env, "local", { endpoint: env.endpoint });
	const { machine, rootId } = address;
	const { address: peer, marker: alternative } = await markerFixture(env, "peer", { rootId });
	const approval = { id: "potential", action: "click", machineId: env.id };
	await writeFile(join(env.cwd, rootId + ".pid"), "1234");
	const localIdentity = await daemonIdentity(machine, marker);
	assert.ok(localIdentity);
	await writeFile(
		address.path,
		JSON.stringify({
			...marker,
			pendingApproval: { ...approval, ...localIdentity },
		}),
	);
	env.refuse = true;
	const params = { args: ["deny", approval.id] };
	const call = { machine, rootId, params, parsed: parseArgv(params.args) };
	const route = plan(call, { mode: "profile", idleTimeoutMs: 1000 });
	const resolve = () => routeApproval(call, route, address);
	await assert.rejects(resolve(), /Browser confirmation check inconclusive/u);

	await writeFile(join(env.cwd, peer.sessionName + ".pid"), "1234");
	const peerIdentity = await daemonIdentity(machine, alternative);
	assert.ok(peerIdentity);
	await writeFile(
		peer.path,
		JSON.stringify({
			...alternative,
			pendingApproval: { ...approval, ...peerIdentity },
		}),
	);
	assert.equal((await resolve()).address.sessionName, peer.sessionName);

	const read = env.readTextFile.bind(env);
	t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) =>
		args[0] === peer.path
			? Promise.resolve({ ok: false, error: { code: "EACCES", message: "Peer unreadable" } })
			: read(...args),
	);
	await assert.rejects(resolve(), /Browser confirmation check inconclusive/u);
});

await test("confirmation refuses a colliding foreign slot and reports known expiry without a local slot", async (t) => {
	const env = new Remote(await temp(t));
	const { address, marker } = await markerFixture(env, "approval-root");
	const { machine, rootId } = address;
	await writeFile(join(env.cwd, rootId + ".pid"), "1234");
	const approval = { id: "abc", action: "click", machineId: env.id };
	const identity = await daemonIdentity(machine, marker);
	assert.ok(identity);
	await writeFile(
		address.path,
		JSON.stringify({ ...marker, pendingApproval: { ...approval, ...identity } }),
	);
	const params = { args: ["confirm", approval.id] };
	const call = { machine, parsed: parseArgv(params.args), params, rootId };
	const config = { mode: "profile", idleTimeoutMs: 1000 } as const;
	const initial = adapter.createInitialLogicalState({ sessionNamespace: "fixture", rootId });
	const run = (logicalState: adapter.AgentBrowserLogicalState) =>
		runSession({
			...call,
			config,
			address,
			onLeaseAcquired() {},
			plan: plan(call, config),
			logicalState,
			profileRoot: env.profileRoot,
		});
	await assert.rejects(
		run({
			...initial,
			approval: { ...approval, sessionName: "a-different-session" },
		}),
		/expired.*Deny it/u,
	);
	await rm(await env.marker());
	await assert.rejects(
		run({ ...initial, expiredApprovalId: approval.id }),
		/expired.*Retry the original/u,
	);
	assert.ok(!env.calls.some(({ argv }) => argv.includes("confirm")));
});

await test("losing a lock during failed launch cleanup leaves the orphan tracked", async (t) => {
	const env = new Remote(await temp(t));
	const { address: initial, marker } = await markerFixture(env, "orphan");
	const session = "pi-shared-browser-" + hash("failed-launch");
	const profileDir = join(env.profileRoot, "profile");
	const host = { session, profileDir, config: { mode: "shared", idleTimeoutMs: 1000 } } as const;
	const controller = new AbortController();
	const sessionLock: SessionLease = {
		kind: "session",
		fence: 1,
		signal: controller.signal,
		assertOwned: () => Promise.resolve(),
		nextSeq: () => 1,
	};
	let cleanupAttempts = 0;
	const processRunner: adapter.BrowserProcessRunner = {
		run: (envArg, options, ctx) => {
			if (options.argv.includes("close") && ++cleanupAttempts === 1) {
				controller.abort();
				return Promise.resolve({ ...ok({}), aborted: true });
			}
			return env.runner.run(envArg, options, ctx);
		},
	};
	const address = { ...initial, machine: { ...initial.machine, processRunner } };
	env.refuse = true;
	const launches: Parameters<typeof cleanupOrphanedHost>[1][] = [];
	await withInventory(address, async (inventory) => {
		await assert.rejects(
			ensureHost(address, host, marker, inventory, sessionLock, {
				onLaunched(launched) {
					launches.push(launched);
				},
				onCleaned() {
					launches.length = 0;
				},
			}),
			/Could not verify/u,
		);
	});
	assert.equal(cleanupAttempts, 1);
	const tracked = launches.at(-1);
	assert.equal(tracked?.endpoint, env.endpoint);
	await cleanupOrphanedHost(address, tracked);
	assert.equal(cleanupAttempts, 2);
});

await test("orphan cleanup ignores stale endpoint claims and an expired self lease", async (t) => {
	const env = new Remote(await temp(t));
	const session = "pi-shared-browser-" + hash("host");
	const profileDir = join(env.profileRoot, "profile");
	await mkdir(profileDir, { recursive: true });
	const portFile = join(profileDir, "DevToolsActivePort");
	await writeFile(portFile, "9888\n/devtools/browser/fixture");
	const previous = "ws://127.0.0.1:9888/devtools/browser/previous";
	const launched = { session, profileDir, endpoint: env.endpoint };
	const { address } = await markerFixture(env, "self", {
		endpoint: env.endpoint,
		profileDir,
		hostSession: session,
		leases: [{ id: "owner", expiresAt: 1 }],
	});
	const { address: peer, marker } = await markerFixture(env, "peer", {
		endpoint: env.endpoint,
		profileDir,
		hostSession: session,
		leases: [{ id: "live", expiresAt: Date.now() + 60_000 }],
	});
	await cleanupOrphanedHost(address, launched);
	assert.equal(env.hostCloses, 0);
	await writeFile(peer.path, JSON.stringify({ ...marker, endpoint: previous }));
	await cleanupOrphanedHost(address, launched);
	assert.equal(env.hostCloses, 1);
	await assert.rejects(readFile(portFile), { code: "ENOENT" });
});

for (const replaced of [false, true]) {
	await test(
		replaced
			? "orphan cleanup rechecks the stored endpoint and leaves a replacement daemon running"
			: "a launch orphaned by lock loss is closed after its malformed peer is repaired",
		async (t) => {
			const env = new Remote(await temp(t));
			const original = runtime(t);
			const root = await original.resolveRootId(1);
			const { address: peer, marker } = await markerFixture(env, "malformed-peer", {
				endpoint: env.endpoint,
				leases: [{ id: "peer", expiresAt: Date.now() + 60_000 }],
			});
			await writeFile(peer.path, JSON.stringify({ ...marker, pendingApproval: { id: "bad" } }));
			const inventory = join(env.directory, hash(env.id) + ".lock");
			const rename = env.renameFile.bind(env);
			let lost = false;
			t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) => {
				const [from, to] = args;
				if (
					!lost &&
					to.startsWith(join(env.directory, root + ".")) &&
					to.endsWith(".json") &&
					!to.includes(".lock/")
				) {
					const pendingWrite: unknown = JSON.parse(await readFile(from, "utf8"));
					if (adapter.isRecord(pendingWrite) && pendingWrite.endpoint === env.endpoint) {
						lost = true;
						// The host has launched, but another worker can now take inventory.
						await rm(inventory, { recursive: true });
					}
				}
				return rename(...args);
			});
			const args = { args: ["get", "title"] };
			assert.match(plain(await original.executeBrowser(args, env.context)), /lock lease lost/u);
			assert.equal(env.hostCloses, 0);
			assert.equal((await liveMarker(env, root))?.hostSession, undefined);
			const probe = await markerAddress(peer.machine, env.profileRoot, root, root, "reader");
			const [orphan] = await pendingCleanupPeers(probe);
			assert.ok(orphan, "Deferred orphan must remain discoverable by a fresh runtime.");
			const launch = env.calls.find(({ argv }) => argv.includes("--profile"));
			assert.ok(launch);
			const host = argument(launch.argv, "--session");
			const profileDir = argument(launch.argv, "--profile");
			assert.equal(orphan.marker.hostSession, host);
			assert.equal(orphan.marker.profileDir, profileDir);
			assert.equal(orphan.marker.endpoint, env.endpoint);
			assert.notEqual(orphan.marker.sessionName, root);

			const retry = runtime(t, { mode: "auto-connect" });
			success(await retry.executeBrowser(args, env.context));
			assert.equal((await pendingCleanupPeers(probe)).length, 1);
			assert.equal(env.hostCloses, 0);
			await writeFile(peer.path, JSON.stringify({ ...marker, leases: [] }));
			const port = join(profileDir, "DevToolsActivePort");
			const replacementPort = "9889\n/devtools/browser/replacement";
			if (replaced) {
				env.cdpUrl = "ws://127.0.0.1:9889/devtools/browser/replacement";
				await writeFile(port, replacementPort);
			}
			const beforeRetry = env.calls.length;
			success(await retry.executeBrowser(args, env.context));
			assert.ok(
				env.calls
					.slice(beforeRetry)
					.some(({ argv }) => argv.includes(host) && argv.includes("cdp-url")),
			);
			assert.equal((await pendingCleanupPeers(probe)).length, 0);
			assert.equal(env.hostCloses, replaced ? 0 : 1);
			if (replaced) {
				assert.equal(await readFile(port, "utf8"), replacementPort);
			} else {
				await assert.rejects(readFile(port), { code: "ENOENT" });
			}
		},
	);
}

await test("a verified host ownership mismatch completes close without touching the successor", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	env.cdpUrl = "ws://127.0.0.1:9888/devtools/browser/successor";
	success(await r.executeBrowser({ args: ["close"] }, env.context));
	assert.equal(env.hostCloses, 0);
	assert.deepEqual(await env.markerFiles(), []);
	assert.equal(r.getLogicalState()?.pendingCleanup, undefined);
});

await test("a live locked peer with a malformed approval defers shared host and tab cleanup", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	const root = await r.resolveRootId(1);
	const active = await liveMarker(env, root);
	assert.ok(active?.hostSession !== undefined && active.endpoint !== undefined);
	const { address: peer, marker } = await markerFixture(env, "malformed-peer", {
		hostSession: active.hostSession,
		endpoint: active.endpoint,
		leases: [{ id: "live-peer", expiresAt: Date.now() + 60_000 }],
		targetId: "T1",
	});
	await writeFile(peer.path, JSON.stringify({ ...marker, pendingApproval: { id: "invalid" } }));
	await withSessionLock(peer, () => r.dispose());
	assert.equal(env.hostCloses, 0);
	assert.deepEqual(env.closed, []);
	assert.equal((await liveMarker(env, root))?.pendingCleanup, true);

	const address = await markerAddress(peer.machine, env.profileRoot, root, root, "retry");
	await writeFile(
		peer.path,
		JSON.stringify({
			...marker,
			leases: [{ id: "live-peer", expiresAt: 1 }],
			pendingApproval: { id: "invalid" },
		}),
	);
	await withSessionLock(peer, async () => {
		assert.equal((await release(address)).status, "inconclusive");
	});
	assert.equal(env.hostCloses, 0);
	// A corrupt marker with readable ownership of a different host should not block retry.
	await writeFile(
		peer.path,
		JSON.stringify({
			...marker,
			hostSession: "some-other-host",
			endpoint: "ws://127.0.0.1:9889/devtools/browser/unrelated",
			pendingApproval: { id: "invalid" },
		}),
	);
	assert.equal((await release(address)).status, "closed");
	assert.equal(env.hostCloses, 1);
	assert.deepEqual(env.closed, ["T1"]);
});

await test("expired peer cleanup does not close an active daemon at a different endpoint", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t);
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	const active = await liveMarker(env, await r.resolveRootId(1));
	assert.ok(active?.profileKey !== undefined);
	const expired = "pi-shared-browser-" + hash("expired");
	const { address } = await markerFixture(env, "expired", {
		hostSession: expired,
		profileKey: active.profileKey,
		endpoint: "ws://127.0.0.1:9888/devtools/browser/old",
	});
	await r.dispose();
	assert.ok(env.calls.some(({ argv }) => argv.includes(expired) && argv.includes("cdp-url")));
	assert.ok(!env.calls.some(({ argv }) => argv.includes(expired) && argv.includes("close")));
	assert.equal(await current(address), undefined);
	assert.equal(env.hostCloses, 1);
});

await test("profile canonicalization only ascends missing paths and avoids unneeded home lookups", async (t) => {
	const env = new Remote(await temp(t));
	const machine = { env, context, cwd: env.cwd };
	const selected = join(env.cwd, "configured");
	const calls: string[] = [];
	const absolute = env.absolutePath.bind(env);
	t.mock.method(env, "absolutePath", async (...args: Parameters<typeof absolute>) => {
		calls.push(args[0]);
		return absolute(...args);
	});
	let error = "ENOENT";
	let base = env.cwd;
	t.mock.method(env, "canonicalPath", async (path: string) =>
		path === selected
			? { ok: false, error: { code: error, message: error } }
			: { ok: true, value: base },
	);
	const config = { mode: "shared", idleTimeoutMs: 1000, sharedProfileDir: selected } as const;
	const host = await hostFor(machine, env.profileRoot, config);
	assert.equal(host.profileDir, selected);
	assert.deepEqual(calls, [selected]);
	for (const code of ["permission_denied", "EACCES", "EPERM", "ELOOP"]) {
		error = code;
		await assert.rejects(hostFor(machine, env.profileRoot, config), { message: code });
	}
	error = "ENOENT";
	base = "";
	await assert.rejects(hostFor(machine, env.profileRoot, config), /canonical path is empty/u);
});

await test("CDP verification honors cancellation before probing and after parsing, and diagnostics stay display-safe", async (t) => {
	const env = new Remote(await temp(t));
	const abort = new AbortController();
	const reason = new Error("cancelled by caller");
	const machine = { env, cwd: env.cwd, context: { ...context, abortSignal: abort.signal } };
	const response = Response.json({ webSocketDebuggerUrl: env.endpoint });
	t.mock.method(response, "json", async () => {
		abort.abort(reason);
		return { webSocketDebuggerUrl: env.endpoint };
	});
	await assert.rejects(
		verify({ ...machine, fetcher: () => Promise.resolve(response) }, env.endpoint),
		reason,
	);
	await assert.rejects(verify(machine, env.endpoint), reason);
	const diagnostic = boundedDiagnostic("\x1b[31mboom\x1b[0m\u202e\uD800 " + "🧪".repeat(100));
	assert.match(diagnostic, /^boom� 🧪/u);
	assert.doesNotMatch(diagnostic, /[\x1b\u202e]/u);
	assert.ok(diagnostic.isWellFormed() && Buffer.byteLength(diagnostic) <= 240);
	assert.ok(diagnostic.endsWith("…"));
});

await test("lost inventory renewal cancels a tab command and fences its finally write", async (t) => {
	const env = new Remote(await temp(t));
	const first = runtime(t),
		second = runtime(t);
	const root = await first.resolveRootId(1);
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const resume = Promise.withResolvers<boolean>();
	const processRunner: adapter.BrowserProcessRunner = {
		run: async (machine, options, ctx) => {
			if (options.argv.includes("stale")) {
				entered.resolve(options.signal);
				await resume.promise;
				return ok({ targetId: "stale" });
			}
			return env.runner.run(machine, options, ctx);
		},
	};
	t.mock.timers.enable({ apis: ["setInterval"], now: Date.now() });
	const command = first.executeBrowser(
		{ args: ["tab", "new", "stale"] },
		{
			...env.context,
			capabilities: { ...env.context.capabilities, processRunner },
		},
	);
	try {
		const signal = await entered.promise;
		assert.ok(signal);
		const lock = join(env.directory, hash(env.id) + ".lock");
		const [owner] = await readdir(lock);
		assert.ok(owner !== undefined);
		await rm(join(lock, owner));
		t.mock.timers.tick(15_000);
		await delay(1000, undefined, { signal }).catch(() => undefined);
		assert.ok(signal.aborted);
		assert.match(String(signal.reason), /lock lease lost/u);
	} finally {
		resume.resolve(true);
	}
	assert.match(plain(await command), /lock lease lost/u);
	assert.notEqual((await liveMarker(env, root))?.ownedTargetIds.includes("stale"), true);
	env.response = () => ok({ targetId: "newer" });
	success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
	assert.equal((await liveMarker(env, root))?.targetId, "newer");
});

await test("an expired worker's already-dispatched rename cannot undo its successor's tab update", async (t) => {
	const env = new Remote(await temp(t));
	const first = runtime(t),
		second = runtime(t);
	const root = await first.resolveRootId(1);
	const entered = Promise.withResolvers<boolean>();
	const resume = Promise.withResolvers<boolean>();
	let stall = false;
	let landed = false;
	const rename = env.renameFile.bind(env);
	env.renameFile = async (from, to, ctx) => {
		if (stall && to.endsWith(".json") && to.includes(root + ".") && !to.includes(".lock/")) {
			stall = false;
			entered.resolve(true);
			await resume.promise;
			// The rename is already in the filesystem and cannot be cancelled.
			const moved = await rename(from, to, context);
			landed = moved.ok;
			return moved;
		}
		return rename(from, to, ctx);
	};
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	env.response = () => {
		stall = true;
		return ok({ targetId: "stale" });
	};
	const command = first.executeBrowser({ args: ["tab", "new"] }, env.context);
	try {
		await entered.promise;
		t.mock.timers.setTime(Date.now() + 61_000);
		env.response = () => ok({ targetId: "newer" });
		success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
		assert.equal((await liveMarker(env, root))?.targetId, "newer");
	} finally {
		resume.resolve(true);
	}
	const stale = await command;
	assert.ok(landed);
	assert.equal((await liveMarker(env, root))?.targetId, "newer");
	assert.match(plain(stale), /lock lease lost/u);
});

await test("lost session lock renewal and hard expiry cancel an in-flight command without corrupting state", async (t) => {
	const env = new Remote(await temp(t));
	const first = runtime(t);
	const second = runtime(t);
	const root = await first.resolveRootId(1);
	success(await first.executeBrowser({ args: ["get", "title"] }, env.context));
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const resume = Promise.withResolvers<boolean>();
	const processRunner: adapter.BrowserProcessRunner = {
		run: async (machine, options, ctx) => {
			if (options.argv.includes("slow-click")) {
				entered.resolve(options.signal);
				await resume.promise;
				return ok({
					confirmation_required: true,
					confirmation_id: "stale-approval",
					action: "click",
				});
			}
			return env.runner.run(machine, options, ctx);
		},
	};
	const rename = env.renameFile.bind(env);
	const sessionLockDir = join(env.directory, root + "." + hash(env.id) + ".lock");
	let blockRenewal = false;
	env.renameFile = async (from, to, ctx) => {
		if (blockRenewal && to.startsWith(sessionLockDir + "/")) {
			return rename(from + ".missing-renewal-source", to, ctx);
		}
		return rename(from, to, ctx);
	};
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
	const command = first.executeBrowser(
		{ args: ["click", "slow-click"] },
		{
			...env.context,
			capabilities: { ...env.context.capabilities, processRunner },
		},
	);
	try {
		const signal = await entered.promise;
		assert.ok(signal);
		assert.equal(signal.aborted, false);
		blockRenewal = true;
		// Tick through failed renewals up to the hard expiry safety margin.
		t.mock.timers.tick(55_000);
		assert.equal(signal.aborted, true);
		assert.match(String(signal.reason), /lock lease lost/u);
	} finally {
		blockRenewal = false;
		resume.resolve(true);
	}
	assert.match(plain(await command), /lock lease lost/u);
	assert.equal((await liveMarker(env, root))?.pendingApproval, undefined);
	// A delayed lower-fence owner file straggler inside the successor's lock cannot invalidate it.
	t.mock.timers.setTime(Date.now() + 61_000);
	const stragglerEntered = Promise.withResolvers<boolean>();
	const stragglerDone = Promise.withResolvers<boolean>();
	const secondRunner: adapter.BrowserProcessRunner = {
		run: async (machine, options, ctx) => {
			if (options.argv.includes("after-straggler")) {
				await writeFile(
					join(sessionLockDir, "owner-f1-old-owner-99.json"),
					JSON.stringify({ machineId: env.id, ownerId: "old-owner", fence: 1, expiresAt: 1 }),
				);
				stragglerEntered.resolve(true);
				await stragglerDone.promise;
				return ok({ title: "Recovered" });
			}
			return env.runner.run(machine, options, ctx);
		},
	};
	const recovered = second.executeBrowser(
		{ args: ["get", "title", "after-straggler"] },
		{
			...env.context,
			capabilities: { ...env.context.capabilities, processRunner: secondRunner },
		},
	);
	await stragglerEntered.promise;
	stragglerDone.resolve(true);
	assert.equal(plain(await recovered), "Recovered");
});

await test("an expired worker's stalled marker write cannot resurrect a session closed with a tombstone", async (t) => {
	const env = new Remote(await temp(t));
	const first = runtime(t, { leaseTtlMs: 30_000 });
	const second = runtime(t);
	const root = await first.resolveRootId(1);
	const entered = Promise.withResolvers<boolean>();
	const resume = Promise.withResolvers<boolean>();
	let stall = false;
	let landed = false;
	const rename = env.renameFile.bind(env);
	env.renameFile = async (from, to, ctx) => {
		if (stall && to.endsWith(".json") && to.includes(root + ".") && !to.includes(".lock/")) {
			stall = false;
			entered.resolve(true);
			await resume.promise;
			const moved = await rename(from, to, context);
			landed = moved.ok;
			return moved;
		}
		return rename(from, to, ctx);
	};
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	env.response = () => {
		stall = true;
		return ok({ targetId: "stale-zombie" });
	};
	const command = first.executeBrowser({ args: ["tab", "new"] }, env.context);
	try {
		await entered.promise;
		t.mock.timers.setTime(Date.now() + 61_000);
		// Worker 2 recovers the expired lock and closes the session, publishing a tombstone.
		success(await second.executeBrowser({ args: ["close"] }, env.context));
		assert.equal(await liveMarker(env, root), undefined);
		assert.ok((await readdir(env.directory)).some((name) => name.endsWith(".tombstone.json")));
	} finally {
		resume.resolve(true);
	}
	const stale = await command;
	assert.ok(landed);
	assert.match(plain(stale), /lock lease lost/u);
	// Even after Worker 1's stalled lower-fence write landed, the tombstone wins.
	assert.equal(await liveMarker(env, root), undefined);
	// A subsequent higher-fence write cleanly recreates the session and prunes obsolete files.
	env.response = () => ok({ targetId: "fresh-tab" });
	success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
	assert.equal((await liveMarker(env, root))?.targetId, "fresh-tab");
	assert.equal((await env.markerFiles()).length, 1);
	assert.equal(
		(await readdir(env.directory)).some((name) => name.endsWith(".tombstone.json")),
		false,
	);
});

await test("a pre-allocated fence overtaken before lock acquisition retries at a higher fence", async (t) => {
	const env = new Remote(await temp(t));
	const first = runtime(t, { sessionId: "store-a" });
	const second = runtime(t, { sessionId: "store-b" });
	const rootA = await first.resolveRootId(1);
	const rootB = await second.resolveRootId(1);
	const invLock = join(env.directory, hash(env.id) + ".lock");
	const fenceDir = join(env.directory, ".fences", hash(env.id));
	const entered = Promise.withResolvers<boolean>();
	const resume = Promise.withResolvers<boolean>();
	let intercepted = false;
	const rename = env.renameFile.bind(env);
	env.renameFile = async (from, to, ctx) => {
		if (!intercepted && to === invLock && from.includes(".lock.pending-")) {
			intercepted = true;
			entered.resolve(true);
			await resume.promise;
		}
		return rename(from, to, ctx);
	};
	const firstCall = first.executeBrowser({ args: ["tab", "new"] }, env.context);
	try {
		await entered.promise;
		// Worker 1 reserved fence 1 and paused before publishing invLock.
		assert.deepEqual(
			(await readdir(fenceDir)).sort((a, b) => a.localeCompare(b)),
			["f-0000000000000001"],
		);
		// Worker 2 reserves fence 2, acquires invLock, and finishes.
		success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
		assert.ok((await readdir(fenceDir)).includes("f-0000000000000002"));
	} finally {
		resume.resolve(true);
	}
	// Worker 1 detects maxFence > 1, releases invLock, and retries at fence 3.
	success(await firstCall);
	assert.deepEqual(await readdir(fenceDir), ["f-0000000000000003"]);
	const files = await env.markerFiles();
	const fileA = files.find((name) => name.startsWith(rootA + "."));
	const fileB = files.find((name) => name.startsWith(rootB + "."));
	assert.ok(fileA !== undefined && fileB !== undefined);
	assert.match(fileB, /\.g0000000000000002-/u);
	assert.match(fileA, /\.g0000000000000003-/u);
});

await test("fence reservations stay O(1) bounded across sequential, concurrent, and stalled allocations", async (t) => {
	const env = new Remote(await temp(t));
	const address = await markerAddress(
		{ env, context, cwd: env.cwd },
		env.profileRoot,
		"pi-root-fences",
		"pi-root-fences",
		"owner-1",
	);
	const fenceDir = join(env.directory, ".fences", hash(env.id));
	const seen: number[] = [];
	for (let i = 0; i < 16; i++) {
		const fence = await withInventory(address, async (lease) => lease.fence);
		seen.push(fence);
	}
	assert.deepEqual(
		seen,
		Array.from({ length: 16 }, (_v, idx) => idx + 1),
	);
	assert.deepEqual(await readdir(fenceDir), ["f-0000000000000016"]);

	// Concurrent contenders all receive strictly distinct fences above 16 and compact back to O(1).
	const concurrent = await Promise.all(
		Array.from({ length: 6 }, () => withInventory(address, async (lease) => lease.fence)),
	);
	const unique = new Set(concurrent);
	assert.equal(unique.size, 6);
	for (const fence of concurrent) {
		assert.ok(fence > 16);
	}
	const afterConcurrent = await readdir(fenceDir);
	assert.equal(afterConcurrent.length, 1);
	const highWater = Number(afterConcurrent[0]?.slice(2));
	assert.ok(highWater >= Math.max(...concurrent));

	// A contender stalled before reserving a now-compacted lower fence cleans it up and advances past high-water.
	const staleFence = highWater + 1;
	const nextFence = highWater + 3;
	const targetSlot = join(fenceDir, "f-" + String(staleFence).padStart(16, "0"));
	const nextSlot = join(fenceDir, "f-" + String(nextFence).padStart(16, "0"));
	const staleOwnerToken = `owner-f${String(staleFence)}-`;
	const stalledAtCreate = Promise.withResolvers<boolean>();
	const releaseStalled = Promise.withResolvers<boolean>();
	const events: string[] = [];
	let intercepted = false;
	let recording = false;
	const createDir = env.createDir.bind(env);
	const removeFile = env.remove.bind(env);
	const writeText = env.writeFile.bind(env);
	env.createDir = async (dirPath, opts, ctx) => {
		if (!intercepted && dirPath === targetSlot) {
			intercepted = true;
			stalledAtCreate.resolve(true);
			await releaseStalled.promise;
		}
		if (recording && dirPath === targetSlot) {
			events.push("create:stale");
		}
		if (recording && dirPath === nextSlot) {
			events.push("create:next");
		}
		return createDir(dirPath, opts, ctx);
	};
	env.remove = async (targetPath, opts, ctx) => {
		if (recording && targetPath === targetSlot) {
			events.push("remove:stale");
		}
		return removeFile(targetPath, opts, ctx);
	};
	env.writeFile = async (targetPath, content, ctx) => {
		if (recording && targetPath.includes(staleOwnerToken)) {
			events.push("write:stale-owner");
		}
		return writeText(targetPath, content, ctx);
	};
	const stalledAcquire = withInventory(address, async (lease) => lease.fence);
	try {
		await stalledAtCreate.promise;
		// Advance two more acquisitions so targetSlot is allocated and then compacted away.
		const firstAhead = await withInventory(address, async (lease) => lease.fence);
		const secondAhead = await withInventory(address, async (lease) => lease.fence);
		assert.equal(firstAhead, staleFence);
		assert.equal(secondAhead, highWater + 2);
		assert.deepEqual(await readdir(fenceDir), ["f-" + String(highWater + 2).padStart(16, "0")]);
		recording = true;
	} finally {
		releaseStalled.resolve(true);
	}
	const resumedFence = await stalledAcquire;
	assert.equal(resumedFence, nextFence);
	assert.deepEqual(await readdir(fenceDir), ["f-" + String(resumedFence).padStart(16, "0")]);
	assert.deepEqual(events, ["create:stale", "remove:stale", "create:next"]);
});

await test("stale and corrupt inventory locks recover; a live foreign lease stays intact", async (t) => {
	const env = new Remote(await temp(t));
	const lock = join(env.directory, hash(env.id) + ".lock");
	const owner = join(lock, "owner-crashed.json");
	const r = runtime(t, { mode: "ephemeral" });
	const call = () => r.executeBrowser({ args: ["get", "title"] }, env.context);
	for (const raw of ["{", "{}", '"bad"', '{"expiresAt":1e400}', '{"expiresAt":1}']) {
		await mkdir(lock, { recursive: true });
		await writeFile(owner, raw);
		await utimes(owner, new Date(0), new Date(0));
		success(await call());
	}
	await mkdir(lock, { recursive: true });
	await writeFile(owner, JSON.stringify({ machineId: "other", expiresAt: Date.now() + 60000 }));
	const contenderRead = Promise.withResolvers<boolean>();
	const read = env.readTextFile.bind(env);
	t.mock.method(env, "readTextFile", async (...args: Parameters<typeof read>) => {
		const content = await read(...args);
		if (args[0] === owner) {
			contenderRead.resolve(content.ok);
		}
		return content;
	});
	const pending = call();
	assert.equal(await contenderRead.promise, true);
	assert.match(await readFile(owner, "utf8"), /other/u);
	await rm(owner);
	await utimes(lock, new Date(0), new Date(0));
	success(await pending);
});

await test("lock recovery ages corrupt owners and empty directories without mtimes", async (t) => {
	const env = new Remote(await temp(t));
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const lock = join(env.directory, "test.lock");
	const owner = join(lock, "owner-crashed.json");
	const list = env.listDir.bind(env);
	const info = env.fileInfo.bind(env);
	const rename = env.renameFile.bind(env);
	const read = env.readTextFile.bind(env);
	t.mock.method(env, "listDir", async (...args: Parameters<typeof list>) => {
		const listed = await list(...args);
		if (!listed.ok || args[0] !== lock) {
			return listed;
		}
		return {
			ok: true,
			value: listed.value.map(({ name, path, kind, size }) => ({ name, path, kind, size })),
		};
	});
	t.mock.method(env, "fileInfo", async (...args: Parameters<typeof info>) => {
		const stat = await info(...args);
		if (!stat.ok || args[0] !== lock) {
			return stat;
		}
		const { name, path, kind, size } = stat.value;
		t.mock.timers.tick(61_000);
		return { ok: true, value: { name, path, kind, size } };
	});
	t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) => {
		if (args[1] === lock) {
			if ((await info(lock, context)).ok) {
				return { ok: false, error: { code: "EEXIST", message: "already exists" } };
			}
		}
		return rename(...args);
	});
	t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) => {
		if (args[0] === owner) {
			t.mock.timers.tick(2_001);
		}
		return read(...args);
	});
	const machine = { env, context, cwd: env.cwd };
	await mkdir(lock, { recursive: true });
	await writeFile(owner, '{"expiresAt":1e400}');
	await withLock(machine, env.directory, "test", async () => undefined, 180_000);
	await mkdir(lock);
	await withLock(machine, env.directory, "test", async () => undefined, 180_000);
	await assert.rejects(readdir(lock), { code: "ENOENT" });
});

await test("lock contention throttles live-owner reads and stops on caller abort", async (t) => {
	const env = new Remote(await temp(t));
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const lock = join(env.directory, "busy.lock");
	const owner = join(lock, "owner-live.json");
	await mkdir(lock, { recursive: true });
	await writeFile(owner, JSON.stringify({ expiresAt: Date.now() + 60_000 }));
	const abort = new AbortController();
	const reason = new Error("wait cancelled");
	let attempts = 0;
	let ownerReads = 0;
	const rename = env.renameFile.bind(env);
	t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) => {
		if (args[1] === lock && ++attempts === 4) {
			abort.abort(reason);
		}
		return rename(...args);
	});
	const read = env.readTextFile.bind(env);
	t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) => {
		if (args[0] === owner) {
			ownerReads += 1;
		}
		return read(...args);
	});
	const machine = { env, context: { ...context, abortSignal: abort.signal }, cwd: env.cwd };
	await assert.rejects(
		withLock(machine, env.directory, "busy", async () => undefined),
		reason,
	);
	assert.equal(attempts, 4);
	assert.equal(ownerReads, 1);
	assert.deepEqual(await readdir(lock), ["owner-live.json"]);
	assert.ok(!(await readdir(env.directory)).some((name) => name.includes(".pending-")));
});

await test("a lost owner never tries to remove its successor's lock directory", async (t) => {
	const env = new Remote(await temp(t));
	const lock = join(env.directory, "handoff.lock");
	const remove = env.remove.bind(env);
	const directoryRemovals: string[] = [];
	t.mock.method(env, "remove", (...args: Parameters<typeof remove>) => {
		if (args[0] === lock) {
			directoryRemovals.push(args[0]);
		}
		return remove(...args);
	});
	await assert.rejects(
		withLock({ env, context, cwd: env.cwd }, env.directory, "handoff", async (lease) => {
			await rm(lock, { recursive: true });
			await mkdir(lock);
			await writeFile(
				join(lock, `owner-f${lease.fence + 1}-successor-0.json`),
				JSON.stringify({
					expiresAt: Date.now() + 60_000,
				}),
			);
		}),
		/lock lease lost/u,
	);
	assert.deepEqual(directoryRemovals, []);
});

await test("assertOwned and generation renewal never overlap their owner reads", async (t) => {
	const env = new Remote(await temp(t));
	const lock = join(env.directory, "renew.lock");
	const list = env.listDir.bind(env);
	const entered = Promise.withResolvers<boolean>();
	const resume = Promise.withResolvers<boolean>();
	let verifying = false;
	let lists = 0;
	t.mock.method(env, "listDir", async (...args: Parameters<typeof list>) => {
		if (verifying && args[0] === lock) {
			lists += 1;
			entered.resolve(true);
			await resume.promise;
		}
		return list(...args);
	});
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
	await withLock({ env, context, cwd: env.cwd }, env.directory, "renew", async (lease) => {
		verifying = true;
		const assertion = lease.assertOwned();
		await entered.promise;
		try {
			t.mock.timers.tick(15_000);
			assert.equal(lists, 1);
		} finally {
			resume.resolve(true);
			await assertion;
		}
		assert.equal(lease.signal.aborted, false);
	});
});

await test("filesystem ENOENT does not require a second marker-existence query", async (t) => {
	const env = new Remote(await temp(t));
	const { address } = await markerFixture(env, "reader");
	const read = env.readTextFile.bind(env);
	t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) =>
		args[0] === address.path
			? Promise.resolve({ ok: false, error: { code: "ENOENT", message: "gone" } })
			: read(...args),
	);
	t.mock.method(env, "exists", () => {
		throw new Error("unexpected existence query");
	});
	assert.equal(await current(address), undefined);
});

await test("corrupt marker versions are rejected locally and skipped in cross-session scans", async (t) => {
	const env = new Remote(await temp(t));
	const { address } = await markerFixture(env, "current");
	await markerFixture(env, "healthy", { rootId: "current", pendingCleanup: true });
	const { address: corrupt, marker: original } = await markerFixture(env, "corrupt", {
		rootId: "current",
	});
	const good = JSON.stringify(original);
	for (const raw of [
		"{",
		JSON.stringify({ ...original, sessionName: "impersonated" }),
		JSON.stringify({ ...original, attachedBy: 4 }),
		JSON.stringify({ ...original, daemonStamp: true }),
		JSON.stringify({ ...original, rootTargetClosed: "false" }),
		JSON.stringify({ ...original, pendingCleanup: "true" }),
		JSON.stringify({
			...original,
			pendingApproval: { id: "id", action: "open", machineId: env.id, port: "bad" },
		}),
		good.replace('"leases":[]', '"leases":[{"id":"forever","expiresAt":1e400}]'),
	]) {
		await writeFile(corrupt.path, raw);
		await assert.rejects(current({ ...corrupt, rootId: address.rootId }), /marker/u);
		assert.deepEqual(
			(await otherMarkers(address)).map(({ marker }) => marker.sessionName),
			["healthy"],
		);
		assert.deepEqual(
			(await pendingCleanupPeers(address)).map(({ marker }) => marker.sessionName),
			["healthy"],
		);
	}
});

await test("non-finite lease TTLs and failed heartbeat unlinks do not wedge the marker", async (t) => {
	const env = new Remote(await temp(t));
	const r = runtime(t, { leaseTtlMs: Infinity });
	success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
	const active = await liveMarker(env, await r.resolveRootId(1));
	assert.equal(active?.leases.length, 1);
	assert.ok(Number.isFinite(active.leases[0]?.expiresAt));
	const { address } = await markerFixture(env, "heartbeat", {
		leases: [
			{ id: "stale", expiresAt: 1 },
			{ id: "bad", expiresAt: 1 },
		],
	});
	await writeFile(address.path + ".hb-stale", "1");
	await writeFile(address.path + ".hb-bad", "Infinity");
	const remove = env.remove.bind(env);
	t.mock.method(env, "remove", (...args: Parameters<typeof remove>) => {
		if (args[0].endsWith(".hb-bad")) {
			return Promise.reject(new Error("temporarily unavailable"));
		}
		if (args[0].includes(".hb-")) {
			return Promise.resolve({ ok: false, error: { code: "EBUSY", message: "temporarily busy" } });
		}
		return remove(...args);
	});
	assert.deepEqual((await current(address))?.leases, []);
	const stop = heartbeat(address);
	await stop();
	await r.dispose();
});

await test("config reads each path once at its highest precedence and ignores undefined overrides", async (t) => {
	const env = new Remote(await temp(t));
	const home = join(env.cwd, "home");
	const suffix = [".pi", "config", "pi-agent-browser-native"];
	for (const [dir, preferredProvider] of [
		[home, "exa"],
		[env.cwd, "brave"],
	] as const) {
		const directory = join(dir, ...suffix);
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, "config.json"),
			JSON.stringify({ webSearch: { preferredProvider } }),
		);
	}
	const global = join(home, ...suffix, "config.json");
	const project = join(env.cwd, ...suffix, "config.json");
	const reads: string[] = [];
	const read = env.readTextFile.bind(env);
	t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) => {
		reads.push(args[0]);
		return read(...args);
	});
	const override = Object.defineProperty({}, "preferredProvider", {
		value: undefined,
		enumerable: true,
	});
	const config = await adapter.loadEnvConfig({
		env,
		homeDir: home,
		trust: true,
		envVars: { PI_AGENT_BROWSER_CONFIG: global },
		webSearch: override,
	});
	assert.deepEqual(config.sources, [project, global]);
	assert.deepEqual(reads, [project, global]);
	assert.equal(config.webSearch.preferredProvider, "exa");
	reads.length = 0;
	assert.deepEqual((await adapter.loadEnvConfig({ env, homeDir: env.cwd, trust: true })).sources, [
		project,
	]);
	assert.deepEqual(reads, [project]);
});

await test("config loading propagates caller cancellation and host aborts", async (t) => {
	const env = new Remote(await temp(t));
	const read = t.mock.method(env, "readTextFile", async () => ({
		ok: false,
		error: { code: "aborted", message: "host cancelled config read" },
	}));
	const reason = new Error("caller cancelled config read");
	await assert.rejects(
		adapter.loadEnvConfig({
			env,
			homeDir: env.cwd,
			context: { ...context, abortSignal: AbortSignal.abort(reason) },
		}),
		reason,
	);
	assert.equal(read.mock.callCount(), 0);
	await assert.rejects(
		adapter.loadEnvConfig({ env, homeDir: env.cwd }),
		/host cancelled config read/u,
	);
});

await test("search reports malformed secrets and falls back only during automatic key resolution", async () => {
	const config = {
		exaApiKey: "!get-exa",
		braveApiKey: "test-brave",
		preferredProvider: "exa",
	} as const;
	const fetcher: adapter.BrowserFetcher = async (input, init) => {
		assert.equal(
			new URL(input instanceof Request ? input.url : input).hostname,
			"api.search.brave.com",
		);
		assert.equal(new Headers(init?.headers).get("x-subscription-token"), "test-brave");
		return Response.json({ web: { results: [] } });
	};
	assert.equal(
		success(await adapter.executeEnvWebSearch({ query: "test" }, { config, fetcher })).provider,
		"brave",
	);
	const runSecretCommand = async () => {
		throw new Error("secret command failed privately");
	};
	assert.equal(
		success(
			await adapter.executeEnvWebSearch(
				{ query: "test" },
				{
					config,
					fetcher,
					runSecretCommand,
				},
			),
		).provider,
		"brave",
	);
	const bothFail = await adapter.executeEnvWebSearch(
		{ query: "test" },
		{
			config: { ...config, braveApiKey: "!get-brave" },
			fetcher,
			runSecretCommand,
		},
	);
	assert.match(plain(bothFail), /Could not resolve EXA_API_KEY/u);
	assert.deepEqual(bothFail.details, { provider: "exa", resultCount: 0 });
	for (const exaApiKey of ["${BROKEN", "!"]) {
		const malformed = await adapter.executeEnvWebSearch(
			{ query: "test", provider: "exa" },
			{
				config: { ...config, exaApiKey },
				fetcher,
			},
		);
		assert.match(plain(malformed), /Malformed secret source/u);
	}
});

await test("search spill storage aborts retain inline results, while caller aborts cancel", async (t) => {
	const env = new Remote(await temp(t));
	const controller = new AbortController();
	let callerAborts = false;
	t.mock.method(env, "createTempFile", async () => {
		if (callerAborts) {
			controller.abort();
		}
		return { ok: false, error: { code: "aborted", message: "aborted while writing host file" } };
	});
	const fetcher: adapter.BrowserFetcher = async () =>
		Response.json({
			results: [{ url: "https://example.org", summary: "x".repeat(80_000) }],
		});
	const search = () =>
		adapter.executeEnvWebSearch(
			{ query: "test" },
			{
				env,
				config: { exaApiKey: "test" },
				fetcher,
				context: { ...context, abortSignal: controller.signal },
			},
		);
	const inline = await search();
	assert.equal(success(inline).outputPath, undefined);
	assert.match(plain(inline), /Could not save the full search output/u);
	callerAborts = true;
	assert.match(plain(await search()), /Search aborted/u);
});

// Register after the awaited top-level tests so the hook cannot run between tests.
after(() => rm(fixtures, { recursive: true, force: true }));
