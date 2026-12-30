import { createHash } from "node:crypto";
import {
	DEFAULT_BROWSER_MODE,
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_PROFILE_POLICY,
	DEFAULT_SEARCH_PROVIDER,
	DEFAULT_SEARCH_TYPE,
	VALID_BROWSER_MODES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	type BrowserMode,
	type ExaSearchType,
	type ProfilePolicy,
	type WebSearchProvider,
} from "./config-keys.js";
import { nonEmptyString } from "./config-sources.js";
import { isRecord } from "./schemas.js";

export interface DefaultProfileConfig {
	readonly name?: string;
	readonly path?: string;
	readonly policy: ProfilePolicy;
}

export interface BrowserConfig {
	readonly mode: BrowserMode;
	readonly sharedProfile?: string;
	readonly sharedProfileDir?: string;
	readonly executablePath?: string;
	readonly idleTimeoutMs: number;
	readonly defaultProfile?: DefaultProfileConfig;
}

export interface WebSearchConfig {
	readonly enabled: boolean;
	readonly preferredProvider: WebSearchProvider;
	readonly defaultSearchType: ExaSearchType;
	readonly exaApiKey?: string;
	readonly braveApiKey?: string;
}

export interface ResolvedConfig {
	readonly browser: BrowserConfig;
	readonly webSearch: WebSearchConfig;
	readonly sources: readonly string[];
}

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
	mode: DEFAULT_BROWSER_MODE,
	idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
};

export const DEFAULT_WEB_SEARCH_CONFIG: WebSearchConfig = {
	enabled: true,
	preferredProvider: DEFAULT_SEARCH_PROVIDER,
	defaultSearchType: DEFAULT_SEARCH_TYPE,
};

function parseLiteral<T extends string>(candidates: readonly T[], value: unknown): T | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of candidates) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

export function parseMode(value: unknown): BrowserMode | undefined {
	return parseLiteral(VALID_BROWSER_MODES, value);
}

function parseIdleTimeoutMs(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return fallback;
	}
	if (value === 0) {
		return 0;
	}
	return Math.max(1, Math.floor(value));
}

function parseDefaultProfileName(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	if (!CONTROL_CHARACTER_PATTERN.test(value) && value.trim().length === 0) {
		return undefined;
	}
	return validateProfileName(value);
}

function resolveProfilePolicy(
	rawPolicy: unknown,
	currentPolicy: ProfilePolicy | undefined,
): ProfilePolicy {
	if (rawPolicy === undefined) {
		return currentPolicy ?? DEFAULT_PROFILE_POLICY;
	}
	return rawPolicy === "always" ? "always" : "opt-in";
}

/**
 * Merge one `browser.defaultProfile` layer onto a lower layer field by field.
 * Omitted or blank names and paths inherit the lower layer; explicitly supplied
 * nonblank invalid names throw via `validateProfileName` so a higher layer
 * cannot silently promote a lower layer's profile under a new policy. Policy
 * only defaults to `"always"` when neither layer sets one. Legacy values (for
 * example `"explicit-only"`) stay `"opt-in"`.
 */
function mergeDefaultProfile(
	current: DefaultProfileConfig | undefined,
	raw: Record<string, unknown>,
): DefaultProfileConfig | undefined {
	const name = parseDefaultProfileName(raw["name"]) ?? current?.name;
	const path = nonEmptyString(raw["path"]) ?? current?.path;
	if (
		current === undefined &&
		name === undefined &&
		path === undefined &&
		raw["policy"] === undefined
	) {
		return undefined;
	}
	return {
		...(name !== undefined ? { name } : {}),
		...(path !== undefined ? { path } : {}),
		policy: resolveProfilePolicy(raw["policy"], current?.policy),
	};
}

export function mergeBrowserLayer(
	current: BrowserConfig,
	raw: Record<string, unknown>,
): BrowserConfig {
	const mode = parseMode(raw["mode"]) ?? current.mode;
	const sharedProfile = nonEmptyString(raw["sharedProfile"]) ?? current.sharedProfile;
	const sharedProfileDir = nonEmptyString(raw["sharedProfileDir"]) ?? current.sharedProfileDir;
	const executablePath = nonEmptyString(raw["executablePath"]) ?? current.executablePath;
	const idleTimeoutMs = parseIdleTimeoutMs(raw["idleTimeoutMs"], current.idleTimeoutMs);
	const defaultProfile = isRecord(raw["defaultProfile"])
		? mergeDefaultProfile(current.defaultProfile, raw["defaultProfile"])
		: current.defaultProfile;
	return {
		mode,
		idleTimeoutMs,
		...(sharedProfile !== undefined ? { sharedProfile } : {}),
		...(sharedProfileDir !== undefined ? { sharedProfileDir } : {}),
		...(executablePath !== undefined ? { executablePath } : {}),
		...(defaultProfile !== undefined ? { defaultProfile } : {}),
	};
}

export function mergeWebSearchLayer(
	current: WebSearchConfig,
	raw: Record<string, unknown>,
): WebSearchConfig {
	const enabled = typeof raw["enabled"] === "boolean" ? raw["enabled"] : current.enabled;
	const preferredProvider =
		parseLiteral(VALID_SEARCH_PROVIDERS, raw["preferredProvider"]) ?? current.preferredProvider;
	const defaultSearchType =
		parseLiteral(VALID_SEARCH_TYPES, raw["defaultSearchType"]) ?? current.defaultSearchType;
	const exaApiKey = nonEmptyString(raw["exaApiKey"]) ?? current.exaApiKey;
	const braveApiKey = nonEmptyString(raw["braveApiKey"]) ?? current.braveApiKey;
	return {
		enabled,
		preferredProvider,
		defaultSearchType,
		...(exaApiKey !== undefined ? { exaApiKey } : {}),
		...(braveApiKey !== undefined ? { braveApiKey } : {}),
	};
}

/**
 * Map any profile label to its canonical on-disk directory name.
 *
 * Byte-for-byte compatible with the historical implementation in
 * `extensions/agent-browser/lib/config.ts` so existing signed-in profiles never
 * move directories. Empty labels map to `"default"`. This function never throws;
 * use `validateProfileName` before accepting user-supplied names.
 */
export function sanitizeProfileName(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return "default";
	}
	const cleaned = trimmed
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
	if (cleaned === trimmed && cleaned.length > 0 && cleaned.length <= 48) {
		return cleaned;
	}
	const prefix = (cleaned.length > 0 ? cleaned : "profile").slice(0, 39).replace(/-+$/gu, "");
	const suffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
	return `${prefix}-${suffix}`;
}

const CONTROL_CHARACTER_PATTERN = /[\p{Cc}]/u;

function profileNameProblem(raw: string): string | undefined {
	if (CONTROL_CHARACTER_PATTERN.test(raw)) {
		return "Profile name cannot contain control characters.";
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return "Profile name cannot be empty.";
	}
	if (trimmed === "." || trimmed === "..") {
		return 'Profile name cannot be "." or "..".';
	}
	if (trimmed.includes("/") || trimmed.includes("\\")) {
		return 'Profile name cannot contain path separators ("/" or "\\").';
	}
	return undefined;
}

/**
 * Validate a user-supplied profile name and return its trimmed value.
 *
 * Ordinary names including spaces and Unicode (`"Work Account"`, `"café"`,
 * `"v1..2"`) are valid. Empty names, `"."`/`".."`, path separators, and
 * control characters (including NUL) throw with a message naming the problem.
 */
export function validateProfileName(raw: string): string {
	const problem = profileNameProblem(raw);
	if (problem !== undefined) {
		throw new Error(problem);
	}
	return raw.trim();
}

/** Pure boolean form of `validateProfileName`. */
export function isValidProfileName(raw: string): boolean {
	return profileNameProblem(raw) === undefined;
}

/** Validate a profile name and return its shared on-disk directory slug. */
export function canonicalProfileDirectoryName(raw: string): string {
	validateProfileName(raw);
	return sanitizeProfileName(raw);
}

const WINDOWS_DRIVE_PREFIX = /^[a-z]:\//u;
const WINDOWS_DRIVE_ROOT = /^[a-z]:\/$/u;

function normalizeGuardPath(input: string): string {
	let normalized = input.replace(/\\/gu, "/").replace(/\/+/gu, "/").toLowerCase();
	if (normalized.length > 1 && normalized.endsWith("/") && !WINDOWS_DRIVE_ROOT.test(normalized)) {
		normalized = normalized.slice(0, -1);
	}
	if (
		normalized.length > 0 &&
		!normalized.startsWith("/") &&
		!WINDOWS_DRIVE_PREFIX.test(normalized)
	) {
		normalized = `/${normalized}`;
	}
	return normalized;
}

function collapseGuardPathSegments(normalized: string): string {
	let prefix = "";
	let rest = normalized;
	if (WINDOWS_DRIVE_PREFIX.test(normalized)) {
		prefix = normalized.slice(0, 3);
		rest = normalized.slice(3);
	} else if (normalized.startsWith("/")) {
		prefix = "/";
		rest = normalized.slice(1);
	}
	const segments: string[] = [];
	for (const segment of rest.split("/")) {
		if (segment === "" || segment === ".") {
			continue;
		}
		if (segment === "..") {
			segments.pop();
		} else {
			segments.push(segment);
		}
	}
	return `${prefix}${segments.join("/")}`;
}

const LIVE_SYSTEM_BROWSER_FRAGMENTS: readonly string[] = [
	// macOS ~/Library
	"/library/application support/bravesoftware/brave-browser",
	"/library/application support/bravesoftware/brave-browser-beta",
	"/library/application support/bravesoftware/brave-browser-nightly",
	"/library/application support/google/chrome",
	"/library/application support/google/chrome beta",
	"/library/application support/google/chrome dev",
	"/library/application support/google/chrome canary",
	"/library/application support/google/chrome sxs",
	"/library/application support/chromium",
	"/library/application support/microsoft edge",
	"/library/application support/microsoft edge beta",
	"/library/application support/microsoft edge dev",
	"/library/application support/microsoft edge canary",
	"/library/application support/arc",
	"/library/application support/vivaldi",
	"/library/application support/com.operasoftware.opera",
	// Linux ~/.config, snap, and Flatpak user data
	"/.config/bravesoftware/brave-browser",
	"/.config/bravesoftware/brave-browser-beta",
	"/.config/bravesoftware/brave-browser-nightly",
	"/.config/brave-browser",
	"/.config/brave-browser-beta",
	"/.config/brave-browser-nightly",
	"/.config/google-chrome",
	"/.config/google-chrome-beta",
	"/.config/google-chrome-unstable",
	"/.config/google-chrome-canary",
	"/.config/chromium",
	"/.config/microsoft-edge",
	"/.config/microsoft-edge-beta",
	"/.config/microsoft-edge-dev",
	"/.config/microsoft-edge-canary",
	"/.config/vivaldi",
	"/.config/opera",
	"/snap/chromium/common/chromium",
	"/.var/app/com.google.chrome",
	"/.var/app/org.chromium.chromium",
	"/.var/app/com.brave.browser",
	"/.var/app/com.microsoft.edge",
	"/.var/app/com.opera.opera",
	"/.var/app/com.vivaldi.vivaldi",
	// Windows AppData Local user data directories
	"/bravesoftware/brave-browser/user data",
	"/google/chrome/user data",
	"/chromium/user data",
	"/microsoft/edge/user data",
	"/appdata/local/bravesoftware/brave-browser-beta/user data",
	"/appdata/local/bravesoftware/brave-browser-nightly/user data",
	"/appdata/local/google/chrome beta/user data",
	"/appdata/local/google/chrome dev/user data",
	"/appdata/local/google/chrome canary/user data",
	"/appdata/local/google/chrome sxs/user data",
	"/appdata/local/microsoft/edge beta/user data",
	"/appdata/local/microsoft/edge dev/user data",
	"/appdata/local/microsoft/edge sxs/user data",
	"/appdata/local/arc/user data",
	"/appdata/local/packages/thebrowsercompany.arc_ttt1ap7aakyb4/localcache/local/arc/user data",
	"/appdata/local/vivaldi/user data",
	// Windows AppData Roaming browser data directories
	"/appdata/roaming/opera software/opera stable",
];

function matchesLiveSystemBrowserFragment(path: string): boolean {
	return LIVE_SYSTEM_BROWSER_FRAGMENTS.some(
		(fragment) => path.endsWith(fragment) || path.includes(`${fragment}/`),
	);
}

/**
 * Return true when a path (or any directory beneath it) is a live desktop browser
 * user-data directory. Matching is case-insensitive and accepts `/` or `\`
 * separators; callers should also check symlink-resolved real paths.
 */
export function isLiveSystemBrowserDir(normalizedPath: string): boolean {
	const path = normalizeGuardPath(normalizedPath);
	if (path.length === 0) {
		return false;
	}
	if (matchesLiveSystemBrowserFragment(path)) {
		return true;
	}
	const collapsed = collapseGuardPathSegments(path);
	return collapsed !== path && matchesLiveSystemBrowserFragment(collapsed);
}

/**
 * Refuse to open a live desktop browser profile directory in-place.
 * Pass the resolved path and, when available, its realpath-canonicalized path so
 * symlink aliases are blocked before a browser process can corrupt SQLite/keychain data.
 */
export function assertIsolatedProfileDirPath(resolvedPath: string, realPath?: string): void {
	if (
		isLiveSystemBrowserDir(resolvedPath) ||
		(realPath !== undefined && isLiveSystemBrowserDir(realPath))
	) {
		throw new Error(
			`Refusing to open live system browser profile directory in-place (${resolvedPath}). ` +
				"Use an isolated profile directory so your desktop browser is never corrupted.",
		);
	}
}
