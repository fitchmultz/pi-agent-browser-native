import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	utimesSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { buildRootSessionName } from "../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSessionAttachedToSharedHost,
	ensureSharedHost,
	openSharedAuthWindow,
} from "../extensions/agent-browser/lib/shared-browser.js";
import {
	closeServer,
	createTestExtensionContext,
	createTestExtensionHarness,
	listenOnLoopback,
	parseJsonRecord,
	type ShutdownTestHandler,
} from "./helpers.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function startMockCdpServer(): Promise<{
	server: Server;
	port: number;
	closedTargets: string[];
	failTarget: string | undefined;
}> {
	const closedTargets: string[] = [];
	const failState: { target: string | undefined } = { target: undefined };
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
		if (req.url === "/json/list") {
			res.end(
				JSON.stringify([
					{ type: "page", id: "T_ORPHAN" },
					{ type: "page", id: "T_FAIL" },
				]),
			);
			return;
		}
		if (req.method === "PUT" && req.url !== undefined && req.url.startsWith("/json/close/")) {
			const targetId = decodeURIComponent(req.url.slice("/json/close/".length));
			if (failState.target === targetId) {
				res.writeHead(500);
				res.end("Internal Error");
				return;
			}
			closedTargets.push(targetId);
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("Target is closing");
			return;
		}
		res.writeHead(404);
		res.end();
	});
	const port = await listenOnLoopback(server);
	servers.push(server);
	return {
		server,
		port,
		closedTargets,
		get failTarget() {
			return failState.target;
		},
		set failTarget(value: string | undefined) {
			failState.target = value;
		},
	};
}

function makeFakeAgentBrowser(dir: string, logPath: string, cdpPort: number): string {
	const bin = join(dir, "fake-agent-browser");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, backgroundEnv: process.env.AGENT_BROWSER_BACKGROUND }) + "\\n");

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
	console.log(JSON.stringify({ success: true, data: { active, pid: process.ppid, runtime: active ? { browserLaunched: true } : null } }));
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
	const toClose = servers.splice(0, servers.length);
	await Promise.all(toClose.map((s) => closeServer(s)));
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d !== undefined) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

nodeDescribe("shared persistent browser orchestration", () => {
	nodeIt(
		"holds a root tab across worker replacement and until the last live consumer quits",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-owner-"));
			tempDirs.push(cwd);
			const log = join(cwd, "calls.jsonl");
			const cdp = await startMockCdpServer();
			const env = {
				...process.env,
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
				PI_AGENT_BROWSER_BIN: makeFakeAgentBrowser(cwd, log, cdp.port),
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				PI_INTERCOM_ROOT_SESSION_ID: "",
				PI_INTERCOM_PARENT_SESSION_ID: "",
				PI_SUBAGENT_CHILD: "0",
			};
			const host = await ensureSharedHost({
				config: { mode: "shared", idleTimeoutMs: 0 },
				cwd,
				env,
			});
			const id = "working-session",
				sessionName = buildRootSessionName(id);
			const marker = join(cwd, ".pi-tabs", sessionName + ".json");
			function worker(): ShutdownTestHandler {
				const harness = createTestExtensionHarness();
				agentBrowserExtension(harness.pi, { env });
				const shutdown = harness.shutdownHandlers[0];
				assert.ok(shutdown !== undefined);
				return shutdown;
			}
			const root = await createTestExtensionContext(cwd, id, process.ppid);
			const child = await createTestExtensionContext(cwd, id);
			const attach = (pid: number) =>
				ensureSessionAttachedToSharedHost({ sessionName, host, cwd, env, ownerPid: pid });
			mkdirSync(join(cwd, ".pi-tabs"), { recursive: true });
			writeFileSync(marker, "{");
			writeFileSync(marker + ".lock", "");
			utimesSync(marker + ".lock", new Date(0), new Date(0));
			await Promise.all([attach(process.pid), attach(process.ppid)]);
			assert.equal(readFileSync(log, "utf8").split('"tab","new"').length - 1, 1);
			const readOwners = (): unknown[] => {
				const parsed = parseJsonRecord(readFileSync(marker, "utf8"));
				assert.ok(Array.isArray(parsed.owners));
				return parsed.owners;
			};
			const kept = async (event: Parameters<ShutdownTestHandler>[0]) => {
				await worker()(event, root);
				assert.deepEqual(new Set(readOwners()), new Set([process.pid, process.ppid]));
			};
			await kept({ type: "session_shutdown", reason: "reload" });
			await kept({ type: "session_shutdown", reason: "quit", disposition: "handoff" });
			await kept({ type: "session_shutdown", reason: "quit", disposition: "provisional" });
			await worker()({ type: "session_shutdown", reason: "quit", disposition: "release" }, root);
			assert.deepEqual(readOwners(), [process.pid]);
			assert.deepEqual(cdp.closedTargets, []);
			await worker()({ type: "session_shutdown", reason: "quit" }, child);
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(existsSync(marker), false);
			const daemonCloses = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.filter((line) => line.includes(sessionName) && line.includes('"close"'));
			assert.equal(daemonCloses.length, 1);
			assert.ok(daemonCloses[0] !== undefined && !daemonCloses[0].includes('"tab","close"'));
		},
	);

	nodeIt(
		"launches host once, fast-paths subsequent calls, allocates private pinned tabs, and closes only agent tab",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-unit-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const cdp = await startMockCdpServer();
			const { port } = cdp;
			const fakeBin = makeFakeAgentBrowser(dir, logPath, port);
			const { AGENT_BROWSER_BACKGROUND: _ignoredBg, ...cleanProcessEnv } = process.env;
			const env: NodeJS.ProcessEnv = {
				...cleanProcessEnv,
				AGENT_BROWSER_ARGS: "--disable-gpu",
				AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
				PI_AGENT_BROWSER_BIN: fakeBin,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
			};
			const config = { mode: "shared" as const, idleTimeoutMs: 60_000 };

			const host1 = await ensureSharedHost({ config, cwd: dir, env });
			assert.equal(host1.port, port);
			assert.equal(host1.hostSession, "pi-shared-browser");
			const launchLines = readFileSync(logPath, "utf8").trim().split("\n");
			assert.ok(launchLines.some((line) => line.includes('"--idle-timeout","60000"')));
			assert.ok(!launchLines.some((line) => line.includes('"--args"')));

			const callsAfterLaunch = readFileSync(logPath, "utf8").trim().split("\n").length;

			// Second call hits fast path (DevToolsActivePort + /json/version) with ZERO subprocesses.
			const host2 = await ensureSharedHost({ config, cwd: dir, env });
			assert.equal(host2.port, port);
			assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterLaunch);

			// First attach opens a new pinned tab on the shared CDP port with an explicit positive idle timeout.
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
						line.includes('"--idle-timeout","1800000"') &&
						line.includes('"backgroundEnv":"1"'),
				),
			);

			// A live recorded daemon avoids any subprocess on subsequent attaches.
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-aaa",
				host: host1,
				cwd: dir,
				env,
			});
			assert.equal(
				readFileSync(logPath, "utf8").trim().split("\n").length,
				callsAfterAttach.length,
			);

			// Recover a legacy profile-local marker after its daemon exits.
			mkdirSync(join(host1.profileDir, ".pi-tabs"), { recursive: true });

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
			assert.ok(
				!cdp.closedTargets.includes("T_ORPHAN"),
				"reattach must preserve the existing target",
			);
			assert.ok(
				!reattachCalls.some((l) => l.includes('"tab","close"')),
				"dead-daemon reattach must never spawn tab close against dead or uncached daemons",
			);
			assert.ok(
				reattachCalls.some(
					(l) =>
						l.includes('"pi-root-dead"') &&
						l.includes('"--pin-tab"') &&
						l.includes('"tab","T_ORPHAN"'),
				),
				"reattach must select the recorded tab",
			);

			// When CDP close fails on a live host, closeSharedAttachedSession reports closed:false and preserves marker.
			cdp.failTarget = "T_FAIL";
			const failMarkerPath = join(host1.profileDir, ".pi-tabs", "pi-root-fail.json");
			writeFileSync(
				failMarkerPath,
				JSON.stringify({ port, pid: 99_999_999, targetId: "T_FAIL", updatedAt: Date.now() }),
			);
			const failedClose = await closeSharedAttachedSession({
				sessionName: "pi-root-fail",
				config,
				cwd: dir,
				env,
			});
			assert.equal(failedClose.closed, false);
			assert.equal(
				existsSync(failMarkerPath),
				true,
				"marker must remain when live CDP close fails",
			);
			cdp.failTarget = undefined;

			// Closing a dead session while the host CDP port is down spawns ZERO subprocesses and cleans the stale marker.
			const downMarkerPath = join(host1.profileDir, ".pi-tabs", "pi-root-down.json");
			const unusedPortServer = createServer();
			const deadPort = await listenOnLoopback(unusedPortServer);
			await closeServer(unusedPortServer);
			writeFileSync(
				join(host1.profileDir, "DevToolsActivePort"),
				`${deadPort}\n/devtools/browser\n`,
			);
			writeFileSync(
				downMarkerPath,
				JSON.stringify({
					port: deadPort,
					pid: 99_999_999,
					targetId: "T_GONE",
					updatedAt: Date.now(),
				}),
			);
			const callsBeforeDownClose = readFileSync(logPath, "utf8").trim().split("\n").length;
			const downClose = await closeSharedAttachedSession({
				sessionName: "pi-root-down",
				config,
				cwd: dir,
				env,
			});
			assert.equal(downClose.closed, true);
			assert.equal(
				existsSync(downMarkerPath),
				false,
				"stale marker must be removed when host is down",
			);
			assert.equal(
				readFileSync(logPath, "utf8").trim().split("\n").length,
				callsBeforeDownClose,
				"closing a dead session when host is down must spawn zero subprocesses",
			);
			// Restore live DevToolsActivePort for remaining subtests.
			writeFileSync(join(host1.profileDir, "DevToolsActivePort"), `${port}\n/devtools/browser\n`);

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

			// A second consumer can reuse the recorded daemon without a subprocess.

			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-aaa",
				host: host1,
				cwd: dir,
				env: { ...env, FAKE_DAEMON_ACTIVE: "1" },
			});
			const callsAfterSubagent = readFileSync(logPath, "utf8").trim().split("\n");
			const subagentCalls = callsAfterSubagent.slice(callsAfterDeadReattach.length);
			assert.equal(subagentCalls.length, 0);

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
			assert.ok(!closeCalls.some((l) => l.includes('"tab","close"')));
			assert.ok(cdp.closedTargets.includes("T2"));
			assert.ok(closeCalls.some((l) => l.includes('"pi-root-aaa"') && l.includes('"close"')));
			assert.ok(!closeCalls.some((l) => l.includes('"pi-shared-browser"')));

			// Headed `/browser-auth` explicitly clears background mode so the sign-in window appears in front.
			const callsBeforeAuth = readFileSync(logPath, "utf8").trim().split("\n").length;
			await openSharedAuthWindow({
				config,
				cwd: dir,
				env: { ...env, AGENT_BROWSER_BACKGROUND: "1" },
				url: "https://example.com/login",
			});
			const authCalls = readFileSync(logPath, "utf8").trim().split("\n").slice(callsBeforeAuth);
			assert.ok(
				authCalls.some((l) => l.includes('"--headed"') && l.includes('"backgroundEnv":"0"')),
				"headed auth launch must pass AGENT_BROWSER_BACKGROUND=0",
			);

			// Shared attach respects `background: false` opt-out and explicit `AGENT_BROWSER_BACKGROUND=0`.
			const callsBeforeOptOut = readFileSync(logPath, "utf8").trim().split("\n").length;
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-optout",
				host: host1,
				cwd: dir,
				env,
				background: false,
			});
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-envzero",
				host: host1,
				cwd: dir,
				env: { ...env, AGENT_BROWSER_BACKGROUND: "0" },
			});
			const optOutCalls = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.slice(callsBeforeOptOut)
				.map((line) => parseJsonRecord(line));
			const optOutAttach = optOutCalls.find(
				(c) => Array.isArray(c.args) && c.args.includes("pi-root-optout") && c.args.includes("new"),
			);
			const envZeroAttach = optOutCalls.find(
				(c) =>
					Array.isArray(c.args) && c.args.includes("pi-root-envzero") && c.args.includes("new"),
			);
			assert.equal(optOutAttach?.backgroundEnv, undefined);
			assert.equal(envZeroAttach?.backgroundEnv, "0");
		},
	);
});
