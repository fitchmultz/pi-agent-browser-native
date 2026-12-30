import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import {
	chmodSync,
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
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
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import {
	backfillClaimCreationTimeForPid,
	backfillLeaseCreationTimeForPid,
	getOwnedTargets,
	readSessionMarker,
	type SharedSessionRecord,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	countLiveOwnersReadOnlyAsync,
	disconnectDaemon,
	hasHeadedOrDebugHold,
	hasLiveSessionOwner,
	maybeStopUnusedSharedHost,
	probeProfileEndpoint,
	reapDeadSessionsForEnsure,
	reapDeadTabMarkers,
	reapWatchedHost,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import {
	claimSharedOwner,
	daemonInventory,
	isLiveOwnerPid,
	liveLeases,
	liveSharedOwners,
	recordAttachmentAttempt,
	releaseSharedOwner,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import { readProcessCreationTimeSync } from "../../extensions/agent-browser/lib/process-identity.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	browserTiming,
	CDP_CLOSE_TIMEOUT_MS,
	DAEMON_CLOSE_TIMEOUT_MS,
} from "../../extensions/agent-browser/lib/browser-timing.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	ensureSessionAttachedLocked,
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	stopSharedHost,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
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
	FAKE_DAEMON,
	makeFakeAgentBrowser,
} from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

nodeIt("keeps a live registered marker when reaping with an injected machine ID", async () => {
	const dir = mkdtempSync(join(tmpdir(), "piab-reap-machine-id-"));
	fixtures.tempDirs.push(dir);
	const machineId = `${getLocalMachineId()}:reap`;
	const env = createIsolatedTestEnv({
		AGENT_BROWSER_SOCKET_DIR: dir,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir,
		PI_AGENT_BROWSER_MACHINE_ID: machineId,
	});
	const root = "reap-machine-id";
	const sessionName = buildRootSessionName(root);
	const path = sessionPath(sessionName, dir, env);
	await runManaged(
		{
			runtime: initRuntime({}),
			inventory: daemonInventory(dir, env),
			sessionName,
			ownerPid: process.pid,
			sessionId: root,
			isClose: false,
			root,
			env,
		},
		async () => ({
			proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
		}),
	);
	const registered = readSessionMarker(path);
	assert.ok(registered);
	assert.equal(registered.machineId, machineId);
	assert.equal(
		registered.leases?.some((lease) => lease.pid === process.pid),
		true,
	);
	assert.deepEqual(
		await reapDeadTabMarkers({
			cwd: dir,
			env,
			callbacks: {
				closeRecordedTarget: async () => assert.fail("live tab must not be closed"),
				inspectActiveDaemonPid: async () => assert.fail("live owner must be checked first"),
				disconnectDaemon: async () => assert.fail("live daemon must not be disconnected"),
			},
		}),
		{ reapedRecords: [], unreapedRecords: [], hasUnknownUnreaped: false },
	);
	assert.deepEqual(readSessionMarker(path), registered);
});

for (const outcome of [
	"peer close",
	"CDP timeout",
	"caller abort",
	"abort after timeout",
] as const) {
	nodeIt(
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

function installFakePs(dir: string, startFile: string, logFile: string): void {
	const ps = join(dir, "ps");
	writeFileSync(
		ps,
		`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
case "$*" in
	*"-o pid=,lstart="*)
		pids=
		previous=
		for arg in "$@"; do
			if [ "$previous" = "-p" ]; then pids=$arg; fi
			previous=$arg
		done
		old_ifs=$IFS
		IFS=,
		for pid in $pids; do
			if [ -n "$pid" ]; then printf '%s %s\\n' "$pid" "$(cat ${JSON.stringify(startFile)})"; fi
		done
		IFS=$old_ifs
		;;
	*)
		cat ${JSON.stringify(startFile)}
		;;
esac
`,
		{ mode: 0o755 },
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

nodeDescribe("shared host recovery", () => {
	nodeIt(
		"keeps the tab reserved by a live daemon-only approval and ignores non-file tab markers",
		async () => {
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
		},
	);

	nodeIt(
		"keeps questionable generation and auth holds without reporting an invalid PID",
		async () => {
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
		},
	);

	nodeIt(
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

	nodeIt(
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

	nodeIt(
		"removes a retired watcher registration only if it still matches under the profile lock",
		async () => {
			const { cwd, profileDir, env } = newSharedProfile();
			const file = join(profileDir, ".pi-host-watch.pid");
			const watch = { profileDir, hostSession: "pi-shared-browser" };
			const watchEnv = { ...env, PI_AGENT_BROWSER_WATCH_HOST_PID: String(process.pid) };
			writeFileSync(file, String(process.pid));
			assert.equal(
				await reapWatchedHost(watch, cwd, {
					...watchEnv,
					PI_AGENT_BROWSER_WATCH_PID: String(process.pid + 1),
				}),
				true,
			);
			assert.equal(readFileSync(file, "utf8"), String(process.pid));
			assert.equal(
				await reapWatchedHost(watch, cwd, {
					...watchEnv,
					PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
				}),
				true,
			);
			assert.equal(existsSync(file), false);
		},
	);

	nodeIt(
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
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			assert.equal(existsSync(path), true);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), true);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
			assert.equal(existsSync(path), false);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), false);
		},
	);

	nodeIt(
		"does not follow redirects from local CDP or leave HTTP error bodies unread",
		async (t) => {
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
		},
	);

	nodeIt(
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
		nodeIt(`stops reaping on cancellation ${stage}`, async (t) => {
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

	nodeIt(
		"skips the profile lock on an inconclusive candidate and retries an unsuccessful ensure reap",
		async () => {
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
		},
	);

	nodeIt(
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
			assert.equal(parseJsonRecord(readFileSync(path, "utf8")).targetId, "T3");
			assert.equal(lists, 1);
			writeSessionMarker(path, legacy);
			await ensureSessionAttachedToSharedHost({ ...options, forceReattach: true });
			assert.equal(parseJsonRecord(readFileSync(path, "utf8")).targetId, "T3");
			assert.equal(lists, 2);
		},
	);

	nodeIt("does not cache an ensure reap that could not retire a dead marker", async (t) => {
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

	nodeIt("cancels ensure while queued on a profile lock", { timeout: 3_000 }, async () => {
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

	nodeIt(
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

	nodeIt("preserves profile provenance when replacement attachment fails", async () => {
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

	nodeIt(
		"preserves successful command results and original errors when approval cleanup fails",
		async () => {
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
		},
	);

	nodeIt("writes every retired handoff even when pruning a stale entry fails", async () => {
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
			.map((file) => parseJsonRecord(readFileSync(join(retired, file), "utf8")).markerPath);
		assert.deepEqual(new Set(records), new Set([legacy, scoped]));
	});

	nodeIt(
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
		nodeIt(
			`reaps an unscoped orphan after closing ${scopedExists ? "the scoped root" : "an absent scoped root"}`,
			async () => {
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
			},
		);
	}

	nodeIt("classifies macOS window output and rejects with the caller's abort reason", async () => {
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

	nodeIt("quotes Windows auth profiles as PowerShell literals", (t) => {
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

nodeDescribe("shared persistent browser lifecycle", () => {
	nodeIt(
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
	nodeIt(
		"scopes default inventory markers by runtime directory even when the profile root is shared",
		() => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-xdg-"));
			fixtures.tempDirs.push(cwd);
			const id = "root";
			const paths = ["one", "two"].map((name) => {
				const runtime = join(cwd, name);
				const env = createIsolatedTestEnv({
					HOME: cwd,
					XDG_RUNTIME_DIR: runtime,
					PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
					AGENT_BROWSER_NAMESPACE: undefined,
					AGENT_BROWSER_SOCKET_DIR: undefined,
					AGENT_BROWSER_CONFIG: undefined,
				});
				const digest = createHash("sha256")
					.update(join(runtime, "agent-browser"))
					.digest("hex")
					.slice(0, 16);
				const path = sessionPath(id, cwd, env);
				assert.equal(path, join(cwd, ".pi-tabs", `root.${digest}.json`));
				return path;
			});
			assert.notEqual(paths[0], paths[1]);
		},
	);

	nodeIt("only releases legacy unscoped markers in their original inventory", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-legacy-"));
		fixtures.tempDirs.push(cwd);
		const sessionName = "old-session";
		const env = createIsolatedTestEnv({
			HOME: cwd,
			XDG_RUNTIME_DIR: cwd,
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			AGENT_BROWSER_NAMESPACE: undefined,
			AGENT_BROWSER_CONFIG: undefined,
		});
		const custom = {
			...env,
			AGENT_BROWSER_NAMESPACE: "work",
			AGENT_BROWSER_SOCKET_DIR: join(cwd, "custom"),
		};
		mkdirSync(join(cwd, ".pi-tabs"));
		const file = join(cwd, ".pi-tabs", sessionName + ".json");
		const close = (inventory: NodeJS.ProcessEnv) =>
			closeSharedAttachedSession({ sessionName, cwd, env: inventory });
		const base = { sessionName, daemonOnly: true, owners: [process.pid] };
		writeFileSync(
			file,
			JSON.stringify({ ...base, socketDir: custom.AGENT_BROWSER_SOCKET_DIR, namespace: "work" }),
		);
		await close(env);
		await close({ ...custom, AGENT_BROWSER_NAMESPACE: "other" });
		await close({ ...custom, AGENT_BROWSER_SOCKET_DIR: cwd });
		assert.ok(existsSync(file));
		await close(custom);
		assert.equal(existsSync(file), false);
		writeFileSync(file, JSON.stringify(base));
		await close(custom);
		assert.ok(existsSync(file));
		await close(env);
		assert.equal(existsSync(file), false);
	});
	nodeIt(
		"assigns separate locks before simultaneous first use of two socket directories",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-scope-"));
			fixtures.tempDirs.push(cwd);
			const sessionName = "same-root";
			const env = createIsolatedTestEnv({ HOME: cwd, PI_AGENT_BROWSER_PROFILE_ROOT: cwd });
			const scope = (name: string) => ({ ...env, AGENT_BROWSER_SOCKET_DIR: join(cwd, name) });
			const [a, b] = [
				sessionPath(sessionName, cwd, scope("a")),
				sessionPath(sessionName, cwd, scope("b")),
			];
			assert.notEqual(a, b);
			const base = join(cwd, ".pi-tabs", sessionName + ".json");
			assert.notEqual(a, base);
			assert.notEqual(b, base);
			assert.notEqual(sessionPath(sessionName, cwd, env), base);
			assert.notEqual(
				sessionPath(sessionName, cwd, { ...env, AGENT_BROWSER_NAMESPACE: "work" }),
				base,
			);
			const first = async (name: string) =>
				withSharedSessionOwner(
					{
						sessionName,
						cwd,
						ownerPid: process.pid,
						env: scope(name),
						config: { mode: "shared", idleTimeoutMs: 0 },
					},
					async ({ path }) => path,
				);
			assert.deepEqual(await Promise.all([first("a"), first("b")]), [a, b]);
			assert.equal(parseJsonRecord(readFileSync(a, "utf8")).socketDir, join(cwd, "a"));
			assert.equal(parseJsonRecord(readFileSync(b, "utf8")).socketDir, join(cwd, "b"));
		},
	);
	nodeIt(
		"disconnects dead URL readers and attached sessions in the recorded inventory from another cwd",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-inventory-"));
			fixtures.tempDirs.push(dir);
			const log = join(dir, "calls"),
				bin = join(dir, "agent-browser-inventory");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
${FAKE_DAEMON}
 require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify({ns:process.env.AGENT_BROWSER_NAMESPACE,dir:process.env.AGENT_BROWSER_SOCKET_DIR})+"\\n");
 console.log(JSON.stringify({success:true,data:{closed:true}}));
`,
				{ mode: 0o755 },
			);
			const pid = await fixtures.spawnFakeDaemonProcess(bin);
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: "sockets",
				AGENT_BROWSER_NAMESPACE: "other",
			});
			const inventory = join(dir, "sockets", "namespaces", "other", "run");
			mkdirSync(inventory, { recursive: true });
			for (const sessionName of ["reader", "attached"]) {
				writeFileSync(join(inventory, sessionName + ".pid"), String(pid));
				await withSharedSessionOwner(
					{
						sessionName,
						ownerPid: process.pid,
						cwd: dir,
						env,
						config: { mode: "shared", idleTimeoutMs: 0 },
					},
					async ({ path, record }) => {
						assert.equal(record.namespace, "other");
						assert.equal(record.socketDir, join(dir, "sockets"));
						writeFileSync(
							path,
							JSON.stringify({
								...record,
								owners: [],
								...(sessionName === "attached" ? { port: 1234 } : {}),
							}),
						);
					},
				);
			}
			await closeSharedAttachedSession({
				sessionName: "elsewhere",
				cwd: inventory,
				env: { ...env, AGENT_BROWSER_NAMESPACE: "current" },
			});
			const calls = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseJsonRecord(line));
			assert.deepEqual(
				calls,
				Array.from({ length: 2 }, () => ({ ns: "other", dir: join(dir, "sockets") })),
			);
		},
	);

	nodeIt(
		"retains unverified and approval-pending root and delegated daemons until a successful close",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-daemon-close-"));
			fixtures.tempDirs.push(dir);
			const log = join(dir, "calls"),
				bin = join(dir, "agent-browser-close");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
${FAKE_DAEMON}
 require("node:fs").appendFileSync(${JSON.stringify(log)},process.argv.join(" ")+"\\n");
 console.log(JSON.stringify({success:true,data:process.env.CONFIRM?{confirmation_required:true,confirmation_id:"id",action:"close"}:{closed:true}}));
`,
				{ mode: 0o755 },
			);
			const pid = await fixtures.spawnFakeDaemonProcess(bin);
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				CONFIRM: "1",
			});
			const sessionName = "pi-root-retry",
				marker = sessionPath(sessionName, dir, env);
			mkdirSync(join(dir, ".pi-tabs"));
			writeFileSync(marker, JSON.stringify({ sessionName, daemonOnly: true, owners: [] }));
			writeFileSync(join(dir, sessionName + ".pid"), String(pid));
			const options = { sessionName, cwd: dir, env };
			if (process.platform === "darwin") {
				const unknown = { ...options, env: { ...env, PATH: dir } };
				const result = await closeSharedAttachedSession(unknown);
				assert.equal(result.closed, false);
				assert.match(result.stderr, /Cannot verify/u);
				await closeSharedAttachedSession({ ...unknown, sessionName: "elsewhere" });
				assert.ok(existsSync(marker));
				assert.equal(existsSync(log), false);
			}
			assert.equal((await closeSharedAttachedSession(options)).closed, false);
			assert.ok(existsSync(marker));
			await closeSharedAttachedSession({ ...options, sessionName: "elsewhere" });
			assert.ok(existsSync(marker));
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			mkdirSync(join(dir, "profile"));
			const hold = join(dir, "profile", ".pi-headed-hold.json");
			writeFileSync(hold, "");
			writeFileSync(join(dir, "pi-shared-browser.pid"), String(pid));
			await assert.rejects(stopSharedHost({ cwd: dir, env, config }), /confirmation_required/u);
			assert.ok(existsSync(hold));
			delete env.CONFIRM;
			assert.equal((await closeSharedAttachedSession(options)).closed, true);
			assert.equal(existsSync(marker), false);
			await stopSharedHost({ cwd: dir, env, config });
			assert.equal(existsSync(hold), false);
			assert.match(readFileSync(log, "utf8"), /pi-shared-browser close/u);
		},
	);
	nodeIt("retains shared tab ownership until endpoint cleanup can be verified", async (t) => {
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

	nodeIt(
		"holds a root tab across worker replacement and until the last live consumer quits",
		async () => {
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
				assert.ok(Array.isArray(parsed.owners));
				return parsed.owners;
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
		},
	);

	nodeIt(
		"launches host once, fast-paths subsequent calls, allocates private pinned tabs, and closes only agent tab",
		async () => {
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
			assert.equal(
				readFileSync(logPath, "utf8").trim().split("\n").length,
				callsAfterAttach.length,
			);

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
			assert.equal(
				existsSync(failMarkerPath),
				true,
				"marker must remain when live CDP close fails",
			);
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
				(c) => Array.isArray(c.args) && c.args.includes("pi-root-optout") && c.args.includes("new"),
			);
			const envZeroAttach = optOutCalls.find(
				(c) =>
					Array.isArray(c.args) && c.args.includes("pi-root-envzero") && c.args.includes("new"),
			);
			assert.equal(optOutAttach?.backgroundEnv, undefined);
			assert.equal(envZeroAttach?.backgroundEnv, "0");
		},
	);

	nodeIt(
		"rejects recycled-PID leases and owners while preserving legacy identity-less records",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recycled-owner-"));
			fixtures.tempDirs.push(dir);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				AGENT_BROWSER_NAMESPACE: undefined,
				AGENT_BROWSER_CONFIG: undefined,
			});
			const path = sessionPath("recycled-owner", dir, env);
			const actualCreationTime = readProcessCreationTimeSync(process.pid);
			assert.ok(actualCreationTime !== undefined);
			const base = {
				daemonOnly: true as const,
				owners: [process.pid],
				sharedOwners: [process.pid],
			};
			const staleClaim = {
				pid: process.pid,
				sessionId: "root",
				creationTime: "stale-start-time",
			};
			const staleLease = {
				id: "lease-1",
				pid: process.pid,
				sessionId: "root",
				creationTime: "stale-start-time",
			};
			writeSessionMarker(path, {
				...base,
				sharedClaims: [staleClaim],
				leases: [staleLease],
			});
			const recycled = readSessionMarker(path);
			assert.ok(recycled !== undefined);
			assert.deepEqual(liveSharedOwners(recycled), []);
			assert.deepEqual(liveLeases(recycled), []);
			assert.equal(hasLiveSessionOwner(recycled), false);

			writeSessionMarker(path, {
				...base,
				sharedClaims: [{ ...staleClaim, creationTime: actualCreationTime }],
				leases: [{ ...staleLease, creationTime: actualCreationTime }],
			});
			const live = readSessionMarker(path);
			assert.ok(live !== undefined);
			assert.deepEqual(liveSharedOwners(live), [process.pid]);
			assert.equal(liveLeases(live).length, 1);
			assert.equal(hasLiveSessionOwner(live), true);

			writeSessionMarker(path, {
				...base,
				leases: [{ id: "legacy-lease", pid: process.pid, sessionId: "root" }],
			});
			const legacy = readSessionMarker(path);
			assert.ok(legacy !== undefined);
			assert.deepEqual(liveSharedOwners(legacy), [process.pid]);
			assert.equal(liveLeases(legacy).length, 1);
			assert.equal(hasLiveSessionOwner(legacy), true);
		},
	);

	nodeIt(
		"reaps markers whose only owner is a recycled PID so a leaked shared host can stop",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recycled-reap-"));
			fixtures.tempDirs.push(dir);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				AGENT_BROWSER_NAMESPACE: undefined,
				AGENT_BROWSER_CONFIG: undefined,
			});
			const recycledPath = sessionPath("recycled-reap", dir, env);
			writeSessionMarker(recycledPath, {
				port: 9222,
				browserId: "/devtools/browser/fixture",
				profileDir: join(dir, "profile"),
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				sharedOwners: [process.pid],
				ownerCreationTimes: { [String(process.pid)]: "stale-start-time" },
				sharedClaims: [{ pid: process.pid, sessionId: "root", creationTime: "stale-start-time" }],
				targetId: "T_RECYCLED",
				ownedTargetIds: ["T_RECYCLED"],
			});
			const legacyPath = sessionPath("legacy-live", dir, env);
			writeSessionMarker(legacyPath, {
				port: 9222,
				browserId: "/devtools/browser/fixture",
				profileDir: join(dir, "profile"),
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				sharedOwners: [process.pid],
				targetId: "T_LEGACY",
				ownedTargetIds: ["T_LEGACY"],
			});
			const closedTargets: string[] = [];
			const summary = await reapDeadTabMarkers({
				cwd: dir,
				env,
				callbacks: {
					async closeRecordedTarget(record) {
						closedTargets.push(...getOwnedTargets(record));
						return { closed: true };
					},
					inspectActiveDaemonPid: async () => ({ status: "dead" }),
					disconnectDaemon: async () => assert.fail("no daemon to disconnect"),
				},
			});
			assert.equal(summary.reapedRecords.length, 1);
			assert.deepEqual(closedTargets, ["T_RECYCLED"]);
			assert.equal(existsSync(recycledPath), false);
			assert.equal(existsSync(legacyPath), true);
		},
	);

	nodeIt(
		"deduplicates process identity reads within one ownership pass but re-reads on later passes",
		{ skip: process.platform !== "darwin" },
		(t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-owner-identity-pass-"));
			fixtures.tempDirs.push(dir);
			const countFile = join(dir, "ps-count");
			const startFile = join(dir, "ps-start");
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			writeFileSync(startFile, startOne);
			const ps = join(dir, "ps");
			writeFileSync(
				ps,
				`#!/bin/sh
printf x >> ${JSON.stringify(countFile)}
cat ${JSON.stringify(startFile)}
`,
			);
			chmodSync(ps, 0o755);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			assert.ok(child.pid !== undefined);
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const record = {
				daemonOnly: true as const,
				owners: [child.pid],
				sharedOwners: [child.pid],
				sharedClaims: [{ pid: child.pid, sessionId: "root", creationTime: startOne }],
				leases: [{ id: "lease", pid: child.pid, sessionId: "root", creationTime: startOne }],
				ownerCreationTimes: { [String(child.pid)]: startOne },
			};
			const psCalls = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);

			const previousPath = process.env.PATH;
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			try {
				const claimed = claimSharedOwner(record, child.pid, "root");
				assert.deepEqual(claimed.sharedOwners, [child.pid]);
				assert.equal(psCalls(), 1, "one ownership pass must share its identity lookup");

				writeFileSync(startFile, startTwo);
				assert.deepEqual(liveSharedOwners(record), []);
				assert.equal(psCalls(), 2, "later passes must refresh process identity");
			} finally {
				if (previousPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = previousPath;
				}
			}
		},
	);

	nodeIt(
		"prefetches all shared owner PIDs in one batch before claiming ownership",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-multi-owner-prefetch-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const children = [0, 1].map(() =>
				spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
			);
			t.after(() => {
				for (const child of children) {
					if (child.exitCode === null) {
						child.kill("SIGTERM");
					}
				}
			});
			const firstPid = children[0]?.pid;
			const secondPid = children[1]?.pid;
			assert.ok(firstPid !== undefined && secondPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			const sessionName = "multi-owner-prefetch";
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			writeSessionMarker(sessionPath(sessionName, dir, env), {
				daemonOnly: true,
				owners: [firstPid, secondPid],
				sharedOwners: [firstPid, secondPid],
				sharedClaims: [
					{ pid: firstPid, sessionId: "root", creationTime: startOne },
					{ pid: secondPid, sessionId: "root", creationTime: startOne },
				],
				leases: [
					{ id: "lease-1", pid: firstPid, sessionId: "root", creationTime: startOne },
					{ id: "lease-2", pid: secondPid, sessionId: "root", creationTime: startOne },
				],
				ownerCreationTimes: {
					[String(firstPid)]: startOne,
					[String(secondPid)]: startOne,
				},
			});
			const previousPath = process.env.PATH;
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			try {
				const claimed = await withSharedSessionOwner(
					{
						sessionName,
						ownerPid: firstPid,
						sessionId: "root",
						config: { mode: "shared", idleTimeoutMs: 0 },
						cwd: dir,
						env,
					},
					async (state) => state.record,
				);
				assert.deepEqual(
					[...claimed.owners].sort((a, b) => a - b),
					[firstPid, secondPid].sort((a, b) => a - b),
				);
				const ownerCalls = readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.filter((line) => line.includes(String(firstPid)) || line.includes(String(secondPid)));
				assert.equal(ownerCalls.length, 1, ownerCalls.join("\n"));
				assert.match(ownerCalls[0] ?? "", new RegExp(`${firstPid},${secondPid}`, "u"));
			} finally {
				if (previousPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = previousPath;
				}
			}
		},
	);

	nodeIt(
		"refreshes process identity inside the shared-session callback instead of across the lock",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-pass-scope-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			await withSharedSessionOwner(
				{
					sessionName: "shared-pass-scope",
					ownerPid,
					sessionId: "root",
					config: { mode: "shared", idleTimeoutMs: 0 },
					cwd: dir,
					env,
				},
				async () => {
					writeFileSync(startFile, startTwo);
					assert.equal(readProcessCreationTimeSync(ownerPid, env, "darwin"), startTwo);
				},
			);
		},
	);

	nodeIt(
		"refreshes process identity inside runManaged instead of across its full lifetime",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-managed-pass-scope-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			const runtime = initRuntime({});
			await runManaged(
				{
					runtime,
					inventory: daemonInventory(dir, env),
					sessionName: "managed-pass-scope",
					ownerPid,
					sessionId: "root",
					isClose: false,
					root: "root",
					env,
				},
				async () => {
					writeFileSync(startFile, startTwo);
					assert.equal(readProcessCreationTimeSync(ownerPid, env, "darwin"), startTwo);
					return {
						proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
					};
				},
			);
		},
	);

	nodeIt(
		"filters legacy sharedClaims against ownerCreationTimes when merging and retaining claims",
		{ skip: process.platform !== "darwin" },
		(t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-claim-filter-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			writeFileSync(startFile, startTwo);
			const previousPath = process.env.PATH;
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			try {
				const record = {
					daemonOnly: true as const,
					owners: [pid],
					sharedOwners: [pid],
					ownerCreationTimes: { [String(pid)]: startOne },
					sharedClaims: [{ pid, sessionId: "root" }],
				};
				const claimed = claimSharedOwner(record, pid);
				assert.deepEqual(claimed.sharedClaims, []);

				const marker = join(dir, "release-marker.json");
				const liveRecord = {
					daemonOnly: true as const,
					owners: [pid],
					sharedOwners: [pid],
					ownerCreationTimes: { [String(pid)]: startTwo },
					sharedClaims: [{ pid, sessionId: "other-session" }],
				};
				assert.equal(releaseSharedOwner(marker, liveRecord, pid, "current-session"), false);
				assert.deepEqual(readSessionMarker(marker)?.sharedClaims, [
					{ pid, sessionId: "other-session" },
				]);
			} finally {
				if (previousPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = previousPath;
				}
			}
		},
	);

	nodeIt(
		"deletes stale ownerCreationTimes when identity reads return undefined during claim or lease writes",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-stale-owner-times-"));
			fixtures.tempDirs.push(dir);
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const previousPath = process.env.PATH;
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			try {
				const record = {
					daemonOnly: true as const,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
					sharedClaims: [{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" }],
				};
				const claimed = claimSharedOwner(record, ownerPid, "root");
				assert.equal(claimed.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.deepEqual(claimed.sharedClaims, [{ pid: ownerPid, sessionId: "root" }]);
				const { ownerCreationTimes: _staleTimes, ...recordBase } = record;
				writeFileSync(startFile, "recovered-start-time");
				assert.deepEqual(liveSharedOwners({ ...recordBase, ...claimed }), [ownerPid]);
			} finally {
				if (previousPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = previousPath;
				}
			}

			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
			});
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const root = "root";
			const sessionName = "managed-stale-owner-times";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				managedRoot: buildRootSessionName(root),
				ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
				sharedClaims: [{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" }],
			});
			const runtime = initRuntime({});
			await runManaged(
				{
					runtime,
					inventory: daemonInventory(dir, env),
					sessionName,
					ownerPid,
					sessionId: "root",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
				}),
			);
			assert.equal(readSessionMarker(path)?.ownerCreationTimes?.[String(ownerPid)], undefined);

			const reloadRoot = "reload-root";
			const rootSessionName = buildRootSessionName(reloadRoot);
			const reloadPath = sessionPath(rootSessionName, dir, env);
			writeSessionMarker(reloadPath, {
				daemonOnly: true,
				sessionName: rootSessionName,
				managedRoot: rootSessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				leases: [{ id: "handoff-lease", pid: ownerPid, sessionId: reloadRoot, handoff: true }],
				ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
				sharedClaims: [{ pid: ownerPid, sessionId: reloadRoot, creationTime: "stale-start-time" }],
			});
			assert.deepEqual(
				await shutdownManaged({
					sessionId: reloadRoot,
					root: reloadRoot,
					env,
					cwd: dir,
					runtime: initRuntime({}),
					ownerPid,
					event: { type: "session_shutdown", reason: "reload" },
				}),
				[],
			);
			assert.equal(
				readSessionMarker(reloadPath)?.ownerCreationTimes?.[String(ownerPid)],
				undefined,
			);
		},
	);

	nodeIt(
		"preserves live legacy sibling claims when learning or matching ownerCreationTimes",
		{ skip: process.platform !== "darwin" },
		(t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-live-legacy-claim-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			const base = {
				daemonOnly: true as const,
				owners: [pid],
				sharedOwners: [pid],
				sharedClaims: [{ pid, sessionId: "sibling" }],
			};
			const previousPath = process.env.PATH;
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			try {
				const learned = claimSharedOwner(base, pid, "root");
				assert.equal(learned.ownerCreationTimes?.[String(pid)], startOne);
				const learnedClaims = learned.sharedClaims;
				assert.ok(learnedClaims !== undefined);
				assert.deepEqual(learnedClaims.map((entry) => entry.sessionId).sort(), ["root", "sibling"]);
				const learnedSibling = learnedClaims.find((entry) => entry.sessionId === "sibling");
				assert.ok(learnedSibling !== undefined);
				assert.ok(
					learnedSibling.creationTime === undefined || learnedSibling.creationTime === startOne,
				);
				assert.equal(
					learnedClaims.find((entry) => entry.sessionId === "root")?.creationTime,
					startOne,
				);

				const matched = claimSharedOwner(
					{ ...base, ownerCreationTimes: { [String(pid)]: startOne } },
					pid,
					"root",
				);
				const matchedClaims = matched.sharedClaims;
				assert.ok(matchedClaims !== undefined);
				assert.deepEqual(matchedClaims.map((entry) => entry.sessionId).sort(), ["root", "sibling"]);
				assert.equal(matched.ownerCreationTimes?.[String(pid)], startOne);

				writeFileSync(startFile, startTwo);
				const reused = claimSharedOwner(
					{ ...base, ownerCreationTimes: { [String(pid)]: startOne } },
					pid,
					"root",
				);
				const reusedClaims = reused.sharedClaims;
				assert.ok(reusedClaims !== undefined);
				assert.deepEqual(
					reusedClaims.map((entry) => entry.sessionId),
					["root"],
				);
				assert.equal(reusedClaims[0]?.creationTime, startTwo);
				assert.equal(reused.ownerCreationTimes?.[String(pid)], startTwo);
			} finally {
				if (previousPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = previousPath;
				}
			}
		},
	);

	nodeIt(
		"clears stale owner state in shared-session markers when the own PID lookup is unreadable",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-stale-owner-times-"));
			fixtures.tempDirs.push(dir);
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const sessionName = "shared-stale-owner-times";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
				sharedClaims: [{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" }],
			});
			const record = await withSharedSessionOwner(
				{
					sessionName,
					ownerPid,
					sessionId: "root",
					config: { mode: "shared", idleTimeoutMs: 0 },
					cwd: dir,
					env,
				},
				async (state) => state.record,
			);
			assert.equal(record.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.deepEqual(record.sharedClaims, [{ pid: ownerPid, sessionId: "root" }]);
			const persisted = readSessionMarker(path);
			assert.equal(persisted?.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.deepEqual(persisted?.sharedClaims, [{ pid: ownerPid, sessionId: "root" }]);
			assert.ok(!JSON.stringify(persisted).includes("stale-start-time"));
			writeFileSync(startFile, "recovered-start-time");
			assert.deepEqual(liveSharedOwners(persisted), [ownerPid]);
		},
	);

	nodeIt(
		"preserves ownerCreationTimes for unrelated PIDs during lease and handoff writes",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-preserve-third-party-times-"));
			fixtures.tempDirs.push(dir);
			const thirdStart = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const children = [0, 1].map(() =>
				spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
			);
			t.after(() => {
				for (const child of children) {
					if (child.exitCode === null) {
						child.kill("SIGTERM");
					}
				}
			});
			const ownerPid = children[0]?.pid;
			const thirdPid = children[1]?.pid;
			assert.ok(ownerPid !== undefined && thirdPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const root = "root";
			const sessionName = "managed-preserve-third-party-times";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid, thirdPid],
				sharedOwners: [ownerPid, thirdPid],
				managedRoot: buildRootSessionName(root),
				ownerCreationTimes: {
					[String(ownerPid)]: "stale-start-time",
					[String(thirdPid)]: thirdStart,
				},
				sharedClaims: [
					{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" },
					{ pid: thirdPid, sessionId: "root", creationTime: thirdStart },
				],
			});
			const runtime = initRuntime({});
			await runManaged(
				{
					runtime,
					inventory: daemonInventory(dir, env),
					sessionName,
					ownerPid,
					sessionId: "root",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
				}),
			);
			const afterLease = readSessionMarker(path);
			assert.ok(afterLease !== undefined);
			assert.equal(afterLease.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.equal(afterLease.ownerCreationTimes?.[String(thirdPid)], thirdStart);
			assert.ok(afterLease.sharedOwners?.includes(thirdPid) === true);

			const reloadRoot = "reload-preserve-third-party-times";
			const rootSessionName = buildRootSessionName(reloadRoot);
			const reloadPath = sessionPath(rootSessionName, dir, env);
			writeSessionMarker(reloadPath, {
				daemonOnly: true,
				sessionName: rootSessionName,
				managedRoot: rootSessionName,
				owners: [ownerPid, thirdPid],
				sharedOwners: [ownerPid, thirdPid],
				leases: [
					{ id: "handoff-lease", pid: ownerPid, sessionId: reloadRoot, handoff: true },
					{ id: "third-lease", pid: thirdPid, sessionId: reloadRoot, creationTime: thirdStart },
				],
				ownerCreationTimes: {
					[String(ownerPid)]: "stale-start-time",
					[String(thirdPid)]: thirdStart,
				},
				sharedClaims: [
					{ pid: ownerPid, sessionId: reloadRoot, creationTime: "stale-start-time" },
					{ pid: thirdPid, sessionId: reloadRoot, creationTime: thirdStart },
				],
			});
			assert.deepEqual(
				await shutdownManaged({
					sessionId: reloadRoot,
					root: reloadRoot,
					env,
					cwd: dir,
					runtime: initRuntime({}),
					ownerPid,
					event: { type: "session_shutdown", reason: "reload" },
				}),
				[],
			);
			const afterHandoff = readSessionMarker(reloadPath);
			assert.equal(afterHandoff?.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.equal(afterHandoff?.ownerCreationTimes?.[String(thirdPid)], thirdStart);
		},
	);

	nodeIt(
		"strips stale owner stamps across all structures and recognizes recovered live owners",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recovered-owner-stamps-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const previousPath = process.env.PATH;
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${previousPath ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const root = "root";
			const managedRoot = buildRootSessionName(root);
			const assertRecovered = (persisted: SharedSessionRecord | undefined): void => {
				assert.ok(persisted !== undefined);
				assert.deepEqual(liveSharedOwners(persisted), [ownerPid]);
				assert.equal(hasLiveSessionOwner(persisted), true);
			};
			try {
				const sessionA = "combo-managed-managed";
				const pathA = sessionPath(sessionA, dir, env);
				writeSessionMarker(pathA, {
					daemonOnly: true,
					sessionName: sessionA,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					leases: [
						{
							id: "old-managed-lease",
							pid: ownerPid,
							sessionId: "old-root",
							creationTime: startOne,
						},
					],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				await runManaged(
					{
						runtime: initRuntime({}),
						inventory: daemonInventory(dir, env),
						sessionName: sessionA,
						ownerPid,
						sessionId: "new-root",
						isClose: false,
						root,
						env,
					},
					async () => ({
						proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
					}),
				);
				const persistedA = readSessionMarker(pathA);
				assert.ok(persistedA !== undefined);
				assert.equal(persistedA.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedA.leases !== undefined);
				assert.ok(persistedA.leases.some((lease) => lease.id === "old-managed-lease"));
				assert.ok(persistedA.leases.every((lease) => lease.creationTime === undefined));
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedA);

				writeFileSync(startFile, "");
				const sessionB = "combo-shared-claim-managed-lease";
				const pathB = sessionPath(sessionB, dir, env);
				writeSessionMarker(pathB, {
					daemonOnly: true,
					sessionName: sessionB,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					sharedClaims: [{ pid: ownerPid, sessionId: "old-root", creationTime: startOne }],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				await runManaged(
					{
						runtime: initRuntime({}),
						inventory: daemonInventory(dir, env),
						sessionName: sessionB,
						ownerPid,
						sessionId: "new-root",
						isClose: false,
						root,
						env,
					},
					async () => ({
						proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
					}),
				);
				const persistedB = readSessionMarker(pathB);
				assert.ok(persistedB !== undefined);
				assert.equal(persistedB.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedB.sharedClaims !== undefined);
				assert.ok(persistedB.sharedClaims.some((claim) => claim.sessionId === "old-root"));
				assert.ok(persistedB.sharedClaims.every((claim) => claim.creationTime === undefined));
				assert.ok((persistedB.leases ?? []).every((lease) => lease.creationTime === undefined));
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedB);

				writeFileSync(startFile, "");
				const sessionC = "combo-managed-lease-shared-claim";
				const pathC = sessionPath(sessionC, dir, env);
				writeSessionMarker(pathC, {
					daemonOnly: true,
					sessionName: sessionC,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					leases: [
						{
							id: "old-managed-lease",
							pid: ownerPid,
							sessionId: "old-root",
							creationTime: startOne,
						},
					],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				await withSharedSessionOwner(
					{
						sessionName: sessionC,
						ownerPid,
						sessionId: "root",
						config: { mode: "shared", idleTimeoutMs: 0 },
						cwd: dir,
						env,
					},
					async (state) => state.record,
				);
				const persistedC = readSessionMarker(pathC);
				assert.ok(persistedC !== undefined);
				assert.equal(persistedC.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedC.leases !== undefined);
				assert.ok(persistedC.leases.some((lease) => lease.id === "old-managed-lease"));
				assert.ok(persistedC.leases.every((lease) => lease.creationTime === undefined));
				assert.ok(
					(persistedC.sharedClaims ?? []).every((claim) => claim.creationTime === undefined),
				);
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedC);

				writeFileSync(startFile, "");
				const pathD = join(dir, "release-stale-stamps.json");
				writeSessionMarker(pathD, {
					daemonOnly: true,
					sessionName: "release-stale-stamps",
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					leases: [
						{
							id: "sibling-lease",
							pid: ownerPid,
							sessionId: "sibling",
							creationTime: startOne,
						},
					],
					sharedClaims: [{ pid: ownerPid, sessionId: "sibling", creationTime: startOne }],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				const recordD = readSessionMarker(pathD);
				assert.ok(recordD !== undefined);
				assert.equal(releaseSharedOwner(pathD, recordD, ownerPid, "current-session"), false);
				const persistedD = readSessionMarker(pathD);
				assert.ok(persistedD !== undefined);
				assert.equal(persistedD.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedD.leases?.every((lease) => lease.creationTime === undefined) === true);
				assert.ok(
					persistedD.sharedClaims?.every((claim) => claim.creationTime === undefined) === true,
				);
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedD);

				const mixed: SharedSessionRecord = {
					daemonOnly: true,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					sharedClaims: [{ pid: ownerPid, sessionId: "old", creationTime: startOne }],
					leases: [{ id: "new", pid: ownerPid, sessionId: "new" }],
				};
				assert.deepEqual(liveSharedOwners(mixed), [ownerPid]);
				assert.equal(hasLiveSessionOwner(mixed), true);
			} finally {
				if (previousPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = previousPath;
				}
			}
		},
	);

	nodeIt(
		"rejects legacy unstamped claims when ownerCreationTimes detects PID reuse",
		{ skip: process.platform === "win32" },
		(t) => {
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const record: SharedSessionRecord = {
				daemonOnly: true,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				sharedClaims: [{ pid: ownerPid, sessionId: "dead-legacy" }],
				ownerCreationTimes: { [String(ownerPid)]: "Mon Jan  1 00:00:00 2020" },
			};
			assert.equal(isLiveOwnerPid(record, ownerPid), false);
			assert.deepEqual(liveSharedOwners(record), []);
			assert.equal(hasLiveSessionOwner(record), false);
		},
	);

	nodeIt(
		"does not rebuild stale ownerCreationTimes from claims when an unstamped lease exists",
		{ skip: process.platform === "win32" },
		(t) => {
			const children = [0, 1].map(() =>
				spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
			);
			t.after(() => {
				for (const child of children) {
					if (child.exitCode === null) {
						child.kill("SIGTERM");
					}
				}
			});
			const ownerPid = children[0]?.pid;
			const otherPid = children[1]?.pid;
			assert.ok(ownerPid !== undefined && otherPid !== undefined);
			const record: SharedSessionRecord = {
				daemonOnly: true,
				owners: [ownerPid, otherPid],
				sharedOwners: [ownerPid, otherPid],
				sharedClaims: [
					{
						pid: ownerPid,
						sessionId: "old-session",
						creationTime: "Mon Jan  1 00:00:00 2020",
					},
				],
				leases: [{ id: "new-lease", pid: ownerPid, sessionId: "new-session" }],
			};
			const claimed = claimSharedOwner(record, otherPid, "other-session");
			assert.equal(claimed.ownerCreationTimes?.[String(ownerPid)], undefined);
			const persisted: SharedSessionRecord = { ...record, ...claimed };
			assert.deepEqual(
				liveSharedOwners(persisted).sort((a, b) => a - b),
				[ownerPid, otherPid].sort((a, b) => a - b),
			);
		},
	);

	nodeIt("pending approval attachment writes omit stale ownerCreationTimes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-approval-owner-times-"));
		fixtures.tempDirs.push(dir);
		const env = createIsolatedTestEnv({
			HOME: dir,
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
			AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
		});
		const path = join(dir, "approval-marker.json");
		const stale = "Mon Jan  1 00:00:00 2020";
		const result = await recordAttachmentAttempt({
			path,
			prev: {
				sessionName: "approval-session",
				owners: [process.pid],
				sharedOwners: [process.pid],
				ownerCreationTimes: { [String(process.pid)]: stale },
				port: 9222,
				browserId: "/devtools/browser/test",
			},
			host: { port: 9222, browserId: "/devtools/browser/test" },
			ownership: { owners: [process.pid], sharedOwners: [process.pid] },
			sessionName: "approval-session",
			cwd: dir,
			env,
			existingTarget: undefined,
			attempt: {
				approval: { id: "approval-1", action: "click" },
				proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
			},
		});
		assert.ok(result !== undefined);
		const saved = readSessionMarker(path);
		assert.ok(saved !== undefined);
		assert.equal(saved.ownerCreationTimes?.[String(process.pid)], undefined);
		assert.equal(saved.pendingApproval?.id, "approval-1");
	});

	nodeIt(
		"releaseSharedOwner omits stale ownerCreationTimes when releasing the last stamped owner",
		{ skip: process.platform === "win32" },
		() => {
			const dir = mkdtempSync(join(tmpdir(), "piab-release-owner-times-"));
			fixtures.tempDirs.push(dir);
			const path = join(dir, "release-marker.json");
			const stale = "Mon Jan  1 00:00:00 2020";
			const record: SharedSessionRecord = {
				daemonOnly: true,
				owners: [process.pid],
				sharedOwners: [process.pid],
				ownerCreationTimes: { [String(process.pid)]: stale },
				sharedClaims: [{ pid: process.pid, sessionId: "current-session", creationTime: stale }],
			};
			assert.equal(releaseSharedOwner(path, record, process.pid, "current-session"), true);
			const saved = readSessionMarker(path);
			assert.ok(saved !== undefined);
			assert.equal(saved.ownerCreationTimes?.[String(process.pid)], undefined);
		},
	);

	nodeIt(
		"backfills unstamped siblings with freshly verified owner identity",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-verified-owner-backfill-"));
			fixtures.tempDirs.push(dir);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: process.env.PATH ?? "",
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const root = "root";
			const managedRoot = buildRootSessionName(root);
			const sessionName = "verified-owner-managed";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				managedRoot,
				sharedClaims: [{ pid: ownerPid, sessionId: "legacy" }],
				leases: [{ id: "legacy-lease", pid: ownerPid, sessionId: "legacy" }],
			});
			const fresh = readProcessCreationTimeSync(ownerPid, env);
			assert.ok(fresh !== undefined);
			await runManaged(
				{
					runtime: initRuntime({}),
					inventory: daemonInventory(dir, env),
					sessionName,
					ownerPid,
					sessionId: "root",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
				}),
			);
			const persisted = readSessionMarker(path);
			assert.ok(persisted !== undefined);
			assert.equal(persisted.ownerCreationTimes?.[String(ownerPid)], fresh);
			assert.ok(persisted.sharedClaims?.every((claim) => claim.creationTime === fresh) === true);
			assert.ok(persisted.leases?.every((lease) => lease.creationTime === fresh) === true);

			const claimed = claimSharedOwner(
				{
					daemonOnly: true,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					sharedClaims: [{ pid: ownerPid, sessionId: "legacy" }],
					leases: [{ id: "legacy-lease", pid: ownerPid, sessionId: "legacy" }],
				},
				ownerPid,
				"root",
			);
			assert.equal(claimed.ownerCreationTimes?.[String(ownerPid)], fresh);
			assert.ok(claimed.sharedClaims?.every((claim) => claim.creationTime === fresh) === true);
			assert.ok(claimed.leases?.every((lease) => lease.creationTime === fresh) === true);
		},
	);

	nodeIt("backfills only unstamped claims and leases without overwriting explicit stamps", () => {
		const claims = [
			{ pid: 42, sessionId: "legacy" },
			{ pid: 42, sessionId: "stamped", creationTime: "explicit" },
		];
		assert.deepEqual(backfillClaimCreationTimeForPid(claims, 42, "fresh"), [
			{ pid: 42, sessionId: "legacy", creationTime: "fresh" },
			{ pid: 42, sessionId: "stamped", creationTime: "explicit" },
		]);
		const leases = [
			{ id: "legacy", pid: 42, sessionId: "legacy" },
			{
				id: "stamped",
				pid: 42,
				sessionId: "stamped",
				handoff: true,
				creationTime: "explicit",
			},
		];
		assert.deepEqual(backfillLeaseCreationTimeForPid(leases, 42, "fresh"), [
			{ id: "legacy", pid: 42, sessionId: "legacy", creationTime: "fresh" },
			{
				id: "stamped",
				pid: 42,
				sessionId: "stamped",
				handoff: true,
				creationTime: "explicit",
			},
		]);
	});
});
