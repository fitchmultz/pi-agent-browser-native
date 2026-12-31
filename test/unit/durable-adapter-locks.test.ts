import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type * as adapter from "../../src/durable/index.js";
import { lockActive, withLock, type LockLease } from "../../src/env/locks.js";
import {
	current,
	hash,
	heartbeat,
	markerAddress,
	otherMarkers,
	pendingCleanupPeers,
	withInventory,
} from "../../src/env/markers.js";
import {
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

function blockingRunner(
	env: Remote,
	token: string,
	reply: () => adapter.BrowserProcessResult,
): {
	readonly runner: adapter.BrowserProcessRunner;
	readonly entered: Promise<AbortSignal | undefined>;
	readonly release: () => void;
} {
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const resume = Promise.withResolvers<boolean>();
	const runner: adapter.BrowserProcessRunner = {
		run: async (machine, options, ctx) => {
			if (options.argv.includes(token)) {
				entered.resolve(options.signal);
				await resume.promise;
				return reply();
			}
			return env.runner.run(machine, options, ctx);
		},
	};
	return { runner, entered: entered.promise, release: () => resume.resolve(true) };
}

async function runStalledMarkerRename(
	t: TestContext,
	env: Remote,
	root: string,
	first: adapter.EnvBrowserRuntime,
	staleTarget: string,
	onStalled: () => Promise<void>,
): Promise<adapter.DurableToolResult> {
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
		return ok({ targetId: staleTarget });
	};
	const command = first.executeBrowser({ args: ["tab", "new"] }, env.context);
	try {
		await entered.promise;
		t.mock.timers.setTime(Date.now() + 61_000);
		await onStalled();
	} finally {
		resume.resolve(true);
	}
	const stale = await command;
	assert.ok(landed);
	assert.match(plain(stale), /lock lease lost/u);
	return stale;
}

await describe("durable adapter locks and fencing", async () => {
	await test("lost inventory renewal cancels a tab command and fences its finally write", async (t) => {
		const env = new Remote(await tempDir(t));
		const first = runtime(t);
		const second = runtime(t);
		const root = await first.resolveRootId(1);
		const blocked = blockingRunner(env, "stale", () => ok({ targetId: "stale" }));
		t.mock.timers.enable({ apis: ["setInterval"], now: Date.now() });
		const command = first.executeBrowser(
			{ args: ["tab", "new", "stale"] },
			{
				...env.context,
				capabilities: { ...env.context.capabilities, processRunner: blocked.runner },
			},
		);
		try {
			const signal = await blocked.entered;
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
			blocked.release();
		}
		assert.match(plain(await command), /lock lease lost/u);
		assert.notEqual((await liveMarker(env, root))?.ownedTargetIds.includes("stale"), true);
		env.response = () => ok({ targetId: "newer" });
		success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
		assert.equal((await liveMarker(env, root))?.targetId, "newer");
	});

	await test("an expired worker's already-dispatched rename cannot undo its successor's tab update", async (t) => {
		const env = new Remote(await tempDir(t));
		const first = runtime(t);
		const second = runtime(t);
		const root = await first.resolveRootId(1);
		await runStalledMarkerRename(t, env, root, first, "stale", async () => {
			env.response = () => ok({ targetId: "newer" });
			success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
			assert.equal((await liveMarker(env, root))?.targetId, "newer");
		});
		assert.equal((await liveMarker(env, root))?.targetId, "newer");
	});

	await test("lost session lock renewal and hard expiry cancel an in-flight command without corrupting state", async (t) => {
		const env = new Remote(await tempDir(t));
		const first = runtime(t);
		const second = runtime(t);
		const root = await first.resolveRootId(1);
		success(await first.executeBrowser({ args: ["get", "title"] }, env.context));
		const blocked = blockingRunner(env, "slow-click", () =>
			ok({ confirmation_required: true, confirmation_id: "stale-approval", action: "click" }),
		);
		const rename = env.renameFile.bind(env);
		const sessionLockDir = join(env.directory, root + "." + hash(env.id) + ".lock");
		let blockRenewal = false;
		env.renameFile = async (from, to, ctx) =>
			blockRenewal && to.startsWith(sessionLockDir + "/")
				? rename(from + ".missing-renewal-source", to, ctx)
				: rename(from, to, ctx);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
		const command = first.executeBrowser(
			{ args: ["click", "slow-click"] },
			{
				...env.context,
				capabilities: { ...env.context.capabilities, processRunner: blocked.runner },
			},
		);
		try {
			const signal = await blocked.entered;
			assert.ok(signal);
			assert.equal(signal.aborted, false);
			blockRenewal = true;
			// Tick through failed renewals up to the hard expiry safety margin.
			t.mock.timers.tick(55_000);
			assert.equal(signal.aborted, true);
			assert.match(String(signal.reason), /lock lease lost/u);
		} finally {
			blockRenewal = false;
			blocked.release();
		}
		assert.match(plain(await command), /lock lease lost/u);
		assert.equal((await liveMarker(env, root))?.pendingApproval, undefined);
		// A delayed lower-fence owner file straggler inside the successor's lock cannot invalidate it.
		t.mock.timers.setTime(Date.now() + 61_000);
		const secondRunner: adapter.BrowserProcessRunner = {
			run: async (machine, options, ctx) => {
				if (options.argv.includes("after-straggler")) {
					await writeFile(
						join(sessionLockDir, "owner-f1-old-owner-99.json"),
						JSON.stringify({ machineId: env.id, ownerId: "old-owner", fence: 1, expiresAt: 1 }),
					);
					return ok({ title: "Recovered" });
				}
				return env.runner.run(machine, options, ctx);
			},
		};
		const recovered = await second.executeBrowser(
			{ args: ["get", "title", "after-straggler"] },
			{
				...env.context,
				capabilities: { ...env.context.capabilities, processRunner: secondRunner },
			},
		);
		assert.equal(plain(recovered), "Recovered");
	});

	await test("an expired worker's stalled marker write cannot resurrect a session closed with a tombstone", async (t) => {
		const env = new Remote(await tempDir(t));
		const first = runtime(t, { leaseTtlMs: 30_000 });
		const second = runtime(t);
		const root = await first.resolveRootId(1);
		await runStalledMarkerRename(t, env, root, first, "stale-zombie", async () => {
			success(await second.executeBrowser({ args: ["close"] }, env.context));
			assert.equal(await liveMarker(env, root), undefined);
			assert.ok((await readdir(env.directory)).some((name) => name.endsWith(".tombstone.json")));
		});
		// Even after Worker 1's stalled lower-fence write landed, the tombstone wins.
		assert.equal(await liveMarker(env, root), undefined);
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
		const env = new Remote(await tempDir(t));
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
			assert.deepEqual(await readdir(fenceDir), ["f-0000000000000001"]);
			success(await second.executeBrowser({ args: ["tab", "new"] }, env.context));
			assert.ok((await readdir(fenceDir)).includes("f-0000000000000002"));
		} finally {
			resume.resolve(true);
		}
		success(await firstCall);
		assert.deepEqual(await readdir(fenceDir), ["f-0000000000000003"]);
		const files = await env.markerFiles();
		assert.match(files.find((name) => name.startsWith(rootB + ".")) ?? "", /\.g0000000000000002-/u);
		assert.match(files.find((name) => name.startsWith(rootA + ".")) ?? "", /\.g0000000000000003-/u);
	});

	await test("fence reservations stay O(1) bounded across sequential, concurrent, and stalled allocations", async (t) => {
		const env = new Remote(await tempDir(t));
		const address = await markerAddress(
			{ env, context, cwd: env.cwd },
			env.profileRoot,
			"pi-root-fences",
			"pi-root-fences",
			"owner-1",
		);
		const fenceDir = join(env.directory, ".fences", hash(env.id));
		const acquire = () => withInventory(address, async (lease) => lease.fence);
		const seen: number[] = [];
		for (let i = 0; i < 4; i++) {
			seen.push(await acquire());
		}
		assert.deepEqual(seen, [1, 2, 3, 4]);
		assert.deepEqual(await readdir(fenceDir), ["f-0000000000000004"]);

		const concurrent = await Promise.all(Array.from({ length: 4 }, acquire));
		assert.equal(new Set(concurrent).size, 4);
		assert.ok(concurrent.every((fence) => fence > 4));
		const afterConcurrent = await readdir(fenceDir);
		assert.equal(afterConcurrent.length, 1);
		const highWater = Number(afterConcurrent[0]?.slice(2));
		assert.ok(highWater >= Math.max(...concurrent));

		const staleFence = highWater + 1;
		const nextFence = highWater + 3;
		const targetSlot = join(fenceDir, "f-" + String(staleFence).padStart(16, "0"));
		const stalledAtCreate = Promise.withResolvers<boolean>();
		const releaseStalled = Promise.withResolvers<boolean>();
		let intercepted = false;
		let recording = false;
		let wroteStaleOwner = false;
		const createDir = env.createDir.bind(env);
		const writeText = env.writeFile.bind(env);
		env.createDir = async (dirPath, opts, ctx) => {
			if (!intercepted && dirPath === targetSlot) {
				intercepted = true;
				stalledAtCreate.resolve(true);
				await releaseStalled.promise;
			}
			return createDir(dirPath, opts, ctx);
		};
		env.writeFile = async (targetPath, content, ctx) => {
			if (recording && targetPath.includes(`owner-f${String(staleFence)}-`)) {
				wroteStaleOwner = true;
			}
			return writeText(targetPath, content, ctx);
		};
		const stalledAcquire = acquire();
		try {
			await stalledAtCreate.promise;
			assert.equal(await acquire(), staleFence);
			assert.equal(await acquire(), highWater + 2);
			assert.deepEqual(await readdir(fenceDir), ["f-" + String(highWater + 2).padStart(16, "0")]);
			recording = true;
		} finally {
			releaseStalled.resolve(true);
		}
		const resumedFence = await stalledAcquire;
		assert.equal(resumedFence, nextFence);
		assert.equal(wroteStaleOwner, false);
		assert.deepEqual(await readdir(fenceDir), ["f-" + String(resumedFence).padStart(16, "0")]);
	});

	await test("stale and corrupt inventory locks recover; a live foreign lease stays intact", async (t) => {
		const env = new Remote(await tempDir(t));
		const lock = join(env.directory, hash(env.id) + ".lock");
		const owner = join(lock, "owner-crashed.json");
		const r = runtime(t, { mode: "ephemeral" });
		const call = () => r.executeBrowser({ args: ["get", "title"] }, env.context);
		for (const raw of ["{", '{"expiresAt":1e400}', '{"expiresAt":1}']) {
			await mkdir(lock, { recursive: true });
			await writeFile(owner, raw);
			await utimes(owner, new Date(0), new Date(0));
			success(await call());
		}
		await mkdir(lock, { recursive: true });
		await writeFile(owner, JSON.stringify({ machineId: "other", expiresAt: Date.now() + 60_000 }));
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
		const env = new Remote(await tempDir(t));
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const lock = join(env.directory, "test.lock");
		const owner = join(lock, "owner-crashed.json");
		const list = env.listDir.bind(env);
		const info = env.fileInfo.bind(env);
		const rename = env.renameFile.bind(env);
		const read = env.readTextFile.bind(env);
		t.mock.method(env, "listDir", async (...args: Parameters<typeof list>) => {
			const listed = await list(...args);
			return !listed.ok || args[0] !== lock
				? listed
				: {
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
		t.mock.method(env, "renameFile", async (...args: Parameters<typeof rename>) =>
			args[1] === lock && (await info(lock, context)).ok
				? { ok: false, error: { code: "EEXIST", message: "already exists" } }
				: rename(...args),
		);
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
		const env = new Remote(await tempDir(t));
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
		const env = new Remote(await tempDir(t));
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
					JSON.stringify({ expiresAt: Date.now() + 60_000 }),
				);
			}),
			/lock lease lost/u,
		);
		assert.deepEqual(directoryRemovals, []);
	});

	await test("assertOwned and generation renewal never overlap their owner reads", async (t) => {
		const env = new Remote(await tempDir(t));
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
		const env = new Remote(await tempDir(t));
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
		const env = new Remote(await tempDir(t));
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
		const env = new Remote(await tempDir(t));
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
			JSON.stringify({ ...original, rootTargetClosed: "false" }),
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
		const env = new Remote(await tempDir(t));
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
