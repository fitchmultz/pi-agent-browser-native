import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import {
	buildRootSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import {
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
	createIsolatedTestEnv,
	createTestExtensionContext,
	createTestExtensionHarness,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const execFileAsync = promisify(execFile);

function createTempDir(t: TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

function createProfileEnv(dir: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return createIsolatedTestEnv({
		HOME: dir,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir,
		AGENT_BROWSER_SOCKET_DIR: dir,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-config.json"),
		...extra,
	});
}

function registerBranchExtension(env: NodeJS.ProcessEnv) {
	const { pi, startHandlers, treeHandlers, shutdownHandlers } = createTestExtensionHarness();
	agentBrowserExtension(pi, { env });
	const start = startHandlers[0];
	const tree = treeHandlers[0];
	const shutdown = shutdownHandlers[0];
	assert.ok(start !== undefined && tree !== undefined && shutdown !== undefined);
	return { start, tree, shutdown };
}

await describe("deferred branch reads", async () => {
	await it("passes (undefined, { images: 'defer' }) to sessionManager.getBranch on session_start and session_tree", async (t) => {
		const dir = createTempDir(t, "piab-defer-branch-");
		const { start, tree } = registerBranchExtension(createProfileEnv(dir));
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

		assert.deepEqual(calls, [
			[undefined, { images: "defer" }],
			[undefined, { images: "defer" }],
		]);
	});

	await it("works directly with Official Pi SessionManager and propagates traversal errors without retrying eager getBranch()", async (t) => {
		const dir = createTempDir(t, "piab-defer-official-");
		const env = createProfileEnv(dir);
		const { start, tree, shutdown } = registerBranchExtension(env);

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
				tree({ type: "session_tree", newLeafId: null, oldLeafId: null, fromExtension: false }, ctx),
			/Session parent cycle detected/u,
		);
		assert.deepEqual(calls, [[undefined, { images: "defer" }]]);
	});
});

await describe("fast unused session shutdown and single-pass tab scan", async () => {
	await it(
		"avoids ps spawns and waiting for managedHostReady when unused and no owned .pi-tabs exist",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = createTempDir(t, "piab-unused-shutdown-");
			const binDir = join(dir, "bin");
			const psLog = join(dir, "ps-calls.log");
			mkdirSync(binDir, { recursive: true });
			const fakePs = join(binDir, "ps");
			writeFileSync(fakePs, `#!/bin/sh\necho "ps $*" >> ${JSON.stringify(psLog)}\nexit 1\n`);
			chmodSync(fakePs, 0o755);

			const script = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { default: agentBrowserExtension } = await import("./extensions/agent-browser/index.ts");
const profileRoot = process.env.PI_AGENT_BROWSER_PROFILE_ROOT;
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
await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, makeCtx());
await shutdown({ type: "session_shutdown", reason: "reload" }, makeCtx());
await shutdown({ type: "session_shutdown", reason: "quit" }, makeCtx());

const tabsDir = join(profileRoot, ".pi-tabs");
mkdirSync(tabsDir, { recursive: true });
await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, makeCtx());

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
console.log(JSON.stringify({ elapsedMs: performance.now() - started }));
`;

			const env = createProfileEnv(dir, {
				PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
			});
			const { stdout } = await execFileAsync(
				process.execPath,
				["--import", "tsx", "--input-type=module", "-e", script],
				{ env, timeout: 45_000 },
			);
			const result = parseJsonRecord(stdout.trim());
			assert.equal(existsSync(psLog), false, "unused shutdown must never spawn ps");
			const { elapsedMs } = result;
			assert.ok(typeof elapsedMs === "number");
			assert.ok(elapsedMs < 1_000, `unused shutdown took ${elapsedMs}ms`);
		},
	);

	await it("still cleans up owned shared and managed persisted tabs when runtime.instance was never initialized", async (t) => {
		const dir = createTempDir(t, "piab-persisted-cleanup-");
		const tracker = createSharedFixtureTracker();
		t.after(tracker.cleanup);
		const cdp = await tracker.startMockCdpServer();
		const env = createProfileEnv(dir);
		const sessionId = "inherited-cleanup-session";
		const rootName = buildRootSessionName(sessionId);
		mkdirSync(join(dir, ".pi-tabs"), { recursive: true });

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
			leases: [{ id: "predecessor-instance", pid: process.pid, sessionId, handoff: true }],
		});

		const harness = createTestExtensionHarness();
		agentBrowserExtension(harness.pi, { env });
		const shutdown = harness.shutdownHandlers[0];
		assert.ok(shutdown !== undefined);

		const ctx = await createTestExtensionContext(dir, sessionId);
		await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);

		assert.equal(existsSync(sharedMarker), false, "shared persisted marker must be removed");
		assert.equal(existsSync(managedMarker), false, "managed handoff marker must be removed");
		assert.deepEqual(cdp.closedTargets, ["T2"]);
	});

	await it("scans .pi-tabs only once during shutdown instead of three times", async (t) => {
		const dir = createTempDir(t, "piab-single-scan-");
		const env = createProfileEnv(dir);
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

		const harness = createTestExtensionHarness();
		agentBrowserExtension(harness.pi, { env });
		const shutdown = harness.shutdownHandlers[0];
		assert.ok(shutdown !== undefined);
		const ctx = await createTestExtensionContext(dir, sessionId, process.pid);

		const readdirSpy = t.mock.method(fs, "readdirSync");
		syncBuiltinESMExports();
		try {
			await shutdown({ type: "session_shutdown", reason: "quit", disposition: "release" }, ctx);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}

		const tabsReads = readdirSpy.mock.calls.filter((call) => call.arguments[0] === tabsDir).length;
		assert.equal(tabsReads, 1, "shutdown must scan .pi-tabs in a single pass");
		assert.deepEqual(readSessionMarker(marker)?.owners, [process.ppid]);
	});
});
