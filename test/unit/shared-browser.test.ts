import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSharedHost,
	openSharedAuthWindow,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestExtensionContext,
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

nodeDescribe("shared persistent browser lifecycle", () => {
	nodeIt("retains shared tab ownership until endpoint cleanup can be verified", async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-cleanup-"));
		fixtures.tempDirs.push(cwd);
		const cdp = await fixtures.startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const sessionName = "retry-cleanup";
		const rootEnv = fixtures.fakeRootEnv(cwd, log, cdp.port);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			...rootEnv,
		});
		writeFileSync(join(cwd, `${sessionName}.pid`), rootEnv.FAKE_DAEMON_PID);
		const options = { sessionName, cwd, env };
		const marker = join(cwd, ".pi-tabs", `${sessionName}.json`);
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
		const releasedRecord = { ...record, owners: [] };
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
			const fakeDaemonPid = fixtures.spawnFakeDaemonProcess(fakeBin);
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
			const marker = join(cwd, ".pi-tabs", sessionName + ".json");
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
			const fakeDaemonPid = fixtures.spawnFakeDaemonProcess(fakeBin);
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
				join(profileRoot, ".pi-tabs", "pi-root-dead.json"),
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
			const failMarkerPath = join(profileRoot, ".pi-tabs", "pi-root-fail.json");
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
			const downMarkerPath = join(profileRoot, ".pi-tabs", "pi-root-down.json");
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
});
