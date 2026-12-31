import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import {
	browserTiming,
	DAEMON_CLOSE_TIMEOUT_MS,
} from "../../extensions/agent-browser/lib/browser-timing.js";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import {
	buildRootSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	scopedMarkerPath,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestExtensionContext,
	createTestExtensionHarness,
	listenOnLoopback,
	type ShutdownTestHandler,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const execFileAsync = promisify(execFile);

interface Notice {
	readonly message: string;
	readonly level: string | undefined;
}

function createShutdownFixture(
	t: TestContext,
	prefix: string,
	extraEnv?: NodeJS.ProcessEnv,
): { readonly dir: string; readonly tabsDir: string; readonly env: NodeJS.ProcessEnv } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	const tabsDir = join(dir, ".pi-tabs");
	mkdirSync(tabsDir, { recursive: true });
	const env = createIsolatedTestEnv({
		HOME: dir,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir,
		AGENT_BROWSER_SOCKET_DIR: dir,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
		...extraEnv,
	});
	return { dir, tabsDir, env };
}

function registerShutdown(env: NodeJS.ProcessEnv): ShutdownTestHandler {
	const harness = createTestExtensionHarness();
	agentBrowserExtension(harness.pi, { env });
	const shutdown = harness.shutdownHandlers[0];
	assert.ok(shutdown !== undefined);
	return shutdown;
}

function holdLock(markerPath: string): string {
	const lockDir = `${markerPath}.lock`;
	mkdirSync(lockDir, { recursive: true });
	writeFileSync(join(lockDir, "owner-held"), `${process.pid}\n`);
	return lockDir;
}

function createNotificationSpy(ctx: ExtensionContext): Notice[] {
	const notices: Notice[] = [];
	Object.defineProperty(ctx, "hasUI", { value: true, configurable: true });
	Object.defineProperty(ctx, "ui", {
		value: {
			...ctx.ui,
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
		},
		configurable: true,
	});
	return notices;
}

function assertTimeoutWarning(notices: readonly Notice[], context: string): void {
	assert.ok(
		notices.some(
			(notice) => notice.level === "warning" && /timed out.*shutdown/iu.test(notice.message),
		),
		`${context}: expected timeout warning notification, got ${JSON.stringify(notices)}`,
	);
}

async function runReplacementShutdown(
	dir: string,
	sessionId: string,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const replacementScript = `
import agentBrowserExtension from "./extensions/agent-browser/index.ts";
const shutdownHandlers = [];
const pi = {
	registerTool() {},
	registerCommand() {},
	events: { emit() {}, on() { return () => {}; } },
	on(event, handler) {
		if (event === "session_shutdown") shutdownHandlers.push(handler);
		return () => {};
	},
};
agentBrowserExtension(pi, { env: process.env });
await shutdownHandlers[0](
	{ type: "session_shutdown", reason: "quit", disposition: "release" },
	{
		cwd: ${JSON.stringify(dir)},
		hasUI: false,
		isProjectTrusted: () => false,
		ui: { notify() {} },
		sessionManager: {
			getSessionId: () => ${JSON.stringify(sessionId)},
			getBranch: () => [],
		},
		managedHost: {
			owner: { pid: ${process.pid} },
			ready: Promise.resolve(true),
		},
	},
);
`;
	await execFileAsync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", replacementScript],
		{ env, timeout: 45_000 },
	);
}

await describe("bounded shutdown lock and readiness waits", async () => {
	await it("aborts a contended shared session lock within the bounded shutdown timeout", async (t) => {
		t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
		const { dir, tabsDir, env } = createShutdownFixture(t, "piab-shutdown-lock-bound-");
		const sessionId = "contended-shared-lock";
		const rootName = buildRootSessionName(sessionId);
		const marker = sessionPath(rootName, dir, env);
		writeSessionMarker(marker, {
			daemonOnly: true,
			sessionName: rootName,
			owners: [process.pid],
		});
		holdLock(marker);

		const shutdown = registerShutdown(env);
		const ctx = await createTestExtensionContext(dir, sessionId);
		const notices = createNotificationSpy(ctx);

		const started = performance.now();
		await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
		const elapsedMs = performance.now() - started;

		assert.ok(elapsedMs < 5_000, `contended shutdown lock took ${elapsedMs}ms`);
		assertTimeoutWarning(notices, "contended shared lock");
		assert.equal(
			readdirSync(tabsDir).some((entry) => entry.includes(".pending-")),
			false,
			"aborted lock attempt must clean up staging directories",
		);
	});

	await it("completes healthy shared lease reload and release when managed shutdown times out on a contended lock", async (t) => {
		t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
		const { dir, tabsDir, env } = createShutdownFixture(t, "piab-managed-timeout-shared-healthy-");
		const sessionId = "mixed-managed-shared-session";
		const rootName = buildRootSessionName(sessionId);
		const inv = daemonInventory(dir, env);

		const freshName = "pi-fresh-11223344-55667788";
		const managedMarker = scopedMarkerPath(freshName, inv, env);
		writeSessionMarker(managedMarker, {
			daemonOnly: true,
			sessionName: freshName,
			managedRoot: rootName,
			fresh: "active",
			...inv,
			owners: [process.pid],
			leases: [{ id: "predecessor-managed", pid: process.pid, sessionId, handoff: true }],
		});
		holdLock(managedMarker);

		const sharedMarker = sessionPath(rootName, dir, env);
		writeSessionMarker(sharedMarker, {
			daemonOnly: true,
			sessionName: rootName,
			owners: [process.pid],
			sharedOwners: [process.pid],
		});

		const shutdown = registerShutdown(env);
		const ctx = await createTestExtensionContext(dir, sessionId);
		const notices = createNotificationSpy(ctx);

		await shutdown({ type: "session_shutdown", reason: "reload" }, ctx);
		assertTimeoutWarning(notices, "managed lock timeout on reload");
		assert.equal(existsSync(sharedMarker), true, "reload must preserve healthy shared marker");

		notices.length = 0;
		const started = performance.now();
		await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
		const elapsedMs = performance.now() - started;

		assert.ok(elapsedMs < 5_000, `mixed shutdown took ${elapsedMs}ms`);
		assertTimeoutWarning(notices, "managed lock timeout on release");
		assert.equal(
			existsSync(sharedMarker),
			false,
			"healthy shared marker must still be released even after managed phase timeout",
		);
		assert.equal(
			readdirSync(tabsDir).some((entry) => entry.includes(".pending-")),
			false,
			"aborted managed lock attempt must clean up staging directories",
		);
	});

	await it("bounds a stalled managedHost.ready promise during session_shutdown without removing the marker", async (t) => {
		t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
		const { dir, env } = createShutdownFixture(t, "piab-shutdown-ready-bound-");
		const sessionId = "stalled-ready-session";
		const rootName = buildRootSessionName(sessionId);
		const marker = sessionPath(rootName, dir, env);
		writeSessionMarker(marker, {
			daemonOnly: true,
			sessionName: rootName,
			owners: [process.pid],
		});

		const shutdown = registerShutdown(env);
		const ctx = await createTestExtensionContext(dir, sessionId);
		Object.defineProperty(ctx, "managedHost", {
			value: {
				owner: { pid: process.pid },
				ready: new Promise<boolean>(() => {}),
			},
			configurable: true,
		});

		const started = performance.now();
		await shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
		const elapsedMs = performance.now() - started;

		assert.ok(elapsedMs < 5_000, `stalled managedHost.ready took ${elapsedMs}ms`);
		assert.equal(existsSync(marker), true, "unready shutdown must preserve predecessor marker");
	});

	await it("aborts slow CDP target close within the shutdown deadline without dispatching subsequent targets", async (t) => {
		t.mock.property(browserTiming, "shutdownTimeoutMs", 250);
		const { dir, env } = createShutdownFixture(t, "piab-shutdown-cdp-bound-");
		const requestedCloses: string[] = [];
		const server = createServer((req, res) => {
			if (req.url === "/json/version") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						Browser: "Chrome/SlowFixture",
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/slow-cdp`,
					}),
				);
				return;
			}
			if (req.method === "PUT" && req.url?.startsWith("/json/close/") === true) {
				const target = decodeURIComponent(req.url.slice("/json/close/".length));
				requestedCloses.push(target);
				const delay = setTimeout(() => {
					if (!res.destroyed) {
						res.writeHead(200, { "content-type": "text/plain" });
						res.end("Target is closing");
					}
				}, 2_000);
				delay.unref();
				req.on("close", () => clearTimeout(delay));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		const port = await listenOnLoopback(server);
		t.after(() => closeServer(server));

		const sessionId = "slow-cdp-shutdown";
		const rootName = buildRootSessionName(sessionId);
		const profileDir = join(dir, "profile");
		mkdirSync(profileDir, { recursive: true });
		const marker = sessionPath(rootName, dir, env);
		writeSessionMarker(marker, {
			sessionName: rootName,
			port,
			browserId: "/devtools/browser/slow-cdp",
			profileDir,
			owners: [process.pid],
			sharedOwners: [process.pid],
			targetId: "T1",
			ownedTargetIds: ["T1", "T2"],
		});

		const shutdown = registerShutdown(env);
		const ctx = await createTestExtensionContext(dir, sessionId);
		const notices = createNotificationSpy(ctx);

		const started = performance.now();
		await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
		const elapsedMs = performance.now() - started;

		assert.ok(elapsedMs < 1_500, `slow CDP target close took ${elapsedMs}ms (expected ~250ms)`);
		assert.deepEqual(requestedCloses, ["T1"], "must not start /json/close/T2 after deadline");
		assert.equal(existsSync(`${profileDir}.lock`), false, "profile lock must be released");
		assertTimeoutWarning(notices, "slow CDP target close");
	});

	await it(
		"uses only the shutdown deadline for a slow delegated daemon close",
		{ skip: process.platform === "win32" },
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 120);
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			const observedTimeouts: number[] = [];
			t.mock.method(AbortSignal, "timeout", (ms: number) => {
				observedTimeouts.push(ms);
				return timeout(ms);
			});

			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const cdp = await tracker.startMockCdpServer();
			const { dir, env: baseEnv } = createShutdownFixture(t, "piab-shutdown-host-stop-bound-");
			const fakeBin = join(dir, "slow-agent-browser");
			writeFileSync(fakeBin, "#!/usr/bin/env node\nsetTimeout(() => process.exit(0), 10_000);\n");
			chmodSync(fakeBin, 0o755);
			const env = { ...baseEnv, PI_AGENT_BROWSER_BIN: fakeBin };

			const profileDir = join(dir, "profile");
			mkdirSync(profileDir, { recursive: true });
			writeFileSync(
				join(profileDir, "DevToolsActivePort"),
				`${cdp.port}\n/devtools/browser/fixture\n`,
			);
			const inv = daemonInventory(dir, env);
			writeFileSync(join(profileDir, ".pi-delegated.json"), JSON.stringify({ ...inv, profileDir }));
			const daemon = execFile(process.execPath, [fakeBin], { env });
			const daemonPid = daemon.pid;
			assert.ok(daemonPid !== undefined);
			t.after(() => {
				if (daemon.exitCode === null) {
					daemon.kill("SIGKILL");
				}
			});
			writeFileSync(join(dir, "pi-shared-browser.pid"), `${daemonPid}\n`);
			await sleep(20);

			const sessionId = "slow-host-stop";
			const rootName = buildRootSessionName(sessionId);
			const marker = sessionPath(rootName, dir, env);
			writeSessionMarker(marker, {
				sessionName: rootName,
				port: cdp.port,
				browserId: "/devtools/browser/fixture",
				profileDir,
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				sharedOwners: [process.pid],
				targetId: "T1",
				ownedTargetIds: ["T1"],
			});

			const shutdown = registerShutdown(env);
			const ctx = await createTestExtensionContext(dir, sessionId);

			const started = performance.now();
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
			const elapsedMs = performance.now() - started;

			assert.ok(
				elapsedMs < 5_000,
				`slow delegated host stop took ${elapsedMs}ms (expected ~120ms)`,
			);
			assert.ok(!observedTimeouts.includes(DAEMON_CLOSE_TIMEOUT_MS));
			assert.equal(existsSync(`${profileDir}.lock`), false, "profile lock must be released");
		},
	);

	await it("recovers timed-out managed reload and multi-target shared handoffs in a fresh replacement Node process", async (t) => {
		const { dir, env } = createShutdownFixture(t, "piab-cross-process-handoff-");
		const tracker = createSharedFixtureTracker();
		t.after(tracker.cleanup);
		const cdpDefault = await tracker.startMockCdpServer();
		const cdpWork = await tracker.startMockCdpServer();
		const sessionId = "cross-process-handoff-session";
		const defaultRoot = buildRootSessionName(sessionId);
		const workRoot = buildRootSessionName(sessionId, "work");
		const inv = daemonInventory(dir, env);
		const freshName = "pi-fresh-feedface-11223344";
		const managedMarker = scopedMarkerPath(freshName, inv, env);
		const defaultMarker = sessionPath(defaultRoot, dir, env);
		const workMarker = sessionPath(workRoot, dir, env);
		const retiredDir = join(dir, ".pi-retired-handoffs");

		const worker1 = initRuntime({});
		await runManaged(
			{
				runtime: worker1,
				ownerPid: process.pid,
				sessionId,
				inventory: inv,
				sessionName: freshName,
				freshKey: "fresh-cross-proc",
				isClose: false,
				root: sessionId,
				env,
			},
			async () => ({
				proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
			}),
		);
		for (const target of [
			{ markerPath: defaultMarker, sessionName: defaultRoot, port: cdpDefault.port },
			{ markerPath: workMarker, sessionName: workRoot, port: cdpWork.port },
		]) {
			writeSessionMarker(target.markerPath, {
				sessionName: target.sessionName,
				port: target.port,
				browserId: "/devtools/browser/fixture",
				owners: [process.pid],
				sharedOwners: [process.pid],
				sharedClaims: [{ pid: process.pid, sessionId, instanceId: worker1.instance }],
				targetId: "T2",
				ownedTargetIds: ["T2"],
			});
		}

		// Hold managed and first shared target locks; leave workMarker unlocked so handoff aborts before visiting it.
		const managedLock = holdLock(managedMarker);
		const defaultLock = holdLock(defaultMarker);

		const managedFailures = await shutdownManaged({
			runtime: worker1,
			cwd: dir,
			env,
			ownerPid: process.pid,
			sessionId,
			root: sessionId,
			event: { type: "session_shutdown", reason: "reload" },
			signal: AbortSignal.timeout(50),
		});
		assert.equal(managedFailures.length, 1);
		await assert.rejects(
			closeSharedAttachedSession({
				instanceId: worker1.instance,
				handoff: true,
				sessionId,
				sessionName: defaultRoot,
				ownerPid: process.pid,
				cwd: dir,
				env,
				signal: AbortSignal.timeout(50),
			}),
		);

		assert.equal(readSessionMarker(managedMarker)?.leases?.[0]?.handoff, undefined);
		assert.equal(readSessionMarker(defaultMarker)?.sharedClaims?.[0]?.handoff, undefined);
		assert.equal(readSessionMarker(workMarker)?.sharedClaims?.[0]?.handoff, undefined);
		assert.equal(
			readdirSync(retiredDir).length,
			3,
			"managed, timed-out shared target, and unvisited second shared target must all publish retirement markers",
		);

		rmSync(managedLock, { recursive: true, force: true });
		rmSync(defaultLock, { recursive: true, force: true });

		await runReplacementShutdown(dir, sessionId, env);

		assert.equal(existsSync(managedMarker), false, "managed marker must be released");
		assert.equal(existsSync(defaultMarker), false, "first shared target must be released");
		assert.equal(existsSync(workMarker), false, "second shared target must be released");
		assert.deepEqual(cdpDefault.closedTargets, ["T2"]);
		assert.deepEqual(cdpWork.closedTargets, ["T2"]);
		assert.equal(existsSync(retiredDir), false, "retired handoffs dir must be cleaned up");
	});
});
