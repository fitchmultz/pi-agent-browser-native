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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { promisify } from "node:util";
import {
	createEventBus,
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
import { createIsolatedTestEnv, createTestExtensionContext, parseJsonRecord } from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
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
		"falls back to zero-arg getBranch() when a host rejects options and still restores state",
		async () => {
			const dir = createTempDir("piab-defer-fallback-");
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

			const sessionId = "strict-zero-arg-host";
			const ctx = await createTestExtensionContext(dir, sessionId);
			const calls: Array<readonly unknown[]> = [];
			const branchEntries = [
				{
					type: "custom",
					customType: LOGICAL_STATE_CUSTOM_TYPE,
					data: createInitialLogicalState({
						sessionNamespace: "test",
						rootId: sessionId,
						profile: "work",
					}),
				},
			];
			Object.defineProperty(ctx.sessionManager, "getBranch", {
				value: (...args: unknown[]) => {
					calls.push(args);
					if (args.length > 0) {
						throw new TypeError("getBranch does not accept options");
					}
					return branchEntries;
				},
				configurable: true,
			});

			await start({ type: "session_start", reason: "startup" }, ctx);
			await tree(
				{ type: "session_tree", newLeafId: null, oldLeafId: null, fromExtension: false },
				ctx,
			);

			// Each restore attempted (undefined, { images: "defer" }) then fell back cleanly to ().
			assert.equal(calls.length, 4);
			assert.deepEqual(calls[0], [undefined, { images: "defer" }]);
			assert.deepEqual(calls[1], []);
			assert.deepEqual(calls[2], [undefined, { images: "defer" }]);
			assert.deepEqual(calls[3], []);

			// Confirm restored=true actually took effect: an owned marker is cleaned up on quit
			// (which would be skipped if restore() returned false and cleared mayHaveInherited).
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
});
