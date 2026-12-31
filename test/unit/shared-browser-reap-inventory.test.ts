import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	closeSharedAttachedSession,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { createIsolatedTestEnv } from "../helpers.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

await it("keeps first-use locks and markers separate for the same root in different runtime directories", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-inventory-scope-"));
	const cwd = dir.path;
	const { promise: bothEntered, resolve } = Promise.withResolvers<undefined>();
	const release = () => resolve(undefined);
	const signal = AbortSignal.timeout(2_500);
	const sessionName = "same-root";
	let entered = 0;
	const run = (name: string) => {
		const env = createIsolatedTestEnv({
			HOME: cwd,
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			XDG_RUNTIME_DIR: join(cwd, name),
		});
		return withSharedSessionOwner(
			{
				sessionName,
				cwd,
				env,
				ownerPid: process.pid,
				config: { mode: "shared", idleTimeoutMs: 0 },
				signal,
			},
			async ({ path }) => {
				if (++entered === 2) {
					release();
				}
				await bothEntered;
				return path;
			},
		);
	};
	signal.addEventListener("abort", release, { once: true });
	const [one, two] = await Promise.allSettled([run("one"), run("two")]);
	signal.removeEventListener("abort", release);
	signal.throwIfAborted();
	assert.equal(one.status, "fulfilled");
	assert.equal(two.status, "fulfilled");
	assert.notEqual(one.value, two.value);
	assert.equal(readSessionMarker(one.value)?.socketDir, join(cwd, "one", "agent-browser"));
	assert.equal(readSessionMarker(two.value)?.socketDir, join(cwd, "two", "agent-browser"));
});

await it("only releases legacy unscoped markers from their original inventory", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-legacy-inventory-"));
	const cwd = dir.path;
	const sessionName = "old-session";
	const env = createIsolatedTestEnv({
		HOME: cwd,
		XDG_RUNTIME_DIR: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
	});
	const socketDir = join(cwd, "custom");
	const custom = { ...env, AGENT_BROWSER_NAMESPACE: "work", AGENT_BROWSER_SOCKET_DIR: socketDir };
	mkdirSync(join(cwd, ".pi-tabs"));
	const path = join(cwd, ".pi-tabs", `${sessionName}.json`);
	const close = (inventory: NodeJS.ProcessEnv) =>
		closeSharedAttachedSession({ sessionName, cwd, env: inventory });
	const base = { sessionName, daemonOnly: true as const, owners: [process.pid] };
	writeSessionMarker(path, { ...base, socketDir, namespace: "work" });
	for (const inventory of [
		env,
		{ ...custom, AGENT_BROWSER_NAMESPACE: "other" },
		{ ...custom, AGENT_BROWSER_SOCKET_DIR: cwd },
	]) {
		await close(inventory);
		assert.ok(existsSync(path));
	}
	await close(custom);
	assert.equal(existsSync(path), false);
	writeSessionMarker(path, base);
	await close(custom);
	assert.ok(existsSync(path));
	await close(env);
	assert.equal(existsSync(path), false);
});

await it(
	"disconnects abandoned readers and attached daemons in the recorded inventory from another cwd",
	{ skip: process.platform === "win32" },
	async (t) => {
		const fixtures = createSharedFixtureTracker();
		const dir = mkdtempDisposableSync(join(tmpdir(), "piab-reap-inventory-"));
		t.after(async () => {
			try {
				await fixtures.cleanup();
			} finally {
				dir.remove();
			}
		});
		const cwd = dir.path;
		const log = join(cwd, "calls");
		const bin = join(cwd, "agent-browser-inventory");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
${FAKE_DAEMON}
require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify([process.env.AGENT_BROWSER_NAMESPACE,process.env.AGENT_BROWSER_SOCKET_DIR])+"\\n");
console.log(JSON.stringify({success:true,data:{closed:true}}));
`,
			{ mode: 0o755 },
		);
		const pid = await fixtures.spawnFakeDaemonProcess(bin);
		const socketDir = join(cwd, "sockets");
		const env = createIsolatedTestEnv({
			HOME: cwd,
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			AGENT_BROWSER_SOCKET_DIR: "sockets",
			AGENT_BROWSER_NAMESPACE: "other",
		});
		const inventory = join(socketDir, "namespaces", "other", "run");
		mkdirSync(inventory, { recursive: true });
		mkdirSync(join(cwd, ".pi-tabs"));
		const markerPaths = ["reader", "attached"].map((sessionName) => {
			writeFileSync(join(inventory, `${sessionName}.pid`), String(pid));
			const path = sessionPath(sessionName, cwd, env);
			const record = { sessionName, owners: [], socketDir, namespace: "other" };
			writeSessionMarker(
				path,
				sessionName === "reader"
					? { ...record, daemonOnly: true }
					: {
							...record,
							port: 9222,
							browserId: "/devtools/browser/fixture",
							profileDir: join(cwd, "profile"),
							hostSession: "pi-shared-browser",
						},
			);
			return path;
		});
		await closeSharedAttachedSession({
			sessionName: "elsewhere",
			cwd: inventory,
			env: { ...env, AGENT_BROWSER_NAMESPACE: "current" },
		});
		assert.deepEqual(
			readFileSync(log, "utf8").trim().split("\n"),
			Array(2).fill(JSON.stringify(["other", socketDir])),
		);
		assert.ok(markerPaths.every((path) => !existsSync(path)));
	},
);
