import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import {
	initRuntime,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { readProcessCreationTimeSync } from "../../extensions/agent-browser/lib/process-observation.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	ensureSharedHost,
	openSharedAuthWindow,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import {
	readActiveDaemonPid,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { resolveUpstreamNamespace } from "../../extensions/agent-browser/lib/upstream-launch-flags.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestExtensionContext,
	createTestExtensionHarness,
	createTestToolContext,
	listenOnLoopback,
	parseJsonRecord,
	type ShutdownTestHandler,
} from "../helpers.js";
import {
	createSharedFixtureTracker,
	fixtureBrowserId,
	newSharedProfile,
	ensureSessionAttachedToSharedHost,
	makeFakeAgentBrowser,
} from "../shared-fixtures.js";

function useFixtures(t: TestContext) {
	const fixtures = createSharedFixtureTracker();
	t.after(() => fixtures.cleanup());
	return fixtures;
}

const sharedConfig = { mode: "shared", idleTimeoutMs: 60_000 } as const;

async function createSharedHostFixture(
	t: TestContext,
	prefix: string,
	extraEnv: NodeJS.ProcessEnv = {},
) {
	const fixtures = useFixtures(t);
	const dir = mkdtempSync(join(tmpdir(), prefix));
	fixtures.tempDirs.push(dir);
	const logPath = join(dir, "calls.jsonl");
	const cdp = await fixtures.startMockCdpServer();
	const fakeBin = makeFakeAgentBrowser(dir, logPath, cdp.port);
	const fakeDaemonPid = await fixtures.spawnFakeDaemonProcess(fakeBin);
	const profileRoot = join(dir, "profiles-root");
	const env = createIsolatedTestEnv({
		AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
		PI_AGENT_BROWSER_BIN: fakeBin,
		AGENT_BROWSER_SOCKET_DIR: dir,
		FAKE_DAEMON_PID: String(fakeDaemonPid),
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config"),
		PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
		...extraEnv,
	});
	const readCalls = (): string[] =>
		existsSync(logPath)
			? readFileSync(logPath, "utf8")
					.trim()
					.split("\n")
					.filter((line) => line.length > 0)
			: [];
	return { dir, logPath, cdp, fakeBin, fakeDaemonPid, profileRoot, env, readCalls };
}

await describe("shared persistent browser lifecycle", async () => {
	await it("launches host once, fast-paths subsequent calls, pins a private tab, and closes only the agent tab", async (t) => {
		const { dir, cdp, env, readCalls } = await createSharedHostFixture(t, "piab-shared-unit-", {
			AGENT_BROWSER_ARGS: "--disable-gpu",
		});

		const host1 = await ensureSharedHost({ config: sharedConfig, cwd: dir, env });
		assert.equal(host1.port, cdp.port);
		assert.equal(host1.hostSession, "pi-shared-browser");
		const launchCalls = readCalls();
		assert.ok(launchCalls.some((line) => line.includes('"--idle-timeout","60000"')));
		assert.ok(!launchCalls.some((line) => line.includes('"--args"')));

		// Second call hits fast path (DevToolsActivePort + /json/version) with zero subprocesses.
		const host2 = await ensureSharedHost({ config: sharedConfig, cwd: dir, env });
		assert.equal(host2.port, cdp.port);
		assert.equal(readCalls().length, launchCalls.length);

		// First attach opens a pinned tab on the shared CDP port with an explicit positive idle timeout.
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env,
		});
		const callsAfterAttach = readCalls();
		assert.ok(
			callsAfterAttach.some(
				(line) =>
					line.includes(`"--cdp","ws://127.0.0.1:${cdp.port}${fixtureBrowserId}"`) &&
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
		assert.equal(readCalls().length, callsAfterAttach.length);

		// Closing an agent session closes only its tab and daemon, never pi-shared-browser.
		const closeRes = await closeSharedAttachedSession({
			sessionName: "pi-root-aaa",
			cwd: dir,
			env,
		});
		assert.equal(closeRes.closed, true);
		const closeCalls = readCalls().slice(callsAfterAttach.length);
		assert.ok(!closeCalls.some((line) => line.includes('"tab","close"')));
		assert.ok(cdp.closedTargets.includes("T2"));
		assert.ok(
			closeCalls.some((line) => line.includes('"pi-root-aaa"') && line.includes('"close"')),
		);
		assert.ok(!closeCalls.some((line) => line.includes('"pi-shared-browser"')));
	});

	await it("reattaches a dead root daemon to its recorded tab and handles failed or down-host closes", async (t) => {
		const { dir, cdp, profileRoot, env, readCalls } = await createSharedHostFixture(
			t,
			"piab-shared-reattach-",
		);
		const host = await ensureSharedHost({ config: sharedConfig, cwd: dir, env });
		mkdirSync(join(profileRoot, ".pi-tabs"), { recursive: true });
		const deadBase = {
			port: cdp.port,
			browserId: host.browserId,
			profileDir: host.profileDir,
			hostSession: host.hostSession,
			pid: 99_999_999,
			owners: [process.pid],
		};

		writeFileSync(
			sessionPath("pi-root-dead", dir, env),
			JSON.stringify({ ...deadBase, targetId: "T_ORPHAN", ownedTargetIds: ["T_ORPHAN"] }),
		);
		const beforeReattach = readCalls().length;
		await ensureSessionAttachedToSharedHost({ sessionName: "pi-root-dead", host, cwd: dir, env });
		const reattachCalls = readCalls().slice(beforeReattach);
		assert.ok(!cdp.closedTargets.includes("T_ORPHAN"));
		assert.ok(!reattachCalls.some((line) => line.includes('"tab","close"')));
		assert.ok(
			reattachCalls.some(
				(line) =>
					line.includes('"pi-root-dead"') &&
					line.includes('"--pin-tab"') &&
					line.includes('"tab","T_ORPHAN"'),
			),
		);

		cdp.failTarget = "T_FAIL";
		const failMarkerPath = sessionPath("pi-root-fail", dir, env);
		writeFileSync(
			failMarkerPath,
			JSON.stringify({ ...deadBase, targetId: "T_FAIL", ownedTargetIds: ["T_FAIL"] }),
		);
		assert.equal(
			(await closeSharedAttachedSession({ sessionName: "pi-root-fail", cwd: dir, env })).closed,
			false,
		);
		assert.equal(existsSync(failMarkerPath), true);
		cdp.failTarget = undefined;

		const unusedPortServer = createServer();
		const deadPort = await listenOnLoopback(unusedPortServer);
		await closeServer(unusedPortServer);
		const downMarkerPath = sessionPath("pi-root-down", dir, env);
		writeFileSync(
			downMarkerPath,
			JSON.stringify({
				...deadBase,
				port: deadPort,
				targetId: "T_GONE",
				ownedTargetIds: ["T_GONE"],
			}),
		);
		const beforeDownClose = readCalls().length;
		assert.equal(
			(await closeSharedAttachedSession({ sessionName: "pi-root-down", cwd: dir, env })).closed,
			true,
		);
		assert.equal(existsSync(downMarkerPath), false);
		assert.equal(readCalls().length, beforeDownClose);
	});

	await it("clears background mode for headed auth and honors background opt-outs on attach", async (t) => {
		const { dir, env, readCalls } = await createSharedHostFixture(t, "piab-shared-bg-");
		const host = await ensureSharedHost({ config: sharedConfig, cwd: dir, env });

		const beforeAuth = readCalls().length;
		await openSharedAuthWindow({
			config: sharedConfig,
			cwd: dir,
			env: { ...env, AGENT_BROWSER_BACKGROUND: "1" },
			url: "https://example.com/login",
		});
		assert.ok(
			readCalls()
				.slice(beforeAuth)
				.some((line) => line.includes('"--headed"') && line.includes('"backgroundEnv":"0"')),
		);

		const beforeOptOut = readCalls().length;
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-optout",
			host,
			cwd: dir,
			env,
			background: false,
		});
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-envzero",
			host,
			cwd: dir,
			env: { ...env, AGENT_BROWSER_BACKGROUND: "0" },
		});
		const optOutCalls = readCalls()
			.slice(beforeOptOut)
			.map((line) => parseJsonRecord(line));
		const findAttach = (name: string) =>
			optOutCalls.find(
				(call) =>
					Array.isArray(call["args"]) &&
					call["args"].includes(name) &&
					call["args"].includes("new"),
			);
		assert.equal(findAttach("pi-root-optout")?.["backgroundEnv"], undefined);
		assert.equal(findAttach("pi-root-envzero")?.["backgroundEnv"], "0");
	});

	await it("replaces stale CDP metadata and passes the verified browser ID when attaching", async (t) => {
		const { fixtures, cwd: dir, profileDir } = newSharedProfile(t, "piab-cdp-identity-");
		const cdp = await fixtures.startMockCdpServer();
		const portFile = join(profileDir, "DevToolsActivePort");
		writeFileSync(portFile, `${cdp.port}\n/devtools/browser/old-owner\n`);
		const log = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			PI_AGENT_BROWSER_BIN: makeFakeAgentBrowser(dir, log, cdp.port),
		});
		const host = await ensureSharedHost({
			config: { mode: "shared", idleTimeoutMs: 10_000 },
			cwd: dir,
			env,
		});
		assert.equal(host.browserId, fixtureBrowserId);
		assert.match(readFileSync(log, "utf8"), /"open","about:blank"/u);
		assert.match(readFileSync(portFile, "utf8"), /\/devtools\/browser\/fixture/u);
		await assert.rejects(
			ensureSessionAttachedToSharedHost({
				host: { ...host, browserId: "/devtools/browser/old-owner" },
				sessionName: "old",
				cwd: dir,
				env,
			}),
			/Shared browser endpoint changed/u,
		);
		cdp.versionOverride = { Browser: "Similar server, but no browser WebSocket" };
		await assert.rejects(
			ensureSessionAttachedToSharedHost({ host, sessionName: "http-only", cwd: dir, env }),
			/Shared browser endpoint changed/u,
		);
		assert.doesNotMatch(readFileSync(log, "utf8"), /"--cdp"/u);
		cdp.versionOverride = undefined;
		await ensureSessionAttachedToSharedHost({ host, sessionName: "verified", cwd: dir, env });
		assert.ok(
			readFileSync(log, "utf8").includes(`"--cdp","ws://127.0.0.1:${cdp.port}${host.browserId}"`),
		);
	});

	await it("preserves profile provenance when replacement attachment fails", async (t) => {
		const { fixtures, cwd, profileDir, env } = newSharedProfile(t, "piab-provenance-");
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

	await it(
		"persists recovered target IDs using one CDP page snapshot per attachment path",
		{ skip: process.platform === "win32" },
		async (t) => {
			const {
				fixtures,
				cwd,
				profileDir,
				env: baseEnv,
			} = newSharedProfile(t, "piab-target-snapshot-");
			const cdp = await fixtures.startMockCdpServer();
			let lists = 0;
			cdp.server.on("request", (req) => {
				if (req.url === "/json/list") {
					lists += 1;
				}
			});
			const sessionName = "recover";
			const env = {
				...baseEnv,
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
			};
			const pid = Number(env["FAKE_DAEMON_PID"]);
			const path = sessionPath(sessionName, cwd, env);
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
			const options = { cwd, env, sessionName, host, precheckedDaemonPid: pid };
			await ensureSessionAttachedToSharedHost(options);
			assert.equal(parseJsonRecord(readFileSync(path, "utf8"))["targetId"], "T3");
			assert.equal(lists, 1);
			writeSessionMarker(path, legacy);
			await ensureSessionAttachedToSharedHost({ ...options, forceReattach: true });
			assert.equal(parseJsonRecord(readFileSync(path, "utf8"))["targetId"], "T3");
			assert.equal(lists, 2);
		},
	);

	await it(
		"keeps the direct lease through a later shared attachment and closes the tab only on final release",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { fixtures, cwd, env: baseEnv } = newSharedProfile(t, "piab-direct-first-");
			const cdp = await fixtures.startMockCdpServer();
			const env = {
				...baseEnv,
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
				PI_AGENT_BROWSER_MODE: "ephemeral",
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-browser"),
			};
			const root = "direct-first";
			const sessionName = buildRootSessionName(root);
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
			assert.equal(existsSync(join(cwd, `${sessionName}.pid`)), false);
		},
	);

	await it("retains shared tab ownership until endpoint cleanup can be verified", async (t) => {
		const { fixtures, cwd, env: baseEnv } = newSharedProfile(t, "piab-cleanup-");
		const cdp = await fixtures.startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const sessionName = "retry-cleanup";
		const rootEnv = await fixtures.fakeRootEnv(cwd, log, cdp.port);
		const env = { ...baseEnv, ...rootEnv };
		writeFileSync(join(cwd, `${sessionName}.pid`), rootEnv.FAKE_DAEMON_PID);
		const options = { sessionName, cwd, env };
		const marker = sessionPath(sessionName, cwd, env);
		const record = {
			port: cdp.port,
			browserId: fixtureBrowserId,
			owners: [process.pid],
			targetId: "T_ORPHAN",
			ownedTargetIds: ["T_ORPHAN"],
		};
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
		writeFileSync(marker, JSON.stringify({ ...record, owners: [], ownedTargetIds: [] }));
		cdp.versionStatus = "timeout";
		assert.equal((await closeSharedAttachedSession(options)).closed, true);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(cdp.closedTargets, []);
	});

	await it("holds a root tab across worker replacement and until the last live consumer quits", async (t) => {
		const {
			dir: cwd,
			cdp,
			profileRoot,
			env,
			readCalls,
		} = await createSharedHostFixture(t, "piab-owner-", {
			PI_INTERCOM_ROOT_SESSION_ID: "",
			PI_INTERCOM_PARENT_SESSION_ID: "",
			PI_SUBAGENT_CHILD: "0",
		});
		const host = await ensureSharedHost({
			config: { mode: "shared", idleTimeoutMs: 0 },
			cwd,
			env,
		});
		const id = "working-session";
		const sessionName = buildRootSessionName(id);
		const marker = sessionPath(sessionName, cwd, env);
		const worker = (): ShutdownTestHandler => {
			const harness = createTestExtensionHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			return shutdown;
		};
		const root = await createTestExtensionContext(cwd, id, process.ppid);
		const child = await createTestExtensionContext(cwd, id);
		const attach = (pid: number) =>
			ensureSessionAttachedToSharedHost({ sessionName, host, cwd, env, ownerPid: pid });
		mkdirSync(join(profileRoot, ".pi-tabs"), { recursive: true });
		writeFileSync(marker, "{");
		mkdirSync(`${marker}.lock`, { recursive: true });
		writeFileSync(join(`${marker}.lock`, "owner-stale"), "99999999\n");
		await Promise.all([attach(process.pid), attach(process.ppid)]);
		assert.equal(readCalls().filter((line) => line.includes('"tab","new"')).length, 1);

		const readOwners = (): unknown[] => {
			const parsed = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.ok(Array.isArray(parsed["owners"]));
			return parsed["owners"];
		};
		for (const event of [
			{ type: "session_shutdown", reason: "reload" },
			{ type: "session_shutdown", reason: "quit", disposition: "handoff" },
			{ type: "session_shutdown", reason: "quit", disposition: "provisional" },
		] as const) {
			await worker()(event, root);
			assert.deepEqual(new Set(readOwners()), new Set([process.pid, process.ppid]));
		}
		await worker()({ type: "session_shutdown", reason: "quit", disposition: "release" }, root);
		assert.deepEqual(readOwners(), [process.pid]);
		assert.deepEqual(cdp.closedTargets, []);
		await worker()({ type: "session_shutdown", reason: "quit" }, child);
		assert.deepEqual(cdp.closedTargets, ["T2"]);
		assert.equal(existsSync(marker), false);
		const daemonCloses = readCalls().filter(
			(line) => line.includes(sessionName) && line.includes('"close"'),
		);
		assert.equal(daemonCloses.length, 1);
		assert.ok(daemonCloses[0] !== undefined && !daemonCloses[0].includes('"tab","close"'));
	});
});

await describe("native daemon inventory resolution", async () => {
	await it(
		"uses the Unix account home for native inventory when HOME is empty or unset",
		{ skip: process.platform === "win32" },
		async (t) => {
			const fixtures = useFixtures(t);
			const dir = mkdtempSync(join(tmpdir(), "piab-account-home-"));
			fixtures.tempDirs.push(dir);
			const { pid, execPath: bin } = process;
			const accountHome = join(dir, "account");
			const inventory = join(accountHome, ".agent-browser", "namespaces", "account", "run");
			mkdirSync(inventory, { recursive: true });
			writeFileSync(join(accountHome, ".agent-browser", "config.json"), '{"namespace":"account"}');
			writeFileSync(join(inventory, "fixture.pid"), String(pid));
			const userInfo = t.mock.method(os, "userInfo", () => ({
				username: "fixture",
				uid: 1000,
				gid: 1000,
				shell: "/bin/sh",
				homedir: accountHome,
			}));
			for (const HOME of ["", undefined]) {
				assert.equal(
					await readActiveDaemonPid("fixture", dir, { HOME, PI_AGENT_BROWSER_BIN: bin }),
					pid,
				);
			}
			userInfo.mock.mockImplementation(() => {
				throw new Error("No account data");
			});
			t.mock.method(os, "tmpdir", () => dir);
			mkdirSync(join(dir, "agent-browser"));
			writeFileSync(join(dir, "agent-browser", "fixture.pid"), String(pid));
			assert.equal(
				await readActiveDaemonPid("fixture", dir, { HOME: "", PI_AGENT_BROWSER_BIN: bin }),
				pid,
			);
		},
	);

	await it(
		"follows symlinks before resolving parent components in native socket and config paths",
		{ skip: process.platform === "win32" },
		async (t) => {
			const fixtures = useFixtures(t);
			const dir = mkdtempSync(join(tmpdir(), "piab-inventory-"));
			fixtures.tempDirs.push(dir);
			const cwd = join(dir, "cwd");
			const { pid, execPath: bin } = process;
			mkdirSync(join(cwd, "a"), { recursive: true });
			mkdirSync(join(cwd, "b", "nested"), { recursive: true });
			symlinkSync(join(cwd, "b", "nested"), join(cwd, "a", "link"), "dir");
			writeFileSync(join(cwd, "a", "config.json"), JSON.stringify({ namespace: "wrong" }));
			writeFileSync(join(cwd, "b", "config.json"), JSON.stringify({ namespace: "right" }));
			const inventory = join(cwd, "b", "run", "namespaces", "right", "run");
			mkdirSync(inventory, { recursive: true });
			writeFileSync(join(inventory, "fixture.pid"), String(pid));
			for (const prefix of ["", `${cwd}/`]) {
				const env = {
					PI_AGENT_BROWSER_BIN: bin,
					AGENT_BROWSER_CONFIG: `${prefix}a/link/../config.json`,
					AGENT_BROWSER_SOCKET_DIR: `${prefix}a/link/../run`,
				};
				assert.deepEqual(
					{
						namespace: resolveUpstreamNamespace(env, cwd, dir),
						pid: await readActiveDaemonPid("fixture", cwd, env),
					},
					{ namespace: "right", pid },
				);
			}
		},
	);
});
