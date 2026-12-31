import assert from "node:assert/strict";
import fs, {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../../extensions/agent-browser/cli.js";
import {
	CONFIG_KEY_SPECS,
	expandHome,
	formatRedactedConfig,
	getGlobalConfigPath,
	getProjectConfigPath,
	getSharedProfilesRoot,
	isExistingDirectory,
	loadConfig,
	parseConfigCliValue,
	resolvePathWithinWorkingDirectory,
	resolveSelectedWorkingDirectory,
	setConfigKey,
	unsetConfigKey,
} from "../../extensions/agent-browser/lib/config.js";
import { createStartupConfigLoader } from "../../extensions/agent-browser/lib/config-layers.js";
import { planSessionRoute } from "../../extensions/agent-browser/lib/session.js";
import { parseArgv } from "../../src/portable/argv.js";
import { createIsolatedTestEnv, expectRecord, parseJsonRecord } from "../helpers.js";

async function captureCli(
	argv: readonly string[],
	options: { readonly env: NodeJS.ProcessEnv; readonly cwd: string },
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const status = await runCli(argv, {
		env: options.env,
		cwd: options.cwd,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { status, stdout: out.join("\n"), stderr: err.join("\n") };
}

await describe("config loading, precedence, and working-directory resolution", async () => {
	await it("defaults to shared mode and Exa deep search, and stays backward-compatible with v1 dotfiles", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-defaults-"));
		const defaults = loadConfig({
			cwd: dir.path,
			isProjectTrusted: false,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "missing.json") },
		});
		assert.equal(defaults.browser.mode, "shared");
		assert.equal(defaults.webSearch.enabled, true);
		assert.equal(defaults.webSearch.preferredProvider, "exa");
		assert.equal(defaults.webSearch.defaultSearchType, "deep");

		const globalCfg = join(dir.path, "config.json");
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
			cwd: dir.path,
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
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-trust-"));
		const globalCfg = join(dir.path, "global.json");
		const projectDir = join(dir.path, "repo");
		const projectCfg = getProjectConfigPath(projectDir);
		mkdirSync(dirname(projectCfg), { recursive: true });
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

	await it("handles missing options.cwd and ENOENT process.cwd() without throwing", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-dead-cwd-"));
		const filePath = join(dir.path, "cfg.json");
		setConfigKey(filePath, "browser.mode", "auto-connect");
		setConfigKey(filePath, "browser.mode", undefined);

		const missingCwd = loadConfig({
			cwd: join(dir.path, "deleted-subdir"),
			isProjectTrusted: true,
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath },
		});
		assert.equal(missingCwd.browser.mode, "shared");

		const origCwd = process.cwd.bind(process);
		process.cwd = () => {
			throw Object.assign(new Error("ENOENT: uv_cwd"), { code: "ENOENT" });
		};
		try {
			const deadCwd = loadConfig({
				isProjectTrusted: true,
				env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: filePath },
			});
			assert.equal(deadCwd.browser.mode, "shared");
		} finally {
			process.cwd = origCwd;
		}
	});

	await it("trims env path overrides, resolves HOME/USERPROFILE in expandHome, and deduplicates sources", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-paths-"));
		const fakeHome = join(dir.path, "fake-home");
		const winHome = join(dir.path, "win-home");
		mkdirSync(fakeHome);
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
			getGlobalConfigPath({ HOME: fakeHome, PI_AGENT_BROWSER_GLOBAL_CONFIG: "  ~/custom.json  " }),
			cfgFile,
		);
		assert.equal(
			getSharedProfilesRoot({
				HOME: fakeHome,
				PI_AGENT_BROWSER_PROFILE_ROOT: "  ~/profiles-root  ",
			}),
			join(fakeHome, "profiles-root"),
		);

		const dedupedGlobal = loadConfig({
			env: {
				HOME: fakeHome,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: `  ${cfgFile}  `,
				PI_AGENT_BROWSER_CONFIG: "  ~/custom.json  ",
			},
		});
		assert.deepEqual(dedupedGlobal.sources, [cfgFile]);

		const projectDir = join(dir.path, "proj");
		const projectCfg = getProjectConfigPath(projectDir);
		mkdirSync(dirname(projectCfg), { recursive: true });
		writeFileSync(projectCfg, JSON.stringify({ browser: { mode: "auto-connect" } }));
		const dedupedProject = loadConfig({
			cwd: projectDir,
			isProjectTrusted: true,
			env: {
				HOME: fakeHome,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "missing-global.json"),
				PI_AGENT_BROWSER_CONFIG: `  ${projectCfg}  `,
			},
		});
		assert.deepEqual(dedupedProject.sources, [projectCfg]);
	});

	await it("surfaces EISDIR and ELOOP config errors in loadConfig and createStartupConfigLoader", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-errors-"));
		const dirAsConfig = join(dir.path, "config-dir");
		mkdirSync(dirAsConfig);
		const loadedDir = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: dirAsConfig } });
		assert.equal(loadedDir.errors.length, 1);
		assert.equal(loadedDir.errors[0]?.path, dirAsConfig);
		assert.match(loadedDir.errors[0].message, /EISDIR|cannot read/u);
		assert.throws(() => setConfigKey(dirAsConfig, "browser.mode", "shared"), /Cannot read config/u);

		const startupDir = createStartupConfigLoader({ PI_AGENT_BROWSER_GLOBAL_CONFIG: dirAsConfig })();
		assert.equal(startupDir.errors.length, 1);
		assert.equal(startupDir.errors[0]?.path, dirAsConfig);

		if (process.platform !== "win32") {
			const loopLink = join(dir.path, "loop.json");
			symlinkSync(loopLink, loopLink);
			const loadedLoop = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: loopLink } });
			assert.equal(loadedLoop.errors.length, 1);
			assert.match(loadedLoop.errors[0]?.message ?? "", /ELOOP|cannot read/u);

			const startupLoop = createStartupConfigLoader({ PI_AGENT_BROWSER_GLOBAL_CONFIG: loopLink })();
			assert.equal(startupLoop.errors.length, 1);
			assert.match(startupLoop.errors[0]?.message ?? "", /ELOOP|cannot read/u);
		}
	});

	await it("only injects a default profile when policy is omitted or always", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-policy-"));
		const cfgPath = join(dir.path, "config.json");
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
			const label = `policy: ${String(policy)}`;
			assert.equal(route.injectedFlags.includes("--profile"), automatic, label);
			assert.equal(route.injectedFlags.includes("--restore"), automatic, label);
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

	await it("resolves symlinks before parent segments and rejects missing/non-directory prefixes", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-cwd-"));
		const root = realpathSync(dir.path);
		const real = join(root, "real");
		const sub = join(real, "sub");
		mkdirSync(sub, { recursive: true });
		symlinkSync(sub, join(root, "link"));

		const viaLinkParent = `${join(root, "link")}/..`;
		assert.equal(resolveSelectedWorkingDirectory(viaLinkParent), real);
		assert.equal(
			resolvePathWithinWorkingDirectory("out.txt", viaLinkParent),
			join(real, "out.txt"),
		);
		assert.equal(
			resolvePathWithinWorkingDirectory(`${join(root, "link")}/../out.txt`, root),
			join(real, "out.txt"),
		);

		const file = join(root, "package.json");
		writeFileSync(file, "{}");
		for (const invalidCwd of [`${join(root, "missing")}/..`, `${file}/..`]) {
			assert.equal(isExistingDirectory(resolveSelectedWorkingDirectory(invalidCwd)), false);
			assert.throws(
				() => resolvePathWithinWorkingDirectory("out.txt", invalidCwd),
				/Working directory does not exist/u,
			);
		}
		for (const invalidTarget of ["missing/../out.txt", "package.json/../out.txt"]) {
			assert.throws(
				() => resolvePathWithinWorkingDirectory(invalidTarget, root),
				/Path does not exist/u,
			);
		}
		if (process.platform !== "win32") {
			const work = join(root, "work");
			mkdirSync(work);
			assert.equal(
				resolvePathWithinWorkingDirectory("../screens\\foo.png", work),
				join(root, "screens\\foo.png"),
			);
			assert.equal(
				resolveSelectedWorkingDirectory(`${work}/../screens\\foo.png`),
				join(root, "screens\\foo.png"),
			);
			if (existsSync("/tmp")) {
				assert.equal(resolveSelectedWorkingDirectory("/tmp/.."), realpathSync("/tmp/.."));
			}
		}
	});
});

await describe("config writes, redaction, and CLI", async () => {
	await it("validates keys/values, trims profile path writes, and rejects live browser dirs", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-writes-"));
		const cfgPath = join(dir.path, "config.json");
		for (const [key, value, pattern] of [
			["browser.mode", "bogus", /Invalid browser\.mode/u],
			["webSearch.preferredProvider", "google", /Invalid webSearch\.preferredProvider/u],
			["webSearch.defaultSearchType", "turbo", /Invalid webSearch\.defaultSearchType/u],
			["browser.mod", "shared", /Unknown config key "browser\.mod"/u],
			["browser.mod", undefined, /Unknown config key "browser\.mod"/u],
		] as const) {
			assert.throws(() => setConfigKey(cfgPath, key, value), pattern);
		}

		for (const key of ["browser.sharedProfileDir", "browser.defaultProfile.path"] as const) {
			assert.throws(
				() =>
					setConfigKey(cfgPath, key, "  /Users/alice/Library/Application Support/Google/Chrome  "),
				/Refusing to open live system browser profile directory/u,
			);
			const isolated = join(dir.path, `isolated-${key.replaceAll(".", "-")}`);
			setConfigKey(cfgPath, key, `  ${isolated}  `);
			const cfg = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath } });
			assert.equal(
				key === "browser.sharedProfileDir"
					? cfg.browser.sharedProfileDir
					: cfg.browser.defaultProfile?.path,
				isolated,
			);
		}

		setConfigKey(cfgPath, "browser.mode", "auto-connect");
		setConfigKey(cfgPath, "webSearch.defaultSearchType", "deep-lite");
		const loaded = loadConfig({ env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath } });
		assert.equal(loaded.browser.mode, "auto-connect");
		assert.equal(loaded.webSearch.defaultSearchType, "deep-lite");
	});

	await it("makes unsetConfigKey a no-op when absent, throws on malformed JSON, and prunes empty ancestors", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-unset-"));
		const missingDir = join(dir.path, "does-not-exist");
		const missingFile = join(missingDir, "config.json");

		assert.throws(() => unsetConfigKey(missingFile, "browser.unknownKey"), /Unknown config key/u);
		unsetConfigKey(missingFile, "browser.mode");
		assert.equal(existsSync(missingDir), false);

		const malformedFile = join(dir.path, "malformed.json");
		writeFileSync(malformedFile, "{not json");
		assert.throws(() => unsetConfigKey(malformedFile, "browser.mode"), /Malformed config file/u);

		const nonRecordParent = join(dir.path, "non-record.json");
		const original = '{"version":1,"browser":"corrupt"}\n';
		writeFileSync(nonRecordParent, original);
		unsetConfigKey(nonRecordParent, "browser.defaultProfile.name");
		assert.equal(readFileSync(nonRecordParent, "utf8"), original);

		const cfgFile = join(dir.path, "prune.json");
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
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-fsync-"));
		const file = join(dir.path, "settings.json");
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
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-mode-"));
			const regular = join(dir.path, "regular.json");
			writeFileSync(regular, '{"version":1}\n', { mode: 0o644 });
			chmodSync(regular, 0o644);
			setConfigKey(regular, "browser.mode", "ephemeral");
			assert.equal(statSync(regular).mode & 0o777, 0o600);
			assert.equal(lstatSync(regular).isFile(), true);

			const target = join(dir.path, "dotfiles-config.json");
			const link = join(dir.path, "linked-config.json");
			writeFileSync(target, '{"version":1}\n', { mode: 0o644 });
			symlinkSync(target, link);
			setConfigKey(link, "browser.mode", "auto-connect");
			assert.equal(lstatSync(link).isSymbolicLink(), true);
			assert.equal(statSync(target).mode & 0o777, 0o600);
			assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), {
				version: 1,
				browser: { mode: "auto-connect" },
			});

			// Dangling relative symlink through a directory alias initializes the physical target.
			rmSync(target);
			rmSync(link);
			mkdirSync(join(dir.path, "nested", "child"), { recursive: true });
			symlinkSync("nested/child", join(dir.path, "alias"));
			symlinkSync("alias/../dotfiles-config.json", link);
			setConfigKey(link, "browser.mode", "shared");
			assert.equal(lstatSync(link).isSymbolicLink(), true);
			assert.equal(statSync(link).mode & 0o777, 0o600);
			assert.equal(existsSync(target), false);
		},
	);

	await it("redacts literal secrets and validates numeric CLI values", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-redact-"));
		const base = loadConfig({
			env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "missing.json") },
		});
		const redacted = formatRedactedConfig({
			...base,
			webSearch: { ...base.webSearch, exaApiKey: "   ", braveApiKey: "  $BRAVE_CUSTOM  " },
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
				JSON.stringify(bad),
			);
		}
	});

	await it("supports CLI keys, project set/unset, missing cwd rejection, and status profile/path resolution", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-config-cli-"));
		const projectDir = join(dir.path, "project");
		mkdirSync(projectDir);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "global.json"),
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir.path, "profiles"),
		});

		await assert.rejects(
			captureCli(["set", "browser.mode", "bogus"], { env, cwd: projectDir }),
			/Invalid browser\.mode/u,
		);
		await assert.rejects(
			captureCli(["set", "browser.mod", "shared"], { env, cwd: projectDir }),
			/Unknown config key "browser\.mod"/u,
		);

		const keysRes = await captureCli(["keys"], { env, cwd: projectDir });
		assert.equal(keysRes.status, 0);
		for (const spec of CONFIG_KEY_SPECS) {
			assert.ok(keysRes.stdout.includes(spec.key), `missing key ${spec.key}`);
		}
		for (const term of [
			"PI_AGENT_BROWSER_GLOBAL_CONFIG",
			"PI_AGENT_BROWSER_CONFIG",
			"PI_AGENT_BROWSER_MODE",
			"PI_AGENT_BROWSER_PROFILE_ROOT",
			"AGENT_BROWSER_EXECUTABLE_PATH",
			"EXA_API_KEY",
			"!command",
		]) {
			assert.ok(keysRes.stdout.includes(term), `missing ${term}`);
		}
		const keysJson = parseJsonRecord(
			(await captureCli(["keys", "--json"], { env, cwd: projectDir })).stdout,
		);
		assert.ok(
			Array.isArray(keysJson["keys"]) && keysJson["keys"].length === CONFIG_KEY_SPECS.length,
		);

		const missingDir = join(dir.path, "nonexistent-project");
		const missingRes = await captureCli(["set", "browser.mode", "ephemeral", "--project"], {
			env,
			cwd: missingDir,
		});
		assert.equal(missingRes.status, 1);
		assert.match(missingRes.stderr, /Current working directory does not exist/u);
		assert.equal(existsSync(missingDir), false);

		assert.equal(
			(
				await captureCli(["set", "browser.mode", "ephemeral", "--project"], {
					env,
					cwd: projectDir,
				})
			).status,
			0,
		);
		const projectCfg = getProjectConfigPath(projectDir);
		assert.deepEqual(JSON.parse(readFileSync(projectCfg, "utf8")), {
			version: 1,
			browser: { mode: "ephemeral" },
		});
		assert.equal(
			(await captureCli(["unset", "browser.mode", "--project"], { env, cwd: projectDir })).status,
			0,
		);
		assert.deepEqual(JSON.parse(readFileSync(projectCfg, "utf8")), { version: 1 });

		if (process.platform !== "win32") {
			const relBin = join(projectDir, "bin", "fake-browser");
			mkdirSync(dirname(relBin), { recursive: true });
			writeFileSync(relBin, "#!/bin/sh\n", { mode: 0o755 });
			chmodSync(relBin, 0o755);
			await captureCli(["set", "browser.executablePath", "./bin/fake-browser", "--project"], {
				env,
				cwd: projectDir,
			});
			const statusRes = await captureCli(["status", "--json", "--profile", "  work  "], {
				env,
				cwd: projectDir,
			});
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
