import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import * as adapter from "../../src/durable/index.js";
import { boundedDiagnostic, verify } from "../../src/env/host-profile.js";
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

await describe("Durable browser recovery", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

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
		assert.equal(a.hostCloses, 1);
		await r.dispose();
		assert.equal(b.hostCloses, 1);
	});

	await test("capability errors and cancellation before switching machines preserve the active browser", async (t) => {
		const a = new Remote(await temp(t));
		const b = new Remote(await temp(t), "machine:b");
		const r = runtime(t);
		const args = { args: ["get", "title"] };
		success(await r.executeBrowser(args, a.context));
		success(await r.executeBrowser({ ...args, sessionMode: "fresh" }, a.context));
		const before = r.getLogicalState();
		const check = async (pending: Promise<adapter.DurableToolResult>, message: RegExp | string) => {
			const reply = await pending;
			assert.equal(reply.isError, true);
			if (typeof message === "string") {
				assert.equal(plain(reply), message);
			} else {
				assert.match(plain(reply), message);
			}
			assert.equal(a.hostCloses, 0);
			assert.deepEqual(r.getLogicalState(), before);
		};
		await check(
			r.executeBrowser(
				{ args: ["eval", "--stdin"], stdin: "document.title" },
				{
					...b.context,
					capabilities: {
						...b.context.capabilities,
						processRunner: { ...b.runner, supportsStdin: false },
					},
				},
			),
			/supportsStdin/u,
		);
		const api = { env: b, conversationId: 1 };
		t.mock.method(b, "exec", async () => {
			throw new Error("unsupported stdin must not dispatch");
		});
		Object.assign(b, { supportsStdin: false });
		await check(
			r.executeBrowser({ args: ["batch"], stdin: '[["get","title"]]' }, { api, context }),
			/ShellExecOptions\.stdin.*supportsStdin/u,
		);
		const noExecEnv = Object.assign(new Remote(await temp(t), "machine:c"), { exec: undefined });
		await check(
			r.executeBrowser(args, { api: { env: noExecEnv, conversationId: 1 }, context }),
			/ExecutionEnv with exec/u,
		);
		await check(r.executeWebSearch({ query: "pi" }, { api, context }), /BrowserFetcher/u);
		const controller = new AbortController();
		const reason = new Error("cancelled during target config load");
		const read = t.mock.method(b, "readTextFile", async () => {
			controller.abort(reason);
			return { ok: true as const, value: "{}" };
		});
		await check(
			r.executeBrowser(args, {
				...b.context,
				context: { abortSignal: controller.signal },
				capabilities: { ...b.context.capabilities, homeDir: b.cwd },
			}),
			reason.message,
		);
		read.mock.restore();
		success(await r.executeBrowser(args, a.context));
		assert.equal(a.hostCloses, 0);
		success(await r.executeBrowser(args, b.context));
		assert.equal(a.hostCloses, 1);
		assert.equal(r.getLogicalState()?.lastMachineId, b.id);
	});

	await test("tab_gone retries a read-only call just once and never replays a click", async (t) => {
		const env = new Remote(await temp(t));
		const r = runtime(t);
		env.response = () => result({ success: false, code: "tab_gone", error: "gone" }, 1);
		assert.match(plain(await r.executeBrowser({ args: ["get", "title"] }, env.context)), /gone/u);
		assert.equal(env.calls.filter(({ argv }) => argv.includes("title")).length, 2);
		assert.equal(env.next, 1);
		assert.match(plain(await r.executeBrowser({ args: ["click", "@e1"] }, env.context)), /gone/u);
		assert.equal(env.calls.filter(({ argv }) => argv.includes("click")).length, 1);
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

	await test("a failed host launch retains the daemon for disposal when immediate cleanup times out", async (t) => {
		const env = new Remote(await temp(t));
		const r = runtime(t);
		env.launchError = true;
		env.timeoutDaemonClose = true;
		assert.equal((await r.executeBrowser({ args: ["get", "title"] }, env.context)).isError, true);
		assert.equal(env.hostCloses, 1);
		const marker: unknown = JSON.parse(await readFile(await env.marker(), "utf8"));
		assert.ok(adapter.isRecord(marker) && typeof marker["hostSession"] === "string");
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
});
