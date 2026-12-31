import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import {
	detectPreferredBrowserExecutable,
	isLiveSystemBrowserDir,
	isSnapWrappedExecutable,
	resolveSharedProfileDir,
	type BrowserConfig,
} from "../../extensions/agent-browser/lib/config.js";
import { resolveWindowsAgentBrowser } from "../../scripts/windows-paths.mjs";

import { writeWindowsExecutable } from "../windows-executable-fixture.js";

await describe("shared profile resolution and filesystem live-profile guard", async () => {
	await it("keeps canonical, non-canonical, default, and custom shared profiles disjoint", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-shared-profiles-"));
		const env = { PI_AGENT_BROWSER_PROFILE_ROOT: dir.path };
		const baseConfig: BrowserConfig = { mode: "shared", idleTimeoutMs: 1000 };

		for (const canonical of ["work", "work-profile", "staging_01", "default"]) {
			const resolved = resolveSharedProfileDir(baseConfig, canonical, env);
			assert.equal(resolved.profileLabel, canonical);
			assert.equal(resolved.hostSession, `pi-shared-browser-${canonical}`);
			assert.equal(resolved.profileDir, join(dir.path, "profiles", canonical));
		}

		// Non-canonical inputs normalizing to the same slug or length must remain collision-free.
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
		];
		const seenDirs = new Set<string>();
		const seenSessions = new Set<string>();
		for (const rawName of collisionInputs) {
			const resolved = resolveSharedProfileDir(baseConfig, rawName, env);
			assert.equal(seenDirs.has(resolved.profileDir), false, rawName);
			assert.equal(seenSessions.has(resolved.hostSession), false, rawName);
			seenDirs.add(resolved.profileDir);
			seenSessions.add(resolved.hostSession);
		}
		const nonCanonical = resolveSharedProfileDir(baseConfig, "Work Profile!", env);
		assert.match(nonCanonical.profileLabel, /^work-profile-[0-9a-f]{8}$/u);
		assert.equal(nonCanonical.profileSource, "named");

		// Unnamed default, named "default", custom sharedProfileDir, and hash-mimicking names stay disjoint.
		const customDir = join(dir.path, "custom-shared-dir");
		const unnamedDefault = resolveSharedProfileDir(baseConfig, undefined, env);
		const namedDefault = resolveSharedProfileDir(baseConfig, "default", env);
		const resolvedCustomDir = resolveSharedProfileDir(
			{ ...baseConfig, sharedProfileDir: customDir },
			undefined,
			env,
		);
		const dirHashSlug = resolvedCustomDir.profileLabel.replace("CUSTOM_", "");
		const variants = [
			unnamedDefault,
			namedDefault,
			resolvedCustomDir,
			resolveSharedProfileDir(baseConfig, dirHashSlug, env),
			resolveSharedProfileDir(baseConfig, resolvedCustomDir.profileLabel, env),
			resolveSharedProfileDir(baseConfig, `_dir-${dirHashSlug}`, env),
		];
		for (const variant of variants) {
			assert.match(variant.hostSession, /^[A-Za-z0-9_-]+$/u, variant.hostSession);
			assert.match(variant.profileLabel, /^[A-Za-z0-9_-]+$/u, variant.profileLabel);
		}
		assert.equal(unnamedDefault.profileSource, "default");
		assert.equal(namedDefault.profileSource, "named");
		assert.equal(resolvedCustomDir.profileSource, "custom-dir");
		assert.equal(new Set(variants.map((v) => v.hostSession)).size, variants.length);
		assert.equal(
			new Set(variants.map((v) => `${v.profileSource}:${v.profileLabel}`)).size,
			variants.length,
		);
		assert.equal(
			variants
				.filter((v) => v !== resolvedCustomDir)
				.some((v) => v.profileLabel === resolvedCustomDir.profileLabel),
			false,
		);
	});

	await it("blocks live desktop browser profiles directly and through symlink aliases or missing children", () => {
		assert.throws(
			() =>
				resolveSharedProfileDir({
					mode: "shared",
					idleTimeoutMs: 1000,
					sharedProfileDir: "/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser",
				}),
			/Refusing to open live system browser profile directory/u,
		);

		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-live-symlink-"));
		for (const root of ["Google/Chrome/User Data", "BraveSoftware/Brave-Browser/User Data"]) {
			const profile = join(dir.path, root);
			mkdirSync(profile, { recursive: true });
			const alias = join(dir.path, `alias-${root.split("/")[0] ?? ""}`);
			symlinkSync(profile, alias, "junction");
			assert.equal(isLiveSystemBrowserDir(alias), true);
			assert.throws(
				() =>
					resolveSharedProfileDir({
						mode: "shared",
						idleTimeoutMs: 0,
						sharedProfileDir: join(alias, "new", "child"),
					}),
				/Refusing to open live system browser profile directory/u,
			);
		}
	});
});

await describe("browser executable and Windows CLI binary detection", async () => {
	await it("identifies snap-wrapped Linux browser shims while allowing unconfined binaries", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-snap-detect-"));
		const snapRunShim = join(dir.path, "chromium-browser");
		writeFileSync(snapRunShim, '#!/bin/sh\nexec snap run chromium "$@"\n');
		const snapBinShim = join(dir.path, "chromium-snap-path");
		writeFileSync(snapBinShim, '#!/bin/sh\nexec /snap/bin/chromium "$@"\n');
		const regularWrapper = join(dir.path, "chromium-unconfined");
		writeFileSync(regularWrapper, '#!/bin/sh\nexec /usr/lib/chromium/chromium "$@"\n');
		const fakeElf = join(dir.path, "brave-bin");
		writeFileSync(fakeElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));

		mkdirSync(join(dir.path, "usr", "bin"), { recursive: true });
		mkdirSync(join(dir.path, "snap", "bin"), { recursive: true });
		const snapElf = join(dir.path, "usr", "bin", "snap");
		writeFileSync(snapElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
		const snapBinLink = join(dir.path, "snap", "bin", "chromium");
		symlinkSync(snapElf, snapBinLink);
		const usrChromiumLink = join(dir.path, "usr", "bin", "chromium");
		symlinkSync(snapBinLink, usrChromiumLink);

		assert.equal(isSnapWrappedExecutable(snapRunShim), true);
		assert.equal(isSnapWrappedExecutable(snapBinShim), true);
		assert.equal(isSnapWrappedExecutable(usrChromiumLink), true);
		assert.equal(isSnapWrappedExecutable(regularWrapper), false);
		assert.equal(isSnapWrappedExecutable(fakeElf), false);
	});

	await it("detects Termux browsers under $PREFIX/bin", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-termux-"));
		const prefix = join(dir.path, "termux-prefix");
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

	await it(
		"skips non-executable files and directories earlier in PATH when detecting Unix browsers",
		{ skip: process.platform === "win32" },
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-unix-path-"));
			const dirEntry = join(dir.path, "dir-entry");
			const nonExecDir = join(dir.path, "non-exec");
			const realDir = join(dir.path, "real-bin");
			// Use highest-priority UNIX_BROWSER_NAMES entry so system /usr/bin/google-chrome cannot shadow it.
			mkdirSync(join(dirEntry, "brave-browser"), { recursive: true });
			mkdirSync(nonExecDir, { recursive: true });
			mkdirSync(realDir, { recursive: true });
			const nonExec = join(nonExecDir, "brave-browser");
			writeFileSync(nonExec, "#!/bin/sh\n", { mode: 0o644 });
			chmodSync(nonExec, 0o644);
			const realBin = join(realDir, "brave-browser");
			writeFileSync(realBin, "#!/bin/sh\n", { mode: 0o755 });
			chmodSync(realBin, 0o755);

			assert.equal(
				detectPreferredBrowserExecutable(
					{ PATH: [dirEntry, nonExecDir, realDir].join(delimiter) },
					"linux",
				),
				realBin,
			);
		},
	);

	await it("detects Windows browsers and skips unusable agent-browser PATH entries", () => {
		using install = mkdtempDisposableSync(join(tmpdir(), "piab-win-install-"));
		using earlier = mkdtempDisposableSync(join(tmpdir(), "piab-win-earlier-"));
		using stale = mkdtempDisposableSync(join(tmpdir(), "piab-win-stale-"));
		using relativeDir = mkdtempDisposableSync(join(tmpdir(), "piab-win-rel-"));

		const browser = join(install.path, "Google", "Chrome", "Application", "chrome.exe");
		writeWindowsExecutable(browser);
		const brave = join(earlier.path, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
		mkdirSync(dirname(brave), { recursive: true });
		writeFileSync(brave, "");
		assert.equal(
			detectPreferredBrowserExecutable(
				{
					ProgramFiles: earlier.path,
					LOCALAPPDATA: install.path,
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

		writeFileSync(join(stale.path, "agent-browser.cmd"), "");
		writeWindowsExecutable(join(relativeDir.path, "agent-browser.exe"));
		writeFileSync(join(stale.path, "agent-browser.exe"), "not a PE file");
		const cli = join(install.path, "agent-browser.exe");
		writeWindowsExecutable(cli);
		const path = [
			"",
			relative(process.cwd(), relativeDir.path),
			stale.path,
			`"${install.path}"`,
		].join(delimiter);
		assert.equal(resolveWindowsAgentBrowser({ Path: path }), cli);
		assert.equal(
			resolveWindowsAgentBrowser({ Path: path, PI_AGENT_BROWSER_BIN: "agent-browser.exe" }),
			cli,
		);
	});

	await it("reads known npm layouts without executing the installed package's resolver", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-win-npm-"));
		const root = realpathSync(dir.path);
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
			`require("node:fs").writeFileSync(${JSON.stringify(sideEffect)}, "executed");\nthrow new Error("Should never load");\n`,
		);
		const hoisted = join(optional, "agent-browser.exe");
		const local = join(packageRoot, "bin", "agent-browser-win32-arm64.exe");
		writeWindowsExecutable(hoisted);
		writeWindowsExecutable(local);
		writeFileSync(join(packageRoot, "bin", "agent-browser-win32-x64.exe"), "");
		assert.equal(resolveWindowsAgentBrowser({ Path: shimDir }, "x64"), hoisted);
		assert.equal(resolveWindowsAgentBrowser({ Path: shimDir }, "arm64"), local);
		assert.equal(existsSync(sideEffect), false);
	});
});
