import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { parseArgv } from "../extensions/agent-browser/lib/argv.js";
import {
	clearConfigCache,
	loadConfig,
	setConfigKey,
} from "../extensions/agent-browser/lib/config.js";
import {
	clearProcessIdentityCache,
	matchesAgentBrowserDaemonProcess,
	probeProcess,
} from "../extensions/agent-browser/lib/process-identity.js";
import { planSessionRoute } from "../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	ensureSharedHost,
} from "../extensions/agent-browser/lib/shared-browser.js";
import { closeServer, listenOnLoopback, parseJsonRecord } from "./helpers.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	clearConfigCache();
	clearProcessIdentityCache();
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

nodeDescribe("performance & resource utilization fixes", () => {
	nodeIt(
		"reaps dead-owner .pi-tabs markers, prunes extra about:blank tabs, sets lean headless flags, and stops shared Chrome at zero live owners",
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
					{ id: "T_BLANK_SENTINEL", url: "about:blank" },
					{ id: "T_BLANK_LEAK_1", url: "about:blank" },
					{ id: "T_BLANK_LEAK_2", url: "about:blank" },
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
			const env: NodeJS.ProcessEnv = {
				...process.env,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				PI_AGENT_BROWSER_BIN: join(dir, "no-agent-browser"),
			};
			const config = { mode: "shared" as const, idleTimeoutMs: 0, executablePath: chrome };

			// Plant one dead-owner marker and one live-owner marker before ensureSharedHost().
			const tabsDir = join(dir, ".pi-tabs");
			mkdirSync(tabsDir, { recursive: true });
			const deadMarker = join(tabsDir, "pi-root-dead-owner.json");
			const liveMarker = join(tabsDir, "pi-root-live-owner.json");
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
					!cdp.closedTargets.includes("T_BLANK_SENTINEL"),
					"1 sentinel about:blank tab must remain",
				);
				assert.ok(cdp.closedTargets.includes("T_BLANK_LEAK_1"));
				assert.ok(cdp.closedTargets.includes("T_BLANK_LEAK_2"));

				// With a second live marker present, closing one session must NOT stop the host.
				const secondLiveMarker = join(tabsDir, "pi-root-second-live.json");
				writeFileSync(
					secondLiveMarker,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						owners: [process.pid],
						targetId: "T_SECOND",
						ownedTargetIds: ["T_SECOND"],
					}),
				);
				const partialClose = await closeSharedAttachedSession({
					sessionName: "pi-root-second-live",
					config,
					cwd: dir,
					ownerPid: process.pid,
					env,
				});
				assert.equal(partialClose.closed, true);
				assert.equal(partialClose.hostStopped, undefined);
				assert.equal(cdp.browserCloseCalls(), 0);

				// With a debug hold (PI_AGENT_BROWSER_KEEP_HOST=1), closing the last live session keeps the host.
				const heldMarker = join(tabsDir, "pi-root-held.json");
				writeFileSync(
					heldMarker,
					JSON.stringify({
						port: cdp.port,
						browserId: "/devtools/browser/perf-fixture",
						owners: [process.pid],
						targetId: "T_HELD",
						ownedTargetIds: ["T_HELD"],
					}),
				);
				rmSync(liveMarker, { force: true });
				const heldClose = await closeSharedAttachedSession({
					sessionName: "pi-root-held",
					config,
					cwd: dir,
					ownerPid: process.pid,
					env: { ...env, PI_AGENT_BROWSER_KEEP_HOST: "1" },
				});
				assert.equal(heldClose.closed, true);
				assert.equal(heldClose.hostStopped, undefined);
				assert.equal(cdp.browserCloseCalls(), 0);

				// Closing the final live session without any hold gracefully stops the headless host via Browser.close.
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
				const finalClose = await closeSharedAttachedSession({
					sessionName: "pi-root-live-owner",
					config,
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
		"injects --idle-timeout 300000 on fresh and bypass routes unless caller passed --idle-timeout or --headed",
		() => {
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			const freshOpen = planSessionRoute({
				parsed: parseArgv(["open", "https://example.com"]),
				config,
				rootSessionId: "r1",
				freshSessionName: "pi-fresh-12345678-abcdef01",
			});
			assert.deepEqual(freshOpen.injectedFlags, [
				"--session",
				"pi-fresh-12345678-abcdef01",
				"--idle-timeout",
				"300000",
			]);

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

			const freshHeaded = planSessionRoute({
				parsed: parseArgv(["--headed", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
				freshSessionName: "pi-fresh-12345678-abcdef01",
			});
			assert.deepEqual(freshHeaded.injectedFlags, ["--session", "pi-fresh-12345678-abcdef01"]);

			const bypassOpen = planSessionRoute({
				parsed: parseArgv(["--ignore-https-errors", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
			});
			assert.equal(bypassOpen.effectiveMode, "bypass");
			assert.deepEqual(bypassOpen.injectedFlags.slice(2), ["--idle-timeout", "300000"]);

			const bypassHeaded = planSessionRoute({
				parsed: parseArgv(["--headed", "open", "https://example.com"]),
				config,
				rootSessionId: "r1",
			});
			assert.equal(bypassHeaded.injectedFlags.includes("--idle-timeout"), false);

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
			assert.equal(bypassCustomIdle.injectedFlags.includes("--idle-timeout"), false);
		},
	);

	nodeIt("closes bypassSessions on reload instead of dropping and leaking them", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-reload-bypass-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const fakeBin = join(dir, "fake-ab");
		writeFileSync(
			fakeBin,
			`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ success: true, data: { title: "ReloadTest" }, error: null }));
`,
		);
		chmodSync(fakeBin, 0o755);

		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_AGENT_BROWSER_BIN: fakeBin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-cfg.json"),
		};
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			noExtensions: true,
			extensionFactories: [
				(pi) => {
					agentBrowserExtension(pi, { env });
				},
			],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(dir),
		});
		try {
			const active = session.agent.state.tools.find((t) => t.name === "agent_browser");
			assert.ok(active !== undefined);
			await active.execute("bypass-call", {
				args: ["--ignore-https-errors", "get", "title"],
			});
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		} finally {
			session.dispose();
		}

		const lines = readFileSync(logPath, "utf8").trim().split("\n");
		assert.equal(lines.length, 2);
		assert.match(lines[0] ?? "", /"pi-bypass-[^"]+","--idle-timeout","300000"/u);
		assert.match(lines[1] ?? "", /"--session","pi-bypass-[^"]+","close"/u);
	});

	nodeIt(
		"caches verified daemon PID lookups without blocking on repeated ps calls and invalidates when dead",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-ps-cache-"));
			tempDirs.push(dir);
			const psCountFile = join(dir, "ps-count");
			const fakeDaemon = join(dir, "agent-browser-fake");
			writeFileSync(fakeDaemon, "#!/usr/bin/env node\nsetInterval(() => {}, 60_000);\n");
			chmodSync(fakeDaemon, 0o755);
			const child = spawn(process.execPath, [fakeDaemon], { stdio: "ignore" });
			assert.ok(child.pid !== undefined);
			const childPid = child.pid;

			const mockPs = join(dir, "ps");
			writeFileSync(
				mockPs,
				`#!/bin/sh
printf x >> ${JSON.stringify(psCountFile)}
printf 'Tue Jan  1 01:02:03 2030 %s %s\\n' ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeDaemon)}
`,
			);
			chmodSync(mockPs, 0o755);
			const originalPath = process.env.PATH;
			process.env.PATH = `${dir}:${originalPath ?? ""}`;
			t.after(() => {
				if (originalPath === undefined) {
					delete process.env.PATH;
				} else {
					process.env.PATH = originalPath;
				}
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});

			const env = { ...process.env, PI_AGENT_BROWSER_BIN: fakeDaemon };
			assert.equal(await matchesAgentBrowserDaemonProcess(childPid, env, "darwin"), true);
			assert.equal(await matchesAgentBrowserDaemonProcess(childPid, env, "darwin"), true);
			assert.equal(readFileSync(psCountFile, "utf8").length, 1, "second check must hit PID cache");

			child.kill("SIGTERM");
			for (let i = 0; i < 40 && probeProcess(childPid) !== "dead"; i++) {
				await sleep(25);
			}
			assert.equal(await matchesAgentBrowserDaemonProcess(childPid, env, "darwin"), false);
			assert.equal(
				readFileSync(psCountFile, "utf8").length,
				1,
				"dead PID must fail fast without spawning ps",
			);
		},
	);

	nodeIt("caches loadConfig by file stat signatures and invalidates on write", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-cfg-cache-"));
		tempDirs.push(dir);
		const cfgPath = join(dir, "config.json");
		writeFileSync(cfgPath, JSON.stringify({ browser: { mode: "ephemeral" } }));
		const env = { PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath };

		const first = loadConfig({ cwd: dir, isProjectTrusted: false, env });
		const second = loadConfig({ cwd: dir, isProjectTrusted: false, env });
		assert.equal(first, second, "unchanged config files must return cached ResolvedConfig");
		assert.equal(first.browser.mode, "ephemeral");

		setConfigKey(cfgPath, "browser.mode", "auto-connect");
		const updated = loadConfig({ cwd: dir, isProjectTrusted: false, env });
		assert.notEqual(updated, first);
		assert.equal(updated.browser.mode, "auto-connect");
	});
});
