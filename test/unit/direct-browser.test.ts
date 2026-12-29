import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
	appendFileSync,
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
import { hostname, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, beforeEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runCli } from "../../extensions/agent-browser/cli.js";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { darwinAuthWindowProbe } from "../../extensions/agent-browser/lib/darwin-auth-window.js";
import {
	buildDirectBrowserFlags,
	readLiveProcessMarker,
	startDirectHeadlessHost,
} from "../../extensions/agent-browser/lib/direct-browser.js";
import { watcherPid } from "../../extensions/agent-browser/lib/host-watch.js";
import {
	probeProcess,
	readProcessCreationTime,
} from "../../extensions/agent-browser/lib/process-identity.js";
import {
	ensureSharedHost,
	formatBrowserAuthMessage,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	quitBrowserHint,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { resolveUpstreamLaunchFlags } from "../../extensions/agent-browser/lib/upstream-launch-flags.js";
import { closeServer, createIsolatedTestEnv, expectRecord, listenOnLoopback } from "../helpers.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const servers: Server[] = [];

function makeIsolatedTestEnv(homeDir: string, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return createIsolatedTestEnv({
		HOME: homeDir,
		USERPROFILE: homeDir,
		PI_AGENT_BROWSER_CONFIG: "",
		AGENT_BROWSER_CONFIG: "",
		AGENT_BROWSER_PROXY: "",
		AGENT_BROWSER_PROXY_USERNAME: "",
		AGENT_BROWSER_PROXY_PASSWORD: "",
		AGENT_BROWSER_PROXY_BYPASS: "",
		AGENT_BROWSER_ARGS: "",
		AGENT_BROWSER_USER_AGENT: "",
		AGENT_BROWSER_IGNORE_HTTPS_ERRORS: "",
		HTTP_PROXY: "",
		http_proxy: "",
		HTTPS_PROXY: "",
		https_proxy: "",
		ALL_PROXY: "",
		all_proxy: "",
		NO_PROXY: "",
		no_proxy: "",
		...overrides,
	});
}

interface LaunchEntry {
	readonly pid: number;
	readonly args: string[];
}

function parseLaunchEntries(logPath: string): LaunchEntry[] {
	if (!existsSync(logPath)) {
		return [];
	}
	const out: LaunchEntry[] = [];
	for (const line of readFileSync(logPath, "utf8").trim().split("\n")) {
		if (line.length === 0) {
			continue;
		}
		const rec = expectRecord(JSON.parse(line), "launch log entry");
		const pid = typeof rec.pid === "number" ? rec.pid : 0;
		const args = Array.isArray(rec.args)
			? rec.args.filter((item): item is string => typeof item === "string")
			: [];
		out.push({ pid, args });
	}
	return out;
}

async function waitForLaunchEntries(
	logPath: string,
	expectedCount: number,
	deadline = Date.now() + 5_000,
): Promise<LaunchEntry[]> {
	const entries = parseLaunchEntries(logPath);
	if (entries.length >= expectedCount) {
		return entries;
	}
	if (Date.now() >= deadline) {
		throw new Error(`Timed out waiting for ${expectedCount} browser launch entries`);
	}
	await new Promise<void>((resolvePromise) => {
		setTimeout(resolvePromise, 25);
	});
	return waitForLaunchEntries(logPath, expectedCount, deadline);
}

function killLoggedPids(logPath: string): void {
	for (const entry of parseLaunchEntries(logPath)) {
		if (entry.pid > 0) {
			try {
				process.kill(entry.pid, "SIGTERM");
			} catch {
				continue;
			}
		}
	}
}

async function startMockCdpServer(): Promise<{ readonly port: number }> {
	const server = createServer((req, res) => {
		if (req.url === "/json/version") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					Browser: "Brave/Fake",
					webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/fixture`,
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	servers.push(server);
	const port = await listenOnLoopback(server);
	return { port };
}

function makeFakeBrowser(dir: string, logPath: string, port: number, portDelayMs = 0): string {
	const scriptPath = join(dir, "fake-chrome");
	writeFileSync(
		scriptPath,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const dataArg = args.find((a) => a.startsWith("--user-data-dir="));
const dataDir = dataArg ? dataArg.slice("--user-data-dir=".length) : "";
if (args.includes("--remote-debugging-port=0") && dataDir) {
	fs.mkdirSync(dataDir, { recursive: true });
	const writePort = () => fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${port}\\n/devtools/browser/fixture\\n");
	if (${portDelayMs} > 0) setTimeout(writePort, ${portDelayMs}); else writePort();
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
	);
	chmodSync(scriptPath, 0o755);
	return scriptPath;
}

function makeFakeAgentBin(dir: string, logPath: string, port: number): string {
	const scriptPath = join(dir, "fake-agent-browser");
	writeFileSync(
		scriptPath,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const profIdx = args.indexOf("--profile");
if (profIdx !== -1 && args.includes("open")) {
	const profileDir = args[profIdx + 1];
	fs.mkdirSync(profileDir, { recursive: true });
	fs.writeFileSync(path.join(profileDir, "DevToolsActivePort"), "${port}\\n/devtools/browser/fixture\\n");
}
process.stdout.write(JSON.stringify({ success: true, data: {} }));
`,
	);
	chmodSync(scriptPath, 0o755);
	return scriptPath;
}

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

nodeIt(
	"uses a mock Keychain only for a macOS browser home without Keychains or an explicit store",
	(t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-keychains-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		t.mock.property(process, "platform", "darwin");
		const env = makeIsolatedTestEnv(dir, {});
		assert.ok(buildDirectBrowserFlags(env, dir).includes("--use-mock-keychain"));
		assert.equal(
			buildDirectBrowserFlags({ ...env, AGENT_BROWSER_ARGS: "--use-mock-keychain" }, dir).filter(
				(arg) => arg === "--use-mock-keychain",
			).length,
			1,
		);
		assert.ok(
			!buildDirectBrowserFlags(
				{
					...env,
					AGENT_BROWSER_ARGS: "--password-store=basic",
				},
				dir,
			).includes("--use-mock-keychain"),
		);
		mkdirSync(join(dir, "Library", "Keychains"), { recursive: true });
		assert.ok(!buildDirectBrowserFlags(env, dir).includes("--use-mock-keychain"));
	},
);

nodeIt(
	"waits for Chrome identity to settle both before capture and after DevToolsActivePort appears",
	{ skip: process.platform === "win32" },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-late-lock-"));
		tempDirs.push(dir);
		const profileDir = join(dir, "profile"),
			log = join(dir, "chrome.log");
		mkdirSync(profileDir);
		const lock = join(profileDir, "SingletonLock"),
			marker = join(profileDir, ".pi-host.json");
		const cdp = await startMockCdpServer();
		const executablePath = makeFakeBrowser(dir, log, cdp.port, 10_000);
		if (process.platform === "linux") {
			// libuv overwrites /proc/<pid>/cmdline with a single title, like Chrome before SingletonLock.
			appendFileSync(
				executablePath,
				'process.title = "chrome --user-data-dir=" + dataDir + " --headless=new";\n',
			);
		}
		const delayLock = () => {
			rmSync(lock, { force: true });
			// On platforms without /proc, an unreadable lock produces the same unknown observation.
			if (process.platform !== "linux") {
				writeFileSync(lock, "not a symlink yet");
			}
		};
		const env = makeIsolatedTestEnv(dir, { PI_AGENT_BROWSER_PROFILE_ROOT: dir });
		delayLock();
		const started = startDirectHeadlessHost({ cwd: dir, profileDir, executablePath, env });
		const settled = Promise.allSettled([started]);
		try {
			const [launch] = await waitForLaunchEntries(log, 1);
			assert.ok(launch);
			await sleep(250);
			assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown");
			rmSync(lock, { force: true });
			symlinkSync(`${hostname()}-${launch.pid}`, lock);
			for (let i = 0; i < 100 && !readFileSync(marker, "utf8").includes("creationTime"); i++) {
				await sleep(20);
			}
			assert.match(readFileSync(marker, "utf8"), /creationTime/u);
			delayLock();
			writeFileSync(
				join(profileDir, "DevToolsActivePort"),
				`${cdp.port}\n/devtools/browser/fixture\n`,
			);
			await sleep(250);
			assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown");
			rmSync(lock, { force: true });
			symlinkSync(`${hostname()}-${launch.pid}`, lock);
			assert.equal((await started).port, cdp.port);
			assert.equal((await readLiveProcessMarker(marker))?.identity, "match");
			await stopSharedHost({
				cwd: dir,
				config: { mode: "shared", idleTimeoutMs: 0, executablePath },
				env,
			});
			assert.equal(probeProcess(launch.pid), "dead");
		} finally {
			killLoggedPids(log);
			await settled;
		}
	},
);

nodeIt(
	"waits for a bash wrapper launcher to exec Chrome and still rejects a wrapper that execs an unrelated process",
	{ skip: process.platform === "win32" },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-bash-wrapper-"));
		tempDirs.push(dir);
		const profileDir = join(dir, "profile");
		mkdirSync(profileDir);
		const log = join(dir, "chrome.log");
		const cdp = await startMockCdpServer();
		const chromeBin = join(dir, "chrome");
		symlinkSync(process.execPath, chromeBin);
		const fakeChromeJs = join(dir, "fake-chrome.cjs");
		writeFileSync(
			fakeChromeJs,
			`const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const dataArg = args.find((a) => a.startsWith("--user-data-dir="));
const dataDir = dataArg ? dataArg.slice("--user-data-dir=".length) : "";
if (args.includes("--remote-debugging-port=0") && dataDir) {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${cdp.port}\\n/devtools/browser/fixture\\n");
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
		);
		const wrapper = join(dir, "google-chrome");
		writeFileSync(
			wrapper,
			`#!/bin/bash
sleep 0.25
exec ${JSON.stringify(chromeBin)} ${JSON.stringify(fakeChromeJs)} "$@"
`,
			{ mode: 0o755 },
		);
		const env = makeIsolatedTestEnv(dir, { PI_AGENT_BROWSER_PROFILE_ROOT: dir });
		try {
			const endpoint = await startDirectHeadlessHost({
				cwd: dir,
				profileDir,
				executablePath: wrapper,
				env,
			});
			assert.equal(endpoint.port, cdp.port);
			const [launch] = await waitForLaunchEntries(log, 1);
			assert.ok(launch);
			const marker = await readLiveProcessMarker(join(profileDir, ".pi-host.json"));
			assert.equal(marker?.identity, "match");
			assert.equal(marker.pid, launch.pid);
			await stopSharedHost({
				cwd: dir,
				config: { mode: "shared", idleTimeoutMs: 0, executablePath: wrapper },
				env,
			});
			assert.equal(probeProcess(launch.pid), "dead");
		} finally {
			killLoggedPids(log);
		}

		// A bash wrapper that execs an unrelated non-browser process must still fail and be cleaned up.
		const badProfile = join(dir, "bad-profile");
		mkdirSync(badProfile);
		const badPidFile = join(dir, "bad.pid");
		const badWrapper = join(dir, "bad-google-chrome");
		writeFileSync(
			badWrapper,
			`#!/bin/bash
printf '%s\\n' "$$" > ${JSON.stringify(badPidFile)}
sleep 0.25
exec ${JSON.stringify(process.execPath)} -e "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 60_000);"
`,
			{ mode: 0o755 },
		);
		await assert.rejects(
			startDirectHeadlessHost({
				cwd: dir,
				profileDir: badProfile,
				executablePath: badWrapper,
				env,
			}),
			/did not leave a live, verified profile owner/u,
		);
		const badPid = Number(readFileSync(badPidFile, "utf8").trim());
		assert.ok(badPid > 0);
		assert.equal(probeProcess(badPid), "dead");
		assert.equal(existsSync(join(badProfile, ".pi-host.json")), false);
	},
);

nodeIt(
	"aborting an unverified launch terminates only its child and retires its watcher",
	{ skip: process.platform === "win32" },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-unknown-launch-"));
		tempDirs.push(dir);
		const profileDir = join(dir, "profile"),
			log = join(dir, "chrome.log");
		mkdirSync(profileDir);
		writeFileSync(join(profileDir, "SingletonLock"), "not a symlink");
		const executablePath = makeFakeBrowser(dir, log, 0);
		const env = makeIsolatedTestEnv(dir, { PI_AGENT_BROWSER_PROFILE_ROOT: dir });
		const controller = new AbortController();
		const marker = join(profileDir, ".pi-host.json");
		const started = startDirectHeadlessHost({
			cwd: dir,
			profileDir,
			hostSession: "unverified",
			executablePath,
			env,
			signal: controller.signal,
		});
		const settled = Promise.allSettled([started]);
		try {
			const [launch] = await waitForLaunchEntries(log, 1);
			assert.ok(launch);
			await sleep(240);
			const watcher = watcherPid(profileDir);
			assert.ok(watcher !== undefined);
			assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown");
			controller.abort();
			await assert.rejects(started, { name: "AbortError" });
			assert.equal(probeProcess(launch.pid), "dead");
			assert.equal(existsSync(marker), false);
			assert.equal(watcherPid(profileDir), undefined);
			for (let i = 0; i < 40 && probeProcess(watcher) !== "dead"; i++) {
				await sleep(20);
			}
			assert.equal(probeProcess(watcher), "dead");
		} finally {
			controller.abort();
			killLoggedPids(log);
			await settled;
		}
	},
);

nodeDescribe("direct clean auth & real-keychain shared host", () => {
	beforeEach((t) => {
		if ("mock" in t) {
			t.mock.property(browserTiming, "hostWatchEnabled", false);
		}
	});
	nodeIt(
		"never publishes the PID of a launcher that exits zero during the startup check",
		{
			skip: process.platform === "win32",
		},
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-exited-launcher-"));
			tempDirs.push(dir);
			const bin = join(dir, "launcher");
			writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			const agent = makeFakeAgentBin(dir, join(dir, "agent.log"), 0);
			const env = makeIsolatedTestEnv(dir, {
				PI_AGENT_BROWSER_BIN: agent,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			});
			const config = { mode: "shared", idleTimeoutMs: 0, executablePath: bin } as const;
			await assert.rejects(
				openSharedAuthWindow({ config, cwd: dir, env }),
				/exited immediately \(code 0\)|did not leave a live, verified profile owner/u,
			);
			await assert.rejects(
				ensureSharedHost({ config, cwd: dir, env }),
				/exited immediately \(code 0\)|did not leave a live, verified profile owner/u,
			);
			assert.equal(existsSync(join(dir, "profile", ".pi-auth.json")), false);
			assert.equal(existsSync(join(dir, "profile", ".pi-host.json")), false);
		},
	);

	nodeIt(
		"keeps the live host marker if SIGTERM does not stop it and never sends CDP to a reused port",
		{
			skip: process.platform === "win32",
		},
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-host-still-running-"));
			tempDirs.push(dir);
			let id = "fixture";
			let upgradeAttempts = 0;
			const server = createServer((req, res) => {
				res.end(
					JSON.stringify({
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/${id}`,
					}),
				);
			});
			server.on("upgrade", (_req, socket) => {
				upgradeAttempts++;
				socket.destroy();
			});
			servers.push(server);
			const port = await listenOnLoopback(server);
			const launchLog = join(dir, "browser.log");
			const chrome = makeFakeBrowser(dir, launchLog, port);
			const agent = makeFakeAgentBin(dir, join(dir, "agent.log"), port);
			const env = makeIsolatedTestEnv(dir, {
				PI_AGENT_BROWSER_BIN: agent,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_EXECUTABLE_PATH: chrome,
			});
			const config = { mode: "shared", idleTimeoutMs: 0 } as const;
			const options = { config, cwd: dir, env };
			try {
				const host = await ensureSharedHost(options);
				const marker = join(host.profileDir, ".pi-host.json");
				const portFile = join(host.profileDir, "DevToolsActivePort");
				const record = readFileSync(marker, "utf8");
				const pid = parseLaunchEntries(launchLog)[0]?.pid;
				assert.ok(pid !== undefined);
				const birth = await readProcessCreationTime(pid);
				assert.ok(birth !== undefined);
				assert.equal(expectRecord(JSON.parse(record), "host marker").creationTime, birth);
				assert.equal(
					(await inspectSharedHostStatus(config, undefined, env)).executablePath,
					chrome,
				);
				id = "replacement";
				writeFileSync(portFile, `${port}\n/devtools/browser/${id}\n`);
				const status = await inspectSharedHostStatus(config, undefined, env);
				assert.equal(status.port, undefined);
				assert.equal(status.hostPid, pid);

				const realKill = process.kill.bind(process);
				let termAttempts = 0;
				t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
					if (candidate === pid && signal === "SIGTERM") {
						termAttempts++;
						return true;
					}
					return realKill(candidate, signal);
				});
				t.mock.property(browserTiming, "sigtermGraceMs", 120);
				await assert.rejects(stopSharedHost(options), /Shared browser .* is still running/u);
				assert.equal(upgradeAttempts, 0);
				assert.equal(termAttempts, 1);
				assert.equal(readFileSync(marker, "utf8"), record);
				assert.ok(existsSync(portFile));
				assert.equal(parseLaunchEntries(launchLog).length, 1);
			} finally {
				t.mock.restoreAll();
				killLoggedPids(launchLog);
			}
		},
	);

	nodeIt(
		"CLI status reports an unverified host while showing the launch executable override",
		{
			skip: process.platform === "win32",
		},
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-cli-host-status-"));
			tempDirs.push(dir);
			const profile = join(dir, "profile");
			mkdirSync(profile);
			const bin = join(dir, "fake-browser");
			writeFileSync(
				bin,
				"#!/usr/bin/env node\nprocess.stdout.write('ready\\n');\nsetTimeout(() => {}, 30_000);\n",
				{ mode: 0o755 },
			);
			const browser = spawn(bin, [], { stdio: ["ignore", "pipe", "ignore"] });
			try {
				assert.ok(browser.pid !== undefined);
				await new Promise<void>((resolve, reject) => {
					browser.once("error", reject);
					browser.once("exit", (code, signal) =>
						reject(new Error(`fake browser exited early (${String(code ?? signal)})`)),
					);
					browser.stdout.once("data", () => {
						browser.stdout.destroy();
						resolve();
					});
				});
				symlinkSync(`${hostname()}-${browser.pid}`, join(profile, "SingletonLock"));
				const marker = join(profile, ".pi-host.json");
				writeFileSync(marker, JSON.stringify({ pid: browser.pid, executablePath: bin }));
				const env = makeIsolatedTestEnv(dir, {
					AGENT_BROWSER_EXECUTABLE_PATH: bin,
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config.json"),
					PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				});
				const textLines: string[] = [];
				assert.equal(
					await runCli(["status"], { cwd: dir, env, log: (line) => textLines.push(line) }),
					0,
				);
				assert.match(
					textLines.join("\n"),
					/host marker present .* process identity could not be verified/u,
				);
				const jsonLines: string[] = [];
				assert.equal(
					await runCli(["status", "--json"], {
						cwd: dir,
						env,
						log: (line) => jsonLines.push(line),
					}),
					0,
				);
				const data = expectRecord(
					expectRecord(JSON.parse(jsonLines.join("\n")), "status").sharedBrowser,
					"host",
				);
				assert.equal(data.executablePath, bin);
				assert.equal(data.unverifiedHostPid, browser.pid);
				assert.ok(existsSync(marker));
			} finally {
				browser.kill();
			}
		},
	);
	nodeIt(
		"launches /browser-auth cleanly without remote debugging or mock keychain and switches to direct headless host",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-direct-auth-"));
			tempDirs.push(dir);
			mkdirSync(join(dir, "Library", "Keychains"), { recursive: true });
			const logPath = join(dir, "browser-launches.jsonl");
			const agentLogPath = join(dir, "agent-calls.jsonl");
			const cdp = await startMockCdpServer();
			const fakeBrowser = makeFakeBrowser(dir, logPath, cdp.port);
			const fakeAgentBin = makeFakeAgentBin(dir, agentLogPath, cdp.port);

			const env = makeIsolatedTestEnv(dir, {
				// Setting PI_AGENT_BROWSER_BIN must NOT silently disable clean direct auth or direct headless host.
				PI_AGENT_BROWSER_BIN: fakeAgentBin,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
				AGENT_BROWSER_ARGS: "--lang=en-US,--disable-gpu",
				AGENT_BROWSER_PROXY: "http://proxy.internal:8080/",
				NO_PROXY: "localhost,127.0.0.1",
				AGENT_BROWSER_USER_AGENT: "CustomAgent/1.0",
				AGENT_BROWSER_IGNORE_HTTPS_ERRORS: "1",
			});
			assert.equal(resolveUpstreamLaunchFlags(env, dir).hasProxyAuth, false);
			const config = {
				mode: "shared" as const,
				idleTimeoutMs: 0,
				executablePath: fakeBrowser,
			};

			try {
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

				const launches1 = await waitForLaunchEntries(logPath, 1);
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

				const statusDuringAuth = await inspectSharedHostStatus(config, undefined, env);
				assert.equal(statusDuringAuth.running, false);
				assert.equal(statusDuringAuth.authWindowPid, auth.pid);

				await assert.rejects(
					() => ensureSharedHost({ config, cwd: dir, env }),
					/sign-in window is currently open/iu,
				);

				const headless = await openSharedAuthWindow({
					config,
					cwd: dir,
					env,
					headless: true,
				});
				assert.equal(headless.headed, false);
				assert.equal(headless.port, cdp.port);

				const launches2 = await waitForLaunchEntries(logPath, 2);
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

				await stopSharedHost({ config, cwd: dir, env });
				assert.equal(existsSync(join(auth.profileDir, ".pi-host.json")), false);
				assert.equal(existsSync(join(auth.profileDir, "DevToolsActivePort")), false);

				// Positive idleTimeoutMs delegates BOTH headed /browser-auth and headless host to agent-browser
				// so both share the same keychain mode and honor --idle-timeout without --args.
				const idleAuth = await openSharedAuthWindow({
					config: { mode: "shared", idleTimeoutMs: 45_000, executablePath: fakeBrowser },
					cwd: dir,
					env,
				});
				assert.equal(idleAuth.cleanAuth, false);
				assert.equal(idleAuth.headed, true);
				assert.equal(idleAuth.port, cdp.port);
				await stopSharedHost({
					config: { mode: "shared", idleTimeoutMs: 45_000, executablePath: fakeBrowser },
					cwd: dir,
					env,
				});

				const idleHost = await ensureSharedHost({
					config: { mode: "shared", idleTimeoutMs: 45_000, executablePath: fakeBrowser },
					cwd: dir,
					env,
				});
				assert.equal(idleHost.port, cdp.port);
				const agentCalls = parseLaunchEntries(agentLogPath);
				const idleOpen = agentCalls.find((c) => c.args.includes("45000"));
				assert.ok(idleOpen !== undefined);
				assert.ok(idleOpen.args.includes("--idle-timeout"));
				assert.ok(!idleOpen.args.includes("--args"));

				// Immediate non-zero exit rejects BOTH headed openSharedAuthWindow and headless ensureSharedHost.
				const failingBrowser = join(dir, "failing-chrome");
				writeFileSync(failingBrowser, "#!/bin/sh\nexit 1\n");
				chmodSync(failingBrowser, 0o755);
				await assert.rejects(
					() =>
						openSharedAuthWindow({
							config: { mode: "shared", idleTimeoutMs: 0, executablePath: failingBrowser },
							profileOverride: "failing-auth-profile",
							cwd: dir,
							env,
						}),
					/exited immediately/iu,
				);
				await assert.rejects(
					() =>
						ensureSharedHost({
							config: { mode: "shared", idleTimeoutMs: 0, executablePath: failingBrowser },
							profileOverride: "failing-host-profile",
							cwd: dir,
							env,
						}),
					/exited immediately|exited before DevToolsActivePort/iu,
				);
			} finally {
				killLoggedPids(logPath);
			}
		},
	);

	nodeIt(
		"delegates authenticated proxy launches to agent-browser while keeping unauthenticated proxy direct",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-proxy-auth-"));
			tempDirs.push(dir);
			const cdp = await startMockCdpServer();
			const browserLog = join(dir, "cred-browser.jsonl");
			const agentLog = join(dir, "cred-agent.jsonl");
			const fakeBrowser = makeFakeBrowser(dir, browserLog, cdp.port);
			const fakeAgent = makeFakeAgentBin(dir, agentLog, cdp.port);
			const credEnv = makeIsolatedTestEnv(dir, {
				PI_AGENT_BROWSER_BIN: fakeAgent,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "cred-profiles"),
				AGENT_BROWSER_PROXY: "http://alice:s3cr3t@auth-proxy.corp:8080/",
			});
			const credConfig = {
				mode: "shared" as const,
				idleTimeoutMs: 0,
				executablePath: fakeBrowser,
			};
			try {
				const host = await ensureSharedHost({ config: credConfig, cwd: dir, env: credEnv });
				assert.equal(host.port, cdp.port);
				assert.equal(existsSync(browserLog), false);
				assert.equal(existsSync(agentLog), true);

				const delegatedAuth = await openSharedAuthWindow({
					config: credConfig,
					cwd: dir,
					env: credEnv,
				});
				assert.equal(delegatedAuth.cleanAuth, false);
				assert.equal(delegatedAuth.headed, true);
				assert.equal(delegatedAuth.port, cdp.port);
				assert.equal(existsSync(browserLog), false);

				const unauthEnv = makeIsolatedTestEnv(dir, {
					PI_AGENT_BROWSER_BIN: fakeAgent,
					PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "cred-profiles"),
					AGENT_BROWSER_PROXY: "http://plain-proxy.corp:8080/",
				});
				assert.equal(resolveUpstreamLaunchFlags(unauthEnv, dir).hasProxyAuth, false);
				await openSharedAuthWindow({ config: credConfig, cwd: dir, env: unauthEnv });
				const entries = await waitForLaunchEntries(browserLog, 1);
				const joinedArgs = (entries[0]?.args ?? []).join(" ");
				assert.ok(joinedArgs.includes("--proxy-server=http://plain-proxy.corp:8080"));
			} finally {
				killLoggedPids(browserLog);
			}
		},
	);

	nodeIt(
		"settles standalone CLI `pi-agent-browser auth` and `auth --headless` cleanly without exit 13",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-cli-auth-"));
			tempDirs.push(dir);
			const logPath = join(dir, "cli-browser.jsonl");
			const agentLogPath = join(dir, "cli-agent.jsonl");
			const cdp = await startMockCdpServer();
			const fakeBrowser = makeFakeBrowser(dir, logPath, cdp.port, 150);
			const fakeAgent = makeFakeAgentBin(dir, agentLogPath, cdp.port);

			const globalConfig = join(dir, "config.json");
			writeFileSync(
				globalConfig,
				JSON.stringify({ browser: { mode: "shared", executablePath: fakeBrowser } }),
			);
			const profileRoot = join(dir, "profiles");
			const profileDir = join(profileRoot, "profile");
			const cliModule = pathToFileURL(resolvePath("extensions/agent-browser/cli.ts")).href;
			const tsxLoader = import.meta.resolve("tsx");
			const runCliSubprocess = (args: readonly string[], runEnv: NodeJS.ProcessEnv) =>
				execFileAsync(
					process.execPath,
					[
						"--import",
						tsxLoader,
						"--input-type=module",
						"-e",
						`import { runCli } from ${JSON.stringify(cliModule)}; process.exitCode = await runCli(process.argv.slice(1));`,
						...args,
					],
					{ cwd: dir, env: runEnv },
				);
			const env = makeIsolatedTestEnv(dir, {
				PI_AGENT_BROWSER_BIN: fakeAgent,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: globalConfig,
				PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
			});
			assert.equal(resolveUpstreamLaunchFlags(env, dir).hasProxyAuth, false);

			try {
				const authOut = await runCliSubprocess(["auth", "https://accounts.google.com"], env);
				assert.match(authOut.stdout, /Opened clean sign-in browser/u);
				assert.equal(existsSync(join(profileDir, ".pi-auth.json")), true);
				assert.equal(existsSync(`${profileDir}.lock`), false);
				assert.equal(existsSync(agentLogPath), false, "cold auth must not spawn a host daemon");

				const headlessOut = await runCliSubprocess(["auth", "--headless"], env);
				assert.match(headlessOut.stdout, /Switched shared browser/u);
				assert.equal(existsSync(join(profileDir, ".pi-auth.json")), false);
				assert.equal(existsSync(join(profileDir, ".pi-host.json")), true);
				assert.equal(existsSync(join(profileDir, ".pi-host-watch.pid")), false);
				assert.equal(existsSync(`${profileDir}.lock`), false);

				// Delegated CLI auth (positive idleTimeoutMs) states clearly that it is not no-CDP clean sign-in.
				const delegatedConfig = join(dir, "delegated-config.json");
				writeFileSync(
					delegatedConfig,
					JSON.stringify({
						browser: { mode: "shared", idleTimeoutMs: 45_000, executablePath: fakeBrowser },
					}),
				);
				const delegatedOut = await runCliSubprocess(["auth"], {
					...env,
					PI_AGENT_BROWSER_GLOBAL_CONFIG: delegatedConfig,
				});
				assert.match(delegatedOut.stdout, /Opened delegated sign-in browser via agent-browser/u);
				assert.match(delegatedOut.stdout, /Google Sign-In may reject it/u);
			} finally {
				killLoggedPids(logPath);
			}
		},
	);

	nodeIt(
		"treats recycled unrelated PIDs in .pi-auth.json and .pi-host.json as stale without sending SIGTERM",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recycled-pid-"));
			tempDirs.push(dir);
			const profileRoot = join(dir, "profiles");
			const profileDir = join(profileRoot, "profile");
			mkdirSync(profileDir, { recursive: true });
			const agentLog = join(dir, "recycled-agent.jsonl");
			const fakeAgent = makeFakeAgentBin(dir, agentLog, 0);
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: fakeAgent,
				PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
			});
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };

			const unrelated = spawn(
				process.execPath,
				["-e", "setTimeout(() => {}, 30000)", "--", `--user-data-dir=${profileDir}`],
				{
					stdio: "ignore",
				},
			);
			const unrelatedPid = unrelated.pid;
			if (unrelatedPid === undefined) {
				throw new Error("Expected unrelated test process PID");
			}
			try {
				symlinkSync(`${hostname()}-${unrelatedPid}`, join(profileDir, "SingletonLock"));
				writeFileSync(
					join(profileDir, ".pi-auth.json"),
					JSON.stringify({ pid: unrelatedPid, executablePath: "/usr/bin/chromium" }),
				);
				writeFileSync(
					join(profileDir, ".pi-host.json"),
					JSON.stringify({ pid: unrelatedPid, port: 65432, executablePath: "/usr/bin/chromium" }),
				);

				const status = await inspectSharedHostStatus(config, undefined, env);
				assert.equal(status.authWindowPid, undefined);
				assert.equal(existsSync(join(profileDir, ".pi-auth.json")), true);

				await stopSharedHost({ config, cwd: dir, env });
				assert.equal(existsSync(join(profileDir, ".pi-host.json")), false);
				assert.equal(existsSync(agentLog), false, "no delegated daemon to close");

				// The unrelated live process must still be alive (never SIGTERMed).
				assert.doesNotThrow(() => {
					process.kill(unrelatedPid, 0);
				});
			} finally {
				try {
					unrelated.kill("SIGTERM");
				} catch {
					// Already exited.
				}
			}
		},
	);
	nodeIt(
		"terminates spawned headless browser when AbortSignal fires before readiness",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-abort-host-"));
			tempDirs.push(dir);
			const profileDir = join(dir, "profile");
			mkdirSync(profileDir, { recursive: true });
			const pidFile = join(dir, "spawned.pid");
			const fakeChrome = join(dir, "hang-chrome");
			writeFileSync(
				fakeChrome,
				`#!/usr/bin/env node
const fs = require("node:fs");
const tmp = ${JSON.stringify(`${pidFile}.tmp`)};
fs.writeFileSync(tmp, String(process.pid));
fs.renameSync(tmp, ${JSON.stringify(pidFile)});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
			);
			chmodSync(fakeChrome, 0o755);
			const ac = new AbortController();
			const startPromise = startDirectHeadlessHost({
				executablePath: fakeChrome,
				profileDir,
				cwd: dir,
				env: createIsolatedTestEnv(),
				signal: ac.signal,
			});
			for (let i = 0; i < 40 && !existsSync(pidFile); i++) {
				await sleep(25);
			}
			const spawnedPid = Number(readFileSync(pidFile, "utf8").trim());
			const marker = await readLiveProcessMarker(join(profileDir, ".pi-host.json"));
			assert.ok(spawnedPid > 0, `expected fake browser PID > 0, got ${spawnedPid}`);
			ac.abort();
			await assert.rejects(startPromise);
			assert.equal(marker?.identity, "match");
			assert.equal(marker.pid, spawnedPid);
			assert.equal(marker.executablePath, fakeChrome);
			let alive = true;
			for (let i = 0; i < 40 && alive; i++) {
				try {
					process.kill(spawnedPid, 0);
					await sleep(25);
				} catch {
					alive = false;
				}
			}
			assert.equal(
				alive,
				false,
				`aborted startDirectHeadlessHost leaked browser PID ${spawnedPid}`,
			);
		},
	);
	nodeIt(
		"unblocks macOS /browser-auth when the last window closes without killing active or unrelated browsers",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-darwin-auth-window-"));
			tempDirs.push(dir);
			mkdirSync(join(dir, "Library", "Keychains"), { recursive: true });
			const logPath = join(dir, "browser-launches.jsonl");
			const cdp = await startMockCdpServer();
			const fakeBrowser = makeFakeBrowser(dir, logPath, cdp.port);
			const env = makeIsolatedTestEnv(dir, {
				PI_AGENT_BROWSER_BIN: join(dir, "missing-agent-browser"),
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
			});
			const config = {
				mode: "shared" as const,
				idleTimeoutMs: 0,
				executablePath: fakeBrowser,
			};
			const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000);"], {
				stdio: "ignore",
			});
			const unrelatedPid = unrelated.pid;
			assert.ok(typeof unrelatedPid === "number" && unrelatedPid > 0);

			t.mock.method(darwinAuthWindowProbe, "platform", () => "darwin");
			let windowState: "open" | "none" | "unknown" = "open";
			const probedPids: number[] = [];
			t.mock.method(darwinAuthWindowProbe, "probe", async (pid: number) => {
				probedPids.push(pid);
				return windowState;
			});

			try {
				const auth = await openSharedAuthWindow({
					config,
					cwd: dir,
					env,
					url: "https://accounts.google.com",
				});
				const authPid = auth.pid;
				assert.ok(typeof authPid === "number" && authPid > 0);
				const markerFile = join(auth.profileDir, ".pi-auth.json");
				const firstMarker = expectRecord(JSON.parse(readFileSync(markerFile, "utf8")));
				const firstLaunchedAt = Number(firstMarker.launchedAt);
				assert.ok(Number.isFinite(firstLaunchedAt) && firstLaunchedAt > 0);

				// Running /browser-auth a second time while active atomically refreshes the marker (no EEXIST).
				await sleep(10);
				const secondAuth = await openSharedAuthWindow({
					config,
					cwd: dir,
					env,
					url: "https://github.com/login",
				});
				assert.equal(secondAuth.pid, authPid);
				const refreshedMarker = expectRecord(JSON.parse(readFileSync(markerFile, "utf8")));
				assert.ok(Number(refreshedMarker.launchedAt) >= firstLaunchedAt);

				// Within startup grace window, even a "none" probe must NOT terminate the browser.
				windowState = "none";
				const graceMock = t.mock.property(browserTiming, "authWindowGraceMs", 60_000);
				await assert.rejects(
					() => ensureSharedHost({ config, cwd: dir, env }),
					/sign-in window is currently open/iu,
				);
				assert.equal(probeProcess(authPid), "live");

				// Past grace: "open" and "unknown" keep the sign-in window blocked and alive.
				graceMock.mock.restore();
				t.mock.property(browserTiming, "authWindowGraceMs", 0);
				for (const state of ["open", "unknown"] as const) {
					windowState = state;
					await assert.rejects(
						() => ensureSharedHost({ config, cwd: dir, env }),
						process.platform === "darwin"
							? /sign-in window is currently open.*close the sign-in window or quit the browser \(Cmd\+Q\)/iu
							: /sign-in window is currently open/iu,
					);
					assert.equal(probeProcess(authPid), "live");
				}
				const authMessage = formatBrowserAuthMessage(auth, undefined, "shared");
				if (process.platform === "darwin") {
					assert.match(
						quitBrowserHint(),
						/close the sign-in window or quit the browser \(Cmd\+Q\)/u,
					);
					assert.match(authMessage, /close the sign-in window or quit the browser \(Cmd\+Q\)/u);
				}

				// Past grace with "none" (user closed last window with Cmd+W/red X): releases cleanly and starts host.
				windowState = "none";
				const host = await ensureSharedHost({ config, cwd: dir, env });
				assert.equal(host.port, cdp.port);
				assert.equal(existsSync(markerFile), false);
				assert.equal(probeProcess(authPid), "dead");
				assert.ok(probedPids.includes(authPid));
				assert.equal(probedPids.includes(unrelatedPid), false);
				assert.equal(probeProcess(unrelatedPid), "live");
			} finally {
				await stopSharedHost({ config, cwd: dir, env }).catch(() => undefined);
				killLoggedPids(logPath);
				try {
					unrelated.kill("SIGTERM");
				} catch {
					// Already exited.
				}
			}
		},
	);
});
