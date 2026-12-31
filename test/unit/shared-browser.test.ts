import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { authFollowUpCommand } from "../../extensions/agent-browser/lib/auth-messages.js";
import {
	closeHostViaCdp,
	closeTargetViaCdp,
	listPageTargets,
} from "../../extensions/agent-browser/lib/browser-cdp.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	classifyDarwinAuthWindowOutput,
	probeDarwinAuthWindowState,
} from "../../extensions/agent-browser/lib/darwin-auth-window.js";
import {
	initRuntime,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	countLiveOwnersReadOnlyAsync,
	disconnectDaemon,
	maybeStopUnusedSharedHost,
	reapDeadSessionsForEnsure,
	reapDeadTabMarkers,
	reapWatchedHost,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import {
	hasHeadedOrDebugHold,
	probeProfileEndpoint,
} from "../../extensions/agent-browser/lib/shared-host-probe.js";
import {
	daemonInventory,
	buildRootSessionName,
} from "../../extensions/agent-browser/lib/session.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { readProcessCreationTimeSync } from "../../extensions/agent-browser/lib/process-observation.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	browserTiming,
	CDP_CLOSE_TIMEOUT_MS,
	DAEMON_CLOSE_TIMEOUT_MS,
} from "../../extensions/agent-browser/lib/browser-timing.js";
import {
	closeSharedAttachedSession,
	ensureSessionAttachedLocked,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { didUnexpectedlyLaunchLocalBrowser } from "../../src/portable/tab-sync.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestExtensionContext,
	createTestEventsPi,
	createTestToolContext,
	createTestExtensionHarness,
	listenOnLoopback,
	parseJsonRecord,
	type ShutdownTestHandler,
} from "../helpers.js";
import {
	createSharedFixtureTracker,
	ensureSessionAttachedToSharedHost,
	makeFakeAgentBrowser,
} from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

for (const outcome of [
	"peer close",
	"CDP timeout",
	"caller abort",
	"abort after timeout",
] as const) {
	await it(
		`cleans up the CDP socket and abort listener after ${outcome}`,
		{ timeout: 8_000 },
		async (t) => {
			const browserId = "/devtools/browser/close-fixture";
			const server = createServer((req, res) => {
				res.end(
					JSON.stringify({ webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}${browserId}` }),
				);
			});
			const wsServer = new WebSocketServer({ server });
			t.after(async () => {
				for (const peer of wsServer.clients) {
					peer.terminate();
				}
				wsServer.close();
				await closeServer(server);
			});
			const port = await listenOnLoopback(server);
			const request = Promise.withResolvers<string>();
			const peerClosed = Promise.withResolvers<number>();
			const caller = new AbortController();
			const reason = new Error("Caller cancelled CDP close");
			const deadline = new AbortController();
			if (outcome === "abort after timeout") {
				const timeout = AbortSignal.timeout.bind(AbortSignal);
				t.mock.method(AbortSignal, "timeout", (ms: number) =>
					ms === CDP_CLOSE_TIMEOUT_MS ? deadline.signal : timeout(ms),
				);
			}
			wsServer.once("connection", (peer) => {
				peer.once("close", peerClosed.resolve);
				peer.once("message", (message) => {
					assert.ok(Buffer.isBuffer(message));
					request.resolve(message.toString("utf8"));
					if (outcome === "peer close") {
						peer.close(1000);
					} else {
						peer.pause();
						if (outcome === "caller abort") {
							caller.abort(reason);
						} else if (outcome === "abort after timeout") {
							deadline.abort(new DOMException("CDP deadline", "TimeoutError"));
							caller.abort(reason);
						}
					}
				});
			});

			const closing = closeHostViaCdp({ port, browserId }, caller.signal);
			if (outcome === "caller abort" || outcome === "abort after timeout") {
				await assert.rejects(closing, (error) => error === reason);
			} else {
				assert.equal(await closing, true);
			}
			assert.deepEqual(JSON.parse(await request.promise), { id: 1, method: "Browser.close" });
			for (const peer of wsServer.clients) {
				peer.resume();
			}
			assert.equal(await peerClosed.promise, outcome === "peer close" ? 1000 : 1006);
			assert.deepEqual(getEventListeners(caller.signal, "abort"), []);
		},
	);
}

const sharedConfig = { mode: "shared", idleTimeoutMs: 0 } as const;
const fixtureBrowserId = "/devtools/browser/fixture";

function newSharedProfile() {
	const cwd = mkdtempSync(join(tmpdir(), "piab-shared-reap-"));
	fixtures.tempDirs.push(cwd);
	const profileDir = join(cwd, "profile");
	const tabs = join(cwd, ".pi-tabs");
	mkdirSync(profileDir);
	mkdirSync(tabs);
	const env = createIsolatedTestEnv({
		HOME: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		AGENT_BROWSER_SOCKET_DIR: cwd,
	});
	return { cwd, profileDir, tabs, env };
}

await describe("shared host recovery", async () => {
	for (const code of ["EACCES", "EIO"] as const) {
		await it(`does not close a live shared host when the tab scan encounters ${code}`, async (t) => {
			const { cwd, profileDir, tabs, env } = newSharedProfile();
			const server = createServer((req, res) => {
				res.end(
					JSON.stringify({
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}${fixtureBrowserId}`,
					}),
				);
			});
			const wsServer = new WebSocketServer({ server });
			const messages: string[] = [];
			wsServer.on("connection", (peer) => {
				peer.on("message", (message) => {
					assert.ok(Buffer.isBuffer(message));
					messages.push(message.toString("utf8"));
					peer.close(1000);
				});
			});
			t.after(async () => {
				wsServer.close();
				await closeServer(server);
			});
			const port = await listenOnLoopback(server);
			const candidate = { port, browserId: fixtureBrowserId, profileDir, hostSession: "host" };
			const endpointFile = join(profileDir, "DevToolsActivePort");
			writeFileSync(endpointFile, `${port}\n${fixtureBrowserId}\n`);
			const marker = sessionPath("live", cwd, env);
			writeSessionMarker(marker, { ...candidate, owners: [process.pid] });
			assert.equal(await countLiveOwnersReadOnlyAsync(env, profileDir, candidate), 1);
			if (code === "EACCES") {
				const read = fs.readdirSync;
				t.mock.method(fs, "readdirSync", (...args: Parameters<typeof read>) => {
					if (args[0] === tabs) {
						throw Object.assign(new Error("Cannot read active tab leases"), { code });
					}
					return read(...args);
				});
			} else {
				const stat = fs.statSync;
				t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
					if (args[0] === marker) {
						throw Object.assign(new Error("I/O error statting the live marker"), { code });
					}
					return stat(...args);
				});
			}
			syncBuiltinESMExports();
			const stop = () => maybeStopUnusedSharedHost({ cwd, env, released: [candidate] });
			try {
				const stopped = await stop();
				assert.deepEqual(messages, [], "must not send Browser.close without an ownership snapshot");
				assert.equal(stopped, false);
				assert.equal(existsSync(endpointFile), true);
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.equal(await stop(), false, "the readable live marker still pins the host");
			rmSync(tabs, { recursive: true });
			assert.equal(await stop(), true, "an absent marker directory does not pin the host");
			assert.deepEqual(messages, ['{"id":1,"method":"Browser.close"}']);
		});
	}

	await it("keeps the tab reserved by a live daemon-only approval and ignores non-file tab markers", async () => {
		const { cwd, profileDir, tabs, env } = newSharedProfile();
		const { port, closedTargets } = await fixtures.startMockCdpServer();
		const endpoint = { port, browserId: fixtureBrowserId };
		mkdirSync(join(tabs, "unrelated.json"));
		symlinkSync(join(tabs, "missing"), join(tabs, "dangling.json"));
		const sessionName = "owner";
		mkdirSync(join(tabs, `${sessionName}.json`));
		writeSessionMarker(sessionPath(sessionName, cwd, env), {
			...endpoint,
			owners: [process.pid],
			profileDir,
			ownedTargetIds: ["T3", "T4", "T_ORPHAN"],
		});
		for (const [name, existingTarget, owners, browserId] of [
			["live", "T3", [process.pid], fixtureBrowserId],
			["other-host", "T4", [process.pid], "/devtools/browser/other"],
			["dead", "T_ORPHAN", [], fixtureBrowserId],
		] as const) {
			writeSessionMarker(sessionPath(name, cwd, env), {
				daemonOnly: true,
				owners: [...owners],
				pendingApproval: {
					id: name,
					action: "tab_switch",
					attachment: { port, browserId, profileDir, existingTarget },
				},
			});
		}
		assert.equal(await countLiveOwnersReadOnlyAsync(env, profileDir, endpoint), 2);
		assert.equal((await closeSharedAttachedSession({ cwd, env, sessionName })).closed, true);
		assert.deepEqual(closedTargets, ["T4", "T_ORPHAN"]);
	});

	await it("keeps questionable generation and auth holds without reporting an invalid PID", async () => {
		const { profileDir, env } = newSharedProfile();
		const { port } = await fixtures.startMockCdpServer();
		const hold = join(profileDir, ".pi-headed-hold.json");
		const host = join(profileDir, ".pi-host.json");
		const auth = join(profileDir, ".pi-auth.json");
		writeFileSync(join(profileDir, "DevToolsActivePort"), `${port}\n${fixtureBrowserId}\n`);
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), false);
		mkdirSync(hold);
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		rmSync(hold, { recursive: true });
		writeFileSync(hold, "{");
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		const generation = { port, browserId: fixtureBrowserId };
		for (const pid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			writeFileSync(hold, JSON.stringify({ ...generation, pid }));
			assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
			assert.equal(
				(await inspectSharedHostStatus(sharedConfig, undefined, env)).headedHoldPid,
				undefined,
			);
		}
		writeFileSync(hold, JSON.stringify({ ...generation, pid: process.pid }));
		writeFileSync(host, "{");
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		assert.deepEqual(await probeProfileEndpoint(profileDir, { env }), {
			kind: "inconclusive",
			error: `Cannot verify shared browser process marker ${host}.`,
		});
		rmSync(hold);
		writeFileSync(auth, "{");
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		const status = await inspectSharedHostStatus(sharedConfig, undefined, env);
		assert.equal(status.running, false);
		assert.equal(status.authWindowPid, undefined);
		assert.equal(status.hostPid, undefined);
		assert.equal(readFileSync(auth, "utf8"), "{");
		assert.equal(readFileSync(host, "utf8"), "{");
	});

	await it(
		"uses the caller environment for process probes and keeps unknown watcher generations",
		{
			skip: process.platform === "win32",
		},
		async (t) => {
			const { cwd, profileDir, env } = newSharedProfile();
			t.mock.property(process, "platform", "darwin");
			const marker = join(profileDir, ".pi-host.json");
			const auth = join(profileDir, ".pi-auth.json");
			const watch = { profileDir, hostSession: "pi-shared-browser" };
			const watchEnv = {
				...env,
				PATH: cwd,
				PI_AGENT_BROWSER_WATCH_HOST_PID: String(process.pid),
				PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
			};
			const creationTime = "Tue Jan  1 01:02:03 2030";
			const ps = (command: string) =>
				writeFileSync(join(cwd, "ps"), `#!/bin/sh\nprintf '%s\\n' '${creationTime} ${command}'\n`, {
					mode: 0o755,
				});
			writeFileSync(marker, JSON.stringify({ pid: process.pid, creationTime }));
			writeFileSync(join(profileDir, ".pi-host-watch.pid"), String(process.pid));
			assert.deepEqual(await probeProfileEndpoint(profileDir, { env: watchEnv }), {
				kind: "inconclusive",
			});
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			ps(`/opt/chromium/chromium --user-data-dir=${profileDir}`);
			assert.equal(
				(await inspectSharedHostStatus(sharedConfig, undefined, watchEnv)).hostPid,
				process.pid,
			);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			ps("/opt/chromium/chromium --user-data-dir=/unrelated-profile");
			writeFileSync(auth, readFileSync(marker));
			assert.deepEqual(await probeProfileEndpoint(profileDir, { env: watchEnv }), {
				kind: "absent",
			});
			assert.equal(await hasHeadedOrDebugHold(profileDir, watchEnv), false);
			writeFileSync(marker, "{");
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			const reason = new Error("probe cancelled");
			await assert.rejects(
				probeProfileEndpoint(profileDir, { signal: AbortSignal.abort(reason) }),
				(error) => error === reason,
			);
		},
	);

	await it(
		"preserves the unverified marker diagnosis when the browser endpoint responds inconclusively",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { cwd, profileDir, env } = newSharedProfile();
			const cdp = await fixtures.startMockCdpServer();
			cdp.versionStatus = 503;
			const endpoint = { port: cdp.port, browserId: fixtureBrowserId };
			const marker = join(profileDir, ".pi-host.json");
			const body = JSON.stringify({ ...endpoint, pid: process.pid });
			writeFileSync(marker, body);
			writeFileSync(join(profileDir, "DevToolsActivePort"), `${cdp.port}\n${fixtureBrowserId}\n`);
			t.mock.property(process, "platform", "darwin");
			const options = { cwd, env: { ...env, PATH: cwd }, config: sharedConfig };
			await assert.rejects(
				ensureSharedHost(options),
				new RegExp(
					`points to PID ${process.pid}, but its process identity could not be verified`,
					"u",
				),
			);
			assert.equal(readFileSync(marker, "utf8"), body);
			rmSync(marker);
			await assert.rejects(ensureSharedHost(options), /CDP endpoint did not respond cleanly/u);
		},
	);

	await it("retries an unreadable watcher registration and removes it only if it matches", async (t) => {
		const { cwd, profileDir, env } = newSharedProfile();
		const file = join(profileDir, ".pi-host-watch.pid");
		const watch = { profileDir, hostSession: "pi-shared-browser" };
		const watchEnv = {
			...env,
			PI_AGENT_BROWSER_WATCH_HOST_PID: String(process.pid),
			PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
		};
		writeFileSync(file, String(process.pid));
		const read = fs.readFileSync;
		t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
			if (args[0] === file) {
				throw Object.assign(new Error("I/O error reading the watcher registration"), {
					code: "EIO",
				});
			}
			return read(...args);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert.equal(readFileSync(file, "utf8"), String(process.pid));
		assert.equal(
			await reapWatchedHost(watch, cwd, {
				...watchEnv,
				PI_AGENT_BROWSER_WATCH_PID: String(process.pid + 1),
			}),
			true,
		);
		assert.equal(readFileSync(file, "utf8"), String(process.pid));
		assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
		assert.equal(existsSync(file), false);
		assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
	});

	await it(
		"retries a watched host if a root marker arrives after the reap snapshot",
		{
			skip: process.platform === "win32",
		},
		async (t) => {
			const { cwd, profileDir, env } = newSharedProfile();
			const { port } = await fixtures.startMockCdpServer();
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGTERM");
				}
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			t.mock.property(process, "platform", "darwin");
			const creationTime = "Tue Jan  1 01:02:03 2030";
			const hostSession = "pi-shared-browser";
			const endpoint = { port, browserId: fixtureBrowserId };
			const path = sessionPath("late", cwd, env);
			const lateMarker = { ...endpoint, profileDir, hostSession, sessionName: "late", owners: [] };
			const seen = join(cwd, "first-probe");
			writeFileSync(join(profileDir, "DevToolsActivePort"), `${port}\n${fixtureBrowserId}\n`);
			writeFileSync(
				join(profileDir, ".pi-host.json"),
				JSON.stringify({ ...endpoint, pid, creationTime }),
			);
			writeFileSync(join(profileDir, ".pi-host-watch.pid"), String(process.pid));
			writeFileSync(
				join(cwd, "ps"),
				`#!/bin/sh
if [ ! -f "${seen}" ]; then
  printf '%s\\n' '${JSON.stringify(lateMarker)}' > "${path}"
  printf done > "${seen}"
fi
printf '%s\\n' '${creationTime} /opt/chromium/chromium --user-data-dir=${profileDir}'
`,
				{ mode: 0o755 },
			);
			const watch = { profileDir, hostSession };
			const watchEnv = {
				...env,
				PATH: cwd,
				PI_AGENT_BROWSER_WATCH_HOST_PID: String(pid),
				PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
			};
			const stat = fs.statSync;
			const unavailable = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
				if (args[0] === path) {
					throw Object.assign(new Error("I/O error statting the late marker"), { code: "EIO" });
				}
				return stat(...args);
			});
			syncBuiltinESMExports();
			try {
				assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			} finally {
				unavailable.mock.restore();
				syncBuiltinESMExports();
			}
			assert.equal(existsSync(path), true);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), true);
			// Repeat the arrival without an I/O failure to exercise generation matching itself.
			rmSync(path);
			rmSync(seen);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			assert.equal(existsSync(path), true);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
			assert.equal(existsSync(path), false);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), false);
		},
	);

	await it("does not follow redirects from local CDP or leave HTTP error bodies unread", async (t) => {
		let redirected = 0;
		const server = createServer((req, res) => {
			if (req.url === "/redirected") {
				redirected += 1;
				res.end("[]");
				return;
			}
			res.writeHead(307, { location: "/redirected" }).end();
		});
		t.after(() => closeServer(server));
		const port = await listenOnLoopback(server);
		await assert.rejects(listPageTargets(port));
		assert.equal(await closeTargetViaCdp(port, "T3"), "failed");
		assert.equal(redirected, 0);
		const cancel = t.mock.fn();
		t.mock.method(
			globalThis,
			"fetch",
			async () => new Response(new ReadableStream({ cancel }), { status: 503 }),
		);
		await assert.rejects(listPageTargets(port), /HTTP 503/u);
		assert.equal(cancel.mock.callCount(), 1);
	});

	await it(
		"reports silent daemon failures, timeouts, and cancellation",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { cwd, env } = newSharedProfile();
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
			const { cwd, profileDir, env } = newSharedProfile();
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

	await it("skips the profile lock on an inconclusive candidate and retries an unsuccessful ensure reap", async () => {
		const { cwd, profileDir, env } = newSharedProfile();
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
		assert.equal(existsSync(dead), false, "tab cleanup succeeded, but the host probe did not");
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
		assert.equal(
			await reapDeadSessionsForEnsure(reap),
			true,
			"cancelled and failed reaps must not set the TTL",
		);
		assert.equal(await reapDeadSessionsForEnsure(reap), false, "a clean reap sets the TTL");
	});

	await it(
		"persists recovered target IDs using one CDP page snapshot per attachment path",
		{
			skip: process.platform === "win32",
		},
		async () => {
			const { cwd, profileDir, env } = newSharedProfile();
			const cdp = await fixtures.startMockCdpServer();
			let lists = 0;
			cdp.server.on("request", (req) => {
				if (req.url === "/json/list") {
					lists += 1;
				}
			});
			const sessionName = "recover";
			const testEnv = {
				...env,
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
			};
			const pid = Number(testEnv.FAKE_DAEMON_PID);
			const path = sessionPath(sessionName, cwd, testEnv);
			const host = {
				profileDir,
				hostSession: "host",
				profileLabel: "profile",
				port: cdp.port,
				browserId: fixtureBrowserId,
			};
			const legacy = {
				...host,
				sessionName,
				pid,
				owners: [process.pid],
				ownedTargetIds: ["missing-1", "missing-2", "T3"],
			};
			writeSessionMarker(path, legacy);
			writeFileSync(join(cwd, `${sessionName}.pid`), String(pid));
			const options = { cwd, env: testEnv, sessionName, host, precheckedDaemonPid: pid };
			await ensureSessionAttachedToSharedHost(options);
			assert.equal(parseJsonRecord(readFileSync(path, "utf8"))["targetId"], "T3");
			assert.equal(lists, 1);
			writeSessionMarker(path, legacy);
			await ensureSessionAttachedToSharedHost({ ...options, forceReattach: true });
			assert.equal(parseJsonRecord(readFileSync(path, "utf8"))["targetId"], "T3");
			assert.equal(lists, 2);
		},
	);

	await it("does not cache an ensure reap that could not retire a dead marker", async (t) => {
		const { cwd, profileDir, env } = newSharedProfile();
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
		const { cwd, tabs, profileDir, env } = newSharedProfile();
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

	await it("cancels ensure while queued on a profile lock", { timeout: 3_000 }, async () => {
		const { cwd, profileDir, env } = newSharedProfile();
		const caller = new AbortController();
		const reason = new Error("queued ensure cancelled");
		await withProfileLock(`${profileDir}.lock`, async () => {
			const ready = ensureSharedHost({ cwd, env, config: sharedConfig, signal: caller.signal });
			const rejected = assert.rejects(ready, (error) => error === reason);
			try {
				for (let i = 0; i < 100 && getEventListeners(caller.signal, "abort").length === 0; i++) {
					await sleep(5);
				}
				assert.ok(
					getEventListeners(caller.signal, "abort").length > 0,
					"ensure must listen for cancellation while queued",
				);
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
			const { cwd, profileDir, env } = newSharedProfile();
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

	await it("preserves profile provenance when replacement attachment fails", async () => {
		const { cwd, profileDir, env } = newSharedProfile();
		const { port } = await fixtures.startMockCdpServer();
		const sessionName = "switch-failed";
		const path = sessionPath(sessionName, cwd, env);
		writeSessionMarker(path, {
			port,
			browserId: fixtureBrowserId,
			sessionName,
			owners: [process.pid],
			profileDir: join(cwd, "old-profile"),
			hostSession: "old",
			sharedProfile: "work",
		});
		const host = {
			profileDir,
			hostSession: "new",
			profileLabel: "work",
			port,
			browserId: "/devtools/browser/new",
		};
		await assert.rejects(
			ensureSessionAttachedToSharedHost({ cwd, env, sessionName, host, precheckedDaemonPid: null }),
			/endpoint changed/u,
		);
		assert.equal(readSessionMarker(path)?.sharedProfile, "work");
		assert.equal(readSessionMarker(path)?.attachingProfileDir, undefined);
	});

	await it("preserves successful command results and original errors when approval cleanup fails", async () => {
		const { cwd, env } = newSharedProfile();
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

	await it("writes every retired handoff even when pruning a stale entry fails", async () => {
		const { cwd, env, tabs } = newSharedProfile();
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
		{
			skip: process.platform === "win32" || process.getuid?.() === 0,
		},
		async () => {
			const { cwd, profileDir, env, tabs } = newSharedProfile();
			const blocked = join(tabs, "blocked.json");
			writeFileSync(blocked, "{}", { mode: 0o000 });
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
		await it(`reaps an unscoped orphan after closing ${scopedExists ? "the scoped root" : "an absent scoped root"}`, async () => {
			const { cwd, env, tabs } = newSharedProfile();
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

	await it("classifies macOS window output and rejects with the caller's abort reason", async () => {
		assert.equal(classifyDarwinAuthWindowOutput(" open\n"), "open");
		assert.equal(classifyDarwinAuthWindowOutput("none\n"), "none");
		assert.equal(classifyDarwinAuthWindowOutput("open\nextra"), "unknown");
		const caller = new AbortController();
		const reason = new Error("window probe cancelled");
		const env = { PATH: "/test" };
		await assert.rejects(
			probeDarwinAuthWindowState(123, env, caller.signal, async (pid, actualEnv, signal) => {
				assert.equal(pid, 123);
				assert.equal(env, actualEnv);
				assert.equal(signal, caller.signal);
				caller.abort(reason);
				throw new Error("child was interrupted");
			}),
			(error) => error === reason,
		);
		assert.equal(
			await probeDarwinAuthWindowState(0, env, undefined, async () => assert.fail("invalid pid")),
			"unknown",
		);
		assert.equal(
			await probeDarwinAuthWindowState(123, env, undefined, async () => {
				throw new Error("probe unavailable");
			}),
			"unknown",
		);
	});

	await it("quotes Windows auth profiles as PowerShell literals", (t) => {
		const win32 = t.mock.property(process, "platform", "win32");
		assert.equal(
			authFollowUpCommand("cli", "%USERNAME%"),
			"pi-agent-browser.ps1 auth --profile '%USERNAME%' --headless",
		);
		assert.equal(
			authFollowUpCommand("cli", "O'Brien $name"),
			"pi-agent-browser.ps1 auth --profile 'O''Brien $name' --headless",
		);
		assert.equal(
			authFollowUpCommand("cli", "-O’Brien"),
			"pi-agent-browser.ps1 auth '--profile=-O’’Brien' --headless",
		);
		assert.equal(
			authFollowUpCommand("slash", "O'Brien $name"),
			`/browser-auth --profile "O'Brien $name" --headless`,
		);
		win32.mock.restore();
		t.mock.property(process, "platform", "darwin");
		assert.equal(
			authFollowUpCommand("cli", "%PROFILE%"),
			"pi-agent-browser auth --profile %PROFILE% --headless",
		);
	});
});

await describe("shared persistent browser lifecycle", async () => {
	await it(
		"keeps the direct lease through a later shared attachment and closes the tab only on final release",
		{ skip: process.platform === "win32" },
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-direct-first-"));
			fixtures.tempDirs.push(cwd);
			const cdp = await fixtures.startMockCdpServer();
			const env = createIsolatedTestEnv({
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
				HOME: cwd,
				PI_AGENT_BROWSER_MODE: "ephemeral",
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-browser"),
			});
			const root = "direct-first",
				sessionName = buildRootSessionName(root);
			const runtime = initRuntime({});
			const tool = createBrowserTool(createTestEventsPi(), runtime, { env });
			const ctx = await createTestToolContext(cwd, root);
			const result = await tool.execute(
				"direct",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(result.isError, false);
			const path = sessionPath(sessionName, cwd, env);
			const managed = readSessionMarker(path);
			assert.equal(managed?.leases?.length, 1);
			assert.equal(managed.leases[0]?.creationTime, readProcessCreationTimeSync(process.pid));
			const host = await ensureSharedHost({
				config: { mode: "shared", idleTimeoutMs: 0 },
				cwd,
				env,
			});
			const parent = { sessionName, cwd, env, ownerPid: process.ppid };
			await ensureSessionAttachedToSharedHost({ ...parent, host });
			assert.deepEqual(readSessionMarker(path)?.leases, managed.leases);
			assert.equal(
				readSessionMarker(path)?.ownerCreationTimes?.[String(process.ppid)],
				readProcessCreationTimeSync(process.ppid),
			);
			await closeSharedAttachedSession(parent);
			assert.deepEqual(readSessionMarker(path)?.owners, [process.pid]);
			assert.deepEqual(cdp.closedTargets, []);
			assert.deepEqual(
				await shutdownManaged({
					sessionId: ctx.sessionManager.getSessionId(),
					root,
					env,
					cwd,
					runtime,
					ownerPid: process.pid,
					event: { type: "session_shutdown", reason: "quit" },
				}),
				[],
			);
			const changed = { ...env, AGENT_BROWSER_SOCKET_DIR: join(cwd, "elsewhere") };
			await closeSharedAttachedSession({ sessionName, cwd, env: changed, ownerPid: process.pid });
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(existsSync(path), false);
			assert.equal(existsSync(join(cwd, sessionName + ".pid")), false);
		},
	);

	await it("retains shared tab ownership until endpoint cleanup can be verified", async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-cleanup-"));
		fixtures.tempDirs.push(cwd);
		const cdp = await fixtures.startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const sessionName = "retry-cleanup";
		const rootEnv = await fixtures.fakeRootEnv(cwd, log, cdp.port);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			...rootEnv,
		});
		writeFileSync(join(cwd, `${sessionName}.pid`), rootEnv.FAKE_DAEMON_PID);
		const options = { sessionName, cwd, env };
		const marker = sessionPath(sessionName, cwd, env);
		const record = {
			port: cdp.port,
			browserId: "/devtools/browser/fixture",
			owners: [process.pid],
			targetId: "T_ORPHAN",
			ownedTargetIds: ["T_ORPHAN"],
		};
		mkdirSync(join(cwd, ".pi-tabs"));
		writeFileSync(marker, JSON.stringify(record));

		cdp.versionStatus = "timeout";
		const probe = t.mock.property(browserTiming, "cdpProbeMs", 100);
		const timedOut = await closeSharedAttachedSession(options);
		probe.mock.restore();
		assert.equal(timedOut.closed, false);
		assert.match(timedOut.stderr, /retry cleanup/u);
		assert.deepEqual(parseJsonRecord(readFileSync(marker, "utf8")), record);

		cdp.versionStatus = 503;
		const released = await closeSharedAttachedSession({ ...options, ownerPid: process.pid });
		assert.equal(released.closed, false);
		const releasedRecord = { ...record, owners: [], sharedOwners: [] };
		assert.deepEqual(parseJsonRecord(readFileSync(marker, "utf8")), releasedRecord);

		const replacementBrowserId = "/devtools/browser/replacement";
		const host = {
			port: cdp.port,
			browserId: replacementBrowserId,
			profileDir: join(cwd, "profile"),
			hostSession: "pi-shared-browser",
			profileLabel: "profile",
		};
		await assert.rejects(
			ensureSessionAttachedToSharedHost({ ...options, host, forceReattach: true }),
			/retry cleanup/u,
		);
		assert.deepEqual(parseJsonRecord(readFileSync(marker, "utf8")), releasedRecord);
		assert.deepEqual(cdp.closedTargets, []);
		assert.equal(existsSync(log), false);

		cdp.versionStatus = 200;
		cdp.versionOverride = {
			webSocketDebuggerUrl: `ws://127.0.0.1:${cdp.port}${replacementBrowserId}`,
		};
		assert.equal((await closeSharedAttachedSession(options)).closed, true);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(cdp.closedTargets, []);

		// Empty ownedTargetIds skips CDP verification even when /json/version is inconclusive.
		const emptyOwnedRecord = { ...record, owners: [], ownedTargetIds: [] };
		writeFileSync(marker, JSON.stringify(emptyOwnedRecord));
		cdp.versionStatus = "timeout";
		assert.equal((await closeSharedAttachedSession(options)).closed, true);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(cdp.closedTargets, []);
	});

	await it("holds a root tab across worker replacement and until the last live consumer quits", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-owner-"));
		fixtures.tempDirs.push(cwd);
		const log = join(cwd, "calls.jsonl");
		const cdp = await fixtures.startMockCdpServer();
		const fakeBin = makeFakeAgentBrowser(cwd, log, cdp.port);
		const fakeDaemonPid = await fixtures.spawnFakeDaemonProcess(fakeBin);
		const env = createIsolatedTestEnv({
			AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
			PI_AGENT_BROWSER_BIN: fakeBin,
			AGENT_BROWSER_SOCKET_DIR: cwd,
			FAKE_DAEMON_PID: String(fakeDaemonPid),
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			PI_INTERCOM_ROOT_SESSION_ID: "",
			PI_INTERCOM_PARENT_SESSION_ID: "",
			PI_SUBAGENT_CHILD: "0",
		});
		const host = await ensureSharedHost({
			config: { mode: "shared", idleTimeoutMs: 0 },
			cwd,
			env,
		});
		const id = "working-session",
			sessionName = buildRootSessionName(id);
		const marker = sessionPath(sessionName, cwd, env);
		function worker(): ShutdownTestHandler {
			const harness = createTestExtensionHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			return shutdown;
		}
		const root = await createTestExtensionContext(cwd, id, process.ppid);
		const child = await createTestExtensionContext(cwd, id);
		const attach = (pid: number) =>
			ensureSessionAttachedToSharedHost({ sessionName, host, cwd, env, ownerPid: pid });
		mkdirSync(join(cwd, ".pi-tabs"), { recursive: true });
		writeFileSync(marker, "{");
		mkdirSync(`${marker}.lock`, { recursive: true });
		writeFileSync(join(`${marker}.lock`, "owner-stale"), "99999999\n");
		await Promise.all([attach(process.pid), attach(process.ppid)]);
		assert.equal(readFileSync(log, "utf8").split('"tab","new"').length - 1, 1);
		const readOwners = (): unknown[] => {
			const parsed = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.ok(Array.isArray(parsed["owners"]));
			return parsed["owners"];
		};
		const kept = async (event: Parameters<ShutdownTestHandler>[0]) => {
			await worker()(event, root);
			assert.deepEqual(new Set(readOwners()), new Set([process.pid, process.ppid]));
		};
		await kept({ type: "session_shutdown", reason: "reload" });
		await kept({ type: "session_shutdown", reason: "quit", disposition: "handoff" });
		await kept({ type: "session_shutdown", reason: "quit", disposition: "provisional" });
		await worker()({ type: "session_shutdown", reason: "quit", disposition: "release" }, root);
		assert.deepEqual(readOwners(), [process.pid]);
		assert.deepEqual(cdp.closedTargets, []);
		await worker()({ type: "session_shutdown", reason: "quit" }, child);
		assert.deepEqual(cdp.closedTargets, ["T2"]);
		assert.equal(existsSync(marker), false);
		const daemonCloses = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter((line) => line.includes(sessionName) && line.includes('"close"'));
		assert.equal(daemonCloses.length, 1);
		assert.ok(daemonCloses[0] !== undefined && !daemonCloses[0].includes('"tab","close"'));
	});

	await it("launches host once, fast-paths subsequent calls, allocates private pinned tabs, and closes only agent tab", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-shared-unit-"));
		fixtures.tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const cdp = await fixtures.startMockCdpServer();
		const { port } = cdp;
		const fakeBin = makeFakeAgentBrowser(dir, logPath, port);
		const fakeDaemonPid = await fixtures.spawnFakeDaemonProcess(fakeBin);
		const profileRoot = join(dir, "profiles-root");
		const env = createIsolatedTestEnv({
			AGENT_BROWSER_ARGS: "--disable-gpu",
			AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
			PI_AGENT_BROWSER_BIN: fakeBin,
			AGENT_BROWSER_SOCKET_DIR: dir,
			FAKE_DAEMON_PID: String(fakeDaemonPid),
			PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
		});
		const config = { mode: "shared" as const, idleTimeoutMs: 60_000 };

		const host1 = await ensureSharedHost({ config, cwd: dir, env });
		assert.equal(host1.port, port);
		assert.equal(host1.hostSession, "pi-shared-browser");
		const launchLines = readFileSync(logPath, "utf8").trim().split("\n");
		assert.ok(launchLines.some((line) => line.includes('"--idle-timeout","60000"')));
		assert.ok(!launchLines.some((line) => line.includes('"--args"')));

		const callsAfterLaunch = readFileSync(logPath, "utf8").trim().split("\n").length;

		// Second call hits fast path (DevToolsActivePort + /json/version) with ZERO subprocesses.
		const host2 = await ensureSharedHost({ config, cwd: dir, env });
		assert.equal(host2.port, port);
		assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterLaunch);

		// First attach opens a new pinned tab on the shared CDP port with an explicit positive idle timeout.
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env,
		});
		const callsAfterAttach = readFileSync(logPath, "utf8").trim().split("\n");
		assert.ok(
			callsAfterAttach.some(
				(line) =>
					line.includes(`"--cdp","ws://127.0.0.1:${port}/devtools/browser/fixture"`) &&
					line.includes('"--pin-tab"') &&
					line.includes('"--idle-timeout","1800000"') &&
					line.includes('"backgroundEnv":"1"'),
			),
		);

		// A live recorded daemon avoids any subprocess on subsequent attaches.
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env,
		});
		assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterAttach.length);

		// Recover a canonical root marker after its daemon exits.
		mkdirSync(join(profileRoot, ".pi-tabs"), { recursive: true });

		writeFileSync(
			sessionPath("pi-root-dead", dir, env),
			JSON.stringify({
				port,
				browserId: host1.browserId,
				profileDir: host1.profileDir,
				hostSession: host1.hostSession,
				pid: 99_999_999,
				owners: [process.pid],
				targetId: "T_ORPHAN",
				ownedTargetIds: ["T_ORPHAN"],
			}),
		);
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-dead",
			host: host1,
			cwd: dir,
			env,
		});
		const callsAfterDeadReattach = readFileSync(logPath, "utf8").trim().split("\n");
		const reattachCalls = callsAfterDeadReattach.slice(callsAfterAttach.length);
		assert.ok(
			!cdp.closedTargets.includes("T_ORPHAN"),
			"reattach must preserve the existing target",
		);
		assert.ok(
			!reattachCalls.some((l) => l.includes('"tab","close"')),
			"dead-daemon reattach must never spawn tab close against dead or uncached daemons",
		);
		assert.ok(
			reattachCalls.some(
				(l) =>
					l.includes('"pi-root-dead"') &&
					l.includes('"--pin-tab"') &&
					l.includes('"tab","T_ORPHAN"'),
			),
			"reattach must select the recorded tab",
		);

		// When CDP close fails on a live host, closeSharedAttachedSession reports closed:false and preserves marker.
		cdp.failTarget = "T_FAIL";
		const failMarkerPath = sessionPath("pi-root-fail", dir, env);
		writeFileSync(
			failMarkerPath,
			JSON.stringify({
				port,
				browserId: host1.browserId,
				profileDir: host1.profileDir,
				hostSession: host1.hostSession,
				pid: 99_999_999,
				owners: [process.pid],
				targetId: "T_FAIL",
				ownedTargetIds: ["T_FAIL"],
			}),
		);
		const failedClose = await closeSharedAttachedSession({
			sessionName: "pi-root-fail",
			cwd: dir,
			env,
		});
		assert.equal(failedClose.closed, false);
		assert.equal(existsSync(failMarkerPath), true, "marker must remain when live CDP close fails");
		cdp.failTarget = undefined;

		// Closing a dead session while the host CDP port is down spawns ZERO subprocesses and cleans the stale marker.
		const downMarkerPath = sessionPath("pi-root-down", dir, env);
		const unusedPortServer = createServer();
		const deadPort = await listenOnLoopback(unusedPortServer);
		await closeServer(unusedPortServer);
		writeFileSync(
			join(host1.profileDir, "DevToolsActivePort"),
			`${deadPort}\n/devtools/browser/fixture\n`,
		);
		writeFileSync(
			downMarkerPath,
			JSON.stringify({
				port: deadPort,
				browserId: host1.browserId,
				profileDir: host1.profileDir,
				hostSession: host1.hostSession,
				pid: 99_999_999,
				owners: [process.pid],
				targetId: "T_GONE",
				ownedTargetIds: ["T_GONE"],
			}),
		);
		const callsBeforeDownClose = readFileSync(logPath, "utf8").trim().split("\n").length;
		const downClose = await closeSharedAttachedSession({
			sessionName: "pi-root-down",
			cwd: dir,
			env,
		});
		assert.equal(downClose.closed, true);
		assert.equal(
			existsSync(downMarkerPath),
			false,
			"stale marker must be removed when host is down",
		);
		assert.equal(
			readFileSync(logPath, "utf8").trim().split("\n").length,
			callsBeforeDownClose,
			"closing a dead session when host is down must spawn zero subprocesses",
		);
		// Restore live DevToolsActivePort for remaining subtests.
		writeFileSync(
			join(host1.profileDir, "DevToolsActivePort"),
			`${port}\n/devtools/browser/fixture\n`,
		);

		// Defense-in-depth detector matches upstream 0.45.0 `data.lifecycle`:
		// healthy reused attached sessions report `browserLaunched: true, launched: false, reused: true`,
		// and intentional relaunches report `relaunchedBrowser: true`.
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				JSON.stringify({
					success: true,
					data: {
						lifecycle: {
							effectiveLaunch: { browserLaunched: true, engine: "chrome" },
							launched: false,
							reused: true,
						},
						title: "",
					},
					error: null,
				}),
			),
			false,
		);
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				JSON.stringify({
					success: true,
					data: {
						lifecycle: {
							effectiveLaunch: { browserLaunched: true, engine: "chrome" },
							launched: true,
							reused: false,
							relaunchedBrowser: true,
						},
						title: "ProbeTitle",
					},
					error: null,
				}),
			),
			false,
		);
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				JSON.stringify({
					success: true,
					data: {
						lifecycle: {
							effectiveLaunch: { browserLaunched: true, engine: "chrome" },
							launched: true,
							reused: false,
						},
						title: "",
					},
					error: null,
				}),
			),
			true,
		);

		// A second consumer can reuse the recorded daemon without a subprocess.

		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env,
		});
		const callsAfterSubagent = readFileSync(logPath, "utf8").trim().split("\n");
		const subagentCalls = callsAfterSubagent.slice(callsAfterDeadReattach.length);
		assert.equal(subagentCalls.length, 0);

		// Closing agent session closes ONLY its tab + daemon, NEVER pi-shared-browser.
		const closeRes = await closeSharedAttachedSession({
			sessionName: "pi-root-aaa",
			cwd: dir,
			env,
		});
		assert.equal(closeRes.closed, true);
		const closeCalls = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.slice(callsAfterSubagent.length);
		assert.ok(!closeCalls.some((l) => l.includes('"tab","close"')));
		assert.ok(cdp.closedTargets.includes("T2"));
		assert.ok(closeCalls.some((l) => l.includes('"pi-root-aaa"') && l.includes('"close"')));
		assert.ok(!closeCalls.some((l) => l.includes('"pi-shared-browser"')));

		// Headed `/browser-auth` explicitly clears background mode so the sign-in window appears in front.
		const callsBeforeAuth = readFileSync(logPath, "utf8").trim().split("\n").length;
		await openSharedAuthWindow({
			config,
			cwd: dir,
			env: { ...env, AGENT_BROWSER_BACKGROUND: "1" },
			url: "https://example.com/login",
		});
		const authCalls = readFileSync(logPath, "utf8").trim().split("\n").slice(callsBeforeAuth);
		assert.ok(
			authCalls.some((l) => l.includes('"--headed"') && l.includes('"backgroundEnv":"0"')),
			"headed auth launch must pass AGENT_BROWSER_BACKGROUND=0",
		);

		// Shared attach respects `background: false` opt-out and explicit `AGENT_BROWSER_BACKGROUND=0`.
		const callsBeforeOptOut = readFileSync(logPath, "utf8").trim().split("\n").length;
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-optout",
			host: host1,
			cwd: dir,
			env,
			background: false,
		});
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-envzero",
			host: host1,
			cwd: dir,
			env: { ...env, AGENT_BROWSER_BACKGROUND: "0" },
		});
		const optOutCalls = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.slice(callsBeforeOptOut)
			.map((line) => parseJsonRecord(line));
		const optOutAttach = optOutCalls.find(
			(c) =>
				Array.isArray(c["args"]) &&
				c["args"].includes("pi-root-optout") &&
				c["args"].includes("new"),
		);
		const envZeroAttach = optOutCalls.find(
			(c) =>
				Array.isArray(c["args"]) &&
				c["args"].includes("pi-root-envzero") &&
				c["args"].includes("new"),
		);
		assert.equal(optOutAttach?.["backgroundEnv"], undefined);
		assert.equal(envZeroAttach?.["backgroundEnv"], "0");
	});
});
