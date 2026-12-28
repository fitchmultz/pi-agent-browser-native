import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	DEFAULT_BROWSER_CONFIG,
	DEFAULT_WEB_SEARCH_CONFIG,
	assertIsolatedProfileDirPath,
	canonicalProfileDirectoryName,
	isLiveSystemBrowserDir,
	isValidProfileName,
	mergeBrowserLayer,
	mergeWebSearchLayer,
	sanitizeProfileName,
	validateProfileName,
} from "../../src/portable/config-shared.js";
import {
	hasConfiguredSecretSource,
	resolveSecretDescriptor,
	validateSecretSourceSyntax,
} from "../../src/portable/config-sources.js";

nodeDescribe("portable config layers", () => {
	nodeIt("merges browser layers field by field including partial defaultProfile updates", () => {
		const merged = mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, {
			mode: "profile",
			sharedProfile: " work ",
			sharedProfileDir: " /tmp/shared ",
			executablePath: " /bin/chrome ",
			idleTimeoutMs: 4200.9,
			defaultProfile: { name: " work ", path: " /data/work ", policy: "opt-in" },
		});
		assert.deepEqual(merged, {
			mode: "profile",
			sharedProfile: "work",
			sharedProfileDir: "/tmp/shared",
			executablePath: "/bin/chrome",
			idleTimeoutMs: 4200,
			defaultProfile: { name: "work", path: "/data/work", policy: "opt-in" },
		});

		assert.deepEqual(mergeBrowserLayer(merged, { defaultProfile: { policy: "always" } }), {
			...merged,
			defaultProfile: { name: "work", path: "/data/work", policy: "always" },
		});
		assert.deepEqual(mergeBrowserLayer(merged, { defaultProfile: { name: " home " } }), {
			...merged,
			defaultProfile: { name: "home", path: "/data/work", policy: "opt-in" },
		});
		assert.deepEqual(mergeBrowserLayer(merged, { defaultProfile: { path: "/data/home" } }), {
			...merged,
			defaultProfile: { name: "work", path: "/data/home", policy: "opt-in" },
		});
		assert.deepEqual(mergeBrowserLayer(merged, { defaultProfile: null }), merged);
		assert.deepEqual(mergeBrowserLayer(merged, { defaultProfile: "work" }), merged);
		assert.deepEqual(
			mergeBrowserLayer(merged, { defaultProfile: { name: "  ", path: "" } }),
			merged,
		);

		const nameOnly = mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, {
			defaultProfile: { name: "fresh" },
		}).defaultProfile;
		assert.deepEqual(nameOnly, { name: "fresh", policy: "always" });
		assert.deepEqual(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: { policy: "explicit-only" } })
				.defaultProfile,
			{ policy: "opt-in" },
		);

		const unchanged = mergeBrowserLayer(merged, {
			mode: "bogus",
			sharedProfile: "   ",
			sharedProfileDir: 7,
			executablePath: "",
			idleTimeoutMs: -5,
		});
		assert.deepEqual(unchanged, merged);
	});

	nodeIt("merges web search layers without clearing lower values on invalid input", () => {
		const merged = mergeWebSearchLayer(DEFAULT_WEB_SEARCH_CONFIG, {
			enabled: false,
			preferredProvider: "brave",
			defaultSearchType: "lite",
			exaApiKey: " $EXA_API_KEY ",
			braveApiKey: " !printf brave ",
		});
		assert.deepEqual(merged, {
			enabled: false,
			preferredProvider: "brave",
			defaultSearchType: "lite",
			exaApiKey: "$EXA_API_KEY",
			braveApiKey: "!printf brave",
		});
		assert.deepEqual(
			mergeWebSearchLayer(merged, {
				enabled: "yes",
				preferredProvider: "google",
				defaultSearchType: "turbo",
				exaApiKey: "   ",
				braveApiKey: 42,
			}),
			merged,
		);
		assert.deepEqual(mergeWebSearchLayer(merged, { enabled: true }), {
			...merged,
			enabled: true,
		});
	});
});

nodeDescribe("portable profile canonicalization and validation", () => {
	nodeIt("matches legacy sanitizeProfileName slugs byte-for-byte", () => {
		const cases: readonly (readonly [string, string])[] = [
			["", "default"],
			["   ", "default"],
			["work", "work"],
			["Work", "work-104ab921"],
			["Work Account", "work-account-f9b8d8a5"],
			["v1..2", "v1-2-17856157"],
			["café", "caf-850f7dc4"],
			["work-profile", "work-profile"],
			["a".repeat(48), "a".repeat(48)],
			["a".repeat(49), `${"a".repeat(39)}-8f9bec6a`],
			["a".repeat(64), `${"a".repeat(39)}-ffe054fe`],
			["!!!", "profile-e84c538e"],
			["work/profile", "work-profile-f5950265"],
			[" default ", "default"],
			["Work Profile!", "work-profile-0d0b1989"],
			["Work@Profile", "work-profile-e259d233"],
			["ALREADY-canon_01", "already-canon_01-1a294b69"],
		];
		for (const [raw, expected] of cases) {
			assert.equal(sanitizeProfileName(raw), expected, JSON.stringify(raw));
		}
		for (const [raw, expected] of cases) {
			if (isValidProfileName(raw)) {
				assert.equal(canonicalProfileDirectoryName(raw), expected, JSON.stringify(raw));
			}
		}
	});

	nodeIt(
		"validates ordinary names with spaces and Unicode while rejecting paths and controls",
		() => {
			for (const valid of ["Work", "Work Account", "v1..2", "café", "work-profile", "staging_01"]) {
				assert.equal(validateProfileName(valid), valid);
				assert.equal(isValidProfileName(valid), true);
			}
			assert.equal(validateProfileName("  Work Account  "), "Work Account");
			assert.equal(isValidProfileName("🚀 launch"), true);
			assert.equal(canonicalProfileDirectoryName(" work "), "work");

			const invalidCases: readonly (readonly [string, RegExp])[] = [
				["", /cannot be empty/u],
				["   ", /cannot be empty/u],
				[".", /cannot be "\." or "\.\."/u],
				["..", /cannot be "\." or "\.\."/u],
				["../escape", /path separators/u],
				["work/account", /path separators/u],
				["work\\account", /path separators/u],
				["/absolute", /path separators/u],
				["bad\0name", /control characters/u],
				["line\nbreak", /control characters/u],
				["\twork", /control characters/u],
				["work\n", /control characters/u],
				["\n", /control characters/u],
			];
			for (const [raw, pattern] of invalidCases) {
				assert.equal(isValidProfileName(raw), false, JSON.stringify(raw));
				assert.throws(() => validateProfileName(raw), pattern, JSON.stringify(raw));
				assert.throws(() => canonicalProfileDirectoryName(raw), pattern, JSON.stringify(raw));
			}
		},
	);
});

nodeDescribe("portable live desktop browser profile guard", () => {
	nodeIt(
		"blocks live stable, beta, dev, canary, nightly, SxS, and snap browser directories",
		() => {
			const livePaths = [
				"/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser/Default",
				"/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser-Beta/Default",
				"/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser-Nightly/Default",
				"/Users/alice/Library/Application Support/Google/Chrome",
				"/Users/alice/Library/Application Support/Google/Chrome/Default",
				"/Users/alice/Library/Application Support/Google/Chrome Beta/Default",
				"/Users/alice/Library/Application Support/Google/Chrome Dev/Default",
				"/Users/alice/Library/Application Support/Google/Chrome Canary/Default",
				"/Users/alice/Library/Application Support/Google/Chrome SxS/Default",
				"/Users/alice/Library/Application Support/Chromium/Default",
				"/Users/alice/Library/Application Support/Microsoft Edge/Default",
				"/Users/alice/Library/Application Support/Microsoft Edge Beta/Default",
				"/Users/alice/Library/Application Support/Microsoft Edge Dev/Default",
				"/Users/alice/Library/Application Support/Microsoft Edge Canary/Default",
				"/Users/alice/Library/Application Support/Arc/User Data/Default",
				"/Users/alice/Library/Application Support/Vivaldi/Default",
				"/Users/alice/Library/Application Support/com.operasoftware.Opera",
				"/home/alice/.config/google-chrome/Default",
				"/home/alice/.config/google-chrome-beta/Default",
				"/home/alice/.config/google-chrome-unstable/Default",
				"/home/alice/.config/google-chrome-canary/Default",
				"/home/alice/.config/chromium/Default",
				"/home/alice/.config/bravesoftware/brave-browser/Default",
				"/home/alice/.config/bravesoftware/brave-browser-beta/Default",
				"/home/alice/.config/bravesoftware/brave-browser-nightly/Default",
				"/home/alice/.config/brave-browser/Default",
				"/home/alice/.config/brave-browser-beta/Default",
				"/home/alice/.config/brave-browser-nightly/Default",
				"/home/alice/.config/microsoft-edge/Default",
				"/home/alice/.config/microsoft-edge-beta/Default",
				"/home/alice/.config/microsoft-edge-dev/Default",
				"/home/alice/.config/vivaldi/Default",
				"/home/alice/.config/opera",
				"/home/alice/snap/chromium/common/chromium",
				"C:/Users/Alice/AppData/Local/Google/Chrome/User Data/Default",
				"C:/Users/Alice/AppData/Local/Google/Chrome Beta/User Data/Default",
				"C:/Users/Alice/AppData/Local/Google/Chrome Dev/User Data/Default",
				"C:/Users/Alice/AppData/Local/Google/Chrome Canary/User Data/Default",
				"C:/Users/Alice/AppData/Local/Google/Chrome SxS/User Data/Default",
				"C:/Users/Alice/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default",
				"C:/Users/Alice/AppData/Local/BraveSoftware/Brave-Browser-Beta/User Data",
				"C:/Users/Alice/AppData/Local/BraveSoftware/Brave-Browser-Nightly/User Data",
				"C:/Users/Alice/AppData/Local/Chromium/User Data/Default",
				"C:/Users/Alice/AppData/Local/Microsoft/Edge/User Data/Default",
				"C:/Users/Alice/AppData/Local/Microsoft/Edge Beta/User Data",
				"C:/Users/Alice/AppData/Local/Microsoft/Edge Dev/User Data",
				"C:/Users/Alice/AppData/Local/Microsoft/Edge SxS/User Data",
				"C:/Users/Alice/AppData/Local/Arc/User Data/Default",
				"C:/Users/Alice/AppData/Local/Vivaldi/User Data/Default",
				"C:/Users/Alice/AppData/Roaming/Opera Software/Opera Stable",
				"C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default",
				"/var/folders/test/Google/Chrome/User Data",
				"/var/folders/test/BraveSoftware/Brave-Browser/User Data",
				"/var/folders/test/Microsoft/Edge/User Data",
				"/Users/alice/Library/Application Support/Google/Chrome/",
				"~/Library/Application Support/Google/Chrome Beta/Default",
			];
			for (const path of livePaths) {
				assert.equal(isLiveSystemBrowserDir(path), true, path);
			}
		},
	);

	nodeIt("leaves paths outside the Chromium profile blocklist alone", () => {
		const isolatedPaths = [
			"/Users/alice/Library/Safari",
			"/home/alice/.mozilla/firefox/abc.default",
			"C:/Users/Alice/AppData/Roaming/Opera Software/Opera GX Stable",
			"/Users/alice/.pi/agent-browser/profile",
			"/Users/alice/.pi/agent-browser/profiles/work",
			"/Users/alice/.pi/agent-browser/profiles/google-chrome",
			"/Users/alice/.pi/agent-browser/profiles/brave-browser",
			"/Users/alice/.pi/agent-browser/profiles/chromium",
			"/Users/alice/.pi/agent-browser/profiles/microsoft-edge",
			"/Users/alice/.pi/agent-browser/profiles/firefox",
			"/Users/alice/.pi/agent-browser/profiles/opera",
			"/Users/alice/.pi/agent-browser/profiles/arc",
			"/Users/alice/.pi/agent-browser/profiles/vivaldi",
			"/Users/alice/.pi/agent-browser/profiles/safari",
			"/Users/alice/.pi-agent-browser/profile",
			"/tmp/browser-test/google/chrome",
			"/tmp/browser-test/google/chrome/profile",
			"/tmp/browser-test/Google/Chrome Beta/User Data",
			"/tmp/browser-test/BraveSoftware/Brave-Browser-Beta/User Data",
			"/tmp/browser-test/Microsoft/Edge Beta/User Data",
			"/tmp/browser-test/Arc/User Data",
			"/tmp/browser-test/Vivaldi/User Data",
			"/tmp/pi-agent-browser/profile",
			"/private/tmp/foo/bar",
			"/home/alice/projects/browser-profile",
			"/home/alice/.config/pi-agent-browser/profile",
			"C:/Users/Alice/AppData/Local/pi-agent-browser/profile",
		];
		for (const path of isolatedPaths) {
			assert.equal(isLiveSystemBrowserDir(path), false, path);
		}
		assert.equal(isLiveSystemBrowserDir(""), false);

		assert.doesNotThrow(() =>
			assertIsolatedProfileDirPath("/Users/alice/.pi/agent-browser/profile"),
		);
		assert.doesNotThrow(() =>
			assertIsolatedProfileDirPath("/tmp/alias", "/Users/alice/.pi/agent-browser/profiles/work"),
		);
		assert.throws(
			() => assertIsolatedProfileDirPath("/Users/alice/Library/Application Support/Google/Chrome"),
			/Refusing to open live system browser profile directory/u,
		);
		assert.throws(
			() =>
				assertIsolatedProfileDirPath(
					"/tmp/alias",
					"/Users/alice/Library/Application Support/Google/Chrome Beta",
				),
			/Refusing to open live system browser profile directory/u,
		);
	});
});

nodeDescribe("portable secret source syntax validation", () => {
	nodeIt("accepts valid env references, commands, literals, and unset values", () => {
		for (const value of [
			"",
			"   ",
			"$ENV_VAR",
			"$_KEY_2",
			"$123",
			"$ENV-VAR",
			"${bad-name}",
			"${ENV_VAR}",
			"${_KEY_2}",
			"  $ENV_VAR  ",
			"!printf secret",
			"!  printf secret  ",
			"raw-api-key",
			"sk-abc_123",
			"literal$with!chars",
		]) {
			assert.equal(validateSecretSourceSyntax(value), undefined, JSON.stringify(value));
		}
	});

	nodeIt("rejects malformed $, ${...}, and empty ! commands with clear errors", () => {
		const invalidCases: readonly (readonly [string, RegExp])[] = [
			["$", /\$/u],
			["${", /closing/u],
			["${ENV_VAR", /closing/u],
			["${}", /cannot be empty/u],
			["${supersecret}extra", /single/u],
			["!   ", /non-empty command/u],
			["!", /non-empty command/u],
			["! \t ", /non-empty command/u],
		];
		for (const [value, pattern] of invalidCases) {
			const error = validateSecretSourceSyntax(value);
			assert.ok(error !== undefined, JSON.stringify(value));
			assert.match(error, pattern, JSON.stringify(value));
			assert.doesNotMatch(error, /supersecret/u, JSON.stringify(value));
		}
	});

	nodeIt("preserves existing secret descriptor and configured-source behavior", () => {
		const env = { EXA_API_KEY: "fallback", MY_KEY: "from-env", "bad-name": "weird" };

		assert.deepEqual(resolveSecretDescriptor(undefined, "EXA_API_KEY", env), {
			kind: "value",
			value: "fallback",
		});
		assert.deepEqual(resolveSecretDescriptor("  ", "EXA_API_KEY", env), {
			kind: "value",
			value: "fallback",
		});
		assert.deepEqual(resolveSecretDescriptor("  raw-key  ", "EXA_API_KEY", env), {
			kind: "value",
			value: "raw-key",
		});
		assert.deepEqual(resolveSecretDescriptor("$MY_KEY", "EXA_API_KEY", env), {
			kind: "value",
			value: "from-env",
		});
		assert.deepEqual(resolveSecretDescriptor("${MY_KEY}", "EXA_API_KEY", env), {
			kind: "value",
			value: "from-env",
		});
		assert.deepEqual(resolveSecretDescriptor("${bad-name}", "EXA_API_KEY", env), {
			kind: "value",
			value: "weird",
		});
		assert.deepEqual(resolveSecretDescriptor("!echo hi", "EXA_API_KEY", env), {
			kind: "command",
			command: "echo hi",
		});
		for (const malformed of ["$", "${", "${}", "!", "!   "]) {
			assert.deepEqual(
				resolveSecretDescriptor(malformed, "EXA_API_KEY", env),
				{ kind: "value", value: undefined },
				malformed,
			);
			assert.equal(hasConfiguredSecretSource(malformed, "EXA_API_KEY", env), false, malformed);
		}
		assert.equal(hasConfiguredSecretSource("!echo hi", "EXA_API_KEY", {}), true);
		assert.equal(hasConfiguredSecretSource(undefined, "EXA_API_KEY", env), true);
	});
});
