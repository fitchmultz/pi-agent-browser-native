import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	initRuntime,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { readSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSharedHost,
	openSharedAuthWindow,
	stopSharedHost,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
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

nodeDescribe("shared persistent browser lifecycle", () => {
	nodeIt(
		"keeps the direct lease through a later shared attachment and closes the tab only on final release",
		{ skip: process.platform === "win32" },
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-direct-first-"));
			fixtures.tempDirs.push(cwd);
			const cdp = await fixtures.startMockCdpServer();
			const env = createIsolatedTestEnv({
				...fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port),
				HOME: cwd,
				PI_AGENT_BROWSER_MODE: "ephemeral",
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-browser"),
			});
			const root = "direct-first",
				sessionName = buildRootSessionName(root);
			const runtime = initRuntime({ freshSessions: new Set() });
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
			const host = await ensureSharedHost({
				config: { mode: "shared", idleTimeoutMs: 0 },
				cwd,
				env,
			});
			const parent = { sessionName, cwd, env, ownerPid: process.ppid };
			await ensureSessionAttachedToSharedHost({ ...parent, host });
			assert.deepEqual(readSessionMarker(path)?.leases, managed.leases);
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
if(process.argv.includes("--fake-daemon"))setInterval(()=>{},60000);
else {
 require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify({ns:process.env.AGENT_BROWSER_NAMESPACE,dir:process.env.AGENT_BROWSER_SOCKET_DIR})+"\\n");
 console.log(JSON.stringify({success:true,data:{closed:true}}));
}`,
				{ mode: 0o755 },
			);
			const pid = fixtures.spawnFakeDaemonProcess(bin);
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
if(process.argv.includes("--fake-daemon"))setInterval(()=>{},60000);
else {
 require("node:fs").appendFileSync(${JSON.stringify(log)},process.argv.join(" ")+"\\n");
 console.log(JSON.stringify({success:true,data:process.env.CONFIRM?{confirmation_required:true,confirmation_id:"id",action:"close"}:{closed:true}}));
}`,
				{ mode: 0o755 },
			);
			const pid = fixtures.spawnFakeDaemonProcess(bin);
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
		const rootEnv = fixtures.fakeRootEnv(cwd, log, cdp.port);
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
});
