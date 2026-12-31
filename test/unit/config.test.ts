import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import fs, {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";
import { runCli } from "../../extensions/agent-browser/cli.js";
import { parseArgv } from "../../src/portable/argv.js";
import {
	clearSecretCache,
	CONFIG_KEY_SPECS,
	detectPreferredBrowserExecutable,
	expandHome,
	formatRedactedConfig,
	getGlobalConfigPath,
	getProjectConfigPath,
	getSecretSourceState,
	getSharedProfilesRoot,
	isExistingDirectory,
	isLiveSystemBrowserDir,
	isSnapWrappedExecutable,
	isUncachedCommandSecret,
	loadConfig,
	parseConfigCliValue,
	resolveSecretValueAsync,
	resolvePathWithinWorkingDirectory,
	resolveSelectedWorkingDirectory,
	resolveSharedProfileDir,
	secretCommandTiming,
	setConfigKey,
	unsetConfigKey,
} from "../../extensions/agent-browser/lib/config.js";
import { createStartupConfigLoader } from "../../extensions/agent-browser/lib/config-layers.js";
import { planSessionRoute } from "../../extensions/agent-browser/lib/session.js";
import { resolveWindowsAgentBrowser } from "../../scripts/windows-paths.mjs";
import { createIsolatedTestEnv, expectRecord, parseJsonRecord } from "../helpers.js";

const tempDirs: string[] = [];

function recordChildProcesses(t: TestContext): ChildProcess[] {
	const children: ChildProcess[] = [];
	const spawns = channel("child_process");
	const record = (event: unknown): void => {
		if (
			typeof event === "object" &&
			event !== null &&
			"process" in event &&
			event.process instanceof ChildProcess
		) {
			children.push(event.process);
		}
	};
	spawns.subscribe(record);
	t.after(() => {
		spawns.unsubscribe(record);
	});
	return children;
}

function writePeFixture(path: string): void {
	const header = Buffer.alloc(512);
	header.write("MZ");
	header.writeUInt32LE(64, 60);
	header.write("PE\0\0", 64);
	header.writeUInt16LE(0x8664, 68); // AMD64
	header.writeUInt16LE(1, 70); // sections
	header.writeUInt16LE(240, 84); // optional header length
	header.writeUInt16LE(2, 86); // executable
	header.writeUInt16LE(0x20b, 88); // PE32+
	writeFileSync(path, header);
}

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "piab-config-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearSecretCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

await describe("config loading and precedence", async () => {
	await it("defaults to shared browser mode and Exa deep web search", () => {
		const dir = makeTempDir();
		const cfg = loadConfig({
			cwd: dir,
			isProjectTrusted: false,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing.json") },
		});
		assert.equal(cfg.browser.mode, "shared");
		assert.equal(cfg.webSearch.enabled, true);
		assert.equal(cfg.webSearch.preferredProvider, "exa");
		assert.equal(cfg.webSearch.defaultSearchType, "deep");
	});

	await it("stays backward-compatible with existing dotfiles config.json", () => {
		const dir = makeTempDir();
		const globalCfg = join(dir, "config.json");
		writeFileSync(
			globalCfg,
			JSON.stringify({
				version: 1,
				webSearch: { exaApiKey: "$EXA_API_KEY" },
				browser: {
					defaultProfile: { name: "Default", policy: "always" },
					executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
				},
			}),
		);
		const cfg = loadConfig({
			cwd: dir,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: globalCfg },
		});
		assert.equal(cfg.browser.mode, "shared");
		assert.equal(
			cfg.browser.executablePath,
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		);
		assert.equal(cfg.browser.defaultProfile?.name, "Default");
		assert.equal(cfg.webSearch.exaApiKey, "$EXA_API_KEY");
	});

	await it("skips project-local config when untrusted and merges it when trusted", () => {
		const dir = makeTempDir();
		const globalCfg = join(dir, "global.json");
		const projectDir = join(dir, "repo");
		const projectCfg = join(projectDir, ".pi", "config", "pi-agent-browser-native", "config.json");
		mkdirSync(join(projectDir, ".pi", "config", "pi-agent-browser-native"), { recursive: true });
		writeFileSync(
			globalCfg,
			JSON.stringify({ browser: { mode: "shared" }, webSearch: { defaultSearchType: "deep" } }),
		);
		writeFileSync(
			projectCfg,
			JSON.stringify({ browser: { mode: "ephemeral" }, webSearch: { defaultSearchType: "lite" } }),
		);

		const untrusted = loadConfig({
			cwd: projectDir,
			isProjectTrusted: false,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: globalCfg },
		});
		assert.equal(untrusted.browser.mode, "shared");
		assert.equal(untrusted.webSearch.defaultSearchType, "deep");

		const trusted = loadConfig({
			cwd: projectDir,
			isProjectTrusted: true,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: globalCfg },
		});
		assert.equal(trusted.browser.mode, "ephemeral");
		assert.equal(trusted.webSearch.defaultSearchType, "lite");
	});

	await it("resolves literal, $ENV, !command, and fallback secrets", async () => {
		assert.equal(await resolveSecretValueAsync("raw-key", "EXA_API_KEY", {}), "raw-key");
		assert.equal(
			await resolveSecretValueAsync("$MY_KEY", "EXA_API_KEY", { MY_KEY: "from-env" }),
			"from-env",
		);
		assert.equal(
			await resolveSecretValueAsync("${MY_KEY}", "EXA_API_KEY", { MY_KEY: "from-braced-env" }),
			"from-braced-env",
		);
		assert.equal(await resolveSecretValueAsync("${bad-name}", "EXA_API_KEY", {}), undefined);
		assert.equal(
			await resolveSecretValueAsync("!printf secret-from-cmd", "EXA_API_KEY", {}),
			"secret-from-cmd",
		);
		assert.equal(
			await resolveSecretValueAsync(undefined, "EXA_API_KEY", { EXA_API_KEY: "fallback-key" }),
			"fallback-key",
		);

		// Forward options.env into !command execution and retry failed !command lookups instead of caching undefined.
		const dir = makeTempDir();
		const gate = join(dir, "ready");
		const countLog = join(dir, "count.log");
		const script = join(dir, "secret.sh");
		writeFileSync(
			script,
			`#!/bin/sh\necho x >> ${JSON.stringify(countLog)}\nif [ ! -f ${JSON.stringify(gate)} ]; then exit 1; fi\nprintf '%s' "$CUSTOM_SECRET_INPUT"\n`,
		);
		chmodSync(script, 0o755);
		const customEnv: NodeJS.ProcessEnv = { ...process.env, CUSTOM_SECRET_INPUT: "recovered-key" };
		assert.equal(await resolveSecretValueAsync(`!${script}`, "EXA_API_KEY", customEnv), undefined);
		writeFileSync(gate, "ok");
		assert.equal(
			await resolveSecretValueAsync(`!${script}`, "EXA_API_KEY", customEnv),
			"recovered-key",
		);
		assert.equal(
			await resolveSecretValueAsync(`!${script}`, "EXA_API_KEY", customEnv),
			"recovered-key",
		);
		assert.equal(readFileSync(countLog, "utf8").trim().split("\n").length, 2);
	});

	await it("rejects a pre-aborted cold command without spawning a child", async (t) => {
		const children = recordChildProcesses(t);
		const signal = AbortSignal.abort();
		await assert.rejects(resolveSecretValueAsync("!printf ok", "KEY", {}, signal), {
			name: "AbortError",
		});
		assert.equal(children.length, 0);
	});

	await it("closes stdin on async !command lookups so stdin-probing helpers receive immediate EOF", async () => {
		const started = performance.now();
		const value = await resolveSecretValueAsync("!read -r ignored || printf eof-secret", "KEY", {});
		assert.equal(value, "eof-secret");
		assert.ok(performance.now() - started < 2_000);
	});

	await it("runs a cold command once for four callers sharing an environment", async () => {
		const env = { LOG: join(makeTempDir(), "attempts") };
		const resolve = () => resolveSecretValueAsync('!printf x >> "$LOG"; printf ok', "KEY", env);
		assert.deepEqual(await Promise.all([resolve(), resolve(), resolve(), resolve()]), [
			"ok",
			"ok",
			"ok",
			"ok",
		]);
		assert.equal(readFileSync(env.LOG, "utf8"), "x");
	});

	await it("isolates concurrent environments and retries empty command output", async () => {
		const empty = { RESULT: " " };
		const command = '!printf %s "$RESULT"';
		const results = await Promise.all([
			resolveSecretValueAsync(command, "KEY", empty),
			resolveSecretValueAsync(command, "KEY", { RESULT: "other" }),
		]);
		assert.deepEqual(results, [undefined, "other"]);
		empty.RESULT = "retry";
		assert.equal(await resolveSecretValueAsync(command, "KEY", empty), "retry");
	});

	await it("caches successful async retries and updates secret cache state helpers", async () => {
		const env = { RESULT: "" };
		const command = '!test -n "$RESULT" && printf %s "$RESULT"';
		assert.equal(isUncachedCommandSecret(command, env), true);
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), undefined);
		assert.equal(isUncachedCommandSecret(command, env), true);
		assert.deepEqual(getSecretSourceState(command, "KEY", env), {
			configured: true,
			resolved: false,
			source: "command",
			problem: "secret command failed or returned empty output",
		});
		env.RESULT = "recovered";
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "recovered");
		assert.equal(isUncachedCommandSecret(command, env), false);
		assert.deepEqual(getSecretSourceState(command, "KEY", env), {
			configured: true,
			resolved: true,
			source: "command",
		});
		env.RESULT = "changed";
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "recovered");
		clearSecretCache();
		assert.equal(isUncachedCommandSecret(command, env), true);
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "changed");
	});

	await it("keeps a shared command alive and caches its value when one waiter aborts", async () => {
		const env = { LOG: join(makeTempDir(), "attempts") };
		const command = '!printf x >> "$LOG"; printf ok';
		const controller = new AbortController();
		const first = resolveSecretValueAsync(command, "KEY", env, controller.signal);
		const second = resolveSecretValueAsync(command, "KEY", env);
		controller.abort();
		await assert.rejects(first, /Secret resolution aborted/u);
		assert.equal(await second, "ok");
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "ok");
		assert.equal(readFileSync(env.LOG, "utf8"), "x");
	});

	await it("terminates the child on the last abort and permits an immediate retry", async (t) => {
		const children = recordChildProcesses(t);
		const env = { WAIT: "yes" };
		const command = '!if [ "$WAIT" = yes ]; then exec sleep 5; else printf retry; fi';
		const first = new AbortController();
		const second = new AbortController();
		const a = resolveSecretValueAsync(command, "KEY", env, first.signal);
		const b = resolveSecretValueAsync(command, "KEY", env, second.signal);
		assert.equal(children.length, 1);
		const [child] = children;
		assert.ok(child);
		const exited = new Promise<NodeJS.Signals | null>((resolve) => {
			child.once("exit", (_code, signal) => resolve(signal));
		});
		first.abort();
		assert.equal(child.killed, false);
		second.abort();
		env.WAIT = "no";
		const retry = resolveSecretValueAsync(command, "KEY", env);
		await assert.rejects(a, /Secret resolution aborted/u);
		await assert.rejects(b, /Secret resolution aborted/u);
		assert.equal(await retry, "retry");
		assert.equal(await exited, "SIGTERM");
	});

	await it("only injects a default profile when the policy is omitted or always", () => {
		const cfgPath = join(makeTempDir(), "config.json");
		const env = createIsolatedTestEnv({ PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath });
		for (const policy of ["explicit-only", "optin", null, "opt-in", "always", undefined]) {
			writeFileSync(
				cfgPath,
				JSON.stringify({
					browser: { mode: "profile", defaultProfile: { name: "work", policy } },
					webSearch: { preferredProvider: "brave" },
				}),
			);
			const { browser, webSearch } = loadConfig({ env });
			const route = planSessionRoute({
				parsed: parseArgv(["open", "https://example.com"]),
				config: browser,
				rootSessionId: "s1",
			});
			const automatic = policy === undefined || policy === "always";
			const message = `policy: ${String(policy)}`;
			assert.equal(route.injectedFlags.includes("--profile"), automatic, message);
			assert.equal(route.injectedFlags.includes("--restore"), automatic, message);
			assert.deepEqual(browser.defaultProfile, {
				name: "work",
				policy: automatic ? "always" : "opt-in",
			});
			assert.equal(webSearch.preferredProvider, "brave");
		}
		for (const policy of [null, "optin", "explicit-only"]) {
			assert.throws(
				() => setConfigKey(cfgPath, "browser.defaultProfile.policy", policy),
				/Invalid browser\.defaultProfile\.policy/u,
			);
		}
	});

	await it("rejects invalid config writes, lists CLI keys and their environment overrides, and detects Termux browsers", async () => {
		const dir = makeTempDir();
		const cfgPath = join(dir, "config.json");
		writeFileSync(
			cfgPath,
			JSON.stringify({
				browser: {
					mode: "profile",
					defaultProfile: { name: "work", policy: "opt-in" },
				},
			}),
		);
		const configEnv = createIsolatedTestEnv({ PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath });
		assert.throws(() => setConfigKey(cfgPath, "browser.mode", "bogus"), /Invalid browser\.mode/u);
		assert.throws(
			() => setConfigKey(cfgPath, "webSearch.preferredProvider", "google"),
			/Invalid webSearch\.preferredProvider/u,
		);
		assert.throws(
			() => setConfigKey(cfgPath, "webSearch.defaultSearchType", "turbo"),
			/Invalid webSearch\.defaultSearchType/u,
		);
		assert.throws(
			() => setConfigKey(cfgPath, "browser.mod", "shared"),
			/Unknown config key "browser\.mod"/u,
		);
		assert.throws(
			() => setConfigKey(cfgPath, "browser.mod", undefined),
			/Unknown config key "browser\.mod"/u,
		);
		assert.throws(
			() =>
				setConfigKey(
					cfgPath,
					"browser.sharedProfileDir",
					"/Users/alice/Library/Application Support/Google/Chrome",
				),
			/Refusing to open live system browser profile directory/u,
		);

		const runCapturedCli = async (argv: readonly string[]) => {
			const out: string[] = [];
			const err: string[] = [];
			const status = await runCli(argv, {
				env: configEnv,
				cwd: dir,
				log: (line) => out.push(line),
				error: (line) => err.push(line),
			});
			return { status, stdout: out.join("\n"), stderr: err.join("\n") };
		};

		await assert.rejects(
			runCapturedCli(["set", "browser.mode", "bogus"]),
			/Invalid browser\.mode/u,
		);
		await assert.rejects(
			runCapturedCli(["set", "browser.mod", "shared"]),
			/Unknown config key "browser\.mod"/u,
		);

		const keysRes = await runCapturedCli(["keys"]);
		assert.equal(keysRes.status, 0);
		for (const spec of CONFIG_KEY_SPECS) {
			assert.ok(
				keysRes.stdout.includes(spec.key),
				`pi-agent-browser keys output missing ${spec.key}`,
			);
		}
		for (const requiredTerm of [
			"PI_AGENT_BROWSER_GLOBAL_CONFIG",
			"PI_AGENT_BROWSER_CONFIG",
			"PI_AGENT_BROWSER_MODE",
			"PI_AGENT_BROWSER_PROFILE_ROOT",
			"AGENT_BROWSER_EXECUTABLE_PATH",
			"when Pi trusts the project; standalone pi-agent-browser CLI loads cwd config directly",
			"env override: PI_AGENT_BROWSER_MODE",
			"env fallback when unset: AGENT_BROWSER_EXECUTABLE_PATH",
			"env fallback when unset: EXA_API_KEY",
			"!command",
		]) {
			assert.ok(
				keysRes.stdout.includes(requiredTerm),
				`pi-agent-browser keys output missing ${requiredTerm}`,
			);
		}

		const keysJsonRes = await runCapturedCli(["keys", "--json"]);
		assert.equal(keysJsonRes.status, 0);
		const parsedKeys: unknown = JSON.parse(keysJsonRes.stdout);
		assert.ok(
			typeof parsedKeys === "object" &&
				parsedKeys !== null &&
				"keys" in parsedKeys &&
				Array.isArray(parsedKeys.keys) &&
				parsedKeys.keys.length === CONFIG_KEY_SPECS.length,
		);

		// Termux / Android browser detection under $PREFIX/bin.
		const prefix = join(dir, "termux-prefix");
		mkdirSync(join(prefix, "bin"), { recursive: true });
		const termuxChromium = join(prefix, "bin", "chromium-browser");
		writeFileSync(termuxChromium, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), {
			mode: 0o755,
		});
		assert.equal(
			detectPreferredBrowserExecutable({ PREFIX: prefix, PATH: "" }, "android"),
			termuxChromium,
		);
	});

	await it("detects a Windows browser and skips unusable agent-browser PATH entries", () => {
		const install = makeTempDir();
		const browser = join(install, "Google", "Chrome", "Application", "chrome.exe");
		mkdirSync(dirname(browser), { recursive: true });
		writePeFixture(browser);
		const earlier = makeTempDir();
		const brave = join(earlier, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
		mkdirSync(dirname(brave), { recursive: true });
		writeFileSync(brave, "");
		assert.equal(
			detectPreferredBrowserExecutable(
				{
					ProgramFiles: earlier,
					LOCALAPPDATA: install,
					AGENT_BROWSER_EXECUTABLE_PATH: brave,
				},
				"win32",
			),
			browser,
		);
		assert.equal(
			detectPreferredBrowserExecutable({ AGENT_BROWSER_EXECUTABLE_PATH: browser }, "win32"),
			browser,
		);

		const stale = makeTempDir();
		const relativeDir = makeTempDir();
		writeFileSync(join(stale, "agent-browser.cmd"), "");
		writePeFixture(join(relativeDir, "agent-browser.exe"));
		writeFileSync(join(stale, "agent-browser.exe"), "not a PE file");
		const cli = join(install, "agent-browser.exe");
		writePeFixture(cli);
		const path = ["", relative(process.cwd(), relativeDir), stale, `"${install}"`].join(delimiter);
		assert.equal(resolveWindowsAgentBrowser({ Path: path }), cli);
		assert.equal(
			resolveWindowsAgentBrowser({ Path: path, PI_AGENT_BROWSER_BIN: "agent-browser.exe" }),
			cli,
		);
	});

	await it("reads known npm layouts without executing the installed package's resolver", () => {
		const root = realpathSync(makeTempDir());
		const modules = join(root, "workspace", "node_modules");
		const shimDir = join(modules, ".bin");
		const packageRoot = join(modules, "agent-browser");
		const scripts = join(packageRoot, "scripts");
		const optional = join(root, "node_modules", "@agent-browser", "cli-win32-x64-msvc", "bin");
		mkdirSync(shimDir, { recursive: true });
		mkdirSync(scripts, { recursive: true });
		mkdirSync(optional, { recursive: true });
		mkdirSync(join(packageRoot, "bin"));
		writeFileSync(join(shimDir, "agent-browser.cmd"), "@echo off\n");
		const sideEffect = join(root, "resolver-executed");
		writeFileSync(
			join(scripts, "native.js"),
			`
require("node:fs").writeFileSync(${JSON.stringify(sideEffect)}, "executed");
throw new Error("Should never load");
`,
		);
		const hoisted = join(optional, "agent-browser.exe");
		const local = join(packageRoot, "bin", "agent-browser-win32-arm64.exe");
		writePeFixture(hoisted);
		writePeFixture(local);
		writeFileSync(join(packageRoot, "bin", "agent-browser-win32-x64.exe"), "");
		assert.equal(resolveWindowsAgentBrowser({ Path: shimDir }, "x64"), hoisted);
		assert.equal(resolveWindowsAgentBrowser({ Path: shimDir }, "arm64"), local);
		assert.equal(existsSync(sideEffect), false);
	});

	await it("blocks live desktop Brave/Chrome profile directories from in-place shared mode", () => {
		assert.equal(
			isLiveSystemBrowserDir("C:/Users/Alice/AppData/Local/Google/Chrome/User Data/Default"),
			true,
		);
		assert.equal(
			isLiveSystemBrowserDir(
				"/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser/Default",
			),
			true,
		);
		assert.equal(
			isLiveSystemBrowserDir("/Users/alice/Library/Application Support/Google/Chrome"),
			true,
		);
		assert.equal(isLiveSystemBrowserDir("/Users/alice/.pi/agent-browser/profile"), false);

		assert.throws(
			() =>
				resolveSharedProfileDir({
					mode: "shared",
					idleTimeoutMs: 1000,
					sharedProfileDir: "/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser",
				}),
			/Refusing to open live system browser profile directory/,
		);
	});

	await it("rejects aliases and nonexistent children of live browser profiles", () => {
		const dir = makeTempDir();
		for (const root of [
			"Google/Chrome/User Data",
			"BraveSoftware/Brave-Browser/User Data",
			"Microsoft/Edge/User Data",
		]) {
			const profile = join(dir, root);
			mkdirSync(profile, { recursive: true });
			const alias = join(dir, `alias-${root.split("/")[0] ?? ""}`);
			symlinkSync(profile, alias, "junction");
			assert.equal(isLiveSystemBrowserDir(alias), true);
			assert.throws(
				() =>
					resolveSharedProfileDir({
						mode: "shared",
						idleTimeoutMs: 0,
						sharedProfileDir: join(alias, "new", "child"),
					}),
				/Refusing to open live system browser profile directory/,
			);
		}
	});

	await it("resolves named shared profiles and round-trips setConfigKey", () => {
		const dir = makeTempDir();
		for (const canonical of ["work", "personal", "work-profile", "staging_01", "default"]) {
			const resolved = resolveSharedProfileDir({ mode: "shared", idleTimeoutMs: 1000 }, canonical, {
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			});
			assert.equal(resolved.profileLabel, canonical);
			assert.equal(resolved.hostSession, `pi-shared-browser-${canonical}`);
			assert.equal(resolved.profileDir, join(dir, "profiles", canonical));
		}

		// Non-canonical inputs that normalize to the same slug must never collide with each other or canonical slugs.
		const collisionInputs = [
			"work-profile",
			"Work Profile!",
			"work/profile",
			"Work@Profile",
			"default",
			"!!!",
			"???",
			"a".repeat(64),
			"a".repeat(65),
			"a".repeat(66),
		];
		const seenDirs = new Set<string>();
		const seenSessions = new Set<string>();
		for (const rawName of collisionInputs) {
			const resolved = resolveSharedProfileDir({ mode: "shared", idleTimeoutMs: 1000 }, rawName, {
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			});
			assert.equal(
				seenDirs.has(resolved.profileDir),
				false,
				`Profile dir collision for ${JSON.stringify(rawName)}: ${resolved.profileDir}`,
			);
			assert.equal(
				seenSessions.has(resolved.hostSession),
				false,
				`Host session collision for ${JSON.stringify(rawName)}: ${resolved.hostSession}`,
			);
			seenDirs.add(resolved.profileDir);
			seenSessions.add(resolved.hostSession);
		}
		const nonCanonical = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			"Work Profile!",
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		assert.match(nonCanonical.profileLabel, /^work-profile-[0-9a-f]{8}$/u);
		assert.equal(nonCanonical.profileSource, "named");

		// Unnamed default, named "default", custom sharedProfileDir, and named profiles matching the dir hash stay disjoint.
		const customDir = join(dir, "custom-shared-dir");
		const unnamedDefault = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			undefined,
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		const namedDefault = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			"default",
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		const resolvedCustomDir = resolveSharedProfileDir(
			{ mode: "shared", sharedProfileDir: customDir, idleTimeoutMs: 1000 },
			undefined,
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		const dirHashSlug = resolvedCustomDir.profileLabel.replace("CUSTOM_", "");
		const namedCollisionCandidate = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			dirHashSlug,
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		const namedCustomPrefixCandidate = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			resolvedCustomDir.profileLabel,
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		const namedUnderscoreCandidate = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			`_dir-${dirHashSlug}`,
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		const allVariants = [
			unnamedDefault,
			namedDefault,
			resolvedCustomDir,
			namedCollisionCandidate,
			namedCustomPrefixCandidate,
			namedUnderscoreCandidate,
		];
		for (const variant of allVariants) {
			assert.match(
				variant.hostSession,
				/^[A-Za-z0-9_-]+$/u,
				`hostSession must satisfy agent-browser --session [A-Za-z0-9_-]+ rule: ${variant.hostSession}`,
			);
			assert.match(
				variant.profileLabel,
				/^[A-Za-z0-9_-]+$/u,
				`profileLabel must stay [A-Za-z0-9_-]+ safe: ${variant.profileLabel}`,
			);
		}
		assert.equal(unnamedDefault.profileSource, "default");
		assert.equal(namedDefault.profileSource, "named");
		assert.equal(resolvedCustomDir.profileSource, "custom-dir");
		assert.equal(new Set(allVariants.map((v) => v.hostSession)).size, allVariants.length);
		assert.equal(
			new Set(allVariants.map((v) => `${v.profileSource}:${v.profileLabel}`)).size,
			allVariants.length,
		);
		assert.equal(
			allVariants
				.filter((v) => v !== resolvedCustomDir)
				.some((v) => v.profileLabel === resolvedCustomDir.profileLabel),
			false,
		);

		const filePath = join(dir, "cfg.json");
		setConfigKey(filePath, "browser.mode", "auto-connect");
		setConfigKey(filePath, "webSearch.defaultSearchType", "deep-lite");
		const loaded = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath } });
		assert.equal(loaded.browser.mode, "auto-connect");
		assert.equal(loaded.webSearch.defaultSearchType, "deep-lite");

		setConfigKey(filePath, "browser.mode", undefined);
		const reloaded = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath } });
		assert.equal(reloaded.browser.mode, "shared");

		// Guard against deleted working directories (process.cwd() ENOENT or missing options.cwd).
		const missingCwd = join(dir, "deleted-subdir");
		const loadedMissingCwd = loadConfig({
			cwd: missingCwd,
			isProjectTrusted: true,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath },
		});
		assert.equal(loadedMissingCwd.browser.mode, "shared");

		const origCwd = process.cwd.bind(process);
		process.cwd = () => {
			const err = Object.assign(new Error("ENOENT: uv_cwd"), { code: "ENOENT" });
			throw err;
		};
		try {
			const loadedDeadProcessCwd = loadConfig({
				isProjectTrusted: true,
				env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath },
			});
			assert.equal(loadedDeadProcessCwd.browser.mode, "shared");
		} finally {
			process.cwd = origCwd;
		}
	});

	await it("resolves symlinks before parent segments without lexical cwd fallback", () => {
		const dir = realpathSync(makeTempDir());
		const real = join(dir, "real");
		const sub = join(real, "sub");
		mkdirSync(sub, { recursive: true });
		symlinkSync(sub, join(dir, "link"));

		const viaLinkParent = `${join(dir, "link")}/..`;
		assert.equal(resolveSelectedWorkingDirectory(viaLinkParent), real);
		assert.equal(
			resolvePathWithinWorkingDirectory("out.txt", viaLinkParent),
			join(real, "out.txt"),
		);
		assert.equal(
			resolvePathWithinWorkingDirectory(`${join(dir, "link")}/../out.txt`, dir),
			join(real, "out.txt"),
		);
		if (process.platform !== "win32" && existsSync("/tmp")) {
			assert.equal(resolveSelectedWorkingDirectory("/tmp/.."), realpathSync("/tmp/.."));
		}
	});

	await it("rejects parent segments after missing or non-directory prefixes and keeps POSIX backslashes literal", () => {
		const dir = realpathSync(makeTempDir());
		const file = join(dir, "package.json");
		writeFileSync(file, "{}");
		const missing = join(dir, "missing");
		for (const invalidCwd of [`${missing}/..`, `${file}/..`]) {
			assert.equal(isExistingDirectory(resolveSelectedWorkingDirectory(invalidCwd)), false);
			assert.throws(
				() => resolvePathWithinWorkingDirectory("out.txt", invalidCwd),
				/Working directory does not exist/u,
			);
		}
		for (const invalidTarget of ["missing/../out.txt", "package.json/../out.txt"]) {
			assert.throws(
				() => resolvePathWithinWorkingDirectory(invalidTarget, dir),
				/Path does not exist/u,
			);
		}
		if (process.platform !== "win32") {
			const work = join(dir, "work");
			mkdirSync(work);
			assert.equal(
				resolvePathWithinWorkingDirectory("../screens\\foo.png", work),
				join(dir, "screens\\foo.png"),
			);
			assert.equal(
				resolveSelectedWorkingDirectory(`${work}/../screens\\foo.png`),
				join(dir, "screens\\foo.png"),
			);
		}
	});

	await it("identifies snap-wrapped Linux browser shims while allowing unconfined binaries", () => {
		const dir = makeTempDir();
		const snapRunShim = join(dir, "chromium-browser");
		writeFileSync(snapRunShim, '#!/bin/sh\nexec snap run chromium "$@"\n');
		const snapBinShim = join(dir, "chromium-snap-path");
		writeFileSync(snapBinShim, '#!/bin/sh\nexec /snap/bin/chromium "$@"\n');
		const regularWrapper = join(dir, "chromium-unconfined");
		writeFileSync(regularWrapper, '#!/bin/sh\nexec /usr/lib/chromium/chromium "$@"\n');
		const fakeElf = join(dir, "brave-bin");
		writeFileSync(fakeElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));

		// Real Ubuntu snap symlink chain: /usr/bin/chromium -> /snap/bin/chromium -> /usr/bin/snap
		mkdirSync(join(dir, "usr", "bin"), { recursive: true });
		mkdirSync(join(dir, "snap", "bin"), { recursive: true });
		const snapElf = join(dir, "usr", "bin", "snap");
		writeFileSync(snapElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
		const snapBinLink = join(dir, "snap", "bin", "chromium");
		symlinkSync(snapElf, snapBinLink);
		const usrChromiumLink = join(dir, "usr", "bin", "chromium");
		symlinkSync(snapBinLink, usrChromiumLink);

		assert.equal(isSnapWrappedExecutable(snapRunShim), true);
		assert.equal(isSnapWrappedExecutable(snapBinShim), true);
		assert.equal(isSnapWrappedExecutable(usrChromiumLink), true);
		assert.equal(isSnapWrappedExecutable(regularWrapper), false);
		assert.equal(isSnapWrappedExecutable(fakeElf), false);
	});

	await it("trims profile path keys before live-profile validation and persists trimmed paths", () => {
		const dir = makeTempDir();
		const cfgPath = join(dir, "config.json");
		for (const key of ["browser.sharedProfileDir", "browser.defaultProfile.path"] as const) {
			assert.throws(
				() =>
					setConfigKey(cfgPath, key, "  /Users/alice/Library/Application Support/Google/Chrome  "),
				/Refusing to open live system browser profile directory/u,
			);
			const isolated = join(dir, `isolated-${key.replaceAll(".", "-")}`);
			setConfigKey(cfgPath, key, `  ${isolated}  `);
			const parsed: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
			assert.ok(typeof parsed === "object" && parsed !== null);
			const cfg = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath } });
			if (key === "browser.sharedProfileDir") {
				assert.equal(cfg.browser.sharedProfileDir, isolated);
			} else {
				assert.equal(cfg.browser.defaultProfile?.path, isolated);
			}
		}
	});

	await it("makes unsetConfigKey a no-op when absent, throws on malformed JSON, and prunes empty ancestors", () => {
		const dir = makeTempDir();
		const missingDir = join(dir, "does-not-exist");
		const missingFile = join(missingDir, "config.json");

		assert.throws(() => unsetConfigKey(missingFile, "browser.unknownKey"), /Unknown config key/u);
		unsetConfigKey(missingFile, "browser.mode");
		assert.equal(existsSync(missingDir), false);
		assert.equal(existsSync(missingFile), false);

		const malformedFile = join(dir, "malformed.json");
		writeFileSync(malformedFile, "{not json");
		assert.throws(() => unsetConfigKey(malformedFile, "browser.mode"), /Malformed config file/u);

		const nonRecordParent = join(dir, "non-record.json");
		const original = '{"version":1,"browser":"corrupt"}\n';
		writeFileSync(nonRecordParent, original);
		unsetConfigKey(nonRecordParent, "browser.defaultProfile.name");
		assert.equal(readFileSync(nonRecordParent, "utf8"), original);

		const cfgFile = join(dir, "prune.json");
		setConfigKey(cfgFile, "browser.defaultProfile.name", "work");
		setConfigKey(cfgFile, "browser.mode", "ephemeral");
		unsetConfigKey(cfgFile, "browser.defaultProfile.name");
		assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")), {
			version: 1,
			browser: { mode: "ephemeral" },
		});
		unsetConfigKey(cfgFile, "browser.mode");
		assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")), { version: 1 });
	});

	await it("syncs settings before replacement and their directory after publication on POSIX", (t) => {
		const dir = makeTempDir();
		const file = join(dir, "settings.json");
		writeFileSync(file, "{}");
		const sync = fs.fsyncSync;
		const events: string[] = [];
		t.mock.method(fs, "fsyncSync", (fd: number) => {
			if (fs.fstatSync(fd).isDirectory()) {
				assert.match(readFileSync(file, "utf8"), /"shared"/u);
				events.push("directory");
			} else {
				assert.equal(readFileSync(file, "utf8"), "{}");
				events.push("file");
			}
			sync(fd);
		});
		syncBuiltinESMExports();
		try {
			setConfigKey(file, "browser.mode", "shared");
			assert.deepEqual(events, process.platform === "win32" ? ["file"] : ["file", "directory"]);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	await it(
		"upgrades regular config files to 0o600 atomically and preserves dotfiles symlinks",
		{ skip: process.platform === "win32" },
		() => {
			const dir = makeTempDir();
			const regular = join(dir, "regular.json");
			writeFileSync(regular, '{"version":1}\n', { mode: 0o644 });
			chmodSync(regular, 0o644);
			assert.equal(statSync(regular).mode & 0o777, 0o644);
			setConfigKey(regular, "browser.mode", "ephemeral");
			assert.equal(statSync(regular).mode & 0o777, 0o600);
			assert.equal(lstatSync(regular).isFile(), true);

			const target = join(dir, "dotfiles-config.json");
			const link = join(dir, "linked-config.json");
			writeFileSync(target, '{"version":1}\n', { mode: 0o644 });
			symlinkSync(target, link);
			setConfigKey(link, "browser.mode", "auto-connect");
			assert.equal(lstatSync(link).isSymbolicLink(), true);
			assert.equal(statSync(target).mode & 0o777, 0o600);
			assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), {
				version: 1,
				browser: { mode: "auto-connect" },
			});
			rmSync(target);
			rmSync(link);
			mkdirSync(join(dir, "nested", "child"), { recursive: true });
			symlinkSync("nested/child", join(dir, "alias"));
			symlinkSync("alias/../dotfiles-config.json", link);
			setConfigKey(link, "browser.mode", "shared");
			assert.equal(lstatSync(link).isSymbolicLink(), true);
			assert.equal(statSync(link).mode & 0o777, 0o600);
			assert.equal(existsSync(target), false);
		},
	);

	await it("surfaces EISDIR and ELOOP config errors in loadConfig and createStartupConfigLoader", () => {
		const dir = makeTempDir();
		const dirAsConfig = join(dir, "config-dir");
		mkdirSync(dirAsConfig);
		const loadedDir = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: dirAsConfig } });
		assert.equal(loadedDir.errors.length, 1);
		const [dirErr] = loadedDir.errors;
		assert.ok(dirErr !== undefined);
		assert.equal(dirErr.path, dirAsConfig);
		assert.match(dirErr.message, /EISDIR|cannot read/u);
		assert.throws(() => setConfigKey(dirAsConfig, "browser.mode", "shared"), /Cannot read config/u);

		const startupDir = createStartupConfigLoader({ PI_AGENT_BROWSER_GLOBAL_CONFIG: dirAsConfig });
		const firstStartup = startupDir();
		assert.equal(firstStartup.errors.length, 1);
		const [startupDirErr] = firstStartup.errors;
		assert.ok(startupDirErr !== undefined);
		assert.equal(startupDirErr.path, dirAsConfig);

		if (process.platform !== "win32") {
			const loopLink = join(dir, "loop.json");
			symlinkSync(loopLink, loopLink);
			const loadedLoop = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: loopLink } });
			assert.equal(loadedLoop.errors.length, 1);
			const [loopErr] = loadedLoop.errors;
			assert.ok(loopErr !== undefined);
			assert.match(loopErr.message, /ELOOP|cannot read/u);

			const startupLoop = createStartupConfigLoader({ PI_AGENT_BROWSER_GLOBAL_CONFIG: loopLink });
			const loopResult = startupLoop();
			assert.equal(loopResult.errors.length, 1);
			const [startupLoopErr] = loopResult.errors;
			assert.ok(startupLoopErr !== undefined);
			assert.match(startupLoopErr.message, /ELOOP|cannot read/u);
		}
	});

	await it("trims env path overrides, resolves env.HOME/USERPROFILE in expandHome, and deduplicates config sources", () => {
		const dir = makeTempDir();
		const fakeHome = join(dir, "fake-home");
		mkdirSync(fakeHome);
		const winHome = join(dir, "win-home");
		mkdirSync(winHome);

		assert.equal(expandHome("~/sub/file", { HOME: fakeHome }), join(fakeHome, "sub/file"));
		assert.equal(expandHome("~\\sub\\file", { HOME: fakeHome }), join(fakeHome, "sub\\file"));
		assert.equal(
			expandHome("~/from-profile", { HOME: "   ", USERPROFILE: winHome }),
			join(winHome, "from-profile"),
		);
		assert.equal(
			getGlobalConfigPath({ HOME: fakeHome }),
			join(fakeHome, ".pi", "config", "pi-agent-browser-native", "config.json"),
		);
		assert.equal(getSharedProfilesRoot({ HOME: fakeHome }), join(fakeHome, ".pi", "agent-browser"));

		const cfgFile = join(fakeHome, "custom.json");
		writeFileSync(cfgFile, JSON.stringify({ browser: { mode: "ephemeral" } }));
		assert.equal(
			getGlobalConfigPath({
				HOME: fakeHome,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: "  ~/custom.json  ",
			}),
			cfgFile,
		);
		assert.equal(
			getSharedProfilesRoot({
				HOME: fakeHome,
				PI_AGENT_BROWSER_PROFILE_ROOT: "  ~/profiles-root  ",
			}),
			join(fakeHome, "profiles-root"),
		);

		// Deduplicate PI_AGENT_BROWSER_CONFIG when it points to the same path as global config.
		const dedupedGlobal = loadConfig({
			env: {
				HOME: fakeHome,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: `  ${cfgFile}  `,
				PI_AGENT_BROWSER_CONFIG: "  ~/custom.json  ",
			},
		});
		assert.deepEqual(dedupedGlobal.sources, [cfgFile]);

		// Deduplicate PI_AGENT_BROWSER_CONFIG when it matches trusted project config.
		const projectDir = join(dir, "proj");
		const projectCfg = getProjectConfigPath(projectDir);
		mkdirSync(dirname(projectCfg), { recursive: true });
		writeFileSync(projectCfg, JSON.stringify({ browser: { mode: "auto-connect" } }));
		const dedupedProject = loadConfig({
			cwd: projectDir,
			isProjectTrusted: true,
			env: {
				HOME: fakeHome,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "missing-global.json"),
				PI_AGENT_BROWSER_CONFIG: `  ${projectCfg}  `,
			},
		});
		assert.deepEqual(dedupedProject.sources, [projectCfg]);
	});

	await it("tolerates >1 MiB stderr, rejects >1 MiB stdout, and settles TERM-ignoring or background-pipe helpers at the command deadline", async (t) => {
		const noisyStderr = `!${JSON.stringify(process.execPath)} -e 'process.stderr.write("e".repeat(1_200_000)); process.stdout.write("noisy-secret")'`;
		assert.equal(await resolveSecretValueAsync(noisyStderr, "EXA_API_KEY", {}), "noisy-secret");

		const started = performance.now();
		const overflowStdout = `!${JSON.stringify(process.execPath)} -e 'const chunk = Buffer.alloc(65536, 97); for (let i = 0; i < 32; i++) process.stdout.write(chunk); setTimeout(() => {}, 5000);'`;
		assert.equal(await resolveSecretValueAsync(overflowStdout, "EXA_API_KEY", {}), undefined);
		assert.ok(
			performance.now() - started < 2_000,
			"stdout maxBuffer overflow must terminate promptly without waiting for child exit",
		);

		if (process.platform !== "win32") {
			t.mock.property(secretCommandTiming, "timeoutMs", 200);
			const termStarted = performance.now();
			const termIgnored = `!${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 1_500);'`;
			assert.equal(await resolveSecretValueAsync(termIgnored, "EXA_API_KEY", {}), undefined);
			assert.ok(
				performance.now() - termStarted < 1_000,
				"SIGTERM-ignoring secret helper must settle at the internal command deadline",
			);

			const bgStarted = performance.now();
			const bgHolder = `!sleep 1.5 & printf secret`;
			assert.equal(await resolveSecretValueAsync(bgHolder, "EXA_API_KEY", {}), undefined);
			assert.ok(
				performance.now() - bgStarted < 1_000,
				"exited shell with descendant holding stdout must settle at the internal command deadline",
			);
		}
	});

	await it(
		"skips non-executable files and directories earlier in PATH when detecting Unix browsers",
		{ skip: process.platform === "win32" },
		() => {
			const dir = makeTempDir();
			const dirEntry = join(dir, "dir-entry");
			const nonExecDir = join(dir, "non-exec");
			const realDir = join(dir, "real-bin");
			// Use the highest-priority UNIX_BROWSER_NAMES entry so system /usr/bin/google-chrome on Linux CI cannot shadow it.
			mkdirSync(join(dirEntry, "brave-browser"), { recursive: true });
			mkdirSync(nonExecDir, { recursive: true });
			mkdirSync(realDir, { recursive: true });
			const nonExec = join(nonExecDir, "brave-browser");
			writeFileSync(nonExec, "#!/bin/sh\n", { mode: 0o644 });
			chmodSync(nonExec, 0o644);
			const realBin = join(realDir, "brave-browser");
			writeFileSync(realBin, "#!/bin/sh\n", { mode: 0o755 });
			chmodSync(realBin, 0o755);

			const detected = detectPreferredBrowserExecutable(
				{ PATH: [dirEntry, nonExecDir, realDir].join(delimiter) },
				"linux",
			);
			assert.equal(detected, realBin);
		},
	);

	await it("validates formatRedactedConfig, parseConfigCliValue, and getSecretSourceState", () => {
		const dir = makeTempDir();
		const missing = join(dir, "missing.json");
		const base = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: missing } });
		const redacted = formatRedactedConfig({
			...base,
			webSearch: {
				...base.webSearch,
				exaApiKey: "   ",
				braveApiKey: "  $BRAVE_CUSTOM  ",
			},
		});
		const ws = expectRecord(redacted["webSearch"], "redacted.webSearch");
		assert.equal(ws["exaApiKey"], null);
		assert.equal(ws["braveApiKey"], "$BRAVE_CUSTOM");
		const literalRedacted = formatRedactedConfig({
			...base,
			webSearch: { ...base.webSearch, exaApiKey: "raw-secret" },
		});
		assert.equal(
			expectRecord(literalRedacted["webSearch"], "literalRedacted.webSearch")["exaApiKey"],
			"[REDACTED literal]",
		);

		assert.equal(parseConfigCliValue("browser.idleTimeoutMs", "0"), 0);
		assert.equal(parseConfigCliValue("browser.idleTimeoutMs", " 45000 "), 45_000);
		for (const bad of ["3.9", "0x10", "1e25", "-1", "9007199254740992", "  "]) {
			assert.throws(
				() => parseConfigCliValue("browser.idleTimeoutMs", bad),
				/Invalid browser\.idleTimeoutMs/u,
				`Expected ${JSON.stringify(bad)} to be rejected`,
			);
		}

		const unsetState = getSecretSourceState("$MISSING_SECRET", "EXA_API_KEY", {});
		assert.equal(unsetState.resolved, false);
		assert.equal(unsetState.problem, "environment variable MISSING_SECRET is not set");

		const emptyState = getSecretSourceState("$EMPTY_SECRET", "EXA_API_KEY", {
			EMPTY_SECRET: "   ",
		});
		assert.equal(emptyState.resolved, false);
		assert.equal(emptyState.problem, "environment variable EMPTY_SECRET is empty");
	});

	await it("round-trips CLI set/unset --project, rejects missing cwd, trims status --profile, and resolves relative executablePath", async () => {
		const dir = makeTempDir();
		const projectDir = join(dir, "project");
		mkdirSync(projectDir);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "global.json"),
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
		});
		const runCaptured = async (argv: readonly string[], cwd: string) => {
			const out: string[] = [];
			const err: string[] = [];
			const status = await runCli(argv, {
				env,
				cwd,
				log: (line) => out.push(line),
				error: (line) => err.push(line),
			});
			return { status, stdout: out.join("\n"), stderr: err.join("\n") };
		};

		const missingDir = join(dir, "nonexistent-project");
		const missingRes = await runCaptured(
			["set", "browser.mode", "ephemeral", "--project"],
			missingDir,
		);
		assert.equal(missingRes.status, 1);
		assert.match(missingRes.stderr, /Current working directory does not exist/u);
		assert.equal(existsSync(missingDir), false);

		const setRes = await runCaptured(["set", "browser.mode", "ephemeral", "--project"], projectDir);
		assert.equal(setRes.status, 0);
		const projectCfg = getProjectConfigPath(projectDir);
		assert.deepEqual(JSON.parse(readFileSync(projectCfg, "utf8")), {
			version: 1,
			browser: { mode: "ephemeral" },
		});

		const unsetRes = await runCaptured(["unset", "browser.mode", "--project"], projectDir);
		assert.equal(unsetRes.status, 0);
		assert.deepEqual(JSON.parse(readFileSync(projectCfg, "utf8")), { version: 1 });

		if (process.platform !== "win32") {
			const relBin = join(projectDir, "bin", "fake-browser");
			mkdirSync(dirname(relBin), { recursive: true });
			writeFileSync(relBin, "#!/bin/sh\n", { mode: 0o755 });
			chmodSync(relBin, 0o755);
			await runCaptured(
				["set", "browser.executablePath", "./bin/fake-browser", "--project"],
				projectDir,
			);
			const statusRes = await runCaptured(
				["status", "--json", "--profile", "  work  "],
				projectDir,
			);
			assert.equal(statusRes.status, 0);
			const payload = parseJsonRecord(statusRes.stdout);
			const browser = expectRecord(payload["browser"], "status.browser");
			const sharedBrowser = expectRecord(payload["sharedBrowser"], "status.sharedBrowser");
			assert.equal(browser["executablePath"], "./bin/fake-browser");
			assert.equal(sharedBrowser["executablePath"], join(projectDir, "./bin/fake-browser"));
			assert.equal(sharedBrowser["profileLabel"], "work");
		}
	});
});
