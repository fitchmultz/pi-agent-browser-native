import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DAEMON_CLOSE_TIMEOUT_MS } from "../../extensions/agent-browser/lib/browser-timing.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import { daemonInventory } from "../../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	ensureSessionAttachedLocked,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { ensureSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import {
	disconnectDaemon,
	maybeStopUnusedSharedHost,
	reapDeadSessionsForEnsure,
	reapDeadTabMarkers,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { closeServer, listenOnLoopback, parseJsonRecord } from "../helpers.js";
import {
	fixtureBrowserId,
	newSharedProfile,
	ensureSessionAttachedToSharedHost,
} from "../shared-fixtures.js";

const sharedConfig = { mode: "shared", idleTimeoutMs: 0 } as const;

await describe("daemon reaping, cancellation, and cleanup recovery", async () => {
	await it(
		"reports silent daemon failures, timeouts, and cancellation",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { cwd, env } = newSharedProfile(t);
			const bin = join(cwd, "agent-browser-test");
			const daemonEnv = { ...env, PI_AGENT_BROWSER_BIN: bin };
			writeFileSync(bin, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
			assert.match((await disconnectDaemon("root", cwd, daemonEnv)).stderr, /root.*exit 7/u);
			await assert.rejects(
				ensureSessionAttachedLocked({
					sessionName: "root",
					cwd,
					env: daemonEnv,
					forceReattach: true,
					host: {
						port: 12345,
						browserId: fixtureBrowserId,
						profileDir: cwd,
						hostSession: "host",
						profileLabel: "host",
					},
				}),
				/root.*exit 7/u,
			);
			writeFileSync(bin, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
			const deadline = new AbortController();
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			t.mock.method(AbortSignal, "timeout", (ms: number) =>
				ms === DAEMON_CLOSE_TIMEOUT_MS ? deadline.signal : realTimeout(ms),
			);
			const timed = disconnectDaemon("root", cwd, daemonEnv);
			deadline.abort(new DOMException("Close deadline", "TimeoutError"));
			assert.match((await timed).stderr, /Timed out.*root/u);
			const caller = new AbortController();
			const cancelled = disconnectDaemon("root", cwd, daemonEnv, {
				signal: caller.signal,
				shutdown: true,
			});
			caller.abort();
			assert.match((await cancelled).stderr, /root.*aborted/u);
		},
	);

	for (const stage of ["before daemon inspection", "before daemon disconnect"] as const) {
		await it(`stops reaping on cancellation ${stage}`, async (t) => {
			const { cwd, profileDir, env } = newSharedProfile(t);
			const path = sessionPath("expired", cwd, env);
			const caller = new AbortController();
			writeSessionMarker(path, {
				port: 12345,
				browserId: fixtureBrowserId,
				profileDir,
				owners: [],
				targetId: "T3",
			});
			const inspect = t.mock.fn(async () => {
				caller.abort();
				return { status: "live" as const, pid: process.pid };
			});
			const disconnect = t.mock.fn(async () => ({ closed: true }));
			const result = await reapDeadTabMarkers({
				cwd,
				env,
				signal: caller.signal,
				callbacks: {
					closeRecordedTarget: async () => {
						if (stage === "before daemon inspection") {
							caller.abort();
						}
						return { closed: true };
					},
					inspectActiveDaemonPid: inspect,
					disconnectDaemon: disconnect,
				},
			});
			assert.equal(inspect.mock.callCount(), stage === "before daemon inspection" ? 0 : 1);
			assert.equal(disconnect.mock.callCount(), 0);
			assert.equal(result.hasUnknownUnreaped, true);
			assert.equal(existsSync(path), true);
		});
	}

	await it("skips the profile lock on an inconclusive candidate and retries an unsuccessful ensure reap", async (t) => {
		const { fixtures, cwd, profileDir, env } = newSharedProfile(t);
		const cdp = await fixtures.startMockCdpServer();
		cdp.versionStatus = 503;
		writeFileSync(join(profileDir, "DevToolsActivePort"), `${cdp.port}\n${fixtureBrowserId}\n`);
		const candidate = {
			profileDir,
			hostSession: "host",
			port: cdp.port,
			browserId: fixtureBrowserId,
		};
		const reap = { cwd, env, profileDir: join(cwd, "different-profile"), force: false };
		const signal = AbortSignal.timeout(1_500);
		await withProfileLock(`${profileDir}.lock`, async () => {
			assert.equal(
				await maybeStopUnusedSharedHost({ cwd, env, released: [candidate], signal }),
				false,
			);
			signal.throwIfAborted();
		});
		const dead = sessionPath("expired", cwd, env);
		writeSessionMarker(dead, { ...candidate, owners: [], ownedTargetIds: [] });
		assert.equal(await reapDeadSessionsForEnsure(reap), true);
		assert.equal(existsSync(dead), false);
		const caller = new AbortController();
		const reason = new Error("reap cancelled");
		await assert.rejects(
			reapDeadSessionsForEnsure({
				...reap,
				signal: caller.signal,
				runReap: async () => caller.abort(reason),
			}),
			(error) => error === reason,
		);
		assert.equal(await reapDeadSessionsForEnsure(reap), true);
		assert.equal(await reapDeadSessionsForEnsure(reap), false);
	});

	await it("does not cache an ensure reap that could not retire a dead marker", async (t) => {
		const { cwd, profileDir, env } = newSharedProfile(t);
		const marker = sessionPath("expired", cwd, env);
		const server = createServer((req, res) => {
			if (req.url === "/json/version") {
				res.end(
					JSON.stringify({
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}${fixtureBrowserId}`,
					}),
				);
				return;
			}
			assert.equal(req.url, "/json/close/T3");
			rmSync(marker);
			mkdirSync(marker);
			res.end();
		});
		t.after(() => closeServer(server));
		const port = await listenOnLoopback(server);
		writeSessionMarker(marker, {
			port,
			browserId: fixtureBrowserId,
			owners: [],
			targetId: "T3",
			ownedTargetIds: ["T3"],
			profileDir,
		});
		const options = { cwd, env, profileDir, force: false };
		assert.equal(await reapDeadSessionsForEnsure(options), true);
		assert.equal(existsSync(marker), true);
		const retry = t.mock.fn(async () => {});
		assert.equal(await reapDeadSessionsForEnsure({ ...options, runReap: retry }), true);
		assert.equal(retry.mock.callCount(), 1);
	});

	await it("does not leave a delegated browser running when the initial marker scan is cancelled", async (t) => {
		const { fixtures, cwd, tabs, profileDir, env } = newSharedProfile(t);
		const { port } = await fixtures.startMockCdpServer();
		const browser = await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), port);
		const caller = new AbortController();
		const reason = new Error("cancel during marker scan");
		const read = fs.readdirSync;
		t.mock.method(fs, "readdirSync", (...args: Parameters<typeof read>) => {
			if (args[0] === tabs) {
				caller.abort(reason);
			}
			return read(...args);
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(
				ensureSharedHost({
					config: sharedConfig,
					cwd,
					env: {
						...env,
						...browser,
						AGENT_BROWSER_WEBGPU: "1",
						AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-browser"),
					},
					signal: caller.signal,
				}),
				reason,
			);
			assert.equal(existsSync(join(profileDir, ".pi-delegated.json")), false);
			assert.equal(existsSync(join(profileDir, "DevToolsActivePort")), false);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	await it("cancels ensure while queued on a profile lock", { timeout: 3_000 }, async (t) => {
		const { cwd, profileDir, env } = newSharedProfile(t);
		const caller = new AbortController();
		const reason = new Error("queued ensure cancelled");
		await withProfileLock(`${profileDir}.lock`, async () => {
			const ready = ensureSharedHost({ cwd, env, config: sharedConfig, signal: caller.signal });
			const rejected = assert.rejects(ready, (error) => error === reason);
			try {
				for (let i = 0; i < 100 && getEventListeners(caller.signal, "abort").length === 0; i++) {
					await sleep(5);
				}
				assert.ok(getEventListeners(caller.signal, "abort").length > 0);
			} finally {
				caller.abort(reason);
			}
			await rejected;
		});
		assert.equal(existsSync(join(profileDir, "DevToolsActivePort")), false);
	});

	await it(
		"cancels pending CDP verification before attaching a root daemon",
		{ timeout: 3_000 },
		async (t) => {
			const { cwd, profileDir, env } = newSharedProfile(t);
			const request = Promise.withResolvers<undefined>();
			const socketClosed = Promise.withResolvers<undefined>();
			const server = createServer((_req, res) => {
				res.once("close", () => socketClosed.resolve(undefined));
				request.resolve(undefined);
			});
			t.after(() => closeServer(server));
			const port = await listenOnLoopback(server);
			const caller = new AbortController();
			const reason = new Error("attachment cancelled");
			const sessionName = "abort-attach";
			const result = ensureSessionAttachedToSharedHost({
				cwd,
				env,
				sessionName,
				signal: caller.signal,
				precheckedDaemonPid: null,
				host: {
					profileDir,
					hostSession: "host",
					profileLabel: "profile",
					port,
					browserId: fixtureBrowserId,
				},
			});
			await request.promise;
			caller.abort(reason);
			await assert.rejects(result, (error) => error === reason);
			await socketClosed.promise;
			assert.equal(existsSync(sessionPath(sessionName, cwd, env)), false);
		},
	);

	await it("preserves successful command results and original errors when approval cleanup fails", async (t) => {
		const { cwd, env } = newSharedProfile(t);
		const sessionName = "pending";
		const path = sessionPath(sessionName, cwd, env);
		for (const succeed of [true, false]) {
			writeSessionMarker(path, {
				daemonOnly: true,
				owners: [process.pid],
				pendingApproval: {
					id: "pending",
					action: "tab_switch",
					attachment: { port: 12345, browserId: fixtureBrowserId },
				},
			});
			const reason = new Error("primary command failure");
			const result = withSharedSessionOwner(
				{ cwd, env, sessionName, ownerPid: process.pid, config: sharedConfig },
				async () => {
					rmSync(path);
					mkdirSync(path);
					if (!succeed) {
						throw reason;
					}
					return "finished";
				},
			);
			if (succeed) {
				assert.equal(await result, "finished");
			} else {
				await assert.rejects(result, (error) => error === reason);
			}
			rmSync(path, { recursive: true });
		}
	});

	await it("writes every retired handoff even when pruning a stale entry fails", async (t) => {
		const { cwd, env, tabs } = newSharedProfile(t);
		const sessionName = "handoff";
		const legacy = join(tabs, `${sessionName}.json`);
		const scoped = sessionPath(sessionName, cwd, env);
		for (const path of [legacy, scoped]) {
			writeSessionMarker(path, {
				daemonOnly: true,
				owners: [process.pid],
				sessionName,
				...daemonInventory(cwd, env),
			});
		}
		const retired = join(cwd, ".pi-retired-handoffs");
		mkdirSync(join(retired, "bad.json"), { recursive: true });
		const reason = new Error("handoff cancelled");
		await assert.rejects(
			closeSharedAttachedSession({
				cwd,
				env,
				sessionName,
				handoff: true,
				ownerPid: process.pid,
				sessionId: "root",
				instanceId: "old",
				signal: AbortSignal.abort(reason),
			}),
			(error) => error === reason,
		);
		const records = readdirSync(retired)
			.filter((file) => file !== "bad.json")
			.map((file) => parseJsonRecord(readFileSync(join(retired, file), "utf8"))["markerPath"]);
		assert.deepEqual(new Set(records), new Set([legacy, scoped]));
	});

	await it(
		"preserves the original attachment error when a marker blocks cleanup",
		{ skip: process.platform === "win32" || process.getuid?.() === 0 },
		async (t) => {
			const { cwd, profileDir, env, tabs } = newSharedProfile(t);
			const blocked = join(tabs, "blocked.json");
			writeFileSync(blocked, "{}", { mode: 0o000 });
			t.after(() => {
				if (existsSync(blocked)) {
					chmodSync(blocked, 0o600);
				}
			});
			const reason = new Error("attachment aborted");
			await assert.rejects(
				ensureSessionAttachedLocked({
					cwd,
					env,
					sessionName: "root",
					signal: AbortSignal.abort(reason),
					host: {
						profileDir,
						profileLabel: "profile",
						hostSession: "host",
						port: 12345,
						browserId: fixtureBrowserId,
					},
				}),
				(error) => error === reason,
			);
		},
	);

	for (const scopedExists of [true, false]) {
		await it(`reaps an unscoped orphan after closing ${scopedExists ? "the scoped root" : "an absent scoped root"}`, async (t) => {
			const { cwd, env, tabs } = newSharedProfile(t);
			const sessionName = "unscoped-root";
			const legacy = join(tabs, `${sessionName}.json`);
			writeSessionMarker(legacy, {
				daemonOnly: true,
				owners: [],
				sessionName,
				...daemonInventory(cwd, {
					...env,
					AGENT_BROWSER_SOCKET_DIR: join(cwd, "previous-inventory"),
				}),
			});
			if (scopedExists) {
				writeSessionMarker(sessionPath(sessionName, cwd, env), {
					daemonOnly: true,
					owners: [],
					sessionName,
				});
			}
			assert.equal((await closeSharedAttachedSession({ cwd, env, sessionName })).closed, true);
			assert.equal(existsSync(legacy), false);
		});
	}
});
