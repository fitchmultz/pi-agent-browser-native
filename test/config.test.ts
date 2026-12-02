import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	clearSecretCache,
	isLiveSystemBrowserDir,
	loadConfig,
	resolveSecretValue,
	resolveSharedProfileDir,
	setConfigKey,
} from "../extensions/agent-browser/lib/config.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "piab-config-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearSecretCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("config loading and precedence", () => {
	it("defaults to shared browser mode and Exa deep web search", () => {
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

	it("stays backward-compatible with existing dotfiles config.json", () => {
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

	it("skips project-local config when untrusted and merges it when trusted", () => {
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

	it("resolves literal, $ENV, !command, and fallback secrets", () => {
		assert.equal(resolveSecretValue("raw-key", "EXA_API_KEY", {}), "raw-key");
		assert.equal(resolveSecretValue("$MY_KEY", "EXA_API_KEY", { MY_KEY: "from-env" }), "from-env");
		assert.equal(
			resolveSecretValue("!printf secret-from-cmd", "EXA_API_KEY", {}),
			"secret-from-cmd",
		);
		assert.equal(
			resolveSecretValue(undefined, "EXA_API_KEY", { EXA_API_KEY: "fallback-key" }),
			"fallback-key",
		);
	});

	it("blocks live desktop Brave/Chrome profile directories from in-place shared mode", () => {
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
		assert.equal(
			isLiveSystemBrowserDir("C:/Users/Alice/AppData/Local/Google/Chrome/User Data/Default"),
			true,
		);
		assert.equal(
			isLiveSystemBrowserDir("C:/Users/Alice/AppData/Local/BraveSoftware/Brave-Browser/User Data"),
			true,
		);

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

	it("resolves named shared profiles and round-trips setConfigKey", () => {
		const dir = makeTempDir();
		const named = resolveSharedProfileDir(
			{ mode: "shared", idleTimeoutMs: 1000 },
			"Work Profile!",
			{ PI_AGENT_BROWSER_PROFILE_ROOT: dir },
		);
		assert.equal(named.profileLabel, "work-profile");
		assert.equal(named.hostSession, "pi-shared-browser-work-profile");
		assert.equal(named.profileDir, join(dir, "profiles", "work-profile"));

		const filePath = join(dir, "cfg.json");
		setConfigKey(filePath, "browser.mode", "auto-connect");
		setConfigKey(filePath, "webSearch.defaultSearchType", "deep-lite");
		const loaded = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath } });
		assert.equal(loaded.browser.mode, "auto-connect");
		assert.equal(loaded.webSearch.defaultSearchType, "deep-lite");

		setConfigKey(filePath, "browser.mode", undefined);
		const reloaded = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath } });
		assert.equal(reloaded.browser.mode, "shared");
	});
});
