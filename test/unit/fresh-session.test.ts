import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgv } from "../../src/portable/argv.js";
import {
	coalesceFreshVerification,
	resolveFreshCallState,
} from "../../extensions/agent-browser/lib/fresh-session.js";
import { LogicalLedger } from "../../extensions/agent-browser/lib/logical-ledger.js";
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
import type { BrowserToolRuntime } from "../../extensions/agent-browser/lib/managed-sessions.js";
import { buildFreshSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	scopedMarkerPath,
	type DaemonInventory,
} from "../../extensions/agent-browser/lib/shared-session.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { createIsolatedTestEnv } from "../helpers.js";

nodeIt(
	"coalesceFreshVerification keys probes by freshKey+name, races AbortSignal without cancelling peers, and throws on unknown daemon for non-close calls",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-fresh-verify-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const socketDir = join(dir, "sockets");
		mkdirSync(socketDir, { recursive: true });
		const start = "Tue Jan  1 01:02:03 2030";
		const ps = join(dir, "ps");
		const livePid = 987_301;
		const deadPid = 987_302;
		const unknownPid = 987_303;
		writeFileSync(
			ps,
			`#!/bin/sh
case "$*" in
  *"-p ${livePid} "*)
    sleep 0.25
    printf '%s /usr/local/bin/agent-browser daemon\\n' '${start}'
    exit 0
    ;;
  *"-p ${unknownPid} "*)
    exit 1
    ;;
esac
exit 1
`,
			{ mode: 0o755 },
		);
		t.mock.property(process, "platform", "darwin");
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			assert.equal(signal, 0);
			if (candidate === livePid || candidate === unknownPid) {
				return true;
			}
			throw Object.assign(new Error("No such process"), { code: "ESRCH" });
		});

		const env = createIsolatedTestEnv({
			PATH: `${dir}:${process.env.PATH ?? ""}`,
			AGENT_BROWSER_SOCKET_DIR: socketDir,
		});
		const inventory: DaemonInventory = { socketDir, namespace: "" };
		const rootSessionId = "root-1";
		const freshLive = buildFreshSessionName(rootSessionId);
		const freshDead = buildFreshSessionName(rootSessionId);
		const freshUnknown = buildFreshSessionName(rootSessionId);
		writeFileSync(join(socketDir, `${freshLive}.pid`), String(livePid));
		writeFileSync(join(socketDir, `${freshDead}.pid`), String(deadPid));
		writeFileSync(join(socketDir, `${freshUnknown}.pid`), String(unknownPid));

		// 1. Different session names under the same freshKey must not coalesce into one another's probe.
		const runtimeA: BrowserToolRuntime = { activeFreshSessions: new Map() };
		const parsedGet = parseArgv(["get", "title"]);
		const parsedClose = parseArgv(["close"]);
		const baseCtx = {
			runtime: runtimeA,
			rootSessionId,
			freshKey: "shared-key",
			inventory,
			cwd: dir,
			env,
		};
		const livePromise = coalesceFreshVerification({ ...baseCtx, parsed: parsedGet }, freshLive);
		const deadClosePromise = coalesceFreshVerification(
			{ ...baseCtx, parsed: parsedClose },
			freshDead,
		);
		assert.equal(await deadClosePromise, undefined, "dead close must not reuse live probe");
		assert.equal(await livePromise, freshLive, "live probe must resolve independently");

		// 2. Aborting one caller rejects it promptly while a peer sharing the same probe still resolves.
		const runtimeB: BrowserToolRuntime = { activeFreshSessions: new Map() };
		const ac = new AbortController();
		const abortedCaller = coalesceFreshVerification(
			{ ...baseCtx, runtime: runtimeB, parsed: parsedGet, signal: ac.signal },
			freshLive,
		);
		const peerCaller = coalesceFreshVerification(
			{ ...baseCtx, runtime: runtimeB, parsed: parsedGet },
			freshLive,
		);
		await sleep(30);
		ac.abort();
		await assert.rejects(abortedCaller, { name: "AbortError" });
		assert.equal(await peerCaller, freshLive);

		// 3. Unknown daemon status throws for non-close calls just like close calls.
		const runtimeC: BrowserToolRuntime = { activeFreshSessions: new Map() };
		await assert.rejects(
			coalesceFreshVerification({ ...baseCtx, runtime: runtimeC, parsed: parsedGet }, freshUnknown),
			/Cannot verify browser daemon PID 987303; retry the command\./u,
		);
		await assert.rejects(
			coalesceFreshVerification(
				{ ...baseCtx, runtime: runtimeC, parsed: parsedClose },
				freshUnknown,
			),
			/Cannot verify browser daemon PID 987303; retry the command\./u,
		);
		assert.equal(runtimeC.activeFreshSessions?.size, 0);
	},
);

nodeIt(
	"findFreshApprovalSession gates ledger activeFreshSession by namespace and machine and avoids re-reading checked markers",
	{ skip: process.platform === "win32" },
	(t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-fresh-approval-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const env = createIsolatedTestEnv({ PI_AGENT_BROWSER_PROFILE_ROOT: dir });
		const inventory: DaemonInventory = { socketDir: join(dir, "sock"), namespace: "ns" };
		const rootSessionId = "root-apr";
		const ledgerFresh = buildFreshSessionName(rootSessionId);
		const markerPath = scopedMarkerPath(ledgerFresh, inventory, env);
		mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
		// Omit sessionName/socketDir/namespace so only direct ledger lookup (not fallback scan) matches.
		writeSessionMarker(markerPath, {
			daemonOnly: true,
			owners: [process.pid],
			machineId: getLocalMachineId(),
			pendingApproval: { id: "apr-1", action: "click", daemonPid: process.pid },
		});

		const resolveWithLedger = (sessionNamespace: string, machineId: string) => {
			const ledger = new LogicalLedger({});
			ledger.current = {
				version: 1,
				rootId: rootSessionId,
				sessionNamespace,
				mode: "shared",
				routeGeneration: 1,
				activeFreshSession: ledgerFresh,
				lastMachineId: machineId,
				surfaceGating: { projectTrusted: false, searchVisible: false },
			};
			const runtime: BrowserToolRuntime = { ledger, activeFreshSessions: new Map() };
			return resolveFreshCallState({
				params: { args: ["confirm", "apr-1"] },
				parsed: parseArgv(["confirm", "apr-1"]),
				rootSessionId,
				sessionId: "sess-a",
				runtime,
				freshKey: "fk",
				inventory,
				env,
				rootMarker: undefined,
			});
		};

		// Matching namespace + local machine resolves the ledger fresh session.
		assert.equal(resolveWithLedger("sess-a", getLocalMachineId()).managedFreshSession, ledgerFresh);
		// Different sessionNamespace must NOT trust ledger activeFreshSession.
		assert.equal(resolveWithLedger("sess-b", getLocalMachineId()).managedFreshSession, undefined);
		// Cross-machine ledger state must NOT trust ledger activeFreshSession.
		assert.equal(resolveWithLedger("sess-a", "foreign-machine-id").managedFreshSession, undefined);

		// Fallback scan must not re-read marker files already checked via active/ledger lookup.
		const freshSessionUrl = new URL(
			"../../extensions/agent-browser/lib/fresh-session.ts",
			import.meta.url,
		).href;
		const argvUrl = new URL("../../src/portable/argv.ts", import.meta.url).href;
		const script = `import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs");
const origRead = fs.readFileSync;
const counts = new Map();
fs.readFileSync = function(path, ...rest) {
	const key = String(path);
	counts.set(key, (counts.get(key) ?? 0) + 1);
	return origRead.call(this, path, ...rest);
};
syncBuiltinESMExports();
const { resolveFreshCallState } = await import(${JSON.stringify(freshSessionUrl)});
const { parseArgv } = await import(${JSON.stringify(argvUrl)});
const runtime = { activeFreshSessions: new Map([["fk", ${JSON.stringify(ledgerFresh)}]]) };
resolveFreshCallState({
	params: { args: ["confirm", "missing-id"] },
	parsed: parseArgv(["confirm", "missing-id"]),
	rootSessionId: ${JSON.stringify(rootSessionId)},
	sessionId: "sess-a",
	runtime,
	freshKey: "fk",
	inventory: ${JSON.stringify(inventory)},
	env: ${JSON.stringify(env)},
	rootMarker: undefined,
});
process.stdout.write(String(counts.get(${JSON.stringify(markerPath)}) ?? 0));
`;
		const res = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ cwd: process.cwd(), env, encoding: "utf8" },
		);
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout, "1", "already-checked marker file must only be read once");
	},
);
