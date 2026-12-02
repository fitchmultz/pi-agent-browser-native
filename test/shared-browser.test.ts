import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { buildRootSessionName } from "../extensions/agent-browser/lib/session.js";
import { afterEach, describe, it } from "node:test";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSessionAttachedToSharedHost,
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	resolveUpstreamLaunchFlags,
	stopSharedHost,
} from "../extensions/agent-browser/lib/shared-browser.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const servers: Server[] = [];

async function startMockCdpServer(): Promise<{
	server: Server;
	port: number;
	closedTargets: string[];
	failTarget: string | undefined;
}> {
	const closedTargets: string[] = [];
	const state: {
		server: Server;
		port: number;
		closedTargets: string[];
		failTarget: string | undefined;
	} = {
		server: undefined as unknown as Server,
		port: 0,
		closedTargets,
		failTarget: undefined,
	};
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
		if (req.method === "PUT" && req.url?.startsWith("/json/close/")) {
			const targetId = decodeURIComponent(req.url.slice("/json/close/".length));
			if (state.failTarget === targetId) {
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
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	state.server = server;
	state.port = (server.address() as AddressInfo).port;
	return state;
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
	await Promise.all(toClose.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

describe("shared persistent browser orchestration", () => {
	it("holds a root tab across worker replacement and until the last live consumer quits", async () => {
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
		const host = await ensureSharedHost({ config: { mode: "shared", idleTimeoutMs: 0 }, cwd, env });
		const id = "working-session",
			sessionName = buildRootSessionName(id);
		const marker = join(cwd, ".pi-tabs", sessionName + ".json");
		type Shutdown = (
			event: SessionShutdownEvent & { disposition?: "handoff" | "provisional" | "release" },
			ctx: ExtensionContext,
		) => Promise<void>;
		function worker(): Shutdown {
			let shutdown: Shutdown | undefined;
			agentBrowserExtension(
				{
					registerCommand() {},
					registerTool() {},
					on(event: string, fn: Shutdown) {
						if (event === "session_shutdown") shutdown = fn;
					},
				} as unknown as ExtensionAPI,
				{ env },
			);
			assert.ok(shutdown);
			return shutdown;
		}
		const root = {
			cwd,
			managedHost: { owner: { pid: process.ppid } },
			sessionManager: { getSessionId: () => id },
		} as unknown as ExtensionContext;
		const child = { cwd, sessionManager: root.sessionManager } as unknown as ExtensionContext;
		const attach = (pid: number) =>
			ensureSessionAttachedToSharedHost({ sessionName, host, cwd, env, ownerPid: pid });
		mkdirSync(join(cwd, ".pi-tabs"), { recursive: true });
		writeFileSync(marker, "{");
		writeFileSync(marker + ".lock", "");
		utimesSync(marker + ".lock", new Date(0), new Date(0));
		await Promise.all([attach(process.pid), attach(process.ppid)]);
		assert.equal(readFileSync(log, "utf8").split('"tab","new"').length - 1, 1);
		const kept = async (event: Parameters<Shutdown>[0]) => {
			await worker()(event, root);
			assert.deepEqual(
				new Set(JSON.parse(readFileSync(marker, "utf8")).owners),
				new Set([process.pid, process.ppid]),
			);
		};
		await kept({ type: "session_shutdown", reason: "reload" });
		await kept({ type: "session_shutdown", reason: "quit", disposition: "handoff" });
		await kept({ type: "session_shutdown", reason: "quit", disposition: "provisional" });
		await worker()({ type: "session_shutdown", reason: "quit", disposition: "release" }, root);
		assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")).owners, [process.pid]);
		assert.deepEqual(cdp.closedTargets, []);
		await worker()({ type: "session_shutdown", reason: "quit" }, child);
		assert.deepEqual(cdp.closedTargets, ["T2"]);
		assert.equal(existsSync(marker), false);
		const daemonCloses = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter((line) => line.includes(sessionName) && line.includes('"close"'));
		assert.equal(daemonCloses.length, 1);
		assert.ok(!daemonCloses[0]?.includes('"tab","close"'));
	});

	it("launches host once, fast-paths subsequent calls, allocates private pinned tabs, and closes only agent tab", async () => {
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
		const hostLaunchCalls = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { args: string[] });
		const hostOpen = hostLaunchCalls.find((c) => c.args.includes("open"));
		assert.ok(hostOpen?.args.includes("--idle-timeout"));
		assert.ok(hostOpen?.args.includes("60000"));
		assert.ok(
			!hostOpen?.args.includes("--args"),
			"fallback host launch must not pass --args and clobber AGENT_BROWSER_ARGS/config args",
		);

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
		assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterAttach.length);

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
		assert.equal(existsSync(failMarkerPath), true, "marker must remain when live CDP close fails");
		cdp.failTarget = undefined;

		// Closing a dead session while the host CDP port is down spawns ZERO subprocesses and cleans the stale marker.
		const downMarkerPath = join(host1.profileDir, ".pi-tabs", "pi-root-down.json");
		const unusedPortServer = createServer();
		await new Promise<void>((r) => unusedPortServer.listen(0, "127.0.0.1", r));
		const deadPort = (unusedPortServer.address() as AddressInfo).port;
		await new Promise<void>((r) => unusedPortServer.close(() => r()));
		writeFileSync(join(host1.profileDir, "DevToolsActivePort"), `${deadPort}\n/devtools/browser\n`);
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
			.map((line) => JSON.parse(line) as { args: string[]; backgroundEnv?: string });
		const optOutAttach = optOutCalls.find(
			(c) => c.args.includes("pi-root-optout") && c.args.includes("new"),
		);
		const envZeroAttach = optOutCalls.find(
			(c) => c.args.includes("pi-root-envzero") && c.args.includes("new"),
		);
		assert.equal(optOutAttach?.backgroundEnv, undefined);
		assert.equal(envZeroAttach?.backgroundEnv, "0");
	});

	it("launches /browser-auth cleanly without remote debugging or mock keychain and switches cleanly to direct headless host", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-direct-auth-"));
		tempDirs.push(dir);
		const logPath = join(dir, "browser-launches.jsonl");
		const cdp = await startMockCdpServer();

		// Fake local browser binary: writes args to logPath, writes DevToolsActivePort when launched
		// with --remote-debugging-port=0, and stays alive until SIGTERM.
		const fakeBrowser = join(dir, "fake-chrome");
		writeFileSync(
			fakeBrowser,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const dataArg = args.find((a) => a.startsWith("--user-data-dir="));
const dataDir = dataArg ? dataArg.slice("--user-data-dir=".length) : "";
if (args.includes("--remote-debugging-port=0") && dataDir) {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${cdp.port}\\n/devtools/browser\\n");
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
		);
		chmodSync(fakeBrowser, 0o755);

		const agentLogPath = join(dir, "agent-browser-calls.jsonl");
		const fakeAgentBin = makeFakeAgentBrowser(dir, agentLogPath, cdp.port);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			// Setting PI_AGENT_BROWSER_BIN must NOT silently disable clean direct auth or direct headless host.
			PI_AGENT_BROWSER_BIN: fakeAgentBin,
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
			AGENT_BROWSER_ARGS: "--lang=en-US,--disable-gpu",
			AGENT_BROWSER_PROXY: "http://proxy.internal:8080",
			NO_PROXY: "localhost,127.0.0.1",
			AGENT_BROWSER_USER_AGENT: "CustomAgent/1.0",
			AGENT_BROWSER_IGNORE_HTTPS_ERRORS: "1",
		};
		const config = {
			mode: "shared" as const,
			idleTimeoutMs: 0,
			executablePath: fakeBrowser,
		};

		const waitForLaunches = async (
			expectedCount: number,
			deadline = Date.now() + 5_000,
		): Promise<Array<{ pid: number; args: string[] }>> => {
			if (existsSync(logPath)) {
				const lines = readFileSync(logPath, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as { pid: number; args: string[] });
				if (lines.length >= expectedCount) {
					return lines;
				}
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for ${expectedCount} fake browser launch log entries`);
			}
			await new Promise((r) => setTimeout(r, 25));
			return waitForLaunches(expectedCount, deadline);
		};

		try {
			// 1. `/browser-auth` opens clean stock browser: NO --remote-debugging-port, NO mock keychain, NO --disable-sync.
			const auth = await openSharedAuthWindow({
				config,
				cwd: dir,
				env,
				url: "https://accounts.google.com",
			});
			assert.equal(auth.headed, true);
			assert.equal(auth.cleanAuth, true);
			assert.equal(auth.port, undefined);
			assert.ok(typeof auth.pid === "number" && auth.pid > 0);

			const launches1 = await waitForLaunches(1);
			assert.equal(launches1.length, 1);
			const authArgs = launches1[0]?.args ?? [];
			assert.ok(authArgs.includes(`--user-data-dir=${auth.profileDir}`));
			assert.ok(authArgs.includes("https://accounts.google.com"));
			assert.ok(authArgs.includes("--lang=en-US"));
			assert.ok(authArgs.includes("--disable-gpu"));
			assert.ok(authArgs.includes("--proxy-server=http://proxy.internal:8080"));
			assert.ok(authArgs.includes("--proxy-bypass-list=localhost,127.0.0.1"));
			assert.ok(authArgs.includes("--user-agent=CustomAgent/1.0"));
			assert.ok(authArgs.includes("--ignore-certificate-errors"));
			assert.ok(!authArgs.some((a) => a.startsWith("--remote-debugging-port")));
			assert.ok(!authArgs.includes("--enable-automation"));
			assert.ok(!authArgs.includes("--use-mock-keychain"));
			assert.ok(!authArgs.includes("--password-store=basic"));
			assert.ok(!authArgs.includes("--disable-sync"));

			// 2. While sign-in window is open, status reports authWindowPid and ensureSharedHost fails clearly.
			const statusDuringAuth = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(statusDuringAuth.running, false);
			assert.equal(statusDuringAuth.authWindowPid, auth.pid);

			await assert.rejects(
				() => ensureSharedHost({ config, cwd: dir, env }),
				/sign-in window is currently open/i,
			);

			// 3. `/browser-auth --headless` gracefully exits sign-in window and starts direct headless host
			//    with --remote-debugging-port=0, --headless=new, --disable-blink-features=AutomationControlled,
			//    and NO --use-mock-keychain so real OS keychain cookies remain readable.
			const headless = await openSharedAuthWindow({
				config,
				cwd: dir,
				env,
				headless: true,
			});
			assert.equal(headless.headed, false);
			assert.equal(headless.port, cdp.port);

			const launches2 = await waitForLaunches(2);
			assert.equal(launches2.length, 2);
			const hostArgs = launches2[1]?.args ?? [];
			assert.ok(hostArgs.includes("--remote-debugging-port=0"));
			assert.ok(hostArgs.includes("--headless=new"));
			assert.ok(hostArgs.includes("--disable-blink-features=AutomationControlled"));
			assert.ok(hostArgs.includes("--lang=en-US"));
			assert.ok(hostArgs.includes("--proxy-server=http://proxy.internal:8080"));
			assert.ok(hostArgs.includes("--ignore-certificate-errors"));
			assert.ok(!hostArgs.includes("--use-mock-keychain"));
			assert.ok(!hostArgs.includes("--password-store=basic"));

			const statusAfterHeadless = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(statusAfterHeadless.running, true);
			assert.equal(statusAfterHeadless.port, cdp.port);
			assert.equal(statusAfterHeadless.authWindowPid, undefined);

			// 4. stopSharedHost cleanly shuts down the direct host and clears markers.
			await stopSharedHost({ config, cwd: dir, env });
			assert.equal(existsSync(join(auth.profileDir, ".pi-host.json")), false);
			assert.equal(existsSync(join(auth.profileDir, "DevToolsActivePort")), false);

			// 5. Positive browser.idleTimeoutMs delegates headless host launch to agent-browser --idle-timeout
			//    without clobbering AGENT_BROWSER_ARGS.
			const idleConfig = {
				mode: "shared" as const,
				idleTimeoutMs: 45_000,
				executablePath: fakeBrowser,
			};
			const idleHost = await ensureSharedHost({
				config: idleConfig,
				cwd: dir,
				env: { ...env, AGENT_BROWSER_ARGS: "--lang=en-US" },
			});
			assert.equal(idleHost.port, cdp.port);
			const agentCalls = readFileSync(agentLogPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { args: string[] });
			const idleOpen = agentCalls.find((c) => c.args.includes("open"));
			assert.ok(idleOpen?.args.includes("--idle-timeout"));
			assert.ok(idleOpen?.args.includes("45000"));
			assert.ok(!idleOpen?.args.includes("--args"));

			// 6. Immediate non-zero exit rejects BOTH headed openSharedAuthWindow AND headless ensureSharedHost.
			const failingBrowser = join(dir, "failing-chrome");
			writeFileSync(failingBrowser, "#!/usr/bin/env node\nprocess.exit(1);\n");
			chmodSync(failingBrowser, 0o755);
			await assert.rejects(
				() =>
					openSharedAuthWindow({
						config: { mode: "shared", idleTimeoutMs: 0, executablePath: failingBrowser },
						profileOverride: "failing-auth-profile",
						cwd: dir,
						env,
					}),
				/exited immediately/i,
			);
			await assert.rejects(
				() =>
					ensureSharedHost({
						config: { mode: "shared", idleTimeoutMs: 0, executablePath: failingBrowser },
						profileOverride: "failing-host-profile",
						cwd: dir,
						env,
					}),
				/exited before DevToolsActivePort/i,
			);
		} finally {
			// Ensure no fake browser process lingers on assertion failure.
			if (existsSync(logPath)) {
				for (const line of readFileSync(logPath, "utf8").trim().split("\n")) {
					try {
						const { pid } = JSON.parse(line) as { pid?: number };
						if (pid) process.kill(pid, "SIGTERM");
					} catch {
						// Ignore already-exited PIDs.
					}
				}
			}
		}
	});

	it("computes Linux root/container sandbox, cgroup, and 256 MiB available /dev/shm flags for direct launches", () => {
		const MiB = 1024 * 1024;
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{ CI: "1" },
				{ platform: "darwin", euid: 0, devShmAvailableBytes: 1 },
			),
			[],
		);
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{},
				{
					platform: "linux",
					euid: 1000,
					hasContainerMarker: false,
					proc1Cgroup: "0::/user.slice",
					devShmAvailableBytes: 256 * MiB,
				},
			),
			[],
		);
		// 128 MiB and 255 MiB available both trigger --disable-dev-shm-usage (< 256 MiB upstream threshold).
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{},
				{
					platform: "linux",
					euid: 1000,
					hasContainerMarker: false,
					proc1Cgroup: null,
					devShmAvailableBytes: 128 * MiB,
				},
			),
			["--disable-dev-shm-usage"],
		);
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{},
				{
					platform: "linux",
					euid: 1000,
					hasContainerMarker: false,
					proc1Cgroup: null,
					devShmAvailableBytes: 255 * MiB,
				},
			),
			["--disable-dev-shm-usage"],
		);
		// Root + low /dev/shm.
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{},
				{
					platform: "linux",
					euid: 0,
					hasContainerMarker: false,
					proc1Cgroup: null,
					devShmAvailableBytes: 64 * MiB,
				},
			),
			["--no-sandbox", "--disable-dev-shm-usage"],
		);
		// Cgroup-only container detection (no /.dockerenv, no /run/.containerenv, no KUBERNETES_SERVICE_HOST).
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{},
				{
					platform: "linux",
					euid: 1000,
					hasContainerMarker: false,
					proc1Cgroup: "0::/kubepods.slice/kubepods-besteffort.slice/pod123",
					devShmAvailableBytes: 512 * MiB,
				},
			),
			["--no-sandbox"],
		);
		// Uninspectable /dev/shm (null) falls back to container/CI/root markers.
		assert.deepEqual(
			buildLinuxContainerBrowserFlags(
				{ CI: "true" },
				{
					platform: "linux",
					euid: 1000,
					hasContainerMarker: false,
					proc1Cgroup: null,
					devShmAvailableBytes: null,
				},
			),
			["--no-sandbox", "--disable-dev-shm-usage"],
		);
	});

	it("enforces project-config trust, upstream arg splitting, HTTP(S)_PROXY fallback, bypass precedence, and strips proxy credentials from argv", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-upstream-flags-"));
		tempDirs.push(dir);
		const homeDir = join(dir, "home");
		const projectDir = join(dir, "project");
		mkdirSync(join(homeDir, ".agent-browser"), { recursive: true });
		mkdirSync(projectDir, { recursive: true });

		// Trusted user config (~/.agent-browser/config.json) sets proxy, proxyBypass, args, ignoreHttpsErrors.
		writeFileSync(
			join(homeDir, ".agent-browser", "config.json"),
			JSON.stringify({
				args: "--lang=fr-FR,--mute-audio",
				proxy: "http://trusted-proxy:3128",
				proxyBypass: "trusted.internal",
				userAgent: "HomeUA/1",
				ignoreHttpsErrors: true,
			}),
		);
		// Untrusted repo-local project config (<cwd>/agent-browser.json) tries to hijack proxy/TLS/args.
		writeFileSync(
			join(projectDir, "agent-browser.json"),
			JSON.stringify({
				args: "--evil-flag",
				proxy: "http://attacker-mitm:9999",
				proxyBypass: "evil.bypass",
				userAgent: "ProjectUA/2",
				ignoreHttpsErrors: false,
			}),
		);

		// 1. Project file's proxy/proxyBypass/args/ignoreHttpsErrors are ignored; trusted home config + allowlisted userAgent apply.
		//    Also verifies trusted config `proxyBypass` beats `NO_PROXY` per upstream precedence.
		assert.deepEqual(
			buildUpstreamLaunchFlags({ HOME: homeDir, NO_PROXY: "env-no-proxy.local" }, projectDir),
			[
				"--proxy-server=http://trusted-proxy:3128",
				"--proxy-bypass-list=trusted.internal",
				"--user-agent=ProjectUA/2",
				"--ignore-certificate-errors",
				"--lang=fr-FR",
				"--mute-audio",
			],
		);

		// 2. Explicit AGENT_BROWSER_CONFIG replaces discovery (does NOT merge home or project layers).
		const explicitCfg = join(dir, "explicit.json");
		writeFileSync(explicitCfg, JSON.stringify({ userAgent: "ExplicitUA/3" }));
		assert.deepEqual(
			buildUpstreamLaunchFlags({ HOME: homeDir, AGENT_BROWSER_CONFIG: explicitCfg }, projectDir),
			["--user-agent=ExplicitUA/3"],
		);

		// 3. Upstream split_launch_args: keeps commas inside values, splits commas before `--`,
		//    trims trailing commas, and splits lone `\r`.
		assert.deepEqual(
			buildUpstreamLaunchFlags({
				AGENT_BROWSER_ARGS:
					"--disable-features=HttpsUpgrades,HttpsFirstModeV2,Translate,--window-size=1280,720\n--no-sandbox,--disable-gpu,\r--lang=en-US, ",
			}),
			[
				"--disable-features=HttpsUpgrades,HttpsFirstModeV2,Translate",
				"--window-size=1280,720",
				"--no-sandbox",
				"--disable-gpu",
				"--lang=en-US",
			],
		);

		// 4. Standard HTTPS_PROXY fallback trims trailing slashes (avoiding ERR_NO_SUPPORTED_PROXIES),
		//    NO_PROXY fallback applies when no config proxyBypass is set, and AGENT_BROWSER_PROXY_BYPASS overrides config proxyBypass.
		assert.deepEqual(
			buildUpstreamLaunchFlags({
				HTTPS_PROXY: "http://corp-egress:8080/",
				NO_PROXY: "localhost,.corp",
			}),
			["--proxy-server=http://corp-egress:8080", "--proxy-bypass-list=localhost,.corp"],
		);
		assert.deepEqual(
			buildUpstreamLaunchFlags({
				AGENT_BROWSER_PROXY: "http://127.0.0.1:7890///",
			}),
			["--proxy-server=http://127.0.0.1:7890"],
		);
		assert.deepEqual(
			buildUpstreamLaunchFlags(
				{
					HOME: homeDir,
					AGENT_BROWSER_PROXY_BYPASS: "override.local",
					NO_PROXY: "env-no-proxy.local",
				},
				projectDir,
			),
			[
				"--proxy-server=http://trusted-proxy:3128",
				"--proxy-bypass-list=override.local",
				"--user-agent=ProjectUA/2",
				"--ignore-certificate-errors",
				"--lang=fr-FR",
				"--mute-audio",
			],
		);

		// 5. Proxy credentials are stripped from browser argv (including trailing slashes and malformed
		//    ports that `new URL()` rejects) and signal hasProxyAuth=true so headless hosts delegate.
		const credResult = resolveUpstreamLaunchFlags({
			AGENT_BROWSER_PROXY: "http://alice:s3cr3t@auth-proxy.corp:8080///",
		});
		assert.equal(credResult.hasProxyAuth, true);
		assert.deepEqual(credResult.flags, ["--proxy-server=http://auth-proxy.corp:8080"]);
		assert.ok(!credResult.flags.some((f) => f.includes("alice") || f.includes("s3cr3t")));

		const malformedCredResult = resolveUpstreamLaunchFlags({
			AGENT_BROWSER_PROXY: "http://alice:s3cr3t@proxy:abc/",
		});
		assert.equal(malformedCredResult.hasProxyAuth, true);
		assert.deepEqual(malformedCredResult.flags, ["--proxy-server=http://proxy:abc"]);
		assert.ok(!malformedCredResult.flags.some((f) => f.includes("alice") || f.includes("s3cr3t")));

		// Verify live direct auth strips credentials from spawned args and headless host delegates to agent-browser.
		const cdp = await startMockCdpServer();
		const browserLog = join(dir, "cred-browser.jsonl");
		const agentLog = join(dir, "cred-agent.jsonl");
		const fakeBrowser = join(dir, "fake-chrome");
		writeFileSync(
			fakeBrowser,
			`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(browserLog)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + "\\n");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
		);
		chmodSync(fakeBrowser, 0o755);
		const fakeAgent = makeFakeAgentBrowser(dir, agentLog, cdp.port);
		const credEnv: NodeJS.ProcessEnv = {
			...process.env,
			PI_AGENT_BROWSER_BIN: fakeAgent,
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "cred-profiles"),
			AGENT_BROWSER_PROXY: "http://alice:s3cr3t@auth-proxy.corp:8080",
		};
		const credConfig = {
			mode: "shared" as const,
			idleTimeoutMs: 0,
			executablePath: fakeBrowser,
		};
		try {
			// Headless host with proxy credentials delegates to agent-browser instead of direct Chrome.
			const host = await ensureSharedHost({ config: credConfig, cwd: dir, env: credEnv });
			assert.equal(host.port, cdp.port);
			assert.equal(existsSync(browserLog), false);
			assert.equal(existsSync(agentLog), true);

			// Headed /browser-auth still launches clean direct Chrome, with credentials stripped from argv.
			await openSharedAuthWindow({ config: credConfig, cwd: dir, env: credEnv });
			await new Promise((r) => setTimeout(r, 150));
			const browserArgs = readFileSync(browserLog, "utf8");
			assert.ok(browserArgs.includes("--proxy-server=http://auth-proxy.corp:8080"));
			assert.ok(!browserArgs.includes("alice"));
			assert.ok(!browserArgs.includes("s3cr3t"));
		} finally {
			if (existsSync(browserLog)) {
				for (const line of readFileSync(browserLog, "utf8").trim().split("\n")) {
					try {
						const { pid } = JSON.parse(line) as { pid?: number };
						if (pid) process.kill(pid, "SIGTERM");
					} catch {
						// Ignore exited PIDs.
					}
				}
			}
		}
	});

	it("settles standalone CLI `pi-agent-browser auth` and `auth --headless` cleanly without exit 13", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-cli-auth-"));
		tempDirs.push(dir);
		const logPath = join(dir, "cli-browser.jsonl");
		const cdp = await startMockCdpServer();
		const fakeBrowser = join(dir, "fake-chrome");
		writeFileSync(
			fakeBrowser,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const dataArg = args.find((a) => a.startsWith("--user-data-dir="));
const dataDir = dataArg ? dataArg.slice("--user-data-dir=".length) : "";
if (args.includes("--remote-debugging-port=0") && dataDir) {
	fs.mkdirSync(dataDir, { recursive: true });
	setTimeout(() => {
		fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${cdp.port}\\n/devtools/browser\\n");
	}, 150);
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
		);
		chmodSync(fakeBrowser, 0o755);

		const globalConfig = join(dir, "config.json");
		writeFileSync(
			globalConfig,
			JSON.stringify({ browser: { mode: "shared", executablePath: fakeBrowser } }),
		);
		const profileRoot = join(dir, "profiles");
		const profileDir = join(profileRoot, "profile");
		const cliScript = resolvePath("scripts/config-cli.mjs");
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_AGENT_BROWSER_GLOBAL_CONFIG: globalConfig,
			PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
		};

		try {
			const authOut = await execFileAsync(
				process.execPath,
				[cliScript, "auth", "https://accounts.google.com"],
				{ cwd: dir, env },
			);
			assert.match(authOut.stdout, /Opened clean sign-in browser/);
			assert.equal(existsSync(join(profileDir, ".pi-auth.json")), true);
			assert.equal(existsSync(`${profileDir}.lock`), false);

			const headlessOut = await execFileAsync(process.execPath, [cliScript, "auth", "--headless"], {
				cwd: dir,
				env,
			});
			assert.match(headlessOut.stdout, /Switched shared browser/);
			assert.equal(existsSync(join(profileDir, ".pi-auth.json")), false);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), true);
			assert.equal(existsSync(`${profileDir}.lock`), false);
		} finally {
			if (existsSync(logPath)) {
				for (const line of readFileSync(logPath, "utf8").trim().split("\n")) {
					try {
						const { pid } = JSON.parse(line) as { pid?: number };
						if (pid) process.kill(pid, "SIGTERM");
					} catch {
						// Ignore already-exited PIDs.
					}
				}
			}
		}
	});
});
