import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VALID_BROWSER_MODES } from "../../src/portable/config-keys.js";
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
	resolveSecretDescriptor,
	validateSecretSourceSyntax,
} from "../../src/portable/config-sources.js";

await describe("portable config layers", async () => {
	await it("merges browser layers field by field and preserves lower values on invalid input", () => {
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
		assert.deepEqual(
			mergeBrowserLayer(merged, { defaultProfile: { name: " home ", path: "/data/home" } }),
			{ ...merged, defaultProfile: { name: "home", path: "/data/home", policy: "opt-in" } },
		);
		for (const ignoredProfile of [null, "work", { name: "  ", path: "" }]) {
			assert.deepEqual(mergeBrowserLayer(merged, { defaultProfile: ignoredProfile }), merged);
		}
		assert.deepEqual(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: { name: "fresh" } })
				.defaultProfile,
			{ name: "fresh", policy: "always" },
		);
		assert.deepEqual(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: { policy: "explicit-only" } })
				.defaultProfile,
			{ policy: "opt-in" },
		);
		assert.deepEqual(
			mergeBrowserLayer(merged, {
				mode: "bogus",
				sharedProfile: "   ",
				sharedProfileDir: 7,
				executablePath: "",
				idleTimeoutMs: -5,
			}),
			merged,
		);
	});

	await it("preserves small positive idleTimeoutMs, normalizes -0 to 0, and parses modes strictly", () => {
		for (const tiny of [0.5, Number.MIN_VALUE]) {
			assert.equal(
				mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { idleTimeoutMs: tiny }).idleTimeoutMs,
				1,
				String(tiny),
			);
		}
		const negZero = mergeBrowserLayer(
			{ ...DEFAULT_BROWSER_CONFIG, idleTimeoutMs: 5000 },
			{ idleTimeoutMs: -0 },
		);
		assert.equal(Object.is(negZero.idleTimeoutMs, 0), true);
		for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -0.5, "100"]) {
			assert.equal(
				mergeBrowserLayer(
					{ ...DEFAULT_BROWSER_CONFIG, idleTimeoutMs: 2500 },
					{
						idleTimeoutMs: invalid,
					},
				).idleTimeoutMs,
				2500,
				String(invalid),
			);
		}
		for (const mode of VALID_BROWSER_MODES) {
			assert.equal(parseMode(mode), mode);
		}
		for (const invalid of ["SHARED", " shared ", "bogus", "", null, 42]) {
			assert.equal(parseMode(invalid), undefined, JSON.stringify(invalid));
		}
	});

	await it("rejects invalid defaultProfile names without promoting a lower opt-in profile", () => {
		assert.equal(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: {} }).defaultProfile,
			undefined,
		);
		assert.equal(
			mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, { defaultProfile: { name: "   ", path: "" } })
				.defaultProfile,
			undefined,
		);

		const lower = mergeBrowserLayer(DEFAULT_BROWSER_CONFIG, {
			mode: "profile",
			defaultProfile: { name: "personal", policy: "opt-in" },
		});
		for (const [invalidName, pattern] of [
			["..", /cannot be "\." or "\.\."/u],
			["work/account", /path separators/u],
			["work\n", /control characters/u],
		] as const) {
			assert.throws(
				() => mergeBrowserLayer(lower, { defaultProfile: { name: invalidName, policy: "always" } }),
				pattern,
				JSON.stringify(invalidName),
			);
		}
		// Blank or omitted names still inherit the lower layer's selector.
		assert.deepEqual(
			mergeBrowserLayer(lower, { defaultProfile: { name: "   ", policy: "always" } })
				.defaultProfile,
			{ name: "personal", policy: "always" },
		);
	});

	await it("merges web search layers without clearing lower values on invalid input", () => {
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
		assert.deepEqual(mergeWebSearchLayer(merged, { enabled: true }), { ...merged, enabled: true });
	});
});

await describe("portable profile canonicalization and validation", async () => {
	await it("matches legacy sanitizeProfileName slugs byte-for-byte for valid and invalid names", () => {
		const validCases: readonly (readonly [string, string])[] = [
			["work", "work"],
			["work-profile", "work-profile"],
			[" default ", "default"],
			["Work", "work-104ab921"],
			["Work Account", "work-account-f9b8d8a5"],
			["v1..2", "v1-2-17856157"],
			["café", "caf-850f7dc4"],
			["a".repeat(48), "a".repeat(48)],
			["a".repeat(49), `${"a".repeat(39)}-8f9bec6a`],
			["!!!", "profile-e84c538e"],
			["ALREADY-canon_01", "already-canon_01-1a294b69"],
		];
		for (const [raw, expected] of validCases) {
			assert.equal(isValidProfileName(raw), true, JSON.stringify(raw));
			assert.equal(sanitizeProfileName(raw), expected, JSON.stringify(raw));
			assert.equal(canonicalProfileDirectoryName(raw), expected, JSON.stringify(raw));
		}
		for (const [raw, expected] of [
			["", "default"],
			["   ", "default"],
			["work/profile", "work-profile-f5950265"],
		] as const) {
			assert.equal(isValidProfileName(raw), false, JSON.stringify(raw));
			assert.equal(sanitizeProfileName(raw), expected, JSON.stringify(raw));
			assert.throws(() => canonicalProfileDirectoryName(raw), Error, JSON.stringify(raw));
		}
	});

	await it("preserves slug safety invariants across adversarial inputs", () => {
		const adversarialInputs = [
			"",
			".",
			"..",
			"-",
			"-".repeat(60),
			`${"a".repeat(38)}---b`,
			"a".repeat(200),
			"!!!@@@###",
			"work/../../etc/passwd",
			"bad\0\r\n\x7f\x9bname",
			"🚀🔥✨",
			"--leading-and-trailing--",
		];
		for (const input of adversarialInputs) {
			const slug = sanitizeProfileName(input);
			assert.ok(slug.length >= 1 && slug.length <= 48, `${JSON.stringify(input)} -> ${slug}`);
			assert.match(slug, /^[a-z0-9_](?:[a-z0-9_-]{0,46}[a-z0-9_])?$/u, JSON.stringify(input));
			assert.equal(sanitizeProfileName(input), slug);
		}
	});

	await it("validates ordinary names with spaces and Unicode while rejecting paths and controls", () => {
		assert.equal(validateProfileName("  Work Account  "), "Work Account");
		assert.equal(validateProfileName("café"), "café");
		assert.equal(isValidProfileName("🚀 launch"), true);

		const invalidCases: readonly (readonly [string, RegExp])[] = [
			["", /cannot be empty/u],
			["   ", /cannot be empty/u],
			[".", /cannot be "\." or "\.\."/u],
			[" .. ", /cannot be "\." or "\.\."/u],
			["../escape", /path separators/u],
			["work\\account", /path separators/u],
			["bad\0name", /control characters/u],
			["work\n", /control characters/u],
			["\twork", /control characters/u],
			["del\x7fname", /control characters/u],
			["csi\x9bname", /control characters/u],
		];
		for (const [raw, pattern] of invalidCases) {
			assert.equal(isValidProfileName(raw), false, JSON.stringify(raw));
			assert.throws(() => validateProfileName(raw), pattern, JSON.stringify(raw));
			assert.throws(() => canonicalProfileDirectoryName(raw), pattern, JSON.stringify(raw));
		}
	});
});

await describe("portable live desktop browser profile guard", async () => {
	await it("blocks live desktop browser directories across platforms, channels, and traversal paths", () => {
		const livePaths = [
			// macOS Application Support (stable + channel variants + trailing slash + tilde)
			"/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser/Default",
			"/Users/alice/Library/Application Support/Google/Chrome/",
			"~/Library/Application Support/Google/Chrome Beta/Default",
			"/Users/alice/Library/Application Support/Microsoft Edge Canary/Default",
			"/Users/alice/Library/Application Support/Arc/User Data/Default",
			"/Users/alice/Library/Application Support/com.operasoftware.Opera",
			// Linux .config, snap, and Flatpak
			"/home/alice/.config/google-chrome-unstable/Default",
			"/home/alice/.config/brave-browser-nightly/Default",
			"/home/alice/snap/chromium/common/chromium",
			"/home/alice/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/Default",
			// Windows AppData Local, Roaming, UWP Arc, and backslashes
			"C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default",
			"C:/Users/Alice/AppData/Local/Microsoft/Edge SxS/User Data",
			"C:\\Users\\Alice\\AppData\\Local\\Packages\\TheBrowserCompany.Arc_ttt1ap7aakyb4\\LocalCache\\Local\\Arc\\User Data",
			"C:/Users/Alice/AppData/Roaming/Opera Software/Opera Stable",
			"/var/folders/test/BraveSoftware/Brave-Browser/User Data",
			// Relative paths, dot segments, and parent traversal through a live dir
			"./Library/Application Support/Google/./Chrome",
			"/Users/alice/Library/Application Support/Google/foo/../Chrome",
			".config/google-chrome/Default",
			"Google/foo/../Chrome/User Data",
			"C:/Users/Alice/AppData/Local/Google/foo/../Chrome/User Data",
			"/Users/alice/Library/Application Support/Google/Chrome/../../Safe",
			"C:/Users/Alice/AppData/Local/Google/Chrome/User Data/../../Safe",
		];
		for (const path of livePaths) {
			assert.equal(isLiveSystemBrowserDir(path), true, path);
		}
	});

	await it("allows isolated paths and refuses live targets via assertIsolatedProfileDirPath", () => {
		const isolatedPaths = [
			"/Users/alice/Library/Safari",
			"/home/alice/.mozilla/firefox/abc.default",
			"C:/Users/Alice/AppData/Roaming/Opera Software/Opera GX Stable",
			"/Users/alice/.pi/agent-browser/profile",
			"/Users/alice/.pi/agent-browser/profiles/google-chrome",
			"/tmp/browser-test/Google/Chrome Beta/User Data",
			"/home/alice/.config/pi-agent-browser/profile",
			"C:/Users/Alice/AppData/Local/pi-agent-browser/profile",
			"/",
			"C:/",
			"..",
			"",
		];
		for (const path of isolatedPaths) {
			assert.equal(isLiveSystemBrowserDir(path), false, path);
		}

		assert.doesNotThrow(() =>
			assertIsolatedProfileDirPath("/tmp/alias", "/Users/alice/.pi/agent-browser/profiles/work"),
		);
		assert.throws(
			() => assertIsolatedProfileDirPath("/Users/alice/Library/Application Support/Google/Chrome"),
			/Refusing to open live system browser profile directory in-place/u,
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

await describe("portable secret source syntax and descriptors", async () => {
	await it("validates secret syntax and rejects malformed references without leaking secret text", () => {
		for (const valid of [
			"",
			"   ",
			"$ENV_VAR",
			"${ENV_VAR}",
			"${bad-name}",
			"  $ENV_VAR  ",
			"!printf secret",
			"raw-api-key",
			"literal$with!chars",
		]) {
			assert.equal(validateSecretSourceSyntax(valid), undefined, JSON.stringify(valid));
		}

		for (const [invalid, pattern] of [
			["$", /\$/u],
			["${", /closing/u],
			["${ENV_VAR", /closing/u],
			["${}", /cannot be empty/u],
			["${supersecret}extra", /single/u],
			["!", /non-empty command/u],
			["!   ", /non-empty command/u],
		] as const) {
			const error = validateSecretSourceSyntax(invalid);
			assert.ok(error !== undefined, JSON.stringify(invalid));
			assert.match(error, pattern, JSON.stringify(invalid));
			assert.doesNotMatch(error, /supersecret/u, JSON.stringify(invalid));
		}

		for (const braceMalformed of ["${FOO}${BAR}", "${A}}", "${{A}}", "$A}", "$A{B", "$}"]) {
			const error = validateSecretSourceSyntax(braceMalformed);
			assert.equal(
				error,
				"Malformed secret source: expected a single ${ENV_VAR} reference.",
				JSON.stringify(braceMalformed),
			);
			assert.doesNotMatch(error, /FOO|BAR/u, JSON.stringify(braceMalformed));
		}
	});

	await it("resolves secret descriptors and configured-source detection", () => {
		const env = {
			EXA_API_KEY: "fallback",
			MY_KEY: "from-env",
			"bad-name": "weird",
			"FOO}${BAR": "should-not-resolve",
			"A}": "should-not-resolve",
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
		assert.equal(hasConfiguredSecretSource("!echo hi", "EXA_API_KEY", {}), true);
		assert.equal(hasConfiguredSecretSource(undefined, "EXA_API_KEY", env), true);

		for (const unresolved of [
			"$MISSING",
			"${MISSING}",
			"$",
			"${",
			"${}",
			"${FOO}${BAR}",
			"$A}",
			"!",
		]) {
			assert.deepEqual(
				resolveSecretDescriptor(unresolved, "EXA_API_KEY", env),
				{ kind: "value", value: undefined },
				unresolved,
			);
			assert.equal(hasConfiguredSecretSource(unresolved, "EXA_API_KEY", env), false, unresolved);
		}
	});
});
