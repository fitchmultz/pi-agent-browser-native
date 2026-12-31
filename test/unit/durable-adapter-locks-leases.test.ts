import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import * as adapter from "../../src/durable/index.js";
import { cleanupOrphanedHost, ensureHost, release } from "../../src/env/shared-host.js";
import {
	current,
	hash,
	markerAddress,
	pendingCleanupPeers,
	withInventory,
	withSessionLock,
	type SessionLease,
} from "../../src/env/markers.js";
import {
	argument,
	liveMarker,
	markerFixture,
	ok,
	plain,
	Remote,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "piab-durable-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

await describe("durable adapter leases, disposal, and orphan cleanup", async () => {
	await test("approval discovery releases the inventory lock before probing CDP", async (t) => {
		const env = new Remote(await tempDir(t));
		const r = runtime(t);
		await writeFile(join(env.cwd, (await r.resolveRootId(1)) + ".pid"), "1234");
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
				{ ...env.context, capabilities: { ...env.context.capabilities, fetcher } },
			),
		);
		assert.equal(firstProbe, false);
	});

	await test("explicit close targets the root only; peer pins and retryable cleanup protect live hosts", async (t) => {
		const env = new Remote(await tempDir(t));
		const a = runtime(t);
		const b = runtime(t, { sessionId: "other" });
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
			adapter.isRecord(marker) &&
				marker["rootTargetClosed"] === true &&
				marker["pendingCleanup"] === true,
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
		env.refuse = false;
		env.failClose = true;
		await b.dispose();
		assert.equal(env.hostCloses, 0);
		env.failClose = false;
		await b.dispose();
		await b.dispose();
		assert.equal(b.getLogicalState()?.pendingCleanup, undefined);
		assert.equal(env.hostCloses, 1);
		assert.ok(env.closed.includes("extra"));
		assert.match(
			plain(await b.executeBrowser({ args: ["get", "title"] }, env.context)),
			/disposed/u,
		);
	});

	await test("leased disposal after an inconclusive close releases all owned tabs", async (t) => {
		const env = new Remote(await tempDir(t));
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
		const env = new Remote(await tempDir(t));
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
		for (const res of await Promise.all([call(a), call(b)])) {
			success(res);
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
		assert.ok(adapter.isRecord(marker) && Array.isArray(marker["leases"]));
		const own: unknown = marker["leases"][0];
		assert.ok(adapter.isRecord(own));
		own["expiresAt"] = 1;
		marker["leases"].push({ id: "crashed", ownerPid: 44, ownerCreationTime: "old", expiresAt: 1 });
		await writeFile(record, JSON.stringify(marker));
		await peer.dispose();
		assert.equal(env.hostCloses, 2);
	});

	await test("a co-owner can release its lease while an expired peer's CDP is unreachable", async (t) => {
		const env = new Remote(await tempDir(t));
		const a = runtime(t);
		const b = runtime(t);
		for (const owner of [a, b]) {
			success(await owner.executeBrowser({ args: ["get", "title"] }, env.context));
		}
		const marker: unknown = JSON.parse(await readFile(await env.marker(), "utf8"));
		assert.ok(adapter.isRecord(marker));
		const sessionName = "pi-root-expired";
		await writeFile(
			join(env.directory, sessionName + "." + hash(env.id) + ".json"),
			JSON.stringify({ ...marker, rootId: sessionName, sessionName, leases: [] }),
		);
		env.refuse = true;
		await b.dispose();
		env.refuse = false;
		assert.equal((await liveMarker(env, await a.resolveRootId(1)))?.leases.length, 1);
		assert.equal(b.getLogicalState()?.pendingCleanup, undefined);
	});

	await test("explicit close releases only its lease and a restored first close reconciles crashed leases", async (t) => {
		const env = new Remote(await tempDir(t));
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
		assert.ok(adapter.isRecord(raw) && Array.isArray(raw["leases"]));
		assert.equal(raw["leases"].length, 1);
		raw["leases"] = [{ id: "crash", expiresAt: 1 }];
		await writeFile(path, JSON.stringify(raw));
		const restored = runtime(t);
		success(await restored.executeBrowser({ args: ["close"] }, env.context));
		assert.deepEqual(env.closed, ["T1"]);
		await restored.dispose();
		assert.equal(env.hostCloses, 1);
	});

	await test("root dispatch serializes across runtimes and preserves a newly parked approval", async (t) => {
		const env = new Remote(await tempDir(t));
		const socketEnv = { env: { AGENT_BROWSER_SOCKET_DIR: env.cwd } };
		const a = runtime(t, socketEnv);
		const b = runtime(t, socketEnv);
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
		await writeFile(join(env.cwd, (await a.resolveRootId(1)) + ".pid"), "1234");
		const click = a.executeBrowser(
			{ args: ["click", "@e1"] },
			{ ...env.context, capabilities: { ...env.context.capabilities, processRunner } },
		);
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
		assert.match(
			plain(await a.executeBrowser({ args: ["confirm", "approval"] }, env.context)),
			/expired/u,
		);
		env.response = () => ok({ denied: true, action: "fill" });
		success(await a.executeBrowser(deny, env.context));
		assert.equal(a.getLogicalState()?.expiredApprovalId, undefined);
	});

	await test("losing a lock during failed launch cleanup leaves the orphan tracked", async (t) => {
		const env = new Remote(await tempDir(t));
		const { address: initial, marker } = await markerFixture(env, "orphan");
		const host = {
			session: "pi-shared-browser-" + hash("failed-launch"),
			profileDir: join(env.profileRoot, "profile"),
			config: { mode: "shared", idleTimeoutMs: 1000 },
		} as const;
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
					onLaunched: (launched) => {
						launches.push(launched);
					},
					onCleaned: () => {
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

	for (const replaced of [false, true]) {
		await test(
			replaced
				? "orphan cleanup rechecks the stored endpoint and leaves a replacement daemon running"
				: "a launch orphaned by lock loss is closed after its malformed peer is repaired",
			async (t) => {
				const env = new Remote(await tempDir(t));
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
						if (adapter.isRecord(pendingWrite) && pendingWrite["endpoint"] === env.endpoint) {
							lost = true;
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

	await test("a live locked peer with a malformed approval defers shared host and tab cleanup", async (t) => {
		const env = new Remote(await tempDir(t));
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
		const env = new Remote(await tempDir(t));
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
});
