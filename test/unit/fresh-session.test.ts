import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	coalesceFreshVerification,
	resolveFreshCallState,
} from "../../extensions/agent-browser/lib/fresh-session.js";
import { LogicalLedger } from "../../extensions/agent-browser/lib/logical-ledger.js";
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
import { initRuntime } from "../../extensions/agent-browser/lib/managed-sessions.js";
import { buildFreshSessionName } from "../../extensions/agent-browser/lib/session.js";
import { scopedMarkerPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import { createIsolatedTestEnv } from "../helpers.js";
import { createSharedFixtureTracker, makeFakeAgentBrowser } from "../shared-fixtures.js";

await it(
	"verifies concurrent fresh names independently and cancels only the aborted caller",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempDisposableSync(join(tmpdir(), "piab-fresh-verify-"));
		const fixtures = createSharedFixtureTracker();
		t.after(async () => {
			await fixtures.cleanup();
			dir.remove();
		});
		const cwd = dir.path;
		const rootSessionId = "root-1";
		const inventory = { socketDir: cwd, namespace: "" };
		const bin = makeFakeAgentBrowser(cwd, join(cwd, "calls"), 0);
		const pid = await fixtures.spawnFakeDaemonProcess(bin);
		const live = buildFreshSessionName(rootSessionId);
		const dead = buildFreshSessionName(rootSessionId);
		writeFileSync(join(cwd, `${live}.pid`), String(pid));
		const runtime = initRuntime({});
		const options = {
			runtime,
			rootSessionId,
			freshKey: "fresh",
			inventory,
			cwd,
			env: createIsolatedTestEnv({ PI_AGENT_BROWSER_BIN: bin }),
			parsed: parseArgv(["get", "title"]),
		};
		const controller = new AbortController();
		const caller = coalesceFreshVerification({ ...options, signal: controller.signal }, live);
		const peer = coalesceFreshVerification(options, live);
		const closing = coalesceFreshVerification({ ...options, parsed: parseArgv(["close"]) }, dead);
		controller.abort();
		await Promise.all([
			assert.rejects(caller, { name: "AbortError" }),
			peer.then((name) => assert.equal(name, live)),
			closing.then((name) => assert.equal(name, undefined)),
		]);
	},
);

await it(
	"refuses to reuse or close a fresh daemon when its identity cannot be read",
	{ skip: process.platform === "win32" },
	async (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-fresh-unknown-"));
		const rootSessionId = "root-1";
		const name = buildFreshSessionName(rootSessionId);
		writeFileSync(join(dir.path, `${name}.pid`), String(process.pid));
		// Exercise the ps-based identity probe with ps unavailable, without changing the host PATH.
		t.mock.property(process, "platform", "darwin");
		const runtime = initRuntime({});
		const options = {
			runtime,
			rootSessionId,
			freshKey: "fresh",
			inventory: { socketDir: dir.path, namespace: "" },
			cwd: dir.path,
			env: createIsolatedTestEnv({ PATH: dir.path }),
		};
		for (const args of [["get", "title"], ["close"]]) {
			await assert.rejects(
				coalesceFreshVerification({ ...options, parsed: parseArgv(args) }, name),
				/Cannot verify browser daemon PID \d+; retry the command\./u,
			);
		}
		assert.equal(runtime.activeFreshSessions.size, 0);
	},
);

await it(
	"uses saved fresh approvals only from the same session namespace and machine",
	{ skip: process.platform === "win32" },
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-fresh-approval-"));
		const env = createIsolatedTestEnv({ PI_AGENT_BROWSER_PROFILE_ROOT: dir.path });
		const machine = getLocalMachineId(env);
		const inventory = { socketDir: join(dir.path, "sock"), namespace: "ns" };
		const rootSessionId = "root-apr";
		const saved = buildFreshSessionName(rootSessionId);
		const marker = scopedMarkerPath(saved, inventory, env);
		mkdirSync(join(dir.path, ".pi-tabs"), { recursive: true });
		// A legacy daemon marker can be opened by its ledger name but cannot match an inventory scan.
		writeSessionMarker(marker, {
			daemonOnly: true,
			owners: [process.pid],
			machineId: machine,
			pendingApproval: { id: "apr-1", action: "click", daemonPid: process.pid },
		});

		const args = ["confirm", "apr-1"];
		for (const [sessionNamespace, lastMachineId, expected] of [
			["sess-a", machine, saved],
			["sess-b", machine, undefined],
			["sess-a", "foreign-machine-id", undefined],
		] as const) {
			const ledger = new LogicalLedger({}, env);
			ledger.publish({
				version: 1,
				rootId: rootSessionId,
				sessionNamespace,
				mode: "shared",
				routeGeneration: 1,
				activeFreshSession: saved,
				lastMachineId,
				surfaceGating: { projectTrusted: false, searchVisible: false },
			});
			const resolved = resolveFreshCallState({
				params: { args },
				parsed: parseArgv(args),
				rootSessionId,
				sessionId: "sess-a",
				runtime: initRuntime({ ledger }),
				freshKey: "fresh",
				inventory,
				env,
				rootMarker: undefined,
			});
			assert.equal(resolved.managedFreshSession, expected);
		}
	},
);
