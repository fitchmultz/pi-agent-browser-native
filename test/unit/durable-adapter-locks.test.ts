import assert from "node:assert/strict";
import { rm, mkdir, readdir, readFile, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, describe, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import * as adapter from "../../src/durable/index.js";
import { lockActive, withLock, type LockLease } from "../../src/env/locks.js";
import { cleanupOrphanedHost, ensureHost, release } from "../../src/env/shared-host.js";
import {
	current,
	hash,
	heartbeat,
	markerAddress,
	otherMarkers,
	pendingCleanupPeers,
	withInventory,
	withSessionLock,
	type SessionLease,
} from "../../src/env/markers.js";
import {
	argument,
	createFixtures,
	liveMarker,
	markerFixture,
	ok,
	plain,
	Remote,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";

await describe("durable adapter locks and leases", async () => {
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
		assert.match(
			plain(await b.executeBrowser({ args: ["get", "title"] }, env.context)),
			/disposed/u,
		);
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
		assert.ok(adapter.isRecord(marker) && Array.isArray(marker["leases"]));
		// A stalled heartbeat expires the live caller's lease, too.
		const own: unknown = marker["leases"][0];
		assert.ok(adapter.isRecord(own));
		own["expiresAt"] = 1;
		marker["leases"].push({ id: "crashed", ownerPid: 44, ownerCreationTime: "old", expiresAt: 1 });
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
						if (adapter.isRecord(pendingWrite) && pendingWrite["endpoint"] === env.endpoint) {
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

	await test("an unconfirmed renewal does not keep a lost lock active", async (t) => {
		const env = new Remote(await temp(t));
		const machine = { env, context, cwd: env.cwd };
		const lock = join(env.directory, "renew.lock");
		const entered = Promise.withResolvers<LockLease>();
		const finish = Promise.withResolvers<undefined>();
		const published = Promise.withResolvers<boolean>();
		const resume = Promise.withResolvers<undefined>();
		const rename = env.renameFile.bind(env);
		t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) => {
			const renamed = await rename(...args);
			if (args[1].startsWith(lock + "/")) {
				published.resolve(renamed.ok);
				await resume.promise;
			}
			return renamed;
		});
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
		const lost = assert.rejects(
			withLock(machine, env.directory, "renew", async (lease) => {
				entered.resolve(lease);
				await finish.promise;
			}),
			/lock lease lost/u,
		);
		try {
			const lease = await entered.promise;
			t.mock.timers.tick(15_000);
			assert.equal(await published.promise, true);
			assert.equal((await readdir(lock)).length, 2);
			t.mock.timers.tick(45_001);
			assert.equal(lease.signal.aborted, true);
			resume.resolve(undefined);
			await assert.rejects(lease.assertOwned(), /lock lease lost/u);
			assert.equal(await lockActive(machine, env.directory, "renew"), false);
			await withLock(machine, env.directory, "renew", async (successor) => {
				assert.ok(successor.fence > lease.fence);
			});
		} finally {
			resume.resolve(undefined);
			finish.resolve(undefined);
			await lost;
		}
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
				return Promise.resolve({
					ok: false,
					error: { code: "EBUSY", message: "temporarily busy" },
				});
			}
			return remove(...args);
		});
		assert.deepEqual((await current(address))?.leases, []);
		const stop = heartbeat(address);
		await stop();
		await r.dispose();
	});
});
