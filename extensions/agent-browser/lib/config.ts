import { exec, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { detectWindowsBrowser } from "../../../scripts/windows-paths.mjs";
import { buildConfigCacheKey, createConfigCache } from "./config-cache.js";
import {
	CONFIG_KEY_SPECS,
	CONFIG_PRECEDENCE_LAYERS,
	CONFIG_SECRET_SYNTAX,
	DEFAULT_IDLE_TIMEOUT_MS,
	formatConfigKeysReference,
	getConfigKeySpec,
	parseConfigCliValue,
	VALID_BROWSER_MODES,
	VALID_PROFILE_POLICIES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	validateConfigValue,
	type BrowserMode,
	type ConfigEnvRelation,
	type ConfigKeySpec,
	type ConfigValueKind,
	type ExaSearchType,
	type ProfilePolicy,
	type WebSearchProvider,
} from "./config-keys.js";

export {
	CONFIG_KEY_SPECS,
	CONFIG_PRECEDENCE_LAYERS,
	CONFIG_SECRET_SYNTAX,
	DEFAULT_IDLE_TIMEOUT_MS,
	formatConfigKeysReference,
	getConfigKeySpec,
	parseConfigCliValue,
	VALID_BROWSER_MODES,
	VALID_PROFILE_POLICIES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	validateConfigValue,
	type BrowserMode,
	type ConfigEnvRelation,
	type ConfigKeySpec,
	type ConfigValueKind,
	type ExaSearchType,
	type ProfilePolicy,
	type WebSearchProvider,
};

const execAsync = promisify(exec);

export interface BrowserProfileConfig {
	readonly name?: string;
	readonly path?: string;
	readonly policy?: ProfilePolicy;
}

export interface BrowserConfig {
	readonly mode: BrowserMode;
	readonly sharedProfile?: string;
	readonly sharedProfileDir?: string;
	readonly executablePath?: string;
	readonly idleTimeoutMs: number;
	readonly defaultProfile?: BrowserProfileConfig;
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

interface RawConfigLayer {
	version?: unknown;
	browser?: {
		mode?: unknown;
		sharedProfile?: unknown;
		sharedProfileDir?: unknown;
		executablePath?: unknown;
		idleTimeoutMs?: unknown;
		defaultProfile?: {
			name?: unknown;
			path?: unknown;
			policy?: unknown;
		};
	};
	webSearch?: {
		enabled?: unknown;
		preferredProvider?: unknown;
		defaultSearchType?: unknown;
		exaApiKey?: unknown;
		braveApiKey?: unknown;
	};
}

const VALID_MODES = new Set<BrowserMode>(VALID_BROWSER_MODES);
const VALID_PROVIDERS = new Set<WebSearchProvider>(VALID_SEARCH_PROVIDERS);
const VALID_SEARCH_TYPE_SET = new Set<ExaSearchType>(VALID_SEARCH_TYPES);

const resolvedConfigCache = createConfigCache<ResolvedConfig>();

export function clearConfigCache(): void {
	resolvedConfigCache.clear();
}

let commandSecretCache = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();

function getEnvSecretCache(env: NodeJS.ProcessEnv): Map<string, string> {
	let cache = commandSecretCache.get(env);
	if (cache === undefined) {
		cache = new Map<string, string>();
		commandSecretCache.set(env, cache);
	}
	return cache;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

/** Check whether `dirPath` points to an existing directory on disk. */
export function isExistingDirectory(dirPath: string | undefined): dirPath is string {
	if (!hasText(dirPath) || dirPath.includes("\0")) {
		return false;
	}
	try {
		return statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

/** Return `process.cwd()` when the current working directory still exists, or `undefined` on `ENOENT`. */
export function safeProcessCwd(): string | undefined {
	try {
		const cwd = process.cwd();
		return isExistingDirectory(cwd) ? cwd : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve a live working directory for subprocess spawns and path resolution when `cwd` was deleted. */
export function resolveWorkingDirectory(preferred?: string): string {
	if (isExistingDirectory(preferred)) {
		if (isAbsolute(preferred)) {
			return resolve(preferred);
		}
		const current = safeProcessCwd();
		if (current !== undefined) {
			return resolve(current, preferred);
		}
	}
	const fallbackCandidates = [safeProcessCwd(), tmpdir(), homedir()];
	for (const candidate of fallbackCandidates) {
		if (isExistingDirectory(candidate)) {
			return resolve(candidate);
		}
	}
	return "/";
}

/** Resolve `targetPath` without throwing `ENOENT` (`uv_cwd`) when `process.cwd()` has been deleted. */
export function resolvePathSafe(targetPath: string, baseDir?: string): string {
	if (isAbsolute(targetPath)) {
		return resolve(targetPath);
	}
	return resolve(resolveWorkingDirectory(baseDir), targetPath);
}

/** Use the CLI's working directory without normalizing symlinks followed by `..` in its paths. */
export function resolveNativePath(targetPath: string, cwd: string): string {
	const root = parse(targetPath).root;
	if (root !== "" && !(sep === "\\" && (root.length === 1 || root.endsWith(":")))) {
		return targetPath;
	}
	const base = resolveWorkingDirectory(cwd);
	// On Windows, resolve a drive-relative or root-relative prefix, never the path after it.
	const parent = root === "" ? base : resolve(base, root);
	return `${parent}${parent.endsWith(sep) ? "" : sep}${targetPath.slice(root.length)}`;
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	if (hasText(env.PI_AGENT_BROWSER_GLOBAL_CONFIG)) {
		return resolvePathSafe(expandHome(env.PI_AGENT_BROWSER_GLOBAL_CONFIG));
	}
	return join(homedir(), ".pi", "config", "pi-agent-browser-native", "config.json");
}

export function getProjectConfigPath(cwd: string): string {
	return join(resolvePathSafe(cwd), ".pi", "config", "pi-agent-browser-native", "config.json");
}

export function getSharedProfilesRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (hasText(env.PI_AGENT_BROWSER_PROFILE_ROOT)) {
		return resolvePathSafe(expandHome(env.PI_AGENT_BROWSER_PROFILE_ROOT));
	}
	return join(homedir(), ".pi", "agent-browser");
}

export function sanitizeProfileName(name: string): string {
	const trimmed = name.trim();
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
	const base = (cleaned.length > 0 ? cleaned : "profile").slice(0, 39).replace(/-+$/gu, "");
	const prefix = base.length > 0 ? base : "profile";
	const suffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
	return `${prefix}-${suffix}`;
}

/**
 * Guard against ever opening a live personal Brave or Chrome user-data directory in-place.
 * Opening a live browser directory concurrently from another process corrupts SQLite/Keychain DBs.
 */
function canonicalizeExistingAncestor(path: string): string {
	const suffix: string[] = [];
	for (let ancestor = path; ; ancestor = dirname(ancestor)) {
		try {
			return join(realpathSync.native(ancestor), ...suffix);
		} catch (error) {
			// Only ascend past missing children. An unreadable ancestor cannot be declared safe.
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
				throw error;
			}
			if (ancestor === dirname(ancestor)) {
				return path;
			}
			suffix.unshift(basename(ancestor));
		}
	}
}

export function isLiveSystemBrowserDir(dirPath: string): boolean {
	const absolute = resolvePathSafe(dirPath);
	const paths = [absolute, canonicalizeExistingAncestor(absolute)].map((path) =>
		path.split(sep).join("/").toLowerCase(),
	);
	const forbiddenFragments = [
		"/library/application support/bravesoftware/brave-browser",
		"/library/application support/google/chrome",
		"/library/application support/chromium",
		"/.config/bravesoftware/brave-browser",
		"/.config/google-chrome",
		"/.config/chromium",
		"/bravesoftware/brave-browser/user data",
		"/google/chrome/user data",
		"/chromium/user data",
		"/library/application support/microsoft edge",
		"/.config/microsoft-edge",
		"/microsoft/edge/user data",
	];
	return paths.some((path) =>
		forbiddenFragments.some((fragment) => path.endsWith(fragment) || path.includes(`${fragment}/`)),
	);
}

function assertIsolatedProfileDir(dir: string, defaultDir: string): void {
	if (isLiveSystemBrowserDir(dir)) {
		throw new Error(
			`Refusing to open live system browser profile directory in-place (${dir}). ` +
				`Use an isolated directory (default: ${defaultDir}) so your desktop browser is never corrupted.`,
		);
	}
}

export type SharedProfileSource = "default" | "named" | "custom-dir";

export interface ResolvedSharedProfile {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
	readonly profileSource: SharedProfileSource;
}

function buildDefaultOrCustomSharedProfile(dir: string, defaultDir: string): ResolvedSharedProfile {
	if (dir === resolvePathSafe(defaultDir)) {
		return {
			profileDir: dir,
			hostSession: "pi-shared-browser",
			profileLabel: "default",
			profileSource: "default",
		};
	}
	const dirHash = createHash("sha256").update(dir).digest("hex").slice(0, 8);
	return {
		profileDir: dir,
		hostSession: `pi-shared-browser_dir-${dirHash}`,
		profileLabel: `CUSTOM_${dirHash}`,
		profileSource: "custom-dir",
	};
}

/** Resolve the isolated persistent profile directory for shared mode. */
export function resolveSharedProfileDir(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedSharedProfile {
	const root = getSharedProfilesRoot(env);
	const defaultDir = join(root, "profile");
	const overrideTrimmed = profileOverride?.trim();
	const configuredTrimmed = config.sharedProfile?.trim();
	const named = hasText(overrideTrimmed) ? overrideTrimmed : configuredTrimmed;
	if (hasText(named)) {
		const slug = sanitizeProfileName(named);
		const dir = join(root, "profiles", slug);
		assertIsolatedProfileDir(dir, defaultDir);
		return {
			profileDir: dir,
			hostSession: `pi-shared-browser-${slug}`,
			profileLabel: slug,
			profileSource: "named",
		};
	}
	const dir = hasText(config.sharedProfileDir)
		? resolvePathSafe(expandHome(config.sharedProfileDir))
		: defaultDir;
	assertIsolatedProfileDir(dir, defaultDir);
	return buildDefaultOrCustomSharedProfile(dir, defaultDir);
}

export function expandHome(input: string): string {
	if (input === "~") {
		return homedir();
	}
	if (input.startsWith("~/")) {
		return join(homedir(), input.slice(2));
	}
	return input;
}

function isSnapLauncherPath(candidate: string): boolean {
	return (
		candidate.startsWith("/snap/") ||
		candidate.includes("/snap/bin/") ||
		candidate === "/usr/bin/snap" ||
		candidate === "/bin/snap" ||
		candidate.endsWith("/usr/bin/snap")
	);
}

/**
 * Detect snap-confined Linux browser shims (for example Ubuntu's `chromium-browser` transition
 * script or `/snap/bin/...` symlinks, which resolve to `/usr/bin/snap`). Strictly confined snaps
 * cannot access hidden `~/.pi` profile directories under snapd's `home` interface.
 */
export function isSnapWrappedExecutable(filePath: string): boolean {
	try {
		if (isSnapLauncherPath(realpathSync(filePath))) {
			return true;
		}
	} catch {
		return false;
	}
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.alloc(512);
		const bytesRead = readSync(fd, buf, 0, buf.length, 0);
		if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) {
			return false;
		}
		const head = buf.subarray(0, bytesRead).toString("utf8");
		return /(?:^|[\s"'`])(?:\/snap\/|snap\s+run\b)/u.test(head);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			closeSync(fd);
		}
	}
}

export const DARWIN_BROWSER_CANDIDATES = [
	"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
] as const;

export const UNIX_BROWSER_NAMES = [
	"brave-browser",
	"brave-browser-stable",
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
] as const;

// Linux Chrome/Brave packages often resolve wrapper symlinks to bare `chrome` or `brave` binaries,
// and custom headless installs can run `chrome-headless-shell` directly without preferred discovery.
export const KNOWN_UNIX_BROWSER_BASENAMES: ReadonlySet<string> = new Set([
	...UNIX_BROWSER_NAMES.map((name) => name.toLowerCase()),
	"chrome",
	"chrome-headless-shell",
	"brave",
]);

export const KNOWN_BROWSER_EXECUTABLE_BASENAMES: ReadonlySet<string> = new Set([
	...DARWIN_BROWSER_CANDIDATES.map((candidate) => basename(candidate).toLowerCase()),
	...KNOWN_UNIX_BROWSER_BASENAMES,
]);

function collectUnixBrowserSearchDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
	const dirs = new Set<string>();
	if (hasText(env.PREFIX)) {
		dirs.add(join(env.PREFIX, "bin"));
	}
	if (hasText(env.PATH)) {
		for (const entry of env.PATH.split(delimiter)) {
			if (entry.length > 0) {
				dirs.add(entry);
			}
		}
	}
	if (platform === "linux") {
		dirs.add("/usr/bin");
	}
	return [...dirs];
}

function isUsableUnixBrowserBinary(candidate: string): boolean {
	try {
		return statSync(candidate).isFile() && !isSnapWrappedExecutable(candidate);
	} catch {
		return false;
	}
}

/** Detect Brave, Chrome, or Chromium when no executablePath or AGENT_BROWSER_EXECUTABLE_PATH is set. */
export function detectPreferredBrowserExecutable(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (platform === "win32") {
		return detectWindowsBrowser(env);
	}
	if (hasText(env.AGENT_BROWSER_EXECUTABLE_PATH)) {
		return undefined; // Let agent-browser honor the explicit environment variable natively.
	}
	if (platform === "darwin") {
		return DARWIN_BROWSER_CANDIDATES.find((candidate) => existsSync(candidate));
	}
	const searchDirs = collectUnixBrowserSearchDirs(env, platform);
	for (const name of UNIX_BROWSER_NAMES) {
		for (const dir of searchDirs) {
			const candidate = join(dir, name);
			if (isUsableUnixBrowserBinary(candidate)) {
				return candidate;
			}
		}
	}
	return undefined;
}

function readLayer(filePath: string): RawConfigLayer | undefined {
	if (!existsSync(filePath)) {
		return undefined;
	}
	try {
		const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		return isRecord(raw) ? raw : undefined;
	} catch {
		return undefined;
	}
}

function parseMode(value: unknown): BrowserMode | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of VALID_MODES) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function parseProvider(value: unknown): WebSearchProvider | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of VALID_PROVIDERS) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function parseSearchType(value: unknown): ExaSearchType | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	for (const candidate of VALID_SEARCH_TYPE_SET) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseDefaultProfilePolicy(value: unknown): "always" | "opt-in" | undefined {
	if (value === "always" || value === "opt-in") {
		return value;
	}
	if (value === "explicit-only") {
		return "opt-in";
	}
	return undefined;
}

function parseDefaultProfile(raw: Record<string, unknown>): BrowserProfileConfig {
	const name = nonEmptyString(raw.name);
	const path = nonEmptyString(raw.path);
	const policy = parseDefaultProfilePolicy(raw.policy);
	return {
		...(name !== undefined ? { name } : {}),
		...(path !== undefined ? { path } : {}),
		...(policy !== undefined ? { policy } : {}),
	};
}

function parseIdleTimeoutMs(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}

function mergeBrowserLayer(current: BrowserConfig, raw: Record<string, unknown>): BrowserConfig {
	const mode = parseMode(raw.mode) ?? current.mode;
	const sharedProfile = nonEmptyString(raw.sharedProfile) ?? current.sharedProfile;
	const sharedProfileDir = nonEmptyString(raw.sharedProfileDir) ?? current.sharedProfileDir;
	const executablePath = nonEmptyString(raw.executablePath) ?? current.executablePath;
	const idleTimeoutMs = parseIdleTimeoutMs(raw.idleTimeoutMs, current.idleTimeoutMs);
	const defaultProfile = isRecord(raw.defaultProfile)
		? parseDefaultProfile(raw.defaultProfile)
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

function mergeWebSearchLayer(
	current: WebSearchConfig,
	raw: Record<string, unknown>,
): WebSearchConfig {
	const enabled = typeof raw.enabled === "boolean" ? raw.enabled : current.enabled;
	const preferredProvider = parseProvider(raw.preferredProvider) ?? current.preferredProvider;
	const defaultSearchType = parseSearchType(raw.defaultSearchType) ?? current.defaultSearchType;
	const exaApiKey = nonEmptyString(raw.exaApiKey) ?? current.exaApiKey;
	const braveApiKey = nonEmptyString(raw.braveApiKey) ?? current.braveApiKey;
	return {
		enabled,
		preferredProvider,
		defaultSearchType,
		...(exaApiKey !== undefined ? { exaApiKey } : {}),
		...(braveApiKey !== undefined ? { braveApiKey } : {}),
	};
}

function collectConfigPaths(options: LoadConfigOptions, env: NodeJS.ProcessEnv): string[] {
	const candidatePaths: string[] = [getGlobalConfigPath(env)];
	if (
		hasText(options.cwd) &&
		options.isProjectTrusted === true &&
		isExistingDirectory(options.cwd)
	) {
		const projectPath = getProjectConfigPath(options.cwd);
		if (projectPath !== candidatePaths[0]) {
			candidatePaths.push(projectPath);
		}
	}
	if (hasText(env.PI_AGENT_BROWSER_CONFIG)) {
		candidatePaths.push(resolvePathSafe(expandHome(env.PI_AGENT_BROWSER_CONFIG)));
	}
	return candidatePaths;
}

export interface LoadConfigOptions {
	readonly cwd?: string;
	readonly isProjectTrusted?: boolean;
	readonly env?: NodeJS.ProcessEnv;
}

function resolveUncachedConfig(
	candidatePaths: readonly string[],
	envModeRaw: string | undefined,
): ResolvedConfig {
	let browser: BrowserConfig = {
		mode: "shared",
		idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
	};
	let webSearch: WebSearchConfig = {
		enabled: true,
		preferredProvider: "exa",
		defaultSearchType: "deep",
	};
	const sources: string[] = [];

	for (const filePath of candidatePaths) {
		const layer = readLayer(filePath);
		if (!layer) {
			continue;
		}
		sources.push(filePath);
		if (isRecord(layer.browser)) {
			browser = mergeBrowserLayer(browser, layer.browser);
		}
		if (isRecord(layer.webSearch)) {
			webSearch = mergeWebSearchLayer(webSearch, layer.webSearch);
		}
	}

	const envMode = parseMode(envModeRaw);
	if (envMode !== undefined) {
		browser = { ...browser, mode: envMode };
	}

	return { browser, webSearch, sources };
}

/** Load merged config layers (global < trusted project-local < PI_AGENT_BROWSER_CONFIG). */
export function loadConfig(options: LoadConfigOptions = {}): ResolvedConfig {
	const env = options.env ?? process.env;
	const candidatePaths = collectConfigPaths(options, env);
	const cacheKey = buildConfigCacheKey(candidatePaths, env.PI_AGENT_BROWSER_MODE);
	const cached = cacheKey !== undefined ? resolvedConfigCache.get(cacheKey) : undefined;
	if (cached !== undefined) {
		return cached;
	}
	const resolved = resolveUncachedConfig(candidatePaths, env.PI_AGENT_BROWSER_MODE);
	if (cacheKey !== undefined) {
		resolvedConfigCache.set(cacheKey, resolved);
	}
	return resolved;
}

type SecretDescriptor =
	| { readonly kind: "value"; readonly value: string | undefined }
	| { readonly kind: "command"; readonly command: string };

function parseEnvVarReference(configured: string): string | undefined {
	if (configured.startsWith("${")) {
		if (!configured.endsWith("}")) {
			return undefined;
		}
		const envName = configured.slice(2, -1).trim();
		return envName.length > 0 ? envName : undefined;
	}
	const envName = configured.slice(1).trim();
	return envName.length > 0 ? envName : undefined;
}

function resolveEnvSecret(configured: string, env: NodeJS.ProcessEnv): SecretDescriptor {
	const envName = parseEnvVarReference(configured);
	const val = envName !== undefined ? env[envName]?.trim() : undefined;
	return { kind: "value", value: hasText(val) ? val : undefined };
}

function resolveSecretDescriptor(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv,
): SecretDescriptor {
	const trimmed = configured?.trim();
	if (!hasText(trimmed)) {
		const fallback = env[fallbackEnvName]?.trim();
		return { kind: "value", value: hasText(fallback) ? fallback : undefined };
	}
	if (trimmed.startsWith("$")) {
		return resolveEnvSecret(trimmed, env);
	}
	if (trimmed.startsWith("!")) {
		const command = trimmed.slice(1).trim();
		return command.length > 0 ? { kind: "command", command } : { kind: "value", value: undefined };
	}
	return { kind: "value", value: trimmed };
}

/** Check whether a configured secret or fallback env var is present without executing `!command`. */
export function hasConfiguredSecretSource(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const descriptor = resolveSecretDescriptor(configured, fallbackEnvName, env);
	return descriptor.kind === "command" || hasText(descriptor.value);
}

/** Resolve Pi-style secret syntax: literal value, `$ENV_VAR`, `${ENV_VAR}`, or `!shell command`. */
export function resolveSecretValue(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const descriptor = resolveSecretDescriptor(configured, fallbackEnvName, env);
	if (descriptor.kind === "value") {
		return descriptor.value;
	}
	const cache = getEnvSecretCache(env);
	const cached = cache.get(descriptor.command);
	if (cached !== undefined) {
		return cached;
	}
	try {
		const out = execSync(descriptor.command, {
			cwd: resolveWorkingDirectory(),
			encoding: "utf8",
			timeout: 10_000,
			env,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (out.length > 0) {
			cache.set(descriptor.command, out);
			return out;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

async function runSecretCommandAsync(
	command: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const cache = getEnvSecretCache(env);
	const cached = cache.get(command);
	if (cached !== undefined) {
		return cached;
	}
	try {
		const { stdout } = await execAsync(command, {
			cwd: resolveWorkingDirectory(),
			encoding: "utf8",
			timeout: 10_000,
			env,
			...(signal ? { signal } : {}),
		});
		const trimmed = stdout.trim();
		if (trimmed.length > 0) {
			cache.set(command, trimmed);
			return trimmed;
		}
		return undefined;
	} catch (error) {
		if (signal?.aborted === true) {
			throw new Error("Secret resolution aborted.", { cause: error });
		}
		return undefined;
	}
}

/** Async, signal-aware secret resolver so `!command` credentials never block the event loop or ignore aborts. */
export async function resolveSecretValueAsync(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (signal?.aborted === true) {
		throw new Error("Secret resolution aborted.");
	}
	const descriptor = resolveSecretDescriptor(configured, fallbackEnvName, env);
	if (descriptor.kind === "value") {
		return descriptor.value;
	}
	return runSecretCommandAsync(descriptor.command, env, signal);
}

export function clearSecretCache(): void {
	commandSecretCache = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();
}

function readOrInitConfigRoot(filePath: string): Record<string, unknown> {
	let root: Record<string, unknown> = { version: 1 };
	if (existsSync(filePath)) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
			if (isRecord(parsed)) {
				root = { ...parsed };
			}
		} catch {
			// Overwrite malformed config cleanly when user explicitly writes a setting.
		}
	}
	if (root.version === undefined) {
		root.version = 1;
	}
	return root;
}

/** Mutate a single dotted config key (e.g. `browser.mode` or `webSearch.defaultSearchType`). */
export function setConfigKey(filePath: string, dottedKey: string, value: unknown): void {
	validateConfigValue(dottedKey, value);
	if (dottedKey === "browser.sharedProfileDir" && typeof value === "string") {
		assertIsolatedProfileDir(expandHome(value), join(getSharedProfilesRoot(), "profile"));
	}
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const root = readOrInitConfigRoot(filePath);
	const segments = dottedKey.split(".").filter((s) => s.length > 0);
	let cursor: Record<string, unknown> = root;
	for (const seg of segments.slice(0, -1)) {
		const existing = cursor[seg];
		if (isRecord(existing)) {
			cursor = existing;
		} else {
			const next: Record<string, unknown> = {};
			cursor[seg] = next;
			cursor = next;
		}
	}
	const last = segments.at(-1);
	if (last === undefined) {
		return;
	}
	if (value === undefined) {
		delete cursor[last];
	} else {
		cursor[last] = value;
	}
	writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, { mode: 0o600 });
	clearConfigCache();
}

export function formatRedactedConfig(config: ResolvedConfig): Record<string, unknown> {
	return {
		sources: config.sources,
		browser: config.browser,
		webSearch: {
			enabled: config.webSearch.enabled,
			preferredProvider: config.webSearch.preferredProvider,
			defaultSearchType: config.webSearch.defaultSearchType,
			exaApiKey: hasText(config.webSearch.exaApiKey)
				? redactKeySource(config.webSearch.exaApiKey)
				: null,
			braveApiKey: hasText(config.webSearch.braveApiKey)
				? redactKeySource(config.webSearch.braveApiKey)
				: null,
		},
	};
}

function redactKeySource(source: string): string {
	if (source.startsWith("$") || source.startsWith("!")) {
		return source;
	}
	return "[REDACTED literal]";
}
