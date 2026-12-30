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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
	createEventBus,
	SessionManager,
	type ExtensionContext,
	type ExtensionHandler,
	type SessionShutdownEvent,
	type SessionStartEvent,
	type SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import agentBrowserExtension, {
	type AgentBrowserExtensionAPI,
} from "../../extensions/agent-browser/index.js";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	daemonInventory,
	scopedMarkerPath,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	createInitialLogicalState,
	LOGICAL_STATE_CUSTOM_TYPE,
} from "../../src/portable/logical-state.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestExtensionContext,
	listenOnLoopback,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const servers: Server[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server !== undefined) {
			await closeServer(server);
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

type StartHandler = (
	event: SessionStartEvent & { restoredFromWorkingSession?: boolean },
	ctx: ExtensionContext,
) => Promise<void> | void;
type TreeHandler = (event: SessionTreeEvent, ctx: ExtensionContext) => Promise<void> | void;
type ShutdownHandler = (
	event: SessionShutdownEvent & { disposition?: "handoff" | "provisional" | "release" },
	ctx: ExtensionContext,
) => Promise<void> | void;

interface LifecycleHarness {
	readonly pi: AgentBrowserExtensionAPI;
	readonly startHandlers: StartHandler[];
	readonly treeHandlers: TreeHandler[];
	readonly shutdownHandlers: ShutdownHandler[];
	readonly savedEntries: Array<{ readonly type: string; readonly data: unknown }>;
}

function createLifecycleHarness(): LifecycleHarness {
	const startHandlers: StartHandler[] = [];
	const treeHandlers: TreeHandler[] = [];
	const shutdownHandlers: ShutdownHandler[] = [];
	const savedEntries: Array<{ readonly type: string; readonly data: unknown }> = [];

	function on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
	function on(
		event: "session_shutdown",
		handler: ExtensionHandler<SessionShutdownEvent>,
	): () => void;
	function on(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): () => void;
	function on(
		...args:
			| ["session_start", ExtensionHandler<SessionStartEvent>]
			| ["session_shutdown", ExtensionHandler<SessionShutdownEvent>]
			| ["session_tree", ExtensionHandler<SessionTreeEvent>]
	): () => void {
		if (args[0] === "session_start") {
			const handler = args[1];
			startHandlers.push(async (ev, ctx) => {
				await handler(ev, ctx);
			});
		}
		if (args[0] === "session_tree") {
			const handler = args[1];
			treeHandlers.push(async (ev, ctx) => {
				await handler(ev, ctx);
			});
		}
		if (args[0] === "session_shutdown") {
			const handler = args[1];
			shutdownHandlers.push(async (ev, ctx) => {
				await handler(ev, ctx);
			});
		}
		return () => undefined;
	}

	const pi: AgentBrowserExtensionAPI = {
		appendEntry: (customType, data) => {
			savedEntries.push({ type: customType, data });
		},
		registerTool: () => undefined,
		registerCommand: () => undefined,
		events: createEventBus(),
		on,
	};

	return { pi, startHandlers, treeHandlers, shutdownHandlers, savedEntries };
}

function createNotificationSpy(ctx: ExtensionContext): Array<{
	readonly message: string;
	readonly level: string | undefined;
}> {
	const notices: Array<{ readonly message: string; readonly level: string | undefined }> = [];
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

nodeDescribe("deferred branch reads", () => {
	nodeIt(
		"passes (undefined, { images: 'defer' }) to sessionManager.getBranch on session_start and session_tree",
		async () => {
			const dir = createTempDir("piab-defer-branch-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const start = harness.startHandlers[0];
			const tree = harness.treeHandlers[0];
			assert.ok(start !== undefined);
			assert.ok(tree !== undefined);

			const ctx = await createTestExtensionContext(dir, "defer-branch-session");
			const calls: Array<readonly unknown[]> = [];
			const branchEntries = [
				{
					type: "custom",
					customType: LOGICAL_STATE_CUSTOM_TYPE,
					data: createInitialLogicalState({
						sessionNamespace: "test",
						rootId: "defer-branch-session",
						profile: "work",
					}),
				},
			];
			Object.defineProperty(ctx.sessionManager, "getBranch", {
				value: (...args: unknown[]) => {
					calls.push(args);
					return branchEntries;
				},
				configurable: true,
			});

			await start({ type: "session_start", reason: "startup" }, ctx);
			await tree(
				{ type: "session_tree", newLeafId: null, oldLeafId: null, fromExtension: false },
				ctx,
			);

			assert.equal(calls.length, 2);
			for (const args of calls) {
				assert.equal(args.length, 2);
				assert.equal(args[0], undefined);
				assert.deepEqual(args[1], { images: "defer" });
			}
		},
	);

	nodeIt(
		"works directly with Official Pi SessionManager and propagates traversal errors without retrying eager getBranch()",
		async () => {
			const dir = createTempDir("piab-defer-official-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const start = harness.startHandlers[0];
			const tree = harness.treeHandlers[0];
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(start !== undefined);
			assert.ok(tree !== undefined);
			assert.ok(shutdown !== undefined);

			// Real Official Pi SessionManager accepts (undefined, { images: "defer" }) cleanly.
			const sessionId = "official-pi-session";
			const manager = SessionManager.inMemory(dir, { id: sessionId });
			manager.appendCustomEntry(
				LOGICAL_STATE_CUSTOM_TYPE,
				createInitialLogicalState({
					sessionNamespace: "test",
					rootId: sessionId,
					profile: "work",
				}),
			);
			const ctx = await createTestExtensionContext(dir, sessionId);
			Object.defineProperty(ctx, "sessionManager", { value: manager, configurable: true });
			await start({ type: "session_start", reason: "startup" }, ctx);

			// Confirm restored state took effect: an owned marker is cleaned up on quit.
			const sessionName = buildRootSessionName(sessionId);
			const marker = sessionPath(sessionName, dir, env);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			writeSessionMarker(marker, {
				daemonOnly: true,
				sessionName,
				owners: [process.pid],
			});
			await shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
			assert.equal(existsSync(marker), false);

			// Real traversal exceptions must propagate on the first call without retrying eager getBranch().
			const calls: Array<readonly unknown[]> = [];
			Object.defineProperty(ctx.sessionManager, "getBranch", {
				value: (...args: unknown[]) => {
					calls.push(args);
					throw new Error("Session parent cycle detected");
				},
				configurable: true,
			});
			await assert.rejects(
				async () =>
					tree(
						{ type: "session_tree", newLeafId: null, oldLeafId: null, fromExtension: false },
						ctx,
					),
				/Session parent cycle detected/u,
			);
			assert.equal(calls.length, 1);
			assert.deepEqual(calls[0], [undefined, { images: "defer" }]);
		},
	);
});

nodeDescribe("fast unused session shutdown and single-pass tab scan", () => {
	nodeIt(
		"skips heavy imports, ps spawns, and managedHostReady waits when unused and no owned .pi-tabs exist",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = createTempDir("piab-unused-shutdown-");
			const binDir = join(dir, "bin");
			const psLog = join(dir, "ps-calls.log");
			mkdirSync(binDir, { recursive: true });
			const fakePs = join(binDir, "ps");
			writeFileSync(
				fakePs,
				`#!/bin/sh
echo "ps $*" >> ${JSON.stringify(psLog)}
exit 1
`,
			);
			chmodSync(fakePs, 0o755);

			const script = `
import { registerHooks } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";

const loaded = [];
registerHooks({
	load(url, context, nextLoad) {
		loaded.push(url);
		return nextLoad(url, context);
	},
});

const { default: agentBrowserExtension } = await import("./extensions/agent-browser/index.ts");
const profileRoot = process.env.PI_AGENT_BROWSER_PROFILE_ROOT;
const shutdownHandlers = [];
const pi = {
	registerTool() {},
	registerCommand() {},
	events: createEventBus(),
	on(event, handler) {
		if (event === "session_shutdown") shutdownHandlers.push(handler);
		return () => {};
	},
};

agentBrowserExtension(pi, { env: process.env });
const shutdown = shutdownHandlers[0];
const makeCtx = () => ({
	cwd: profileRoot,
	hasUI: false,
	isProjectTrusted: () => false,
	ui: { notify() {} },
	sessionManager: {
		getSessionId: () => "unused-session-id",
		getBranch: () => [],
	},
	managedHost: {
		owner: { pid: process.ppid },
		ready: new Promise(() => {}),
	},
});

const started = performance.now();
// 1. ENOENT .pi-tabs: release, reload, and quit before session_start
await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, makeCtx());
await shutdown({ type: "session_shutdown", reason: "reload" }, makeCtx());
await shutdown({ type: "session_shutdown", reason: "quit" }, makeCtx());

// 2. Empty .pi-tabs directory
const tabsDir = join(profileRoot, ".pi-tabs");
mkdirSync(tabsDir, { recursive: true });
await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, makeCtx());

// 3. .pi-tabs containing only unrelated session markers and locks
writeFileSync(
	join(tabsDir, "pi-root-00000000000000000000.abcdef0123456789.json"),
	JSON.stringify({
		daemonOnly: true,
		sessionName: "pi-root-00000000000000000000",
		owners: [process.pid],
	}),
);
mkdirSync(join(tabsDir, "pi-root-00000000000000000000.abcdef0123456789.json.lock"));
await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, makeCtx());
const elapsedMs = performance.now() - started;

console.log(JSON.stringify({ elapsedMs, loaded }));
`;

			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
			});
			const { stdout } = await execFileAsync(
				process.execPath,
				["--import", "tsx", "--input-type=module", "-e", script],
				{ env, timeout: 10_000 },
			);
			const result = parseJsonRecord(stdout.trim());
			assert.equal(existsSync(psLog), false, "unused shutdown must never spawn ps");
			assert.ok(Array.isArray(result.loaded));
			const loadedUrls = result.loaded.filter((u): u is string => typeof u === "string");
			for (const heavyModule of [
				"managed-sessions",
				"shared-browser",
				"shared-reap",
				"profile-lock",
				"process-identity",
			]) {
				assert.equal(
					loadedUrls.some((url) => url.includes(heavyModule)),
					false,
					`unused shutdown must not cold-import ${heavyModule}`,
				);
			}
			const { elapsedMs } = result;
			assert.ok(typeof elapsedMs === "number");
			assert.ok(elapsedMs < 1_000, `unused shutdown took ${elapsedMs}ms`);
		},
	);

	nodeIt(
		"still cleans up owned shared and managed persisted tabs when runtime.instance was never initialized",
		async (t) => {
			const dir = createTempDir("piab-persisted-cleanup-");
			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const cdp = await tracker.startMockCdpServer();
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});

			const sessionId = "inherited-cleanup-session";
			const rootName = buildRootSessionName(sessionId);
			const tabsDir = join(dir, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });

			// 1. Owned shared root marker
			const sharedMarker = sessionPath(rootName, dir, env);
			writeSessionMarker(sharedMarker, {
				sessionName: rootName,
				port: cdp.port,
				browserId: "/devtools/browser/fixture",
				owners: [process.pid],
				sharedOwners: [process.pid],
				targetId: "T2",
				ownedTargetIds: ["T2"],
			});

			// 2. Owned managed fresh handoff marker (filename does NOT start with pi-root-...)
			const inv = daemonInventory(dir, env);
			const freshName = "pi-fresh-deadbeef-12345678";
			const managedMarker = scopedMarkerPath(freshName, inv, env);
			writeSessionMarker(managedMarker, {
				daemonOnly: true,
				sessionName: freshName,
				managedRoot: rootName,
				fresh: "active",
				...inv,
				owners: [process.pid],
				leases: [
					{
						id: "predecessor-instance",
						pid: process.pid,
						sessionId,
						handoff: true,
					},
				],
			});

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);

			const ctx = await createTestExtensionContext(dir, sessionId);
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);

			assert.equal(existsSync(sharedMarker), false, "shared persisted marker must be removed");
			assert.equal(existsSync(managedMarker), false, "managed handoff marker must be removed");
			assert.deepEqual(cdp.closedTargets, ["T2"]);
		},
	);

	nodeIt("scans .pi-tabs only once during shutdown instead of three times", async () => {
		const dir = createTempDir("piab-single-scan-");
		const env = createIsolatedTestEnv({
			HOME: dir,
			PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			AGENT_BROWSER_SOCKET_DIR: dir,
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
		});
		const sessionId = "single-scan-session";
		const rootName = buildRootSessionName(sessionId);
		const tabsDir = join(dir, ".pi-tabs");
		mkdirSync(tabsDir, { recursive: true });
		// Two live owners (self + parent) so shutdown releases self without triggering final-host reap.
		const marker = sessionPath(rootName, dir, env);
		writeSessionMarker(marker, {
			daemonOnly: true,
			sessionName: rootName,
			owners: [process.pid, process.ppid],
			sharedOwners: [process.pid, process.ppid],
		});

		const script = `
import { createRequire } from "node:module";
import { syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs");
const tabsDir = ${JSON.stringify(tabsDir)};
let tabsReads = 0;
const originalReaddirSync = fs.readdirSync;
fs.readdirSync = function (path, ...rest) {
	if (String(path) === tabsDir) tabsReads += 1;
	return originalReaddirSync.call(this, path, ...rest);
};
syncBuiltinESMExports();

const { createEventBus } = await import("@earendil-works/pi-coding-agent");
const { default: agentBrowserExtension } = await import("./extensions/agent-browser/index.ts");
const shutdownHandlers = [];
const pi = {
	registerTool() {},
	registerCommand() {},
	events: createEventBus(),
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
		},
	},
);
console.log(JSON.stringify({ tabsReads }));
`;
		const { stdout } = await execFileAsync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ env, timeout: 10_000 },
		);
		const parsed = parseJsonRecord(stdout.trim());
		assert.equal(parsed.tabsReads, 1, "shutdown must scan .pi-tabs in a single pass");
		assert.deepEqual(readSessionMarker(marker)?.owners, [process.ppid]);
	});
});

nodeDescribe("bounded shutdown lock and readiness waits", () => {
	nodeIt(
		"aborts a contended shared session lock within the bounded shutdown timeout",
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
			const dir = createTempDir("piab-shutdown-lock-bound-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "contended-shared-lock";
			const rootName = buildRootSessionName(sessionId);
			const tabsDir = join(dir, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });
			const marker = sessionPath(rootName, dir, env);
			writeSessionMarker(marker, {
				daemonOnly: true,
				sessionName: rootName,
				owners: [process.pid],
			});
			// Hold the session lock with a live owner so an unbounded wait would stall for 615s.
			const lockDir = `${marker}.lock`;
			mkdirSync(lockDir, { recursive: true });
			writeFileSync(join(lockDir, "owner-held"), `${process.pid}\n`);

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			const ctx = await createTestExtensionContext(dir, sessionId);
			const notices = createNotificationSpy(ctx);

			const started = performance.now();
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
			const elapsedMs = performance.now() - started;

			assert.ok(elapsedMs < 1_000, `contended shutdown lock took ${elapsedMs}ms`);
			assert.ok(
				notices.some(
					(notice) => notice.level === "warning" && /timed out.*shutdown/iu.test(notice.message),
				),
				`expected timeout warning notification, got ${JSON.stringify(notices)}`,
			);
			const remainingEntries = readdirSync(tabsDir);
			assert.equal(
				remainingEntries.some((entry) => entry.includes(".pending-")),
				false,
				"aborted lock attempt must clean up staging directories",
			);
		},
	);

	nodeIt(
		"aborts a contended managed handoff lock within the bounded shutdown timeout",
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
			const dir = createTempDir("piab-shutdown-managed-lock-bound-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "contended-managed-lock";
			const rootName = buildRootSessionName(sessionId);
			const inv = daemonInventory(dir, env);
			const freshName = "pi-fresh-cafebabe-87654321";
			const tabsDir = join(dir, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });
			const marker = scopedMarkerPath(freshName, inv, env);
			writeSessionMarker(marker, {
				daemonOnly: true,
				sessionName: freshName,
				managedRoot: rootName,
				fresh: "active",
				...inv,
				owners: [process.pid],
				leases: [
					{
						id: "predecessor-instance",
						pid: process.pid,
						sessionId,
						handoff: true,
					},
				],
			});
			const lockDir = `${marker}.lock`;
			mkdirSync(lockDir, { recursive: true });
			writeFileSync(join(lockDir, "owner-held"), `${process.pid}\n`);

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			const ctx = await createTestExtensionContext(dir, sessionId);
			const notices = createNotificationSpy(ctx);

			const started = performance.now();
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
			const elapsedMs = performance.now() - started;

			assert.ok(elapsedMs < 1_000, `contended managed lock took ${elapsedMs}ms`);
			assert.ok(
				notices.some(
					(notice) => notice.level === "warning" && /timed out.*shutdown/iu.test(notice.message),
				),
				`expected timeout warning notification, got ${JSON.stringify(notices)}`,
			);
			const remainingEntries = readdirSync(tabsDir);
			assert.equal(
				remainingEntries.some((entry) => entry.includes(".pending-")),
				false,
				"aborted managed lock attempt must clean up staging directories",
			);
		},
	);

	nodeIt(
		"bounds a stalled managedHost.ready promise during session_shutdown without removing the marker",
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
			const dir = createTempDir("piab-shutdown-ready-bound-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "stalled-ready-session";
			const rootName = buildRootSessionName(sessionId);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const marker = sessionPath(rootName, dir, env);
			writeSessionMarker(marker, {
				daemonOnly: true,
				sessionName: rootName,
				owners: [process.pid],
			});

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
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

			assert.ok(elapsedMs < 1_000, `stalled managedHost.ready took ${elapsedMs}ms`);
			assert.equal(existsSync(marker), true, "unready shutdown must preserve predecessor marker");
		},
	);

	nodeIt(
		"aborts slow CDP target close within the shutdown deadline without dispatching subsequent targets",
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 120);
			const dir = createTempDir("piab-shutdown-cdp-bound-");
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
					}, 400);
					delay.unref();
					req.on("close", () => clearTimeout(delay));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			const port = await listenOnLoopback(server);
			servers.push(server);

			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "slow-cdp-shutdown";
			const rootName = buildRootSessionName(sessionId);
			const profileDir = join(dir, "profile");
			mkdirSync(profileDir, { recursive: true });
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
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

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			const ctx = await createTestExtensionContext(dir, sessionId);
			const notices = createNotificationSpy(ctx);

			const started = performance.now();
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
			const elapsedMs = performance.now() - started;

			assert.ok(elapsedMs < 350, `slow CDP target close took ${elapsedMs}ms (expected ~120ms)`);
			assert.deepEqual(requestedCloses, ["T1"], "must not start /json/close/T2 after deadline");
			assert.equal(existsSync(`${profileDir}.lock`), false, "profile lock must be released");
			assert.ok(
				notices.some(
					(notice) => notice.level === "warning" && /timed out.*shutdown/iu.test(notice.message),
				),
				`expected timeout warning notification, got ${JSON.stringify(notices)}`,
			);
		},
	);

	nodeIt(
		"aborts slow delegated host stop within the shutdown deadline instead of waiting 10s",
		{ skip: process.platform === "win32" },
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 120);
			const dir = createTempDir("piab-shutdown-host-stop-bound-");
			const fakeBin = join(dir, "slow-agent-browser");
			writeFileSync(
				fakeBin,
				`#!/usr/bin/env node
setTimeout(() => process.exit(0), 10_000);
`,
			);
			chmodSync(fakeBin, 0o755);

			const server = createServer((req, res) => {
				if (req.url === "/json/version") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							Browser: "Chrome/HostStopFixture",
							webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/host-stop`,
						}),
					);
					return;
				}
				if (req.method === "PUT" && req.url?.startsWith("/json/close/") === true) {
					res.writeHead(200, { "content-type": "text/plain" });
					res.end("Target is closing");
					return;
				}
				res.writeHead(404);
				res.end();
			});
			const port = await listenOnLoopback(server);
			servers.push(server);

			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_BIN: fakeBin,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const profileDir = join(dir, "profile");
			mkdirSync(profileDir, { recursive: true });
			writeFileSync(
				join(profileDir, "DevToolsActivePort"),
				`${port}\n/devtools/browser/host-stop\n`,
			);
			const inv = daemonInventory(dir, env);
			writeFileSync(join(profileDir, ".pi-delegated.json"), JSON.stringify({ ...inv, profileDir }));
			// Spawn a live fake delegated daemon process so closeDelegatedDaemon invokes slow-agent-browser close.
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
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const marker = sessionPath(rootName, dir, env);
			writeSessionMarker(marker, {
				sessionName: rootName,
				port,
				browserId: "/devtools/browser/host-stop",
				profileDir,
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				sharedOwners: [process.pid],
				targetId: "T1",
				ownedTargetIds: ["T1"],
			});

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			const ctx = await createTestExtensionContext(dir, sessionId);

			const started = performance.now();
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
			const elapsedMs = performance.now() - started;

			assert.ok(
				elapsedMs < 1_000,
				`slow delegated host stop took ${elapsedMs}ms (expected ~120ms)`,
			);
			assert.equal(existsSync(`${profileDir}.lock`), false, "profile lock must be released");
		},
	);

	nodeIt(
		"allows replacement runtime quit to clean up a managed lease whose reload handoff timed out on a contended lock",
		async () => {
			const dir = createTempDir("piab-reload-timeout-recovery-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "reload-timeout-session";
			const root = sessionId;
			const inv = daemonInventory(dir, env);
			const sessionName = "pi-fresh-12345678-abcdef01";
			const marker = scopedMarkerPath(sessionName, inv, env);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });

			const firstRuntime = initRuntime({});
			await runManaged(
				{
					runtime: firstRuntime,
					ownerPid: process.pid,
					sessionId,
					inventory: inv,
					sessionName,
					freshKey: "fresh-key",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: {
						stdout: "",
						stderr: "",
						exitCode: 0,
						timedOut: false,
						aborted: false,
					},
				}),
			);
			assert.equal(existsSync(marker), true);

			// Hold the lock so firstRuntime's reload handoff times out without writing handoff:true.
			const lockDir = `${marker}.lock`;
			mkdirSync(lockDir, { recursive: true });
			writeFileSync(join(lockDir, "owner-held"), `${process.pid}\n`);
			const firstFailures = await shutdownManaged({
				runtime: firstRuntime,
				cwd: dir,
				env,
				ownerPid: process.pid,
				sessionId,
				root,
				event: { type: "session_shutdown", reason: "reload" },
				signal: AbortSignal.timeout(50),
			});
			assert.equal(firstFailures.length, 1);
			assert.equal(readSessionMarker(marker)?.leases?.[0]?.handoff, undefined);

			// Release the lock, then shut down the replacement runtime; it must adopt and clean up the marker.
			rmSync(lockDir, { recursive: true, force: true });
			const replacementRuntime = initRuntime({});
			const secondFailures = await shutdownManaged({
				runtime: replacementRuntime,
				cwd: dir,
				env,
				ownerPid: process.pid,
				sessionId,
				root,
				event: { type: "session_shutdown", reason: "quit" },
			});
			assert.deepEqual(secondFailures, []);
			assert.equal(
				existsSync(marker),
				false,
				"replacement quit must remove the timed-out reload marker",
			);
		},
	);

	nodeIt(
		"still completes healthy shared lease handoffs and releases even when the managed shutdown phase times out",
		async (t) => {
			t.mock.property(browserTiming, "shutdownTimeoutMs", 80);
			const dir = createTempDir("piab-managed-timeout-shared-healthy-");
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "mixed-managed-shared-session";
			const rootName = buildRootSessionName(sessionId);
			const inv = daemonInventory(dir, env);
			const tabsDir = join(dir, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });

			// 1. Contended managed handoff marker
			const freshName = "pi-fresh-11223344-55667788";
			const managedMarker = scopedMarkerPath(freshName, inv, env);
			writeSessionMarker(managedMarker, {
				daemonOnly: true,
				sessionName: freshName,
				managedRoot: rootName,
				fresh: "active",
				...inv,
				owners: [process.pid],
				leases: [
					{
						id: "predecessor-managed",
						pid: process.pid,
						sessionId,
						handoff: true,
					},
				],
			});
			const managedLock = `${managedMarker}.lock`;
			mkdirSync(managedLock, { recursive: true });
			writeFileSync(join(managedLock, "owner-held"), `${process.pid}\n`);

			// 2. Healthy shared root marker (owned by this session, uncontended)
			const sharedMarker = sessionPath(rootName, dir, env);
			writeSessionMarker(sharedMarker, {
				daemonOnly: true,
				sessionName: rootName,
				owners: [process.pid],
				sharedOwners: [process.pid],
			});

			const harness = createLifecycleHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown !== undefined);
			const ctx = await createTestExtensionContext(dir, sessionId);
			const notices = createNotificationSpy(ctx);

			// First verify reload keeps the healthy shared marker alive while reporting managed timeout.
			await shutdown({ type: "session_shutdown", reason: "reload" }, ctx);
			assert.ok(
				notices.some(
					(notice) => notice.level === "warning" && /timed out.*shutdown/iu.test(notice.message),
				),
				"contended managed lock should report timeout warning on reload",
			);
			assert.equal(existsSync(sharedMarker), true, "reload must preserve healthy shared marker");

			// Then verify release still closes the healthy shared marker despite the contended managed lock.
			notices.length = 0;
			const started = performance.now();
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
			const elapsedMs = performance.now() - started;

			assert.ok(elapsedMs < 1_000, `mixed shutdown took ${elapsedMs}ms`);
			assert.ok(
				notices.some(
					(notice) => notice.level === "warning" && /timed out.*shutdown/iu.test(notice.message),
				),
				"contended managed lock should report timeout warning on release",
			);
			assert.equal(
				existsSync(sharedMarker),
				false,
				"healthy shared marker must still be released even after managed phase timeout",
			);
		},
	);

	nodeIt(
		"recovers contended reload/handoff managed and shared markers in a fresh replacement Node process sharing the live owner PID",
		async (t) => {
			const dir = createTempDir("piab-cross-process-handoff-");
			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const cdp = await tracker.startMockCdpServer();
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "cross-process-handoff-session";
			const rootName = buildRootSessionName(sessionId);
			const inv = daemonInventory(dir, env);
			const freshName = "pi-fresh-feedface-11223344";
			const managedMarker = scopedMarkerPath(freshName, inv, env);
			const sharedMarker = sessionPath(rootName, dir, env);
			const retiredDir = join(dir, ".pi-retired-handoffs");
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });

			// 1. Worker 1 acquires a managed fresh lease and a shared root claim under the live launcher PID.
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
			writeSessionMarker(sharedMarker, {
				sessionName: rootName,
				port: cdp.port,
				browserId: "/devtools/browser/fixture",
				owners: [process.pid],
				sharedOwners: [process.pid],
				sharedClaims: [{ pid: process.pid, sessionId, instanceId: worker1.instance }],
				targetId: "T2",
				ownedTargetIds: ["T2"],
			});

			// 2. Both locks are held when Worker 1 attempts handoff shutdown, so neither marker gets handoff:true.
			const managedLock = `${managedMarker}.lock`;
			const sharedLock = `${sharedMarker}.lock`;
			mkdirSync(managedLock, { recursive: true });
			writeFileSync(join(managedLock, "owner-held"), `${process.pid}\n`);
			mkdirSync(sharedLock, { recursive: true });
			writeFileSync(join(sharedLock, "owner-held"), `${process.pid}\n`);

			const managedFailures = await shutdownManaged({
				runtime: worker1,
				cwd: dir,
				env,
				ownerPid: process.pid,
				sessionId,
				root: sessionId,
				event: { type: "session_shutdown", reason: "quit", disposition: "handoff" },
				signal: AbortSignal.timeout(50),
			});
			assert.equal(managedFailures.length, 1);
			await assert.rejects(
				closeSharedAttachedSession({
					instanceId: worker1.instance,
					handoff: true,
					sessionId,
					sessionName: rootName,
					ownerPid: process.pid,
					cwd: dir,
					env,
					signal: AbortSignal.timeout(50),
				}),
			);

			// Neither marker on disk has handoff:true, but lock-free retirement files were published.
			assert.equal(readSessionMarker(managedMarker)?.leases?.[0]?.handoff, undefined);
			assert.equal(readSessionMarker(sharedMarker)?.sharedClaims?.[0]?.handoff, undefined);
			assert.equal(existsSync(retiredDir), true);
			assert.equal(readdirSync(retiredDir).length, 2);

			// Release locks before spawning the replacement worker in a fresh Node process.
			rmSync(managedLock, { recursive: true, force: true });
			rmSync(sharedLock, { recursive: true, force: true });

			// 3. Fresh Node process (empty module-local state) sharing the SAME live owner PID quits.
			const replacementScript = `
import { createEventBus } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "./extensions/agent-browser/index.ts";
const shutdownHandlers = [];
const pi = {
	registerTool() {},
	registerCommand() {},
	events: createEventBus(),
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
				{ env, timeout: 10_000 },
			);

			assert.equal(
				existsSync(managedMarker),
				false,
				"fresh replacement process must release managed marker via disk retirement record",
			);
			assert.equal(
				existsSync(sharedMarker),
				false,
				"fresh replacement process must release shared marker via disk retirement record",
			);
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(
				existsSync(retiredDir),
				false,
				"retirement markers and empty directory must be cleaned up after release",
			);
		},
	);

	nodeIt(
		"retires all remaining shared targets on handoff timeout so a fresh replacement worker cleans up every target",
		async (t) => {
			const dir = createTempDir("piab-multi-shared-handoff-");
			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const cdpDefault = await tracker.startMockCdpServer();
			const cdpWork = await tracker.startMockCdpServer();
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
			});
			const sessionId = "multi-shared-handoff-session";
			const defaultRoot = buildRootSessionName(sessionId);
			const workRoot = buildRootSessionName(sessionId, "work");
			const defaultMarker = sessionPath(defaultRoot, dir, env);
			const workMarker = sessionPath(workRoot, dir, env);
			const retiredDir = join(dir, ".pi-retired-handoffs");
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });

			const worker1 = initRuntime({});
			writeSessionMarker(defaultMarker, {
				sessionName: defaultRoot,
				port: cdpDefault.port,
				browserId: "/devtools/browser/fixture",
				owners: [process.pid],
				sharedOwners: [process.pid],
				sharedClaims: [{ pid: process.pid, sessionId, instanceId: worker1.instance }],
				targetId: "T2",
				ownedTargetIds: ["T2"],
			});
			writeSessionMarker(workMarker, {
				sessionName: workRoot,
				port: cdpWork.port,
				browserId: "/devtools/browser/fixture",
				owners: [process.pid],
				sharedOwners: [process.pid],
				sharedClaims: [{ pid: process.pid, sessionId, instanceId: worker1.instance }],
				targetId: "T2",
				ownedTargetIds: ["T2"],
			});

			// Hold ONLY the first target's lock so handoff aborts before visiting the second target.
			const defaultLock = `${defaultMarker}.lock`;
			mkdirSync(defaultLock, { recursive: true });
			writeFileSync(join(defaultLock, "owner-held"), `${process.pid}\n`);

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

			assert.equal(readSessionMarker(defaultMarker)?.sharedClaims?.[0]?.handoff, undefined);
			assert.equal(readSessionMarker(workMarker)?.sharedClaims?.[0]?.handoff, undefined);
			assert.equal(existsSync(retiredDir), true);
			assert.equal(
				readdirSync(retiredDir).length,
				2,
				"both the timed-out target and the unvisited second target must get retirement markers",
			);

			rmSync(defaultLock, { recursive: true, force: true });

			const replacementScript = `
import { createEventBus } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "./extensions/agent-browser/index.ts";
const shutdownHandlers = [];
const pi = {
	registerTool() {},
	registerCommand() {},
	events: createEventBus(),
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
				{ env, timeout: 10_000 },
			);

			assert.equal(existsSync(defaultMarker), false, "first shared target must be removed");
			assert.equal(existsSync(workMarker), false, "second shared target must be removed");
			assert.deepEqual(cdpDefault.closedTargets, ["T2"]);
			assert.deepEqual(cdpWork.closedTargets, ["T2"]);
			assert.equal(existsSync(retiredDir), false, "retired handoffs dir must be cleaned up");
		},
	);
});
