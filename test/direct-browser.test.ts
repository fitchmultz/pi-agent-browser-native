import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	stopSharedHost,
} from "../extensions/agent-browser/lib/shared-browser.js";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	resolveUpstreamLaunchFlags,
} from "../extensions/agent-browser/lib/upstream-launch-flags.js";
import {
	buildDirectBrowserFlags,
	readLiveProcessMarker,
	runSharedAuthWindowLocked,
	startDirectHeadlessHost,
} from "../extensions/agent-browser/lib/direct-browser.js";
import {
	inspectProfileBrowserProcess,
	matchesAgentBrowserDaemonProcess,
	matchesProfileBrowserArgv,
	readProcessCreationTime,
	matchesWindowsDaemonExecutable,
} from "../extensions/agent-browser/lib/process-identity.js";
import { withProfileLock } from "../extensions/agent-browser/lib/profile-lock.js";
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
		assert.equal(matches([title]), false, "a stale lock does not identify a bare browser title");
		assert.equal(matches([title, "--headless"]), false);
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
			assert.equal(matchesProfileBrowserArgv([macBrowser], profile, pid), false);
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
		await withProfileLock(lockPath, async () => {
			const contents = readdirSync(lockPath);
			assert.equal(contents.length, 1);
			const owner = join(lockPath, contents[0] ?? "");
			const token = readFileSync(owner, "utf8");
			assert.equal(Number(token.split("\n")[0]), process.pid);
			let timeout: ReturnType<typeof setTimeout> | undefined;
			try {
				const status = await Promise.race([
					inspectSharedHostStatus({ mode: "shared", idleTimeoutMs: 0 }, undefined, {
						...process.env,
						PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
					}),
					new Promise<never>((_, reject) => {
						timeout = setTimeout(
							() => reject(new Error("Status waited on the profile lock")),
							2_000,
						);
					}),
				]);
				assert.equal(status.authWindowPid, undefined);
				assert.equal(
					existsSync(authPath),
					true,
					"read-only status must not delete stale auth markers",
				);
				assert.deepEqual(readdirSync(lockPath), contents);
				assert.equal(readFileSync(owner, "utf8"), token);
			} finally {
				clearTimeout(timeout);
			}
		});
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
			const config = { mode: "shared", idleTimeoutMs: 0 } as const;
			const status = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(status.running, false);
			assert.equal(status.authWindowPid, undefined);
			assert.equal(
				status.unverifiedAuthWindowPid,
				markerName === ".pi-auth.json" ? pid : undefined,
			);
			assert.equal(status.unverifiedHostPid, markerName === ".pi-host.json" ? pid : undefined);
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
		writeFileSync(
			powershell,
			`#!/bin/sh
printf '%s\\n' '${JSON.stringify({ ExecutablePath: "C:\\other.exe", CreationDate: "earlier", CommandLine: "other.exe --other-flag" })}'
`,
		);
		const marker = join(profileDir, ".pi-host.json");
		writeFileSync(marker, record);
		assert.equal(await readLiveProcessMarker(marker), undefined);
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

nodeIt(
	"keeps live markers when ps, procfs, or SingletonLock inspection fails, and rejects recycled browser PIDs",
	{
		skip: process.platform === "win32",
	},
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-inspection-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const profile = join(dir, "profile");
		mkdirSync(profile);
		const marker = join(profile, ".pi-host.json");
		const ps = join(dir, "ps");
		const pid = 2_000_000_000;
		t.mock.method(process, "kill", (candidate: number, signal: NodeJS.Signals | number) => {
			assert.equal(candidate, pid);
			assert.equal(signal, 0);
			return true;
		});
		const originalPath = process.env.PATH;
		process.env.PATH = dir;
		t.after(() => {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
		});
		const platform = t.mock.property(process, "platform", "linux");
		writeFileSync(marker, JSON.stringify({ pid }));
		assert.equal(
			(await readLiveProcessMarker(marker))?.identity,
			"unknown",
			"unreadable /proc is not ESRCH",
		);
		assert.equal(existsSync(marker), true);
		platform.mock.restore();
		t.mock.property(process, "platform", "darwin");
		assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown", "missing ps");
		const start = "Tue Jan  1 01:02:03 2030";
		const mockPs = (command: string) =>
			writeFileSync(ps, `#!/bin/sh\nprintf '%s\\n' '${start} ${command}'\n`, { mode: 0o755 });
		mockPs("/opt/chromium/chromium --headless");
		const lock = join(profile, "SingletonLock");
		symlinkSync(`${hostname()}-${pid}`, lock);
		assert.equal(
			(await readLiveProcessMarker(marker))?.identity,
			"unknown",
			"bare browser plus old singleton",
		);
		writeFileSync(marker, JSON.stringify({ pid, creationTime: start }));
		assert.equal((await readLiveProcessMarker(marker))?.identity, "match");
		rmSync(lock);
		writeFileSync(lock, "not a symlink");
		mockPs(`/opt/chromium/chromium --user-data-dir=${profile}`);
		assert.equal(
			(await readLiveProcessMarker(marker))?.identity,
			"unknown",
			"SingletonLock EINVAL",
		);
		assert.equal(existsSync(marker), true);
		rmSync(lock);
		writeFileSync(marker, JSON.stringify({ pid, creationTime: "previous browser" }));
		assert.equal(await readLiveProcessMarker(marker), undefined);
		assert.equal(
			existsSync(marker),
			false,
			"exact browser and profile do not override a different birth",
		);
	},
);

nodeIt("retains a malformed process marker without treating it as confirmed dead", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-malformed-marker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const marker = join(dir, ".pi-host.json");
	writeFileSync(marker, '{"pid":');
	await assert.rejects(
		readLiveProcessMarker(marker),
		/Cannot verify shared browser process marker/u,
	);
	assert.equal(readFileSync(marker, "utf8"), '{"pid":');
});

nodeIt(
	"Windows requires a browser image and an exact profile argv; headless rechecks the auth birth after host preflight",
	{
		skip: process.platform === "win32",
	},
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-auth-recheck-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const profileDir = join(dir, "profile with spaces");
		mkdirSync(profileDir);
		const auth = join(profileDir, ".pi-auth.json");
		const host = join(profileDir, ".pi-host.json");
		const query = join(dir, "powershell.exe");
		const sequence = join(dir, "sequence");
		const authPid = 987_012;
		const hostPid = 987_013;
		const image = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
		const reply = (
			creation: string,
			executable = image,
			command = `"${image}" --user-data-dir="${profileDir}" --headless`,
		) =>
			JSON.stringify({ ExecutablePath: executable, CreationDate: creation, CommandLine: command });
		const emit = (response: string) => `printf '%s\\n' '${response}'`;
		writeFileSync(query, `#!/bin/sh\n${emit(reply("original"))}\n`, { mode: 0o755 });
		const originalPath = process.env.PATH;
		process.env.PATH = dir;
		t.after(() => {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
		});
		t.mock.property(process, "platform", "win32");
		t.mock.method(process, "kill", (_pid: number, signal: NodeJS.Signals | number) => {
			assert.equal(signal, 0, "must not signal a recycled auth PID");
			return true;
		});
		assert.equal((await inspectProfileBrowserProcess({ pid: authPid }, profileDir)).kind, "match");
		for (const response of [
			reply("original", "C:\\other.exe"),
			reply("original", image, `"${image}" "--notes=--user-data-dir ${profileDir}"`),
			reply("original", image, `"${image}" "--user-data-dir=${profileDir} suffix"`),
		]) {
			writeFileSync(query, `#!/bin/sh\n${emit(response)}\n`);
			assert.equal(
				(await inspectProfileBrowserProcess({ pid: authPid }, profileDir)).kind,
				"mismatch",
			);
		}
		writeFileSync(auth, JSON.stringify({ pid: authPid, creationTime: "original" }));
		writeFileSync(host, JSON.stringify({ pid: hostPid, creationTime: "host" }));
		writeFileSync(
			query,
			`#!/bin/sh
case "$*" in
*${authPid}*) if [ -e '${sequence}' ]; then ${emit(reply("recycled"))}; else ${emit(reply("original"))}; fi ;;
*${hostPid}*) if [ -e '${sequence}' ]; then exit 1; fi; : > '${sequence}'; ${emit(reply("host"))} ;;
esac
`,
		);
		await assert.rejects(
			runSharedAuthWindowLocked({
				config: { mode: "shared", idleTimeoutMs: 0 },
				hostSession: "fixture",
				profileDir,
				headed: false,
				requestedUrl: undefined,
				cwd: dir,
				env: {},
			}),
			/\.pi-host\.json points to PID .* identity could not be verified/u,
		);
		assert.equal(existsSync(auth), false);
		assert.equal(existsSync(host), true);
	},
);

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

nodeDescribe("direct clean auth & real-keychain shared host", () => {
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
			writeFileSync(bin, "#!/usr/bin/env node\nsetTimeout(() => {}, 30_000);\n", { mode: 0o755 });
			const browser = spawn(bin, [], { stdio: "ignore" });
			try {
				assert.ok(browser.pid !== undefined);
				symlinkSync(`${hostname()}-${browser.pid}`, join(profile, "SingletonLock"));
				const marker = join(profile, ".pi-host.json");
				writeFileSync(marker, JSON.stringify({ pid: browser.pid, executablePath: bin }));
				const cli = resolvePath("scripts/config-cli.mjs");
				const env = makeIsolatedTestEnv(dir, {
					AGENT_BROWSER_EXECUTABLE_PATH: bin,
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config.json"),
					PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				});
				const text = await execFileAsync(process.execPath, [cli, "status"], { cwd: dir, env });
				assert.match(text.stdout, /host marker present .* process identity could not be verified/u);
				const json = await execFileAsync(process.execPath, [cli, "status", "--json"], {
					cwd: dir,
					env,
				});
				const data = expectRecord(
					expectRecord(JSON.parse(json.stdout), "status").sharedBrowser,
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
