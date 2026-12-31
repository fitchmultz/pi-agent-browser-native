import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { initRuntime, runManaged } from "../../extensions/agent-browser/lib/managed-sessions.js";
import {
	daemonInventory,
	buildRootSessionName,
} from "../../extensions/agent-browser/lib/session.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import { stopSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { reapDeadTabMarkers } from "../../extensions/agent-browser/lib/shared-reap.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	getOwnedTargets,
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { createIsolatedTestEnv } from "../helpers.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

await it("keeps a managed lease registered with the caller's machine ID", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-reap-machine-"));
	const cwd = dir.path;
	const env = createIsolatedTestEnv({
		AGENT_BROWSER_SOCKET_DIR: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		PI_AGENT_BROWSER_MACHINE_ID: "reap-test-machine",
	});
	const root = "reap-machine-id";
	const sessionName = buildRootSessionName(root);
	const path = sessionPath(sessionName, cwd, env);
	await runManaged(
		{
			runtime: initRuntime({}),
			inventory: daemonInventory(cwd, env),
			sessionName,
			ownerPid: process.pid,
			sessionId: root,
			isClose: false,
			root,
			env,
		},
		async () => ({
			proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
		}),
	);
	const registered = readSessionMarker(path);
	assert.ok(registered !== undefined);
	assert.equal(
		registered.leases?.some((lease) => lease.pid === process.pid),
		true,
	);
	assert.equal(registered.machineId, "reap-test-machine");
	await reapDeadTabMarkers({
		cwd,
		env,
		callbacks: {
			closeRecordedTarget: async () => assert.fail("live tab must not be closed"),
			inspectActiveDaemonPid: async () => assert.fail("live daemon must not be inspected"),
			disconnectDaemon: async () => assert.fail("live daemon must not be disconnected"),
		},
	});
	assert.deepEqual(readSessionMarker(path), registered);
});

await it(
	"reaps an attached tab owned by a recycled PID but preserves a live unstamped owner",
	{ skip: process.platform === "win32" },
	async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-recycled-reap-"));
		const cwd = dir.path;
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			AGENT_BROWSER_SOCKET_DIR: cwd,
		});
		mkdirSync(join(cwd, ".pi-tabs"));
		const recycled = sessionPath("recycled", cwd, env);
		const legacy = sessionPath("legacy", cwd, env);
		const attached = {
			port: 9222,
			browserId: "/devtools/browser/fixture",
			profileDir: join(cwd, "profile"),
			hostSession: "pi-shared-browser",
			owners: [process.pid],
			sharedOwners: [process.pid],
		};
		writeSessionMarker(recycled, {
			...attached,
			ownerCreationTimes: { [process.pid]: "previous-process" },
			sharedClaims: [{ pid: process.pid, sessionId: "root" }],
			ownedTargetIds: ["recycled-tab"],
		});
		writeSessionMarker(legacy, { ...attached, ownedTargetIds: ["legacy-tab"] });
		const closed: string[] = [];
		await reapDeadTabMarkers({
			cwd,
			env,
			callbacks: {
				async closeRecordedTarget(record) {
					closed.push(...getOwnedTargets(record));
					return { closed: true };
				},
				inspectActiveDaemonPid: async () => ({ status: "dead" }),
				disconnectDaemon: async () => assert.fail("no daemon to disconnect"),
			},
		});
		assert.deepEqual(closed, ["recycled-tab"]);
		assert.equal(existsSync(recycled), false);
		assert.ok(existsSync(legacy));
	},
);

await it(
	"retains unverified and approval-pending daemons until close succeeds",
	{ skip: process.platform === "win32" },
	async (t) => {
		const fixtures = createSharedFixtureTracker();
		const cwd = mkdtempDisposableSync(join(tmpdir(), "piab-daemon-close-"));
		t.after(async () => {
			try {
				await fixtures.cleanup();
			} finally {
				cwd.remove();
			}
		});
		const dir = cwd.path;
		const log = join(dir, "calls");
		const bin = join(dir, "agent-browser-close");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
${FAKE_DAEMON}
require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv.join(" ")+"\\n");
console.log(JSON.stringify({success:true,data:process.env.CONFIRM?{confirmation_required:true,confirmation_id:"id",action:"close"}:{closed:true}}));
`,
			{ mode: 0o755 },
		);
		const pid = await fixtures.spawnFakeDaemonProcess(bin);
		const env = createIsolatedTestEnv({
			HOME: dir,
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			AGENT_BROWSER_SOCKET_DIR: dir,
			CONFIRM: "1",
		});
		const sessionName = "pi-root-retry";
		const marker = sessionPath(sessionName, dir, env);
		mkdirSync(join(dir, ".pi-tabs"));
		writeSessionMarker(marker, { sessionName, daemonOnly: true, owners: [] });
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
		await closeSharedAttachedSession({ ...options, sessionName: "elsewhere" });
		assert.ok(existsSync(marker));

		const config = { mode: "shared" as const, idleTimeoutMs: 0 };
		mkdirSync(join(dir, "profile"));
		const hold = join(dir, "profile", ".pi-headed-hold.json");
		writeFileSync(hold, "");
		writeFileSync(join(dir, "pi-shared-browser.pid"), String(pid));
		await assert.rejects(stopSharedHost({ cwd: dir, env, config }), /confirmation_required/u);
		assert.ok(existsSync(hold));
		delete env["CONFIRM"];
		assert.equal((await closeSharedAttachedSession(options)).closed, true);
		assert.equal(existsSync(marker), false);
		await stopSharedHost({ cwd: dir, env, config });
		assert.equal(existsSync(hold), false);
		assert.match(readFileSync(log, "utf8"), /pi-shared-browser close/u);
	},
);
