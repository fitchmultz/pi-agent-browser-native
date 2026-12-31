import assert from "node:assert/strict";
import { rm, mkdir, readFile, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, describe, test, type TestContext } from "node:test";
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
import * as adapter from "../../src/durable/index.js";
import { canReattach, reportsUnexpectedLaunch } from "../../src/portable/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import { plan, routeApproval, runSession } from "../../src/env/browser-session.js";
import { boundedDiagnostic, hostFor, verify } from "../../src/env/host-profile.js";
import { daemonIdentity } from "../../src/env/browser-daemon.js";
import { cleanupOrphanedHost } from "../../src/env/shared-host.js";
import { hash } from "../../src/env/markers.js";
import {
	createFixtures,
	liveMarker,
	markerFixture,
	ok,
	plain,
	Remote,
	result,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";

await describe("durable adapter recovery and search", async () => {
	let fixtures: Awaited<ReturnType<typeof createFixtures>> | undefined;
	const temp = (t: TestContext): Promise<string> => {
		assert.ok(fixtures !== undefined);
		return fixtures.temp(t);
	};

	beforeAll(async () => {
		fixtures = await createFixtures();
	});

	after(async () => {
		await fixtures?.cleanup();
		fixtures = undefined;
	});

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

		// 1. Machine B without a stdin-capable client rejects before load()/cleanup().
		Object.assign(b, { supportsStdin: false });
		const noStdinClient = await r.executeBrowser(
			{ args: ["batch", "--bail"], stdin: '[["get","title"]]' },
			{ api: { env: b, conversationId: 1 }, context },
		);
		assert.equal(noStdinClient.isError, true);
		assert.match(plain(noStdinClient), /ShellExecOptions\.stdin.*supportsStdin/u);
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
			canReattach(
				parsed,
				result({ success: false, error: "Failed to connect to CDP: failure" }, 1),
			),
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
		assert.equal(marker["rootTargetId"], "T2");
		assert.deepEqual(marker["ownedTargetIds"], ["T2"]);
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
		assert.deepEqual(batch.output.slice(1), [
			{ type: "image", data: "AQID", mimeType: "image/png" },
		]);
		assert.ok(adapter.isRecord(batch.details));
		assert.equal(batch.details["confirmationRequired"], true);
		assert.equal(batch.details["confirmationId"], "p");
		assert.equal(batch.details["confirmationAction"], "tab_close");
		assert.ok(typeof batch.details["confirmationMessage"] === "string");
		assert.match(batch.details["confirmationMessage"], /confirm p.*deny p/u);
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
		assert.equal(
			(await r.executeBrowser({ args: ["batch", "tab new"] }, env.context)).isError,
			true,
		);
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
		assert.ok(adapter.isRecord(replay["data"]) && replay["data"]["confirmation_id"] === "abc");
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
			await runtime(t, socketEnv).executeBrowser(
				{ args: title, sessionMode: "fresh" },
				env.context,
			),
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

	await test("a failed host launch retains the daemon for disposal when immediate cleanup times out", async (t) => {
		const env = new Remote(await temp(t));
		const r = runtime(t);
		env.launchError = true;
		env.timeoutDaemonClose = true;
		assert.equal((await r.executeBrowser({ args: ["get", "title"] }, env.context)).isError, true);
		assert.equal(env.hostCloses, 1);
		const marker: unknown = JSON.parse(await readFile(await env.marker(), "utf8"));
		assert.ok(adapter.isRecord(marker) && typeof marker["hostSession"] === "string");
		assert.equal(marker["profileKey"], marker["hostSession"]);
		assert.equal(marker["profileDir"], join(env.profileRoot, "profile"));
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
				return Promise.resolve({
					ok: false,
					error: { code: "EACCES", message: "Peer unreadable" },
				});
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
		assert.deepEqual(
			(await adapter.loadEnvConfig({ env, homeDir: env.cwd, trust: true })).sources,
			[project],
		);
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
			success(await adapter.executeEnvWebSearch({ query: "test" }, { config, fetcher }))[
				"provider"
			],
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
			)["provider"],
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
		assert.equal(success(inline)["outputPath"], undefined);
		assert.match(plain(inline), /Could not save the full search output/u);
		callerAborts = true;
		assert.match(plain(await search()), /Search aborted/u);
	});
});
