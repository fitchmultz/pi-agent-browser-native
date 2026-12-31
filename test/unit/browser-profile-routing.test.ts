import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { LogicalLedger } from "../../extensions/agent-browser/lib/logical-ledger.js";
import {
	clearRootProfileSelectionIfMatches,
	readRootProfileSelection,
	syncRootProfileSelection,
	writeRootProfileSelection,
} from "../../extensions/agent-browser/lib/root-profile.js";
import {
	buildRootSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import { scopedMarkerPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { createTestEventsPi, createTestToolContext } from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";
import {
	publishResourceEndpoint,
	resourceRoot,
	resourceTempDir,
} from "./perf-resource-fixtures.js";

async function profiles(t: TestContext, first = "", second = "work") {
	const fixtures = createSharedFixtureTracker();
	t.after(fixtures.cleanup);
	const cwd = resourceTempDir(t, "piab-profile-routing-");
	const firstCdp = await fixtures.startMockCdpServer();
	const secondCdp = await fixtures.startMockCdpServer();
	const profileDir = (profile: string) =>
		profile === "" ? join(cwd, "profile") : join(cwd, "profiles", profile);
	const firstDir = profileDir(first);
	const secondDir = profileDir(second);
	publishResourceEndpoint(firstDir, firstCdp.port);
	publishResourceEndpoint(secondDir, secondCdp.port);
	const env = resourceRoot(cwd, {
		...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), firstCdp.port)),
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
	});
	const ctx = await createTestToolContext(cwd);
	const root = ctx.sessionManager.getSessionId();
	const subagentCtx = await createTestToolContext(cwd, "worker");
	const subagentEnv = { ...env, PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_ROOT_SESSION_ID: root };
	function commands(callEnv = env, ledger?: LogicalLedger, context = ctx) {
		const tool = createBrowserTool(createTestEventsPi(), ledger === undefined ? {} : { ledger }, {
			env: callEnv,
		});
		return async (args: string[], profile?: string) => {
			const result = await tool.execute(
				"profile-routing",
				{ args, ...(profile === undefined ? {} : { profile }) },
				undefined,
				undefined,
				context,
			);
			assert.equal(result.isError, false, JSON.stringify(result.content));
			return result.details.session;
		};
	}
	return { cwd, env, root, subagentCtx, subagentEnv, commands, firstCdp, firstDir, secondDir };
}

const title = ["get", "title"];
const close = ["close"];

await describe("browser profile routing", { skip: process.platform === "win32" }, async () => {
	await it("switches profiles without closing tabs and ignores a stale headed hold when closing", async (t) => {
		const { commands, firstCdp, firstDir, secondDir, root } = await profiles(t);
		writeFileSync(
			join(firstDir, ".pi-headed-hold.json"),
			JSON.stringify({
				port: firstCdp.port,
				browserId: "/devtools/browser/stale",
				pid: process.pid,
			}),
		);
		const run = commands();
		assert.equal(await run(title, ""), buildRootSessionName(root));
		assert.equal(await run(title, "work"), buildRootSessionName(root, "work"));
		assert.deepEqual(firstCdp.closedTargets, []);
		assert.equal(existsSync(join(firstDir, "DevToolsActivePort")), true);

		await run(close, "");

		assert.deepEqual(firstCdp.closedTargets, ["T2"]);
		assert.equal(existsSync(join(firstDir, "DevToolsActivePort")), false);
		assert.equal(existsSync(join(secondDir, "DevToolsActivePort")), true);
	});

	await it("shares a root's explicit selection with workers without letting stale ledger state undo a clear", async (t) => {
		const { commands, root, subagentEnv, subagentCtx } = await profiles(t);
		const run = commands();
		const worker = commands(subagentEnv, undefined, subagentCtx);
		const staleWorker = commands(subagentEnv, new LogicalLedger({}), subagentCtx);
		const work = buildRootSessionName(root, "work");
		await staleWorker(title, "work");
		assert.equal(await worker(title), work);

		const defaultSession = buildRootSessionName(root);
		assert.equal(await run(title, ""), defaultSession);
		assert.equal(await staleWorker(title), work, "the old worker still has its local override");
		assert.equal(
			await worker(title),
			defaultSession,
			"the old worker must not write its override back to disk",
		);
	});

	await it("preserves active work and its pending approval on unrelated close, then falls back after closing work", async (t) => {
		const { commands, cwd, env, firstCdp, firstDir, secondDir, root } = await profiles(
			t,
			"personal",
			"work",
		);
		const ledger = new LogicalLedger({});
		const run = commands(env, ledger);
		await run(title, "personal");
		const work = buildRootSessionName(root, "work");
		await run(title, "work");
		const state = ledger.current;
		assert.ok(state !== undefined);
		ledger.publish({ ...state, approval: { id: "work-approval", action: "click" } });

		await run(close, "personal");

		assert.equal(existsSync(join(firstDir, "DevToolsActivePort")), false);
		assert.equal(existsSync(join(secondDir, "DevToolsActivePort")), true);
		const remaining = ledger.current;
		assert.equal(remaining?.approval?.id, "work-approval");
		assert.deepEqual(remaining.tabMarker, state.tabMarker);
		assert.equal(remaining.pendingCleanup, true);
		assert.equal(await run(title), work);

		await run(close, "work");

		assert.equal(ledger.current?.profileOverride, undefined);
		assert.equal(
			readRootProfileSelection(buildRootSessionName(root), daemonInventory(cwd, env), env),
			undefined,
		);
		assert.equal(existsSync(join(secondDir, "DevToolsActivePort")), false);
		publishResourceEndpoint(join(cwd, "profile"), firstCdp.port);
		assert.equal(await run(title), buildRootSessionName(root));
	});

	for (const dimension of ["namespace", "socket directory"] as const) {
		await it(`scopes restored profile selections per ${dimension}`, async (t) => {
			const { commands, cwd, env, root } = await profiles(t, "work", "personal");
			const ledger = new LogicalLedger({});
			const inventoryEnv = (name: string) =>
				dimension === "namespace"
					? { ...env, AGENT_BROWSER_NAMESPACE: name }
					: { ...env, AGENT_BROWSER_SOCKET_DIR: join(cwd, name) };
			const envA = inventoryEnv("inventory-a");
			const envB = inventoryEnv("inventory-b");
			writeRootProfileSelection(
				buildRootSessionName(root),
				daemonInventory(cwd, envB),
				envB,
				"personal",
			);
			const runA = commands(envA, ledger);
			const work = buildRootSessionName(root, "work");
			assert.equal(await runA(title, "work"), work);
			const rebuilt = new LogicalLedger({});
			rebuilt.current = ledger.current;
			assert.equal(await commands(envB, rebuilt)(title), buildRootSessionName(root, "personal"));
			assert.equal(await runA(title), work);
		});
	}
});

for (const action of ["select", "clear", "close"] as const) {
	await it(`retires a legacy profile selection in a scoped inventory on ${action}`, async (t) => {
		const cwd = resourceTempDir(t, "piab-legacy-profile-");
		const env = resourceRoot(cwd);
		const baseRootSession = buildRootSessionName("root");
		const inventory = daemonInventory(cwd, env, "scoped");
		const marker = scopedMarkerPath(baseRootSession, inventory, env);
		writeSessionMarker(marker, {
			sessionName: baseRootSession,
			owners: [process.pid],
			daemonOnly: true,
			sharedProfile: "legacy",
		});
		const options = { baseRootSession, inventory, cwd, env };
		if (action === "close") {
			writeRootProfileSelection(baseRootSession, inventory, env, "personal");
			assert.equal(
				await clearRootProfileSelectionIfMatches({ ...options, closedProfile: undefined }),
				false,
			);
			assert.equal(readRootProfileSelection(baseRootSession, inventory, env), "personal");
			await clearRootProfileSelectionIfMatches({ ...options, closedProfile: "personal" });
		} else {
			await syncRootProfileSelection({
				...options,
				profileOverride: action === "select" ? "personal" : undefined,
				profileExplicit: action === "select",
				profileCleared: action === "clear",
				isSharedRoute: true,
				isClose: false,
				explicitSession: false,
			});
		}
		assert.equal(
			readRootProfileSelection(baseRootSession, inventory, env),
			action === "select" ? "personal" : undefined,
		);
		assert.equal(readSessionMarker(marker)?.sharedProfile, undefined);
	});
}
