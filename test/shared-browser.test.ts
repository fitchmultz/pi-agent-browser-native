import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	clearSharedBrowserCache,
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSessionAttachedToSharedHost,
	ensureSharedHost,
} from "../extensions/agent-browser/lib/shared-browser.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function startMockCdpServer(): Promise<{ server: Server; port: number }> {
	const server = createServer((req, res) => {
		if (req.url === "/json/version") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					Browser: "Brave/158",
					webSocketDebuggerUrl: "ws://127.0.0.1/devtools/browser",
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	return { server, port: (server.address() as AddressInfo).port };
}

function makeFakeAgentBrowser(dir: string, logPath: string, cdpPort: number): string {
	const bin = join(dir, "fake-agent-browser");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");

const profileIdx = args.indexOf("--profile");
if (profileIdx !== -1 && args.includes("open")) {
	const pdir = args[profileIdx + 1];
	fs.mkdirSync(pdir, { recursive: true });
	fs.writeFileSync(path.join(pdir, "DevToolsActivePort"), "${cdpPort}\\n/devtools/browser\\n");
	console.log(JSON.stringify({ success: true, data: { url: "about:blank" }, error: null }));
	process.exit(0);
}
if (args.includes("session") && args.includes("info")) {
	const active = process.env.FAKE_DAEMON_ACTIVE === "1";
	console.log(JSON.stringify({ success: true, data: { active, runtime: active ? { browserLaunched: true } : null } }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("new")) {
	console.log(JSON.stringify({ success: true, data: { tabId: "t2", targetId: "T2", url: "about:blank" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("close")) {
	console.log(JSON.stringify({ success: true, data: { closed: true }, error: null }));
	process.exit(0);
}
if (args.includes("close")) {
	console.log(JSON.stringify({ success: true, data: { closed: true }, error: null }));
	process.exit(0);
}
console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
`;
	writeFileSync(bin, script);
	chmodSync(bin, 0o755);
	return bin;
}

afterEach(async () => {
	clearSharedBrowserCache();
	const toClose = servers.splice(0, servers.length);
	await Promise.all(toClose.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

describe("shared persistent browser orchestration", () => {
	it("launches host once, fast-paths subsequent calls, allocates private pinned tabs, and closes only agent tab", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-shared-unit-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const { port } = await startMockCdpServer();
		const fakeBin = makeFakeAgentBrowser(dir, logPath, port);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_AGENT_BROWSER_BIN: fakeBin,
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
		};
		const config = { mode: "shared" as const, idleTimeoutMs: 60_000 };

		const host1 = await ensureSharedHost({ config, cwd: dir, env });
		assert.equal(host1.port, port);
		assert.equal(host1.hostSession, "pi-shared-browser");

		const callsAfterLaunch = readFileSync(logPath, "utf8").trim().split("\n").length;

		// Second call hits fast path (DevToolsActivePort + /json/version) with ZERO subprocesses.
		const host2 = await ensureSharedHost({ config, cwd: dir, env });
		assert.equal(host2.port, port);
		assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterLaunch);

		// First attach opens a new pinned tab on the shared CDP port with `--idle-timeout 0`.
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env,
		});
		const callsAfterAttach = readFileSync(logPath, "utf8").trim().split("\n");
		assert.ok(
			callsAfterAttach.some(
				(line) =>
					line.includes(`"--cdp","${port}"`) &&
					line.includes('"--pin-tab"') &&
					line.includes('"--idle-timeout","0"'),
			),
		);

		// Second attach in same process hits cache with zero spawns.
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env,
		});
		assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterAttach.length);

		// If the recorded daemon PID is dead, reattach closes the recorded orphan targetId via the
		// live host session (never sending `tab close` to the dead session, which would launch a throwaway browser).
		clearSharedBrowserCache();
		writeFileSync(
			join(host1.profileDir, ".pi-tabs", "pi-root-dead.json"),
			JSON.stringify({ port, pid: 99_999_999, targetId: "T_ORPHAN", updatedAt: Date.now() }),
		);
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-dead",
			host: host1,
			cwd: dir,
			env,
		});
		const callsAfterDeadReattach = readFileSync(logPath, "utf8").trim().split("\n");
		const reattachCalls = callsAfterDeadReattach.slice(callsAfterAttach.length);
		const hostTabCloseIdx = reattachCalls.findIndex(
			(l) => l.includes(`"${host1.hostSession}"`) && l.includes('"tab","close","T_ORPHAN"'),
		);
		const tabNewIdx = reattachCalls.findIndex(
			(l) => l.includes('"pi-root-dead"') && l.includes('"--pin-tab"') && l.includes('"tab","new"'),
		);
		assert.ok(
			hostTabCloseIdx >= 0,
			"dead-daemon reattach must close recorded orphan targetId through the live host",
		);
		assert.ok(
			!reattachCalls.some((l) => l.includes('"pi-root-dead"') && l.includes('"tab","close"')),
			"dead-daemon reattach must never send tab close to the dead session",
		);
		assert.ok(
			tabNewIdx > hostTabCloseIdx,
			"reattach must open new pinned tab after closing orphan",
		);

		// Defense-in-depth detector matches upstream 0.45.0 `data.lifecycle`:
		// healthy reused attached sessions report `browserLaunched: true, launched: false, reused: true`,
		// and intentional relaunches report `relaunchedBrowser: true`.
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				JSON.stringify({
					success: true,
					data: {
						lifecycle: {
							effectiveLaunch: { browserLaunched: true, engine: "chrome" },
							launched: false,
							reused: true,
						},
						title: "",
					},
					error: null,
				}),
			),
			false,
		);
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				JSON.stringify({
					success: true,
					data: {
						lifecycle: {
							effectiveLaunch: { browserLaunched: true, engine: "chrome" },
							launched: true,
							reused: false,
							relaunchedBrowser: true,
						},
						title: "ProbeTitle",
					},
					error: null,
				}),
			),
			false,
		);
		assert.equal(
			didUnexpectedlyLaunchLocalBrowser(
				JSON.stringify({
					success: true,
					data: {
						lifecycle: {
							effectiveLaunch: { browserLaunched: true, engine: "chrome" },
							launched: true,
							reused: false,
						},
						title: "",
					},
					error: null,
				}),
			),
			true,
		);

		// Simulated subagent (cleared in-memory cache, active daemon) reuses parent's tab via marker + session info!
		clearSharedBrowserCache();
		await ensureSessionAttachedToSharedHost({
			sessionName: "pi-root-aaa",
			host: host1,
			cwd: dir,
			env: { ...env, FAKE_DAEMON_ACTIVE: "1" },
		});
		const callsAfterSubagent = readFileSync(logPath, "utf8").trim().split("\n");
		const subagentCalls = callsAfterSubagent.slice(callsAfterDeadReattach.length);
		assert.equal(subagentCalls.length, 1);
		assert.ok(subagentCalls[0]?.includes('"session","info"'));

		// Closing agent session closes ONLY its tab + daemon, NEVER pi-shared-browser.
		const closeRes = await closeSharedAttachedSession({
			sessionName: "pi-root-aaa",
			config,
			cwd: dir,
			env: { ...env, FAKE_DAEMON_ACTIVE: "1" },
		});
		assert.equal(closeRes.closed, true);
		const closeCalls = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.slice(callsAfterSubagent.length);
		assert.ok(closeCalls.some((l) => l.includes('"pi-root-aaa"') && l.includes('"tab","close"')));
		assert.ok(closeCalls.some((l) => l.includes('"pi-root-aaa"') && l.includes('"close"')));
		assert.ok(!closeCalls.some((l) => l.includes('"pi-shared-browser"')));
	});
});
