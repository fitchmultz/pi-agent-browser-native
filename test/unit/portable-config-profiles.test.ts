import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	BROWSER_MODE_DESCRIPTIONS,
	DEFAULT_BROWSER_MODE,
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_PROFILE_PATH_DESCRIPTION,
	DEFAULT_PROFILE_POLICY,
	DEFAULT_SEARCH_PROVIDER,
	DEFAULT_SEARCH_TYPE,
	EXA_MAX_DOMAINS,
	EXA_MAX_RESULTS,
	VALID_BROWSER_MODES,
	VALID_PROFILE_POLICIES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
} from "../../src/portable/config-keys.js";
import {
	DEFAULT_BROWSER_CONFIG,
	DEFAULT_WEB_SEARCH_CONFIG,
	assertIsolatedProfileDirPath,
	canonicalProfileDirectoryName,
	isLiveSystemBrowserDir,
	isValidProfileName,
	mergeBrowserLayer,
	mergeWebSearchLayer,
	parseMode,
	sanitizeProfileName,
	validateProfileName,
} from "../../src/portable/config-shared.js";
import {
	hasConfiguredSecretSource,
	nonEmptyString,
	parseCommand,
	resolveSecretDescriptor,
	validateSecretSourceSyntax,
} from "../../src/portable/config-sources.js";
import type {
	DurableToolRegistration,
	EnvError,
	ExecOptions,
	FileInfo,
} from "../../src/portable/env-types.js";
import {
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	BROWSER_TOOL_DESCRIPTION,
	CODING_AGENT_LOGIN_GUIDELINE,
	HOST_NEUTRAL_LOGIN_GUIDELINE,
	WEB_SEARCH_PROMPT_GUIDELINES,
	WEB_SEARCH_PROMPT_SNIPPET,
	WEB_SEARCH_TOOL_DESCRIPTION,
} from "../../src/portable/guidance.js";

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

	nodeIt("preserves small positive idleTimeoutMs and normalizes -0 to 0", () => {
		for (const tiny of [0.5, 0.0001, Number.MIN_VALUE]) {
			const res = mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { idleTimeoutMs: tiny });
			assert.equal(res.idleTimeoutMs, 1, String(tiny));
		}
		const negZero = mergeBrowserLayer(
			{ ...DEFAULT_BROWSER_CONFIG, idleTimeoutMs: 5000 },
			{ idleTimeoutMs: -0 },
		);
		assert.equal(Object.is(negZero.idleTimeoutMs, 0), true);
		for (const invalid of [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			-0.5,
			"100",
		]) {
			const res = mergeBrowserLayer(
				{ ...DEFAULT_BROWSER_CONFIG, idleTimeoutMs: 2500 },
				{ idleTimeoutMs: invalid },
			);
			assert.equal(res.idleTimeoutMs, 2500, String(invalid));
		}
	});

	nodeIt("rejects invalid defaultProfile names and avoids phantom defaultProfile objects", () => {
		assert.equal(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: {} }).defaultProfile,
			undefined,
		);
		assert.equal(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: { name: "   ", path: "" } })
				.defaultProfile,
			undefined,
		);

		const invalidNames: readonly (readonly [string, RegExp])[] = [
			["../escape", /path separators/u],
			["work/account", /path separators/u],
			[".", /cannot be "\." or "\.\."/u],
			["..", /cannot be "\." or "\.\."/u],
			["a/b", /path separators/u],
			["a\\b", /path separators/u],
			["bad\0name", /control characters/u],
			["work\n", /control characters/u],
			["\twork", /control characters/u],
			["work\r", /control characters/u],
			["\n", /control characters/u],
		];
		for (const [invalidName, pattern] of invalidNames) {
			assert.throws(
				() => mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: { name: invalidName } }),
				pattern,
				JSON.stringify(invalidName),
			);
		}

		// Lower layer sets opt-in personal profile; higher layer with an invalid name and always policy
		// must fail instead of silently inheriting and activating the opt-in personal profile.
		const lower = mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, {
			mode: "profile",
			defaultProfile: { name: "personal", policy: "opt-in" },
		});
		assert.throws(
			() =>
				mergeBrowserLayer(lower, {
					defaultProfile: { name: "work/account", policy: "always" },
				}),
			/path separators/u,
		);
		assert.throws(
			() => mergeBrowserLayer(lower, { defaultProfile: { name: "work\n", policy: "always" } }),
			/control characters/u,
		);

		// Blank or omitted names still inherit the lower layer's selector.
		assert.deepEqual(
			mergeBrowserLayer(lower, { defaultProfile: { name: "   ", policy: "always" } })
				.defaultProfile,
			{ name: "personal", policy: "always" },
		);
		assert.deepEqual(
			mergeBrowserLayer(lower, { defaultProfile: { policy: "always" } }).defaultProfile,
			{ name: "personal", policy: "always" },
		);
	});

	nodeIt("parses valid browser modes strictly via parseMode", () => {
		for (const mode of VALID_BROWSER_MODES) {
			assert.equal(parseMode(mode), mode);
		}
		for (const invalid of ["SHARED", " shared ", "bogus", "", null, undefined, 42, {}]) {
			assert.equal(parseMode(invalid), undefined, JSON.stringify(invalid));
		}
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
	nodeIt(
		"matches legacy sanitizeProfileName slugs byte-for-byte for valid and invalid names",
		() => {
			const validCases: readonly (readonly [string, string])[] = [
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
				[" default ", "default"],
				["Work Profile!", "work-profile-0d0b1989"],
				["Work@Profile", "work-profile-e259d233"],
				["ALREADY-canon_01", "already-canon_01-1a294b69"],
			];
			const invalidCases: readonly (readonly [string, string])[] = [
				["", "default"],
				["   ", "default"],
				["work/profile", "work-profile-f5950265"],
			];
			for (const [raw, expected] of validCases) {
				assert.equal(isValidProfileName(raw), true, JSON.stringify(raw));
				assert.equal(sanitizeProfileName(raw), expected, JSON.stringify(raw));
				assert.equal(canonicalProfileDirectoryName(raw), expected, JSON.stringify(raw));
			}
			for (const [raw, expected] of invalidCases) {
				assert.equal(isValidProfileName(raw), false, JSON.stringify(raw));
				assert.equal(sanitizeProfileName(raw), expected, JSON.stringify(raw));
				assert.throws(() => canonicalProfileDirectoryName(raw), Error, JSON.stringify(raw));
			}
		},
	);

	nodeIt("preserves slug safety invariants across adversarial inputs", () => {
		const adversarialInputs = [
			"",
			"   ",
			".",
			"..",
			" . ",
			" .. ",
			"a",
			"_",
			"-",
			"-".repeat(60),
			"_".repeat(60),
			`a${"-".repeat(50)}b`,
			`${"a".repeat(38)}---b`,
			`${"a".repeat(39)}b`,
			"a".repeat(200),
			"!!!@@@###",
			"work/../../etc/passwd",
			"bad\0\r\n\x7f\x9bname",
			"🚀🔥✨",
			"café-naïve",
			"--leading-and-trailing--",
			"Mixed_Case-123",
		];
		for (const input of adversarialInputs) {
			const slug = sanitizeProfileName(input);
			assert.ok(slug.length >= 1 && slug.length <= 48, `${JSON.stringify(input)} -> ${slug}`);
			assert.match(slug, /^[a-z0-9_](?:[a-z0-9_-]{0,46}[a-z0-9_])?$/u, JSON.stringify(input));
			assert.notEqual(slug, ".");
			assert.notEqual(slug, "..");
			assert.equal(slug.includes("/"), false);
			assert.equal(slug.includes("\\"), false);
			assert.equal(sanitizeProfileName(input), slug);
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
				[" . ", /cannot be "\." or "\.\."/u],
				[" .. ", /cannot be "\." or "\.\."/u],
				["../escape", /path separators/u],
				["work/account", /path separators/u],
				["work\\account", /path separators/u],
				["/absolute", /path separators/u],
				["bad\0name", /control characters/u],
				["line\nbreak", /control characters/u],
				["carriage\rreturn", /control characters/u],
				["del\x7fname", /control characters/u],
				["csi\x9bname", /control characters/u],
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
				"/home/alice/.config/microsoft-edge-canary/Default",
				"/home/alice/.config/vivaldi/Default",
				"/home/alice/.config/opera",
				"/home/alice/snap/chromium/common/chromium",
				"/home/alice/.var/app/com.google.Chrome/config/google-chrome/Default",
				"/home/alice/.var/app/org.chromium.Chromium/config/chromium/Default",
				"/home/alice/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/Default",
				"/home/alice/.var/app/com.microsoft.Edge/config/microsoft-edge/Default",
				"/home/alice/.var/app/com.opera.Opera/config/opera",
				"/home/alice/.var/app/com.vivaldi.Vivaldi/config/vivaldi/Default",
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
				"C:/Users/Alice/AppData/Local/Packages/TheBrowserCompany.Arc_ttt1ap7aakyb4/LocalCache/Local/Arc/User Data/Default",
				"C:\\Users\\Alice\\AppData\\Local\\Packages\\TheBrowserCompany.Arc_ttt1ap7aakyb4\\LocalCache\\Local\\Arc\\User Data",
				"C:/Users/Alice/AppData/Local/Vivaldi/User Data/Default",
				"C:/Users/Alice/AppData/Roaming/Opera Software/Opera Stable",
				"C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default",
				"/var/folders/test/Google/Chrome/User Data",
				"/var/folders/test/BraveSoftware/Brave-Browser/User Data",
				"/var/folders/test/Microsoft/Edge/User Data",
				"/Users/alice/Library/Application Support/Google/Chrome/",
				"~/Library/Application Support/Google/Chrome Beta/Default",
				"/Users/alice/Library/Application Support/Google/./Chrome",
				"/Users/alice/Library/Application Support/Google/foo/../Chrome",
				"Library/Application Support/Google/Chrome",
				"Library/Application Support/Google/./Chrome",
				"./Library/Application Support/Google/Chrome",
				"Google/Chrome/User Data",
				"Google/foo/../Chrome/User Data",
				".config/google-chrome/Default",
				"C:/Users/Alice/AppData/Local/Google/foo/../Chrome/User Data",
				"C:\\Users\\Alice\\AppData\\Local\\Google\\.\\Chrome\\User Data",
				"/Users/alice/Library/Application Support/Google/Chrome/../../Safe",
				"C:/Users/Alice/AppData/Local/Google/Chrome/User Data/../../Safe",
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
			"/home/alice/.pi/agent-browser/profiles/com.google.chrome",
			"/tmp/com.brave.browser",
			"/",
			"C:/",
			"C:\\",
			".",
			"..",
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
			/Refusing to open live system browser profile directory in-place \(\/Users\/alice\/Library\/Application Support\/Google\/Chrome\)\. Use an isolated profile directory/u,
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

	nodeIt("handles nonEmptyString and parseCommand edge cases", () => {
		assert.equal(nonEmptyString("  value  "), "value");
		assert.equal(nonEmptyString("x"), "x");
		for (const empty of ["", "   ", "\t\n", undefined, null, 0, false, {}]) {
			assert.equal(nonEmptyString(empty), undefined, JSON.stringify(empty));
		}

		assert.equal(parseCommand("!echo hi"), "echo hi");
		assert.equal(parseCommand("!   echo hi  "), "echo hi");
		assert.equal(parseCommand("!"), "");
		assert.equal(parseCommand("!  \t "), "");
		assert.equal(parseCommand("echo hi"), undefined);
		assert.equal(parseCommand(""), undefined);
	});

	nodeIt("rejects malformed $, ${...}, multi-brace, stray-brace, and empty ! commands", () => {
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

		const braceMalformed = [
			"${FOO}${BAR}",
			"${A}}",
			"${{A}}",
			"$A}",
			"$A{B",
			"$}",
			"${{}}",
			"${secret1}${secret2}",
		];
		for (const value of braceMalformed) {
			const error = validateSecretSourceSyntax(value);
			assert.equal(
				error,
				"Malformed secret source: expected a single ${ENV_VAR} reference.",
				JSON.stringify(value),
			);
			assert.doesNotMatch(error, /FOO|BAR|secret1|secret2/u, JSON.stringify(value));
		}
	});

	nodeIt("preserves existing secret descriptor and configured-source behavior", () => {
		const env = {
			EXA_API_KEY: "fallback",
			MY_KEY: "from-env",
			"bad-name": "weird",
			"FOO}${BAR": "should-not-resolve",
			"A}": "should-not-resolve",
			"{A}": "should-not-resolve",
		};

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
		for (const missing of ["$MISSING", "${MISSING}"]) {
			assert.deepEqual(
				resolveSecretDescriptor(missing, "EXA_API_KEY", env),
				{ kind: "value", value: undefined },
				missing,
			);
			assert.equal(hasConfiguredSecretSource(missing, "EXA_API_KEY", env), false, missing);
		}
		for (const malformed of [
			"$",
			"${",
			"${}",
			"${FOO}${BAR}",
			"${A}}",
			"${{A}}",
			"$A}",
			"!",
			"!   ",
		]) {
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

nodeDescribe("portable config-keys, guidance, and env-types invariants", () => {
	nodeIt("keeps config-keys value lists, defaults, and profile policy descriptions aligned", () => {
		assert.equal(new Set(VALID_BROWSER_MODES).size, VALID_BROWSER_MODES.length);
		assert.equal(new Set(VALID_PROFILE_POLICIES).size, VALID_PROFILE_POLICIES.length);
		assert.equal(new Set(VALID_SEARCH_PROVIDERS).size, VALID_SEARCH_PROVIDERS.length);
		assert.equal(new Set(VALID_SEARCH_TYPES).size, VALID_SEARCH_TYPES.length);

		assert.equal(VALID_BROWSER_MODES.includes(DEFAULT_BROWSER_MODE), true);
		assert.equal(VALID_PROFILE_POLICIES.includes(DEFAULT_PROFILE_POLICY), true);
		assert.equal(VALID_SEARCH_PROVIDERS.includes(DEFAULT_SEARCH_PROVIDER), true);
		assert.equal(VALID_SEARCH_TYPES.includes(DEFAULT_SEARCH_TYPE), true);
		assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 0);
		assert.equal(EXA_MAX_RESULTS, 100);
		assert.equal(EXA_MAX_DOMAINS, 1_200);

		for (const mode of VALID_BROWSER_MODES) {
			assert.ok(BROWSER_MODE_DESCRIPTIONS[mode].trim().length > 0, mode);
		}
		assert.match(BROWSER_MODE_DESCRIPTIONS.profile, /browser\.defaultProfile\.policy.*"always"/u);
		assert.match(DEFAULT_PROFILE_PATH_DESCRIPTION, /browser\.defaultProfile\.policy.*"always"/u);
	});

	nodeIt("keeps guidance text non-empty and clarifies batch stdin format", () => {
		for (const text of [
			BROWSER_TOOL_DESCRIPTION,
			BROWSER_PROMPT_SNIPPET,
			HOST_NEUTRAL_LOGIN_GUIDELINE,
			CODING_AGENT_LOGIN_GUIDELINE,
			WEB_SEARCH_TOOL_DESCRIPTION,
			WEB_SEARCH_PROMPT_SNIPPET,
			...BROWSER_PROMPT_GUIDELINES,
			...WEB_SEARCH_PROMPT_GUIDELINES,
		]) {
			assert.ok(text.trim().length > 0);
		}
		assert.equal(BROWSER_PROMPT_GUIDELINES.includes(HOST_NEUTRAL_LOGIN_GUIDELINE), true);
		assert.notEqual(CODING_AGENT_LOGIN_GUIDELINE, HOST_NEUTRAL_LOGIN_GUIDELINE);
		assert.equal(
			BROWSER_PROMPT_GUIDELINES.some((line) =>
				line.includes("`batch --bail` (JSON array of argv arrays in `stdin`)"),
			),
			true,
		);
	});

	nodeIt("exports public env-types supporting interfaces and widened replay type", () => {
		const errSample: EnvError = { code: "not_found", message: "missing" };
		const fileSample: FileInfo = {
			name: "profile",
			path: "/tmp/profile",
			kind: "directory",
			size: 0,
			mtimeMs: 1,
		};
		const execSample: ExecOptions = {
			cwd: "/tmp",
			timeout: 1000,
			onOutput: () => undefined,
		};
		const replayOptions: readonly DurableToolRegistration["replay"][] = [
			"safe",
			"unsafe",
			undefined,
		];
		assert.equal(errSample.code, "not_found");
		assert.equal(fileSample.kind, "directory");
		assert.equal(execSample.timeout, 1000);
		assert.deepEqual(replayOptions, ["safe", "unsafe", undefined]);
	});
});
