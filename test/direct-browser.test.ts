import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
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
import { hostname, tmpdir } from "node:os";
import { delimiter, join, resolve as resolvePath } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	resolveUpstreamLaunchFlags,
	stopSharedHost,
} from "../extensions/agent-browser/lib/shared-browser.js";
import {
	readLiveProcessMarker,
	startDirectHeadlessHost,
} from "../extensions/agent-browser/lib/direct-browser.js";
import {
	matchesAgentBrowserDaemonProcess,
	matchesProfileBrowserArgv,
	matchesWindowsDaemonExecutable,
} from "../extensions/agent-browser/lib/process-identity.js";
import { closeServer, expectRecord, listenOnLoopback } from "./helpers.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const servers: Server[] = [];

nodeIt(
	"matches the full Linux Chromium profile even when part of its name looks like a switch",
	{ skip: process.platform === "win32" },
	(t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab profiles-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const prefix = join(dir, "main");
		const profile = `${prefix} --work`;
		const pid = process.pid;
		const title = "/opt/chromium/chromium";
		const matches = (argv: readonly string[], candidate = profile) =>
			matchesProfileBrowserArgv(argv, candidate, pid);

		mkdirSync(profile);
		mkdirSync(prefix);
		assert.equal(matches([title]), false, "a browser command alone needs the lock");
		assert.equal(matches([title, `--user-data-dir=${profile}`]), true);
		for (const separator of ["=", " "]) {
			const flattened = [`${title} --user-data-dir${separator}${profile} --headless`];
			assert.equal(matches(flattened, prefix), false, "the shorter profile has no lock");
			assert.equal(matches(flattened), false, "a switch boundary without a lock is ambiguous");
			assert.equal(matches([`${title} --user-data-dir${separator}${profile}`]), true);
		}

		symlinkSync(`${hostname()}-${pid}`, join(profile, "SingletonLock"));
		symlinkSync(`${hostname()}-${pid + 1}`, join(prefix, "SingletonLock"));
		assert.equal(matches([title]), true, "the lock identifies an otherwise bare browser title");
		assert.equal(matches([title, "--headless"]), true);
		assert.equal(matches(["/usr/bin/node", `--user-data-dir=${profile}`]), false);
		assert.equal(matches([`/usr/bin/node --user-data-dir=${profile}`]), false);
		assert.equal(matches(["/usr/bin/node"]), false);
		assert.equal(matches([title, `--user-data-dir=${prefix}`], prefix), false);
		assert.equal(
			matches([title, `--user-data-dir=${profile}`, `--user-data-dir=${prefix}`]),
			false,
		);
		for (const separator of ["=", " "]) {
			const arg = `--user-data-dir${separator}${profile}`;
			const flattened = [`${title} ${arg} --headless`];
			assert.equal(matches(flattened), true);
			assert.equal(
				matches(flattened, prefix),
				false,
				"the shorter profile is owned by another PID",
			);
			assert.equal(matches([`${title} ${arg}`]), true);
			assert.equal(matches([`${title} ${arg}-other --headless`]), false);
			assert.equal(matches([`${title} ${arg} other --headless`]), false);
			assert.equal(matches([`${title} ${arg} --user-data-dir=${prefix}`]), false);
			assert.equal(matches([`${title} --not-${arg} --headless`]), false);
			assert.equal(matches([title, `description: ${arg}`, "--headless"]), false);
		}
		assert.equal(matches([`${title} --user-data-dir=${prefix}`], prefix), false);
		assert.equal(matches([title, `--user-data-dir=${profile}`]), true);
		assert.equal(matches([title, "--user-data-dir", profile]), true);
		assert.equal(matches([title, "--user-data-dir", "", profile]), false);

		rmSync(join(profile, "SingletonLock"));
		writeFileSync(join(profile, "SingletonLock"), `${hostname()}-${pid}`);
		assert.equal(
			matches([title, `--user-data-dir=${profile}`]),
			false,
			"a non-symlink lock is not a missing lock",
		);
	},
);

nodeIt(
	"matches macOS Chrome/Brave names and symlinked recorded executable paths without deleting markers on status",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-canonical-browser-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const profile = join(dir, "profile");
		mkdirSync(profile);
		const pid = process.pid;
		symlinkSync(`${hostname()}-${pid}`, join(profile, "SingletonLock"));

		for (const macBrowser of [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		]) {
			assert.equal(
				matchesProfileBrowserArgv([macBrowser, `--user-data-dir=${profile}`], profile, pid),
				true,
			);
			assert.equal(
				matchesProfileBrowserArgv(
					[`${macBrowser} --user-data-dir=${profile} --headless`],
					profile,
					pid,
				),
				true,
			);
			assert.equal(matchesProfileBrowserArgv([macBrowser], profile, pid), true);
		}
		assert.equal(
			matchesProfileBrowserArgv(
				[
					`/usr/bin/python3 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${profile}`,
				],
				profile,
				pid,
			),
			false,
		);

		assert.equal(
			matchesProfileBrowserArgv(
				["/opt/chromium/chrome-headless-shell", `--user-data-dir=${profile}`],
				profile,
				pid,
			),
			true,
		);
		assert.equal(
			matchesProfileBrowserArgv(
				[`/opt/chromium/chrome-headless-shell --user-data-dir=${profile}`],
				profile,
				pid,
			),
			true,
		);

		const realBin = join(dir, "custom-browser-real");
		const linkBin = join(dir, "custom-browser-link");
		writeFileSync(realBin, "#!/bin/sh\n", { mode: 0o755 });
		symlinkSync(realBin, linkBin);
		assert.equal(
			matchesProfileBrowserArgv([realBin, `--user-data-dir=${profile}`], profile, pid, linkBin),
			true,
		);
		assert.equal(
			matchesProfileBrowserArgv([`${realBin} --user-data-dir=${profile}`], profile, pid, linkBin),
			true,
		);
		assert.equal(
			matchesProfileBrowserArgv(
				["/bin/sh", "/tmp/unrelated/chrome", `--user-data-dir=${profile}`],
				profile,
				pid,
				linkBin,
			),
			false,
		);

		// inspectSharedHostStatus reads stale auth markers without waiting on the profile lock or deleting them.
		const profileRoot = join(dir, "profiles");
		const profileDir = join(profileRoot, "profile");
		mkdirSync(profileDir, { recursive: true });
		const authPath = join(profileDir, ".pi-auth.json");
		const lockPath = `${profileDir}.lock`;
		writeFileSync(authPath, JSON.stringify({ pid: 999_999, launchedAt: Date.now() }));
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));
		const status = await inspectSharedHostStatus({ mode: "shared", idleTimeoutMs: 0 }, undefined, {
			...process.env,
			PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
		});
		assert.equal(status.authWindowPid, undefined);
		assert.equal(existsSync(authPath), true, "read-only status must not delete stale auth markers");
	},
);

nodeIt(
	"identifies a Windows daemon by its executable, never by a path mentioned in arguments",
	() => {
		const daemon = "C:\\Program Files\\agent-browser.exe";
		const unrelated = "C:\\Tools\\other.exe";
		assert.equal(
			matchesWindowsDaemonExecutable("c:/program files/AGENT-BROWSER.EXE", daemon),
			true,
		);
		assert.equal(matchesWindowsDaemonExecutable(unrelated, daemon), false);
		assert.equal(
			matchesWindowsDaemonExecutable(`"${unrelated}" --input "${daemon}"`, daemon),
			false,
		);
		assert.equal(matchesWindowsDaemonExecutable("C:\\Tools\\agent-browser.exe", daemon), false);
	},
);

nodeIt(
	"keeps Windows profiles occupied when a live browser marker cannot be verified",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-unknown-marker-"));
		const previousPath = process.env.PATH;
		process.env.PATH = [dir, previousPath].filter(Boolean).join(delimiter);
		t.after(() => {
			if (previousPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = previousPath;
			}
			rmSync(dir, { recursive: true, force: true });
		});
		const powershell = join(dir, "powershell.exe");
		writeFileSync(powershell, '#!/bin/sh\nprintf "Access denied\\n" >&2\nexit 1\n', {
			mode: 0o755,
		});
		const browser = join(dir, "browser.exe");
		const launchLog = join(dir, "launch.log");
		writeFileSync(browser, '#!/bin/sh\nprintf "called\\n" >> "$LAUNCH_LOG"\nexit 1\n', {
			mode: 0o755,
		});
		const profileDir = join(dir, "profiles", "profile");
		mkdirSync(profileDir, { recursive: true });
		const portFile = join(profileDir, "DevToolsActivePort");
		writeFileSync(portFile, "unreachable endpoint");
		const env = makeIsolatedTestEnv(dir, {
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
			PI_AGENT_BROWSER_BIN: browser,
			LAUNCH_LOG: launchLog,
		});
		const pid = 987_654;
		const record = JSON.stringify({ pid, executablePath: browser });
		let denyLiveness = false;
		const signals: (number | NodeJS.Signals | undefined)[] = [];
		const realKill = process.kill.bind(process);
		t.mock.property(process, "platform", "win32");
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			if (candidate !== pid) {
				return realKill(candidate, signal);
			}
			if (signal !== 0) {
				signals.push(signal);
			}
			if (denyLiveness) {
				throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
			}
			return true;
		});

		for (const markerName of [".pi-auth.json", ".pi-host.json"]) {
			denyLiveness = markerName === ".pi-auth.json";
			const marker = join(profileDir, markerName);
			writeFileSync(marker, record);
			const config = { mode: "shared", idleTimeoutMs: 0, executablePath: browser } as const;
			const status = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(status.running, false);
			assert.equal(status.authWindowPid, undefined);
			assert.equal(
				status.unverifiedAuthWindowPid,
				markerName === ".pi-auth.json" ? pid : undefined,
			);
			const options = { config, cwd: dir, env };
			const expected = /points to PID 987654, but its process identity could not be verified/;
			await assert.rejects(ensureSharedHost(options), expected);
			await assert.rejects(
				ensureSharedHost({ ...options, config: { ...config, idleTimeoutMs: 1_000 } }),
				expected,
			);
			await assert.rejects(openSharedAuthWindow(options), expected);
			await assert.rejects(openSharedAuthWindow({ ...options, headless: true }), expected);
			await assert.rejects(stopSharedHost(options), expected);
			assert.equal(readFileSync(marker, "utf8"), record);
			assert.equal(readFileSync(portFile, "utf8"), "unreachable endpoint");
			assert.deepEqual(signals, []);
			assert.equal(existsSync(launchLog), false);
			rmSync(marker);
		}

		// A successful lookup for an unrelated live process is a mismatch, not unknown.
		writeFileSync(powershell, '#!/bin/sh\nprintf "other.exe --other-flag\\n"\n');
		const marker = join(profileDir, ".pi-host.json");
		writeFileSync(marker, record);
		assert.equal(await readLiveProcessMarker(marker, () => true), undefined);
		assert.equal(existsSync(marker), false);
	},
);

function makeIsolatedTestEnv(homeDir: string, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...process.env,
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
	};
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
			res.end(JSON.stringify({ Browser: "Brave/Fake" }));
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
	const writePort = () => fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${port}\\n/devtools/browser\\n");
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
	fs.writeFileSync(path.join(profileDir, "DevToolsActivePort"), "${port}\\n/devtools/browser\\n");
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

nodeDescribe("direct clean auth & real-keychain shared host", () => {
	nodeIt(
		"launches /browser-auth cleanly without remote debugging or mock keychain and switches to direct headless host",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-direct-auth-"));
			tempDirs.push(dir);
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
					/exited before DevToolsActivePort/iu,
				);
			} finally {
				killLoggedPids(logPath);
			}
		},
	);

	nodeIt(
		"computes Linux root/container sandbox, cgroup, and 256 MiB available /dev/shm flags for direct launches",
		async () => {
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
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "android",
						euid: 10_234,
						hasContainerMarker: false,
						proc1Cgroup: null,
						devShmAvailableBytes: null,
					},
				),
				["--no-sandbox", "--disable-dev-shm-usage"],
			);
			assert.equal(
				await matchesAgentBrowserDaemonProcess(99_999_999, process.env, "android"),
				false,
			);
		},
	);

	nodeIt(
		"enforces project-config trust, upstream arg splitting, HTTP(S)_PROXY fallback, bypass precedence, and strips proxy credentials from argv",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-upstream-flags-"));
			tempDirs.push(dir);
			const homeDir = join(dir, "home");
			const projectDir = join(dir, "project");
			mkdirSync(join(homeDir, ".agent-browser"), { recursive: true });
			mkdirSync(projectDir, { recursive: true });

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

			// Untrusted repo-local proxy/TLS/args ignored; trusted home config + allowlisted userAgent apply;
			// trusted config proxyBypass beats NO_PROXY.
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

			// Explicit AGENT_BROWSER_CONFIG replaces discovery.
			const explicitCfg = join(dir, "explicit.json");
			writeFileSync(explicitCfg, JSON.stringify({ userAgent: "ExplicitUA/3" }));
			assert.deepEqual(
				buildUpstreamLaunchFlags({ HOME: homeDir, AGENT_BROWSER_CONFIG: explicitCfg }, projectDir),
				["--user-agent=ExplicitUA/3"],
			);

			// Upstream split_launch_args: keeps commas in values, splits commas before --, trims trailing commas, splits lone CR.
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

			// Standard HTTPS_PROXY fallback trims trailing slashes; AGENT_BROWSER_PROXY_BYPASS overrides config proxyBypass.
			assert.deepEqual(
				buildUpstreamLaunchFlags({
					HTTPS_PROXY: "http://corp-egress:8080/",
					NO_PROXY: "localhost,.corp",
				}),
				["--proxy-server=http://corp-egress:8080", "--proxy-bypass-list=localhost,.corp"],
			);
			assert.deepEqual(
				buildUpstreamLaunchFlags({ AGENT_BROWSER_PROXY: "http://127.0.0.1:7890///" }),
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

			// Proxy credentials stripped (both valid and malformed URLs) + hasProxyAuth=true delegates headless host.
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
			assert.ok(
				!malformedCredResult.flags.some((f) => f.includes("alice") || f.includes("s3cr3t")),
			);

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
				// Authenticated proxy delegates BOTH headless host and headed sign-in to agent-browser
				// so proxy credentials work and both share the same keychain mode.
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

				// Unauthenticated proxy still launches direct clean auth with normalized --proxy-server.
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
			const cliScript = resolvePath("scripts/config-cli.mjs");
			const env = makeIsolatedTestEnv(dir, {
				PI_AGENT_BROWSER_BIN: fakeAgent,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: globalConfig,
				PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
			});
			assert.equal(resolveUpstreamLaunchFlags(env, dir).hasProxyAuth, false);

			try {
				const authOut = await execFileAsync(
					process.execPath,
					[cliScript, "auth", "https://accounts.google.com"],
					{ cwd: dir, env },
				);
				assert.match(authOut.stdout, /Opened clean sign-in browser/u);
				assert.equal(existsSync(join(profileDir, ".pi-auth.json")), true);
				assert.equal(existsSync(`${profileDir}.lock`), false);
				assert.equal(existsSync(agentLogPath), true);

				const headlessOut = await execFileAsync(
					process.execPath,
					[cliScript, "auth", "--headless"],
					{ cwd: dir, env },
				);
				assert.match(headlessOut.stdout, /Switched shared browser/u);
				assert.equal(existsSync(join(profileDir, ".pi-auth.json")), false);
				assert.equal(existsSync(join(profileDir, ".pi-host.json")), true);
				assert.equal(existsSync(`${profileDir}.lock`), false);

				// Delegated CLI auth (positive idleTimeoutMs) states clearly that it is not no-CDP clean sign-in.
				const delegatedConfig = join(dir, "delegated-config.json");
				writeFileSync(
					delegatedConfig,
					JSON.stringify({
						browser: { mode: "shared", idleTimeoutMs: 45_000, executablePath: fakeBrowser },
					}),
				);
				const delegatedOut = await execFileAsync(process.execPath, [cliScript, "auth"], {
					cwd: dir,
					env: { ...env, PI_AGENT_BROWSER_GLOBAL_CONFIG: delegatedConfig },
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
			const env: NodeJS.ProcessEnv = {
				...process.env,
				PI_AGENT_BROWSER_BIN: fakeAgent,
				PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
			};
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
				assert.equal(existsSync(agentLog), true);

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
				env: process.env,
				readEndpoint: () => undefined,
				probePort: () => Promise.resolve(false),
				isAlive: (pid) => {
					try {
						process.kill(pid, 0);
						return true;
					} catch {
						return false;
					}
				},
				signal: ac.signal,
			});
			for (let i = 0; i < 40 && !existsSync(pidFile); i++) {
				await sleep(25);
			}
			const spawnedPid = Number(readFileSync(pidFile, "utf8").trim());
			assert.ok(spawnedPid > 0, `expected fake browser PID > 0, got ${spawnedPid}`);
			ac.abort();
			await assert.rejects(startPromise);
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
});
