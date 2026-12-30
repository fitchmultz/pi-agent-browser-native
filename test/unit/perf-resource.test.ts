import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { once } from "node:events";
import { watcherPid } from "../../extensions/agent-browser/lib/host-watch.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { LogicalLedger } from "../../extensions/agent-browser/lib/logical-ledger.js";
import {
	clearRootProfileSelectionIfMatches,
	readRootProfileSelection,
	syncRootProfileSelection,
	writeRootProfileSelection,
} from "../../extensions/agent-browser/lib/root-profile.js";
import { afterEach, beforeEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildSync } from "esbuild";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { resolveSharedProfileDir } from "../../extensions/agent-browser/lib/config.js";
import { parseArgv } from "../../src/portable/argv.js";
import { withDefaultIdleTimeoutEnv } from "../../extensions/agent-browser/lib/process.js";
import {
	matchesAgentBrowserDaemonProcess,
	probeProcess,
	readProcessCreationTimeSync,
} from "../../extensions/agent-browser/lib/process-identity.js";
import {
	buildRootSessionName,
	planSessionRoute,
} from "../../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	ensureSessionAttachedLocked,
	ensureSharedHost,
	stopSharedHost,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	daemonInventory,
	scopedMarkerPath,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import {
	reapDeadSessionsForEnsure,
	reapDeadTabMarkers,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import {
	markerPath,
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	listenOnLoopback,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server !== undefined) {
			await closeServer(server);
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

interface MockTarget {
	readonly id: string;
	readonly url?: string;
}

function decodeWsClientTextFrame(chunk: Buffer): string {
	if (chunk.length < 2) {
		return "";
	}
	const masked = (chunk[1] ?? 0) & 0x80;
	let payloadLen = (chunk[1] ?? 0) & 0x7f;
	let offset = 2;
	if (payloadLen === 126) {
		payloadLen = chunk.readUInt16BE(offset);
		offset += 2;
	}
	if (masked === 0 || chunk.length < offset + 4 + payloadLen) {
		return "";
	}
	const mask = chunk.subarray(offset, offset + 4);
	const payload = Buffer.alloc(payloadLen);
	for (let i = 0; i < payloadLen; i++) {
		payload[i] = (chunk[offset + 4 + i] ?? 0) ^ (mask[i % 4] ?? 0);
	}
	return payload.toString("utf8");
}

async function startCdpWithWsClose(
	initialTargets: readonly MockTarget[],
	onBrowserClose?: () => void,
): Promise<{
	readonly port: number;
	readonly closedTargets: string[];
	readonly browserCloseCalls: () => number;
	setTargets: (next: readonly MockTarget[]) => void;
}> {
	let targets = [...initialTargets];
	const closedTargets: string[] = [];
	let closeCalls = 0;

	const server = createServer((req, res) => {
		if (req.url === "/json/version") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					Browser: "Brave/Fixture",
					webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/perf-fixture`,
				}),
			);
			return;
		}
		if (req.url === "/json/list") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(targets.map((t) => ({ type: "page", ...t }))));
			return;
		}
		if (req.method === "PUT" && req.url?.startsWith("/json/close/") === true) {
			const id = decodeURIComponent(req.url.slice("/json/close/".length));
			closedTargets.push(id);
			targets = targets.filter((t) => t.id !== id);
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("Target is closing");
			return;
		}
		res.writeHead(404);
		res.end();
	});

	server.on("upgrade", (req, socket) => {
		const key = req.headers["sec-websocket-key"];
		if (typeof key !== "string") {
			socket.destroy();
			return;
		}
		const accept = createHash("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			[
				"HTTP/1.1 101 Switching Protocols",
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Accept: ${accept}`,
				"",
				"",
			].join("\r\n"),
		);
		socket.on("data", (chunk: Buffer) => {
			if (decodeWsClientTextFrame(chunk).includes("Browser.close")) {
				closeCalls += 1;
				onBrowserClose?.();
				socket.end();
			}
		});
	});

	const port = await listenOnLoopback(server);
	servers.push(server);
	return {
		port,
		closedTargets,
		browserCloseCalls: () => closeCalls,
		setTargets(next) {
			targets = [...next];
		},
	};
}

function makeFakeDirectChrome(dir: string, logPath: string, port: number): string {
	const bin = join(dir, "fake-direct-chrome");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const dataArg = args.find((a) => a.startsWith("--user-data-dir="));
const dataDir = dataArg ? dataArg.slice("--user-data-dir=".length) : "";
if (args.includes("--remote-debugging-port=0") && dataDir) {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${port}\\n/devtools/browser/perf-fixture\\n");
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
	);
	chmodSync(bin, 0o755);
	return bin;
}

async function waitUntil(condition: () => boolean, timeout = 2500): Promise<void> {
	const until = Date.now() + timeout;
	while (!condition()) {
		if (Date.now() >= until) {
			assert.fail("Timed out waiting for browser cleanup");
		}
		await sleep(15);
	}
}

function stopFixture(pid: number | undefined): void {
	if (pid !== undefined && probeProcess(pid) === "live") {
		process.kill(pid, "SIGTERM");
	}
}

nodeDescribe("direct shared host cleanup", { skip: process.platform === "win32" }, () => {
	for (const change of ["update", "uninstall"]) {
		nodeIt(`retires the detached watcher after a Pi Git package ${change}`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-watch-git-"));
			tempDirs.push(dir);
			const name = "pi-agent-browser-native";
			const live = join(dir, name);
			const generation = mkdtempSync(join(dir, ".pi-git-"));
			const ready = join(dir, "reaped");
			const owner = markerPath(dir, "watch");
			mkdirSync(join(dir, ".pi-tabs"));
			writeFileSync(owner, JSON.stringify({ profileDir: dir, owners: [process.pid] }));
			function install(root: string): void {
				mkdirSync(`${root}.state`);
				writeFileSync(join(`${root}.state`, "owner"), name);
				mkdirSync(join(root, "scripts"));
				mkdirSync(join(root, "dist", "cli"), { recursive: true });
				writeFileSync(join(root, "dist", "cli", "config.js"), "");
				writeFileSync(
					join(root, "scripts", "config-cli.mjs"),
					`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ready)}, process.argv[2]);`,
				);
				symlinkSync(basename(root), live);
			}
			install(generation);
			const entry = "dist/extensions/agent-browser/watch.mjs";
			buildSync({
				stdin: {
					resolveDir: process.cwd(),
					contents: `import { startHostWatch } from "./extensions/agent-browser/lib/host-watch.ts";
startHostWatch({profileDir: process.cwd(), cwd: process.cwd(), hostSession: "watch",
env: process.env, intervalMs: 30, graceMs: 90}, process.ppid);`,
				},
				bundle: true,
				format: "esm",
				platform: "node",
				outfile: join(generation, entry),
			});
			execFileSync(process.execPath, [join(live, entry)], {
				cwd: dir,
				env: createIsolatedTestEnv({ HOME: dir, PI_AGENT_BROWSER_PROFILE_ROOT: dir }),
			});
			const watcher = watcherPid(dir);
			assert.ok(watcher !== undefined);
			try {
				rmSync(live);
				if (change === "update") {
					install(mkdtempSync(join(dir, ".pi-git-")));
				}
				rmSync(generation, { recursive: true });
				writeFileSync(owner, JSON.stringify({ profileDir: dir, owners: [] }));
				await waitUntil(() => probeProcess(watcher) === "dead");
				if (change === "update") {
					assert.equal(readFileSync(ready, "utf8"), "_reap-host");
				} else {
					assert.equal(existsSync(ready), false);
				}
			} finally {
				stopFixture(watcher);
			}
		});
	}

	nodeIt(
		"never starts a close-confirmation daemon on a cold direct launch and stops the sleeping watcher on clean shutdown",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-watch-clean-"));
			tempDirs.push(dir);
			const profile = join(dir, "profile"),
				log = join(dir, "browser.log"),
				calls = join(dir, "calls"),
				agent = join(dir, "agent-browser");
			writeFileSync(
				agent,
				`#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(calls)},"called");
console.log(JSON.stringify({success:true,data:{confirmation_required:true}}));
`,
				{ mode: 0o755 },
			);
			let pid: number | undefined, watch: number | undefined;
			const cdp = await startCdpWithWsClose([], () => stopFixture(pid));
			const config = {
				mode: "shared" as const,
				idleTimeoutMs: 0,
				executablePath: makeFakeDirectChrome(dir, log, cdp.port),
			};
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_BIN: agent,
				AGENT_BROWSER_CONFIRM_ACTIONS: "close",
			});
			try {
				await ensureSharedHost({ config, cwd: dir, env });
				pid = Number(parseJsonRecord(readFileSync(log, "utf8")).pid);
				watch = watcherPid(profile);
				assert.ok(watch !== undefined);
				const active = watch;
				assert.equal(probeProcess(active), "live");
				assert.equal(existsSync(calls), false);
				await stopSharedHost({ config, cwd: dir, env });
				await waitUntil(() => probeProcess(active) === "dead", 1000);
				assert.equal(watcherPid(profile), undefined);
				assert.equal(existsSync(calls), false);
			} finally {
				stopFixture(watch ?? watcherPid(profile));
				if (existsSync(log)) {
					stopFixture(Number(parseJsonRecord(readFileSync(log, "utf8")).pid));
				}
			}
		},
	);

	for (const held of [true, false]) {
		nodeIt(
			held
				? "retires the watcher after one check on a held host"
				: "reaps an orphaned Chrome after SIGKILL without another Pi session",
			async () => {
				const dir = mkdtempSync(join(tmpdir(), "piab-watch-"));
				tempDirs.push(dir);
				const profileDir = join(dir, "profile");
				const log = join(dir, "browser.log");
				const checks = join(dir, "checks");
				const paths = join(dir, "watch-paths");
				const ready = join(dir, "ready");
				const preload = join(dir, "observe.cjs");
				writeFileSync(
					preload,
					`if(process.argv.includes("_reap-host")){
 const fs=require("node:fs");
 fs.appendFileSync(${JSON.stringify(checks)},"x");
 const {AGENT_BROWSER_CONFIG,AGENT_BROWSER_SOCKET_DIR,PI_AGENT_BROWSER_BIN}=process.env;
 fs.writeFileSync(${JSON.stringify(paths)},JSON.stringify({AGENT_BROWSER_CONFIG,AGENT_BROWSER_SOCKET_DIR,PI_AGENT_BROWSER_BIN}));
 }`,
				);
				let hostPid: number | undefined;
				const cdp = await startCdpWithWsClose([], () => stopFixture(hostPid));
				const bin = makeFakeDirectChrome(dir, log, cdp.port);
				const env = createIsolatedTestEnv({
					HOME: dir,
					PI_AGENT_BROWSER_PROFILE_ROOT: dir,
					AGENT_BROWSER_CONFIG: "agent.json",
					AGENT_BROWSER_SOCKET_DIR: "run",
					PI_AGENT_BROWSER_BIN: "bin/missing",

					NODE_OPTIONS: `--require=${preload}`,
				});
				writeFileSync(join(dir, "agent.json"), "{}");
				const owner = spawn(
					process.execPath,
					[
						"--import",
						"tsx",
						"--input-type=module",
						"-e",
						`
 import {ensureSharedHost,withSharedSessionOwner} from "./extensions/agent-browser/lib/shared-browser.ts";
 import {browserTiming} from "./extensions/agent-browser/lib/browser-timing.ts";
 Object.assign(browserTiming,{hostWatchIntervalMs:100,hostWatchGraceMs:200});
 import {writeFileSync} from "node:fs";
 const options={config:{mode:"shared",idleTimeoutMs:0,executablePath:${JSON.stringify(bin)}},cwd:${JSON.stringify(dir)},env:process.env};
 await withSharedSessionOwner({...options,sessionName:"watch",ownerPid:process.pid,reserveProfileHost:true},async({path})=>{
 const host=await ensureSharedHost(options);
 writeFileSync(path,JSON.stringify({...host,owners:[process.pid]}));
 });
 writeFileSync(${JSON.stringify(ready)},"ready");
 setInterval(()=>{},1000);
 `,
					],
					{ env, stdio: "ignore" },
				);
				const exited = once(owner, "exit");
				let watcher: number | undefined;
				try {
					await waitUntil(() => existsSync(ready));
					hostPid = Number(parseJsonRecord(readFileSync(log, "utf8")).pid);
					watcher = watcherPid(profileDir);
					assert.ok(watcher !== undefined);
					const pid = hostPid,
						watchPid = watcher;
					await sleep(350);
					assert.equal(existsSync(checks), false, "no Node checks with live owners");
					assert.equal(probeProcess(watcher), "live");
					if (held) {
						writeFileSync(
							join(profileDir, ".pi-headed-hold.json"),
							JSON.stringify({ port: cdp.port, browserId: "/devtools/browser/perf-fixture", pid }),
						);
					}
					owner.kill("SIGKILL");
					await exited;
					// The fixture polls quickly, but the detached Node check still has to start under CI load.
					await waitUntil(() => probeProcess(watchPid) === "dead", 3500);
					assert.equal(readFileSync(checks, "utf8"), "x");
					assert.deepEqual(parseJsonRecord(readFileSync(paths, "utf8")), {
						AGENT_BROWSER_CONFIG: join(dir, "agent.json"),
						AGENT_BROWSER_SOCKET_DIR: join(dir, "run"),
						PI_AGENT_BROWSER_BIN: join(dir, "bin", "missing"),
					});
					assert.equal(probeProcess(pid), held ? "live" : "dead");
					assert.equal(cdp.browserCloseCalls(), held ? 0 : 1);
					if (!held) {
						assert.equal(watcherPid(profileDir), undefined);
					}
				} finally {
					if (owner.exitCode === null && owner.signalCode === null) {
						owner.kill("SIGKILL");
					}
					await exited;
					stopFixture(watcher ?? watcherPid(profileDir));
					if (existsSync(log)) {
						stopFixture(Number(parseJsonRecord(readFileSync(log, "utf8")).pid));
					}
				}
			},
		);
	}

	nodeIt(
		"stops a zero-owner host when tab attachment fails or is aborted after readiness",
		async () => {
			for (const abort of [false, true]) {
				const dir = mkdtempSync(join(tmpdir(), "piab-unattached-"));
				tempDirs.push(dir);
				const log = join(dir, "browser.log");
				const stop = () => {
					if (existsSync(log)) {
						stopFixture(Number(parseJsonRecord(readFileSync(log, "utf8")).pid));
					}
				};
				const cdp = await startCdpWithWsClose([], stop);
				const config = {
					mode: "shared" as const,
					idleTimeoutMs: 0,
					executablePath: makeFakeDirectChrome(dir, log, cdp.port),
				};
				const env = createIsolatedTestEnv({
					HOME: dir,
					PI_AGENT_BROWSER_PROFILE_ROOT: dir,
					AGENT_BROWSER_SOCKET_DIR: dir,
					PI_AGENT_BROWSER_BIN: join(dir, "no-agent-browser"),
				});
				const options = {
					sessionName: "failed",
					config,
					env,
					cwd: dir,
					ownerPid: process.pid,
					reserveProfileHost: true,
				};
				try {
					await assert.rejects(
						withSharedSessionOwner(options, async () => {
							const host = await ensureSharedHost(options);
							await ensureSessionAttachedLocked({
								...options,
								host,
								...(abort ? { signal: AbortSignal.abort() } : {}),
							});
						}),
					);
					assert.equal(cdp.browserCloseCalls(), 1);
					assert.equal(existsSync(join(dir, "profile", ".pi-host.json")), false);
				} finally {
					stop();
				}
			}
		},
	);

	nodeIt(
		"keeps prior profile socket alive when switching profiles and ignores a stale headed generation on close",
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-switch-"));
			tempDirs.push(dir);
			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const first = await tracker.startMockCdpServer(),
				second = await tracker.startMockCdpServer();
			const env = createIsolatedTestEnv({
				...(await tracker.fakeRootEnv(dir, join(dir, "calls"), first.port)),
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing"),
			});
			const profile = join(dir, "profile"),
				work = join(dir, "profiles", "work");
			for (const [path, port] of [
				[profile, first.port],
				[work, second.port],
			] as const) {
				mkdirSync(path, { recursive: true });
				writeFileSync(join(path, "DevToolsActivePort"), `${port}\n/devtools/browser/fixture\n`);
			}
			writeFileSync(
				join(profile, ".pi-headed-hold.json"),
				JSON.stringify({
					port: first.port,
					browserId: "/devtools/browser/stale",
					pid: process.pid,
				}),
			);
			const tool = createBrowserTool(createTestEventsPi(), {}, { env });
			const ctx = await createTestToolContext(dir);
			const sessions: string[] = [];
			for (const name of ["", "work"]) {
				const result = await tool.execute(
					"switch",
					{ args: ["get", "title"], profile: name },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(result.isError, false);
				sessions.push(String(result.details.session));
			}
			assert.notEqual(sessions[0], sessions[1]);
			assert.deepEqual(first.closedTargets, []);
			assert.equal(existsSync(join(profile, "DevToolsActivePort")), true);
			assert.equal(existsSync(join(work, "DevToolsActivePort")), true);

			// A subagent worker sharing rootSessionId without runtime.ledger inherits "work" from the
			// persisted root profile selection, and explicit profile="" clears it back to default.
			const subagentEnv = {
				...env,
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_ROOT_SESSION_ID: ctx.sessionManager.getSessionId(),
			};
			const subagentTool = createBrowserTool(createTestEventsPi(), {}, { env: subagentEnv });
			const subagentCtx = await createTestToolContext(dir);
			const staleWorker = createBrowserTool(
				createTestEventsPi(),
				{ ledger: new LogicalLedger({}) },
				{ env: subagentEnv },
			);
			const seededStale = await staleWorker.execute(
				"seed-stale",
				{ args: ["get", "title"], profile: "work" },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(seededStale.isError, false);
			assert.equal(seededStale.details.session, sessions[1]);

			const inherited = await subagentTool.execute(
				"subagent-inherit",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(inherited.isError, false);
			assert.equal(inherited.details.session, sessions[1]);

			const cleared = await tool.execute(
				"clear-profile",
				{ args: ["get", "title"], profile: "" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(cleared.isError, false);
			assert.equal(cleared.details.session, sessions[0]);

			// An inherited call (no explicit profile) with stale ledger state must NOT recreate the
			// cleared root profile sidecar on disk for other subagents.
			const staleCall = await staleWorker.execute(
				"stale-inherited",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(staleCall.isError, false);
			assert.equal(staleCall.details.session, sessions[1]);

			const afterClear = await subagentTool.execute(
				"subagent-after-clear",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(afterClear.isError, false);
			assert.equal(afterClear.details.session, sessions[0]);

			// Closing the default unprofiled session (closedProfile === undefined) must NOT clear a
			// selected named profile ("work").
			await tool.execute(
				"reselect-work",
				{ args: ["get", "title"], profile: "work" },
				undefined,
				undefined,
				ctx,
			);
			const baseRootSession = buildRootSessionName(ctx.sessionManager.getSessionId());
			const inv = daemonInventory(dir, env);
			assert.equal(readRootProfileSelection(baseRootSession, inv, env), "work");
			await clearRootProfileSelectionIfMatches({
				baseRootSession,
				inventory: inv,
				cwd: dir,
				env,
				closedProfile: undefined,
			});
			assert.equal(readRootProfileSelection(baseRootSession, inv, env), "work");
			const stillWork = await subagentTool.execute(
				"subagent-still-work",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(stillWork.isError, false);
			assert.equal(stillWork.details.session, sessions[1]);

			// Scoped --namespace inventory clears legacy baseRootMarker.sharedProfile via inventoryEnv,
			// and selecting/closing a new profile never resurrects stale legacy baseRootMarker.sharedProfile.
			const nsInv = daemonInventory(dir, env, "scoped-ns");
			const nsBasePath = scopedMarkerPath(baseRootSession, nsInv, env);
			writeSessionMarker(nsBasePath, {
				sessionName: baseRootSession,
				owners: [process.pid],
				daemonOnly: true,
				sharedProfile: "legacy-work",
			});
			await syncRootProfileSelection({
				baseRootSession,
				inventory: nsInv,
				cwd: dir,
				env,
				profileOverride: "personal",
				profileExplicit: true,
				profileCleared: false,
				isSharedRoute: true,
				isClose: false,
				explicitSession: false,
			});
			assert.equal(readSessionMarker(nsBasePath)?.sharedProfile, undefined);
			assert.equal(readRootProfileSelection(baseRootSession, nsInv, env), "personal");

			// Even if a stale legacy sharedProfile ("legacy-work") coexists with a "personal" sidecar,
			// closing "personal" clears BOTH so "legacy-work" can never resurrect.
			writeSessionMarker(nsBasePath, {
				sessionName: baseRootSession,
				owners: [process.pid],
				daemonOnly: true,
				sharedProfile: "legacy-work",
			});
			writeRootProfileSelection(baseRootSession, nsInv, env, "personal");
			const clearedPersonal = await clearRootProfileSelectionIfMatches({
				baseRootSession,
				inventory: nsInv,
				cwd: dir,
				env,
				closedProfile: "personal",
			});
			assert.equal(clearedPersonal, true);
			assert.equal(readRootProfileSelection(baseRootSession, nsInv, env), undefined);
			assert.equal(readSessionMarker(nsBasePath)?.sharedProfile, undefined);

			// Explicit profile="" under scoped --namespace inventory also clears legacy sharedProfile.
			writeSessionMarker(nsBasePath, {
				sessionName: baseRootSession,
				owners: [process.pid],
				daemonOnly: true,
				sharedProfile: "legacy-ns",
			});
			await syncRootProfileSelection({
				baseRootSession,
				inventory: nsInv,
				cwd: dir,
				env,
				profileOverride: undefined,
				profileExplicit: false,
				profileCleared: true,
				isSharedRoute: true,
				isClose: false,
				explicitSession: false,
			});
			assert.equal(readSessionMarker(nsBasePath)?.sharedProfile, undefined);

			// Explicit close on default profile closes first and ignores its stale headed hold,
			// while keeping the isolated "work" profile host alive.
			await tool.execute("switch", { args: ["close"], profile: "" }, undefined, undefined, ctx);
			assert.deepEqual(first.closedTargets, ["T2"]);
			assert.equal(existsSync(join(profile, "DevToolsActivePort")), false);
			assert.equal(existsSync(join(work, "DevToolsActivePort")), true);

			// Closing "work" on a ledger-backed worker clears ledger.current.profileOverride and
			// the "work" sidecar so its next unprofiled call routes back to default instead of
			// resurrecting closed "work".
			const ledgerWorkerLedger = new LogicalLedger({});
			const ledgerWorker = createBrowserTool(
				createTestEventsPi(),
				{ ledger: ledgerWorkerLedger },
				{ env: subagentEnv },
			);
			const openWork = await ledgerWorker.execute(
				"ledger-work",
				{ args: ["get", "title"], profile: "work" },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(openWork.details.session, sessions[1]);
			assert.equal(ledgerWorkerLedger.current?.profileOverride, "work");
			assert.equal(readRootProfileSelection(baseRootSession, inv, env), "work");
			await ledgerWorker.execute(
				"ledger-close-work",
				{ args: ["close"], profile: "work" },
				undefined,
				undefined,
				subagentCtx,
			);
			assert.equal(ledgerWorkerLedger.current.profileOverride, undefined);
			assert.equal(readRootProfileSelection(baseRootSession, inv, env), undefined);
			assert.equal(existsSync(join(work, "DevToolsActivePort")), false);
		},
	);

	nodeIt(
		"preserves active profile on unrelated close and scopes restored profile overrides per daemon inventory",
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-ledger-profile-scope-"));
			tempDirs.push(dir);
			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const workCdp = await tracker.startMockCdpServer();
			const personalCdp = await tracker.startMockCdpServer();
			const env = createIsolatedTestEnv({
				...(await tracker.fakeRootEnv(dir, join(dir, "calls"), workCdp.port)),
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing"),
			});
			const workDir = join(dir, "profiles", "work");
			const personalDir = join(dir, "profiles", "personal");
			for (const [profilePath, port] of [
				[workDir, workCdp.port],
				[personalDir, personalCdp.port],
			] as const) {
				mkdirSync(profilePath, { recursive: true });
				writeFileSync(
					join(profilePath, "DevToolsActivePort"),
					`${port}\n/devtools/browser/fixture\n`,
				);
			}
			const ledger = new LogicalLedger({});
			const tool = createBrowserTool(createTestEventsPi(), { ledger }, { env });
			const ctx = await createTestToolContext(dir);
			const rootSessionId = ctx.sessionManager.getSessionId();
			const baseRootSession = buildRootSessionName(rootSessionId);
			const workSession = buildRootSessionName(rootSessionId, "work");
			const personalSession = buildRootSessionName(rootSessionId, "personal");
			const workMarker = sessionPath(workSession, dir, env);
			const personalMarker = sessionPath(personalSession, dir, env);

			// Case 1: attach "personal", switch to "work", then explicitly close live "personal"
			// -> close actually tears down "personal" while keeping "work" selected and alive.
			const seedPersonal = await tool.execute(
				"seed-personal",
				{ args: ["get", "title"], profile: "personal" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(seedPersonal.isError, false);
			assert.equal(existsSync(personalMarker), true);

			const onWork = await tool.execute(
				"select-work",
				{ args: ["get", "title"], profile: "work" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(onWork.isError, false);
			assert.equal(onWork.details.session, workSession);
			assert.equal(existsSync(workMarker), true);
			assert.equal(ledger.current?.profileOverride, "work");
			const workState = ledger.current;
			assert.equal(workState.tabMarker?.sessionName, workSession);
			assert.equal(workState.pendingCleanup, true);
			ledger.publish({
				...workState,
				approval: { id: "work-approval", action: "click" },
			});

			const closePersonal = await tool.execute(
				"close-unrelated-personal",
				{ args: ["close"], profile: "personal" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(closePersonal.isError, false);
			assert.equal(existsSync(personalMarker), false);
			assert.equal(existsSync(join(personalDir, "DevToolsActivePort")), false);
			assert.equal(existsSync(workMarker), true);
			assert.equal(existsSync(join(workDir, "DevToolsActivePort")), true);
			assert.equal(ledger.current.profileOverride, "work");
			assert.deepEqual(ledger.current.tabMarker, workState.tabMarker);
			assert.equal(ledger.current.approval?.id, "work-approval");
			assert.equal(ledger.current.pendingCleanup, true);
			const stillWork = await tool.execute(
				"unprofiled-still-work",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(stillWork.isError, false);
			assert.equal(stillWork.details.session, workSession);

			// Case 2: re-attach "personal" as active, then explicitly close live "work"
			// -> close actually tears down "work" while keeping "personal" selected and alive.
			writeFileSync(
				join(personalDir, "DevToolsActivePort"),
				`${personalCdp.port}\n/devtools/browser/fixture\n`,
			);
			const onPersonal = await tool.execute(
				"select-personal",
				{ args: ["get", "title"], profile: "personal" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(onPersonal.isError, false);
			assert.equal(onPersonal.details.session, personalSession);
			assert.equal(existsSync(personalMarker), true);
			assert.equal(ledger.current.profileOverride, "personal");

			const closeWork = await tool.execute(
				"close-unrelated-work",
				{ args: ["close"], profile: "work" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(closeWork.isError, false);
			assert.equal(existsSync(workMarker), false);
			assert.equal(existsSync(join(workDir, "DevToolsActivePort")), false);
			assert.equal(existsSync(personalMarker), true);
			assert.equal(existsSync(join(personalDir, "DevToolsActivePort")), true);
			assert.equal(ledger.current.profileOverride, "personal");
			const stillPersonal = await tool.execute(
				"unprofiled-still-personal",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(stillPersonal.isError, false);
			assert.equal(stillPersonal.details.session, personalSession);

			// Case 3: cross-namespace and cross-socketDir inventory scoping — selecting "work" in
			// inventory A must NOT override inventory B's persisted "personal" sidecar, and returning
			// to inventory A still uses "work".
			writeFileSync(
				join(workDir, "DevToolsActivePort"),
				`${workCdp.port}\n/devtools/browser/fixture\n`,
			);
			const sharedRuntime = { ledger };
			const envNsA = { ...env, AGENT_BROWSER_NAMESPACE: "ns-a" };
			const envNsB = { ...env, AGENT_BROWSER_NAMESPACE: "ns-b" };
			const toolNsA = createBrowserTool(createTestEventsPi(), sharedRuntime, { env: envNsA });
			const toolNsB = createBrowserTool(createTestEventsPi(), sharedRuntime, { env: envNsB });
			writeRootProfileSelection(baseRootSession, daemonInventory(dir, envNsB), envNsB, "personal");

			const nsAWork = await toolNsA.execute(
				"ns-a-work",
				{ args: ["get", "title"], profile: "work" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(nsAWork.isError, false);
			assert.equal(nsAWork.details.session, workSession);
			assert.equal(ledger.current.profileOverride, "work");
			assert.equal(ledger.current.profileOverrideNamespace, "ns-a");

			const nsBUnprofiled = await toolNsB.execute(
				"ns-b-unprofiled",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(nsBUnprofiled.isError, false);
			assert.equal(nsBUnprofiled.details.session, personalSession);

			const backToNsA = await toolNsA.execute(
				"ns-a-unprofiled",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(backToNsA.isError, false);
			assert.equal(backToNsA.details.session, workSession);

			const envSockA = { ...env, AGENT_BROWSER_SOCKET_DIR: join(dir, "sock-a") };
			const envSockB = { ...env, AGENT_BROWSER_SOCKET_DIR: join(dir, "sock-b") };
			const toolSockA = createBrowserTool(createTestEventsPi(), sharedRuntime, { env: envSockA });
			writeRootProfileSelection(
				baseRootSession,
				daemonInventory(dir, envSockB),
				envSockB,
				"personal",
			);
			const sockAWork = await toolSockA.execute(
				"sock-a-work",
				{ args: ["get", "title"], profile: "work" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(sockAWork.isError, false);
			assert.equal(sockAWork.details.session, workSession);
			assert.ok(ledger.current.profileOverrideInventory !== undefined);

			// Reconstructing a brand-new runtime from the persisted ledger still keeps the override
			// scoped to sock-a so sock-b uses its own persisted "personal" sidecar.
			const rebuiltLedger = new LogicalLedger({});
			rebuiltLedger.current = ledger.current;
			const rebuiltSockB = createBrowserTool(
				createTestEventsPi(),
				{ ledger: rebuiltLedger },
				{ env: envSockB },
			);
			const sockBUnprofiled = await rebuiltSockB.execute(
				"sock-b-unprofiled",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(sockBUnprofiled.isError, false);
			assert.equal(sockBUnprofiled.details.session, personalSession);
		},
	);

	nodeIt(
		"reaps a watched host when marker owners only reference a recycled owner PID",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-watch-recycled-"));
			tempDirs.push(dir);
			const profileDir = join(dir, "profile");
			const log = join(dir, "browser.log");
			let hostPid: number | undefined;
			const cdp = await startCdpWithWsClose([], () => stopFixture(hostPid));
			t.mock.property(browserTiming, "hostWatchIntervalMs", 100);
			// Leave time to publish the initial owner marker before testing a recycled PID.
			t.mock.property(browserTiming, "hostWatchGraceMs", 5000);
			const config = {
				mode: "shared" as const,
				idleTimeoutMs: 0,
				executablePath: makeFakeDirectChrome(dir, log, cdp.port),
			};
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_BIN: join(dir, "no-agent-browser"),
			});
			const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			const unrelatedPid = unrelated.pid;
			assert.ok(unrelatedPid !== undefined);
			try {
				await ensureSharedHost({ config, cwd: dir, env });
				hostPid = Number(parseJsonRecord(readFileSync(log, "utf8")).pid);
				const watcher = watcherPid(profileDir);
				assert.ok(watcher !== undefined);
				mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
				const marker = sessionPath("watch-recycled", dir, env);
				const markerRecord = (creationTime: string) => ({
					sessionName: "watch-recycled",
					port: cdp.port,
					browserId: "/devtools/browser/perf-fixture",
					profileDir,
					hostSession: "pi-shared-browser",
					owners: [unrelatedPid],
					sharedOwners: [unrelatedPid],
					ownerCreationTimes: { [String(unrelatedPid)]: creationTime },
					sharedClaims: [
						{
							pid: unrelatedPid,
							sessionId: "root",
							creationTime,
						},
					],
				});
				const actualCreationTime = readProcessCreationTimeSync(unrelatedPid);
				assert.ok(actualCreationTime !== undefined);
				writeSessionMarker(marker, markerRecord(actualCreationTime));
				await sleep(350);
				assert.equal(
					probeProcess(watcher),
					"live",
					"matching owner identity keeps the watcher alive",
				);
				assert.equal(probeProcess(hostPid), "live");
				writeSessionMarker(marker, markerRecord("stale-start-time"));
				await waitUntil(() => probeProcess(watcher) === "dead" && !existsSync(marker), 3500);
				assert.equal(probeProcess(hostPid), "dead");
				assert.equal(existsSync(marker), false);
			} finally {
				if (unrelated.exitCode === null) {
					unrelated.kill("SIGTERM");
				}
				stopFixture(hostPid);
				stopFixture(watcherPid(profileDir));
				if (existsSync(log)) {
					stopFixture(Number(parseJsonRecord(readFileSync(log, "utf8")).pid));
				}
			}
		},
	);
});

nodeDescribe("performance & resource utilization fixes", () => {
	beforeEach((t) => {
		if ("mock" in t) {
			t.mock.property(browserTiming, "hostWatchEnabled", false);
		}
	});
	nodeIt(
		"skips the internal tab version check by default and honors an explicit override",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-attach-env-"));
			tempDirs.push(dir);
			const cdp = await startCdpWithWsClose([]);
			const bin = join(dir, "fake-agent-browser");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
console.log(JSON.stringify({success:true, data:{targetId: process.env.AGENT_BROWSER_NO_VERSION_CHECK ?? "unset"}}));
`,
				{ mode: 0o755 },
			);
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			const host = {
				port: cdp.port,
				browserId: "/devtools/browser/perf-fixture",
				profileDir: join(dir, "profile"),
				hostSession: "host",
				profileLabel: "default",
			};
			for (const override of [undefined, "0"]) {
				const env = createIsolatedTestEnv({
					PI_AGENT_BROWSER_PROFILE_ROOT: dir,
					AGENT_BROWSER_SOCKET_DIR: dir,
					PI_AGENT_BROWSER_BIN: bin,
					AGENT_BROWSER_NO_VERSION_CHECK: override,
				});
				const sessionName = `attach-${override ?? "default"}`;
				const options = {
					sessionName,
					cwd: dir,
					env,
					ownerPid: process.pid,
					config,
					reserveProfileHost: true,
				};
				await withSharedSessionOwner(options, async ({ path, precheckDaemonPid }) => {
					assert.equal(precheckDaemonPid, undefined);
					await ensureSessionAttachedLocked({ ...options, host });
					const marker = readSessionMarker(path);
					assert.ok(marker?.port !== undefined);
					assert.equal(marker.targetId, override ?? "1");
					assert.equal(env.AGENT_BROWSER_NO_VERSION_CHECK, override);
				});
			}
		},
	);

	nodeIt(
		"checks an attached daemon alongside host verification and consumes the result only for that call",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-attach-check-"));
			tempDirs.push(dir);
			const tracker = createSharedFixtureTracker();
			t.after(tracker.cleanup);
			const cdp = await tracker.startMockCdpServer();
			const log = join(dir, "calls");
			const env = createIsolatedTestEnv({
				...(await tracker.fakeRootEnv(dir, log, cdp.port)),
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			});
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			const sessionName = "pi-root-warm";
			const options = {
				sessionName,
				cwd: dir,
				env,
				ownerPid: process.pid,
				config,
				reserveProfileHost: true,
			};
			const profileDir = join(dir, "profile");
			const browserId = "/devtools/browser/fixture";
			const pid = Number(env.FAKE_DAEMON_PID);
			const pidFile = join(dir, `${sessionName}.pid`);
			mkdirSync(profileDir);
			mkdirSync(join(dir, ".pi-tabs"));
			writeFileSync(join(profileDir, "DevToolsActivePort"), `${cdp.port}\n${browserId}\n`);
			writeFileSync(pidFile, String(pid));
			writeSessionMarker(sessionPath(sessionName, dir, env), {
				port: cdp.port,
				browserId,
				profileDir,
				pid,
				owners: [process.pid],
			});
			await withSharedSessionOwner(options, async ({ precheckDaemonPid }) => {
				assert.ok(precheckDaemonPid);
				const [host, precheckedDaemonPid] = await Promise.all([
					ensureSharedHost(options),
					precheckDaemonPid(),
				]);
				assert.equal(precheckedDaemonPid, pid);
				await ensureSessionAttachedLocked({ ...options, host, precheckedDaemonPid });
				assert.equal(existsSync(log), false);
				// If the daemon PID file disappears while ensureSharedHost runs, precheckedDaemonPid must not skip reattach.
				rmSync(pidFile);
				await ensureSessionAttachedLocked({ ...options, host, precheckedDaemonPid });
				assert.match(readFileSync(log, "utf8"), /--pin-tab/u);
				rmSync(pidFile, { force: true });
				rmSync(log);
				const missing = await precheckDaemonPid();
				assert.equal(missing, null);
				await ensureSessionAttachedLocked({ ...options, host });
				assert.match(readFileSync(log, "utf8"), /--pin-tab/u);
				// The fixture restored its PID. A checked absence must not trigger another probe.
				assert.equal(readFileSync(pidFile, "utf8"), String(pid));
				rmSync(log);
				await ensureSessionAttachedLocked({ ...options, host, precheckedDaemonPid: missing });
				assert.match(readFileSync(log, "utf8"), /--pin-tab/u);
			});
		},
	);

	nodeIt("reaps independent dead markers concurrently and waits for every close", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-reap-parallel-"));
		tempDirs.push(dir);
		mkdirSync(join(dir, ".pi-tabs"));
		const paths = Array.from({ length: 4 }, (_, i) => markerPath(dir, `dead-${i}`));
		for (const path of paths) {
			writeSessionMarker(path, { port: 9222, owners: [], targetId: path });
		}
		const allStarted: PromiseWithResolvers<void> = Promise.withResolvers();
		const started = new Set<string>();
		const timeout = setTimeout(() => allStarted.reject(new Error("closes did not overlap")), 1_000);
		t.after(() => clearTimeout(timeout));
		const result = await reapDeadTabMarkers({
			cwd: dir,
			env: { PI_AGENT_BROWSER_PROFILE_ROOT: dir, AGENT_BROWSER_SOCKET_DIR: dir },
			callbacks: {
				async closeRecordedTarget(record) {
					assert.ok(record.targetId !== undefined);
					assert.ok(existsSync(`${record.targetId}.lock`));
					started.add(record.targetId);
					if (started.size === paths.length) {
						allStarted.resolve();
					}
					await allStarted.promise;
					return { closed: true };
				},
				inspectActiveDaemonPid: async () => ({ status: "dead" }),
				disconnectDaemon: async () => assert.fail("no daemon to disconnect"),
			},
		});
		assert.equal(result.reapedRecords.length, paths.length);
		assert.ok(paths.every((path) => !existsSync(path)));
	});

	nodeIt(
		"reaps dead-owner .pi-tabs markers without closing untracked about:blank tabs, sets lean headless flags, and stops shared Chrome at zero live owners",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-perf-reap-"));
			tempDirs.push(dir);
			const launchLog = join(dir, "chrome-launches.jsonl");
			let hostPid = 0;
			const cdp = await startCdpWithWsClose(
				[
					{ id: "T_DEAD_1", url: "https://stale.example/1" },
					{ id: "T_DEAD_2", url: "https://stale.example/2" },
					{ id: "T_LIVE_BLANK", url: "about:blank" },
					{ id: "T_UNTRACKED_BLANK_1", url: "about:blank" },
					{ id: "T_UNTRACKED_BLANK_2", url: "about:blank" },
				],
				() => {
					if (hostPid > 0) {
						try {
							process.kill(hostPid, "SIGTERM");
						} catch {
							// Already exited.
						}
					}
				},
			);
			const chrome = makeFakeDirectChrome(dir, launchLog, cdp.port);
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_BIN: join(dir, "no-agent-browser"),
			});
			const config = { mode: "shared" as const, idleTimeoutMs: 0, executablePath: chrome };

			// Plant one dead-owner marker and one live-owner marker before ensureSharedHost().
			const tabsDir = join(dir, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });
			const deadMarker = join(tabsDir, "pi-root-dead-owner.json");
			const liveMarker = sessionPath("pi-root-live-owner", dir, env);
			writeFileSync(
				deadMarker,
				JSON.stringify({
					port: cdp.port,
					browserId: "/devtools/browser/perf-fixture",
					owners: [999_999_999],
					targetId: "T_DEAD_1",
					ownedTargetIds: ["T_DEAD_1", "T_DEAD_2"],
				}),
			);
			writeFileSync(
				liveMarker,
				JSON.stringify({
					port: cdp.port,
					browserId: "/devtools/browser/perf-fixture",
					owners: [process.pid],
					targetId: "T_LIVE_BLANK",
					ownedTargetIds: ["T_LIVE_BLANK"],
				}),
			);

			const host = await ensureSharedHost({ config, cwd: dir, env });
			const launch = parseJsonRecord(readFileSync(launchLog, "utf8").trim());
			hostPid = typeof launch.pid === "number" ? launch.pid : 0;
			assert.ok(hostPid > 0);
			try {
				const args = Array.isArray(launch.args) ? launch.args : [];
				for (const flag of [
					"--mute-audio",
					"--disable-background-networking",
					"--disable-component-update",
					"--disable-default-apps",
					"--disable-sync",
					"--metrics-recording-only",
				]) {
					assert.ok(args.includes(flag), `expected direct headless host flag ${flag}`);
				}

				assert.equal(existsSync(deadMarker), false, "dead-owner marker must be reaped");
				assert.equal(existsSync(liveMarker), true, "live-owner marker must stay");
				assert.ok(cdp.closedTargets.includes("T_DEAD_1"));
				assert.ok(cdp.closedTargets.includes("T_DEAD_2"));
				assert.ok(!cdp.closedTargets.includes("T_LIVE_BLANK"), "live about:blank tab must stay");
				assert.ok(
					!cdp.closedTargets.includes("T_UNTRACKED_BLANK_1"),
					"untracked about:blank tabs must never be closed by guesswork",
				);
				assert.ok(
					!cdp.closedTargets.includes("T_UNTRACKED_BLANK_2"),
					"untracked about:blank tabs must never be closed by guesswork",
				);

				// With a second live marker present, closing one session must NOT stop the host.
				const secondLiveMarker = sessionPath("pi-root-second-live", dir, env);
				writeFileSync(
					secondLiveMarker,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						profileDir: host.profileDir,
						hostSession: host.hostSession,
						owners: [process.pid],
						targetId: "T_SECOND",
						ownedTargetIds: ["T_SECOND"],
					}),
				);
				const partialClose = await closeSharedAttachedSession({
					sessionName: "pi-root-second-live",
					cwd: dir,
					ownerPid: process.pid,
					env,
				});
				assert.equal(partialClose.closed, true);
				assert.equal(partialClose.hostStopped, undefined);
				assert.equal(cdp.browserCloseCalls(), 0);

				// With a debug hold (PI_AGENT_BROWSER_KEEP_HOST=1), closing the last live session keeps the host.
				const heldMarker = sessionPath("pi-root-held", dir, env);
				writeFileSync(
					heldMarker,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						profileDir: host.profileDir,
						hostSession: host.hostSession,
						owners: [process.pid],
						targetId: "T_HELD",
						ownedTargetIds: ["T_HELD"],
					}),
				);
				rmSync(liveMarker, { force: true });
				const heldClose = await closeSharedAttachedSession({
					sessionName: "pi-root-held",
					cwd: dir,
					ownerPid: process.pid,
					env: { ...env, PI_AGENT_BROWSER_KEEP_HOST: "1" },
				});
				assert.equal(heldClose.closed, true);
				assert.equal(heldClose.hostStopped, undefined);
				assert.equal(cdp.browserCloseCalls(), 0);

				// A live daemonOnly URL-read marker must NOT pin the shared Chrome host,
				// whereas an active attachingProfileDir reservation for the same profile DOES pin it.
				const daemonOnlyMarker = join(tabsDir, "pi-root-url-reader.json");
				writeFileSync(
					daemonOnlyMarker,
					JSON.stringify({ daemonOnly: true, owners: [process.pid] }),
				);
				writeFileSync(
					liveMarker,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						profileDir: host.profileDir,
						hostSession: host.hostSession,
						owners: [process.pid],
						targetId: "T_LIVE_BLANK",
						ownedTargetIds: ["T_LIVE_BLANK"],
					}),
				);
				const reservedClose = await withSharedSessionOwner(
					{
						sessionName: "pi-root-attaching",
						ownerPid: process.pid,
						config,
						reserveProfileHost: true,
						cwd: dir,
						env,
					},
					() =>
						closeSharedAttachedSession({
							sessionName: "pi-root-live-owner",
							cwd: dir,
							ownerPid: process.pid,
							env,
						}),
				);
				assert.equal(reservedClose.closed, true);
				assert.equal(
					reservedClose.hostStopped,
					undefined,
					"in-flight attachment reservation must keep target profile host alive",
				);
				assert.equal(cdp.browserCloseCalls(), 0);

				// Once the in-flight reservation clears, only the daemonOnly reader remains;
				// closing the final real tab must stop the idle shared Chrome host.
				writeFileSync(
					liveMarker,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						profileDir: host.profileDir,
						hostSession: host.hostSession,
						owners: [process.pid],
						targetId: "T_LIVE_BLANK",
						ownedTargetIds: ["T_LIVE_BLANK"],
					}),
				);
				const finalClose = await closeSharedAttachedSession({
					sessionName: "pi-root-live-owner",
					cwd: dir,
					ownerPid: process.pid,
					env,
				});
				assert.equal(finalClose.closed, true);
				assert.equal(finalClose.hostStopped, true);
				assert.equal(cdp.browserCloseCalls(), 1);
				assert.equal(existsSync(join(host.profileDir, ".pi-host.json")), false);
				assert.equal(existsSync(join(host.profileDir, "DevToolsActivePort")), false);
				assert.equal(probeProcess(hostPid), "dead");
			} finally {
				if (hostPid > 0 && probeProcess(hostPid) === "live") {
					process.kill(hostPid, "SIGTERM");
				}
			}
		},
	);

	nodeIt(
		"stops the overridden profile host that owned the released tab without stopping an idle default profile host",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-perf-profile-stop-"));
			tempDirs.push(dir);
			const defaultLog = join(dir, "default-chrome.jsonl");
			const workLog = join(dir, "work-chrome.jsonl");
			let defaultPid = 0;
			let workPid = 0;
			const killIfRunning = (pid: number) => {
				if (pid > 0) {
					try {
						process.kill(pid, "SIGTERM");
					} catch {
						// Already exited.
					}
				}
			};
			const defaultCdp = await startCdpWithWsClose([], () => killIfRunning(defaultPid));
			const workCdp = await startCdpWithWsClose(
				[{ id: "T_WORK", url: "https://work.example" }],
				() => killIfRunning(workPid),
			);
			mkdirSync(join(dir, "def-bin"), { recursive: true });
			mkdirSync(join(dir, "work-bin"), { recursive: true });
			const defaultBin = makeFakeDirectChrome(join(dir, "def-bin"), defaultLog, defaultCdp.port);
			const workBin = makeFakeDirectChrome(join(dir, "work-bin"), workLog, workCdp.port);
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_BIN: join(dir, "no-agent-browser"),
			});

			const defaultConfig = {
				mode: "shared" as const,
				idleTimeoutMs: 0,
				executablePath: defaultBin,
			};
			const workConfig = { mode: "shared" as const, idleTimeoutMs: 0, executablePath: workBin };
			const defaultHost = await ensureSharedHost({ config: defaultConfig, cwd: dir, env });
			const workHost = await ensureSharedHost({
				config: workConfig,
				profileOverride: "work",
				cwd: dir,
				env,
			});
			defaultPid = Number(parseJsonRecord(readFileSync(defaultLog, "utf8").trim()).pid);
			workPid = Number(parseJsonRecord(readFileSync(workLog, "utf8").trim()).pid);
			assert.ok(defaultPid > 0 && workPid > 0);
			try {
				const tabsDir = join(dir, ".pi-tabs");
				mkdirSync(tabsDir, { recursive: true });
				writeFileSync(
					sessionPath("pi-root-work-session", dir, env),
					JSON.stringify({
						port: workHost.port,
						browserId: workHost.browserId,
						profileDir: workHost.profileDir,
						hostSession: workHost.hostSession,
						owners: [process.pid],
						targetId: "T_WORK",
						ownedTargetIds: ["T_WORK"],
					}),
				);

				// Shutdown closes the released session; it must stop the "work" host only.
				const closed = await closeSharedAttachedSession({
					sessionName: "pi-root-work-session",
					cwd: dir,
					ownerPid: process.pid,
					env,
				});
				assert.equal(closed.closed, true);
				assert.equal(closed.hostStopped, true);
				assert.equal(workCdp.browserCloseCalls(), 1, "overridden work host must stop");
				assert.equal(probeProcess(workPid), "dead");
				assert.equal(
					defaultCdp.browserCloseCalls(),
					0,
					"unrelated idle default host must NOT be stopped",
				);
				assert.equal(probeProcess(defaultPid), "live");
				assert.equal(existsSync(join(defaultHost.profileDir, ".pi-host.json")), true);

				// When default profile's last owner crashes, ensuring "work" reaps default's dead marker
				// and stops default's unused Chrome while keeping the newly ensured "work" host alive.
				const deadDefaultMarker = join(tabsDir, "pi-root-default-crashed.json");
				writeFileSync(
					deadDefaultMarker,
					JSON.stringify({
						port: defaultHost.port,
						browserId: defaultHost.browserId,
						profileDir: defaultHost.profileDir,
						hostSession: defaultHost.hostSession,
						owners: [999_999_999],
						targetId: "T_CRASHED",
						ownedTargetIds: ["T_CRASHED"],
					}),
				);
				const workHost2 = await ensureSharedHost({
					config: workConfig,
					profileOverride: "work",
					cwd: dir,
					env,
				});
				const workLaunches = readFileSync(workLog, "utf8").trim().split("\n");
				workPid = Number(parseJsonRecord(workLaunches.at(-1) ?? "{}").pid);
				assert.equal(existsSync(deadDefaultMarker), false, "crashed default marker must be reaped");
				assert.equal(
					defaultCdp.browserCloseCalls(),
					1,
					"unused crashed default host must stop during ensureSharedHost for another profile",
				);
				assert.equal(probeProcess(defaultPid), "dead");
				assert.equal(probeProcess(workPid), "live", "ensured work host must remain running");
				assert.equal(existsSync(join(workHost2.profileDir, ".pi-host.json")), true);
			} finally {
				killIfRunning(defaultPid);
				killIfRunning(workPid);
			}
		},
	);

	nodeIt(
		"defaults AGENT_BROWSER_IDLE_TIMEOUT_MS=300000 on fresh and bypass routes while respecting explicit env, --idle-timeout, and --headed",
		() => {
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			const freshOpen = planSessionRoute({
				parsed: parseArgv(["open", "https://example.com"]),
				config,
				rootSessionId: "r1",
				freshSessionName: "pi-fresh-12345678-abcdef01",
			});
			assert.deepEqual(freshOpen.injectedFlags, ["--session", "pi-fresh-12345678-abcdef01"]);
			assert.equal(freshOpen.defaultIdleTimeoutMs, "300000");

			const freshExplicitIdle = planSessionRoute({
				parsed: parseArgv(["--idle-timeout", "60000", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
				freshSessionName: "pi-fresh-12345678-abcdef01",
			});
			assert.deepEqual(freshExplicitIdle.injectedFlags, [
				"--session",
				"pi-fresh-12345678-abcdef01",
			]);
			assert.equal(freshExplicitIdle.defaultIdleTimeoutMs, undefined);

			const freshHeaded = planSessionRoute({
				parsed: parseArgv(["--headed", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
				freshSessionName: "pi-fresh-12345678-abcdef01",
			});
			assert.deepEqual(freshHeaded.injectedFlags, ["--session", "pi-fresh-12345678-abcdef01"]);
			assert.equal(freshHeaded.defaultIdleTimeoutMs, undefined);

			const bypassOpen = planSessionRoute({
				parsed: parseArgv(["--ignore-https-errors", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
			});
			assert.equal(bypassOpen.effectiveMode, "bypass");
			assert.equal(bypassOpen.injectedFlags.includes("--idle-timeout"), false);
			assert.equal(bypassOpen.defaultIdleTimeoutMs, "300000");

			const bypassHeaded = planSessionRoute({
				parsed: parseArgv(["--headed", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
			});
			assert.equal(bypassHeaded.defaultIdleTimeoutMs, undefined);

			const bypassCustomIdle = planSessionRoute({
				parsed: parseArgv([
					"--ignore-https-errors",
					"--idle-timeout",
					"900000",
					"open",
					"https://example.com",
				]),
				config,
				rootSessionId: "r1",
			});
			assert.equal(bypassCustomIdle.defaultIdleTimeoutMs, undefined);

			// Child env gets AGENT_BROWSER_IDLE_TIMEOUT_MS=300000 only when unset.
			const defaultedEnv = withDefaultIdleTimeoutEnv({}, freshOpen.defaultIdleTimeoutMs);
			assert.equal(defaultedEnv.AGENT_BROWSER_IDLE_TIMEOUT_MS, "300000");
			const preservedEnv = withDefaultIdleTimeoutEnv(
				{ AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000" },
				freshOpen.defaultIdleTimeoutMs,
			);
			assert.equal(preservedEnv.AGENT_BROWSER_IDLE_TIMEOUT_MS, "900000");
			const untouchedEnv = withDefaultIdleTimeoutEnv({}, freshHeaded.defaultIdleTimeoutMs);
			assert.equal(untouchedEnv.AGENT_BROWSER_IDLE_TIMEOUT_MS, undefined);
		},
	);

	nodeIt(
		"verifies daemon PIDs asynchronously without caching live PID reuse and skips ps for dead PIDs",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-ps-async-"));
			tempDirs.push(dir);
			const psCountFile = join(dir, "ps-count");
			const psOutputFile = join(dir, "ps-output");
			const fakeDaemon = join(dir, "agent-browser-fake");
			writeFileSync(fakeDaemon, "#!/usr/bin/env node\nsetInterval(() => {}, 60_000);\n");
			chmodSync(fakeDaemon, 0o755);
			const child = spawn(process.execPath, [fakeDaemon], { stdio: "ignore" });
			assert.ok(child.pid !== undefined);
			const childPid = child.pid;

			writeFileSync(psOutputFile, `Tue Jan  1 01:02:03 2030 ${process.execPath} ${fakeDaemon}\n`);
			const mockPs = join(dir, "ps");
			writeFileSync(
				mockPs,
				`#!/bin/sh
printf x >> ${JSON.stringify(psCountFile)}
cat ${JSON.stringify(psOutputFile)}
`,
			);
			chmodSync(mockPs, 0o755);
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});

			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				PI_AGENT_BROWSER_BIN: fakeDaemon,
			});
			// Event loop ticks remain responsive while async ps runs.
			let timerFired = false;
			const tickPromise = (async () => {
				await sleep(0);
				timerFired = true;
			})();
			const firstMatch = await matchesAgentBrowserDaemonProcess(childPid, env, "darwin");
			await tickPromise;
			assert.equal(firstMatch, true);
			assert.equal(timerFired, true);
			assert.equal(readFileSync(psCountFile, "utf8").length, 1);

			// If the PID is recycled by an unrelated process, a subsequent check MUST reject immediately.
			writeFileSync(psOutputFile, "Tue Jan  1 01:02:04 2030 /usr/bin/unrelated-process --flag\n");
			assert.equal(await matchesAgentBrowserDaemonProcess(childPid, env, "darwin"), false);
			assert.equal(readFileSync(psCountFile, "utf8").length, 2);

			// Dead PID fails fast via probeProcess without spawning ps.
			child.kill("SIGTERM");
			for (let i = 0; i < 40 && probeProcess(childPid) !== "dead"; i++) {
				await sleep(25);
			}
			assert.equal(await matchesAgentBrowserDaemonProcess(childPid, env, "darwin"), false);
			assert.equal(
				readFileSync(psCountFile, "utf8").length,
				2,
				"dead PID must fail fast without spawning ps",
			);
		},
	);

	nodeIt(
		"throttles warm ensureSharedHost marker reaping per profile root within 20s and still reaps across roots or after TTL",
		async (t) => {
			const rootA = mkdtempSync(join(tmpdir(), "piab-reap-ttl-a-"));
			const rootB = mkdtempSync(join(tmpdir(), "piab-reap-ttl-b-"));
			tempDirs.push(rootA, rootB);
			let wsClosed = 0;
			const cdp = await startCdpWithWsClose([], () => {
				wsClosed += 1;
			});
			const envA = createIsolatedTestEnv({
				HOME: rootA,
				PI_AGENT_BROWSER_PROFILE_ROOT: rootA,
				AGENT_BROWSER_SOCKET_DIR: rootA,
			});
			const envB = createIsolatedTestEnv({
				HOME: rootB,
				PI_AGENT_BROWSER_PROFILE_ROOT: rootB,
				AGENT_BROWSER_SOCKET_DIR: rootB,
			});
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			const profileA = resolveSharedProfileDir(config, undefined, envA).profileDir;
			const profileB = resolveSharedProfileDir(config, undefined, envB).profileDir;
			for (const profileDir of [profileA, profileB]) {
				mkdirSync(profileDir, { recursive: true });
				writeFileSync(
					join(profileDir, "DevToolsActivePort"),
					`${cdp.port}\n/devtools/browser/perf-fixture\n`,
				);
			}
			const plantDeadMarker = (root: string, name: string) => {
				const tabsDir = join(root, ".pi-tabs");
				mkdirSync(tabsDir, { recursive: true });
				const file = join(tabsDir, `${name}.json`);
				writeFileSync(
					file,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						owners: [999_999_999],
						targetId: name,
						ownedTargetIds: [name],
					}),
				);
				return file;
			};

			const realNow = Date.now;
			let fakeNow = realNow();
			Date.now = () => fakeNow;
			t.after(() => {
				Date.now = realNow;
			});

			// First warm call for rootA reaps immediately.
			const deadA1 = plantDeadMarker(rootA, "dead-a1");
			await ensureSharedHost({ config, cwd: rootA, env: envA });
			assert.equal(existsSync(deadA1), false);

			// Second warm call inside 20s skips reaping on rootA.
			const deadA2 = plantDeadMarker(rootA, "dead-a2");
			fakeNow += 5_000;
			await ensureSharedHost({ config, cwd: rootA, env: envA });
			assert.equal(existsSync(deadA2), true, "warm call within TTL must skip marker scan");

			// A different profile root still reaps immediately.
			const deadB1 = plantDeadMarker(rootB, "dead-b1");
			await ensureSharedHost({ config, cwd: rootB, env: envB });
			assert.equal(existsSync(deadB1), false, "different profile root must reap immediately");

			// Advancing past the 20s TTL reaps rootA again.
			fakeNow += 20_000;
			await ensureSharedHost({ config, cwd: rootA, env: envA });
			assert.equal(existsSync(deadA2), false, "expired TTL must trigger marker reap");
			assert.equal(wsClosed, 0);
		},
	);

	nodeIt(
		"skips duplicate tab-marker reap on first attach after ensureSharedHost and does not cache failed concurrent reaps",
		async (t) => {
			const root = mkdtempSync(join(tmpdir(), "piab-reap-attach-"));
			const failRoot = mkdtempSync(join(tmpdir(), "piab-reap-fail-"));
			tempDirs.push(root, failRoot);
			let wsClosed = 0;
			const cdp = await startCdpWithWsClose([], () => {
				wsClosed += 1;
			});
			const bin = join(root, "fake-agent-browser");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const session = args[args.indexOf("--session") + 1];
const dir = process.env.AGENT_BROWSER_SOCKET_DIR;
if (dir && session) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, session + ".pid"), String(process.pid));
}
if (args.includes("tab")) {
	console.log(JSON.stringify({ success: true, data: { targetId: "T_ATTACH_1" }, error: null }));
}
`,
			);
			chmodSync(bin, 0o755);
			const env = createIsolatedTestEnv({
				HOME: root,
				PI_AGENT_BROWSER_PROFILE_ROOT: root,
				AGENT_BROWSER_SOCKET_DIR: root,
				PI_AGENT_BROWSER_BIN: bin,
			});
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			const profileDir = resolveSharedProfileDir(config, undefined, env).profileDir;
			mkdirSync(profileDir, { recursive: true });
			writeFileSync(
				join(profileDir, "DevToolsActivePort"),
				`${cdp.port}\n/devtools/browser/perf-fixture\n`,
			);

			const realNow = Date.now;
			let fakeNow = realNow();
			Date.now = () => fakeNow;
			t.after(() => {
				Date.now = realNow;
			});

			const host = await ensureSharedHost({ config, cwd: root, env });
			const tabsDir = join(root, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });
			const plantedAfterEnsure = join(tabsDir, "dead-after-ensure.json");
			writeFileSync(
				plantedAfterEnsure,
				JSON.stringify({
					port: cdp.port,
					browserId: "/devtools/browser/perf-fixture",
					owners: [999_999_999],
					targetId: "T_DEAD_AFTER",
					ownedTargetIds: ["T_DEAD_AFTER"],
				}),
			);
			await ensureSessionAttachedLocked({
				sessionName: "pi-root-attach-once",
				host,
				cwd: root,
				env,
			});
			assert.equal(
				existsSync(plantedAfterEnsure),
				true,
				"first attach right after ensureSharedHost must not perform a duplicate marker scan",
			);

			// A dead marker planted before a TTL-hit ensureSharedHost + new attach must reap immediately.
			fakeNow += 5_000;
			const hostOnTtlHit = await ensureSharedHost({ config, cwd: root, env });
			assert.equal(
				existsSync(plantedAfterEnsure),
				true,
				"TTL-hit ensureSharedHost must skip reaping",
			);
			await ensureSessionAttachedLocked({
				sessionName: "pi-root-attach-after-ttl-hit",
				host: hostOnTtlHit,
				cwd: root,
				env,
			});
			assert.equal(
				existsSync(plantedAfterEnsure),
				false,
				"new attach after a TTL-hit ensureSharedHost must force an immediate marker reap",
			);

			// Two concurrent forced reaps that both fail must not suppress a subsequent warm reap.
			const failEnv = createIsolatedTestEnv({
				HOME: failRoot,
				PI_AGENT_BROWSER_PROFILE_ROOT: failRoot,
				AGENT_BROWSER_SOCKET_DIR: failRoot,
			});
			const failProfile = resolveSharedProfileDir(config, undefined, failEnv).profileDir;
			let releaseFirst: (() => void) | undefined;
			const firstStarted = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			let failAttempts = 0;
			const failingReap = async () => {
				failAttempts += 1;
				if (failAttempts === 1) {
					releaseFirst?.();
					await sleep(20);
				}
				throw new Error("simulated reap failure");
			};
			const first = reapDeadSessionsForEnsure({
				profileDir: failProfile,
				cwd: failRoot,
				env: failEnv,
				force: true,
				runReap: failingReap,
			});
			await firstStarted;
			fakeNow += 5_000;
			const second = reapDeadSessionsForEnsure({
				profileDir: failProfile,
				cwd: failRoot,
				env: failEnv,
				force: true,
				runReap: failingReap,
			});
			const results = await Promise.allSettled([first, second]);
			assert.equal(results[0].status, "rejected");
			assert.equal(results[1].status, "rejected");

			let warmCalls = 0;
			await reapDeadSessionsForEnsure({
				profileDir: failProfile,
				cwd: failRoot,
				env: failEnv,
				force: false,
				runReap: async () => {
					warmCalls += 1;
				},
			});
			assert.equal(warmCalls, 1, "failed concurrent forced reaps must not poison TTL cache");
			assert.equal(wsClosed, 0);
		},
	);
});
