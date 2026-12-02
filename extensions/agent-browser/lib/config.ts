import { exec, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execAsync = promisify(exec);

export type BrowserMode = "shared" | "auto-connect" | "profile" | "ephemeral";
export type ExaSearchType = "deep" | "deep-lite" | "auto" | "lite";
export type WebSearchProvider = "exa" | "brave";

export interface BrowserProfileConfig {
	readonly name?: string;
	readonly path?: string;
	readonly policy?: "always" | "opt-in";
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

/** Per `agent-browser --help`: `0` disables idle auto-shutdown so the shared auth browser stays alive until closed. */
export const DEFAULT_IDLE_TIMEOUT_MS = 0;
const VALID_MODES = new Set<BrowserMode>(["shared", "auto-connect", "profile", "ephemeral"]);
const VALID_PROVIDERS = new Set<WebSearchProvider>(["exa", "brave"]);
const VALID_SEARCH_TYPES = new Set<ExaSearchType>(["deep", "deep-lite", "auto", "lite"]);

const commandSecretCache = new Map<string, string | undefined>();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_AGENT_BROWSER_GLOBAL_CONFIG && env.PI_AGENT_BROWSER_GLOBAL_CONFIG.length > 0) {
		return resolve(env.PI_AGENT_BROWSER_GLOBAL_CONFIG);
	}
	return join(homedir(), ".pi", "config", "pi-agent-browser-native", "config.json");
}

export function getProjectConfigPath(cwd: string): string {
	return join(resolve(cwd), ".pi", "config", "pi-agent-browser-native", "config.json");
}

export function getSharedProfilesRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_AGENT_BROWSER_PROFILE_ROOT && env.PI_AGENT_BROWSER_PROFILE_ROOT.length > 0) {
		return resolve(env.PI_AGENT_BROWSER_PROFILE_ROOT);
	}
	return join(homedir(), ".pi", "agent-browser");
}

export function sanitizeProfileName(name: string): string {
	const cleaned = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
	return cleaned.length > 0 ? cleaned.slice(0, 48) : "default";
}

/**
 * Guard against ever opening a live personal Brave or Chrome user-data directory in-place.
 * Opening a live browser directory concurrently from another process corrupts SQLite/Keychain DBs.
 */
export function isLiveSystemBrowserDir(dirPath: string): boolean {
	const normalized = resolve(dirPath).toLowerCase();
	const forbiddenFragments = [
		"/library/application support/bravesoftware/brave-browser",
		"/library/application support/google/chrome",
		"/library/application support/chromium",
		"/.config/bravesoftware/brave-browser",
		"/.config/google-chrome",
		"/.config/chromium",
	];
	return forbiddenFragments.some(
		(fragment) => normalized.endsWith(fragment) || normalized.includes(`${fragment}/`),
	);
}

/** Resolve the isolated persistent profile directory for shared mode. */
export function resolveSharedProfileDir(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): { readonly profileDir: string; readonly hostSession: string; readonly profileLabel: string } {
	const root = getSharedProfilesRoot(env);
	const named = profileOverride?.trim() || config.sharedProfile?.trim();
	if (named && named.length > 0) {
		const slug = sanitizeProfileName(named);
		const dir = join(root, "profiles", slug);
		return {
			profileDir: dir,
			hostSession: `pi-shared-browser-${slug}`,
			profileLabel: slug,
		};
	}
	const dir = config.sharedProfileDir
		? resolve(expandHome(config.sharedProfileDir))
		: join(root, "profile");
	if (isLiveSystemBrowserDir(dir)) {
		throw new Error(
			`Refusing to open live system browser profile directory in-place (${dir}). ` +
				`Use an isolated directory (default: ${join(root, "profile")}) so your desktop browser is never corrupted.`,
		);
	}
	return {
		profileDir: dir,
		hostSession: "pi-shared-browser",
		profileLabel: "default",
	};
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

/** Detect Brave, Chrome, or Chromium on macOS/Linux when no executablePath or AGENT_BROWSER_EXECUTABLE_PATH is set. */
export function detectPreferredBrowserExecutable(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (env.AGENT_BROWSER_EXECUTABLE_PATH && env.AGENT_BROWSER_EXECUTABLE_PATH.length > 0) {
		return undefined; // Let agent-browser honor the explicit environment variable natively.
	}
	const candidates =
		process.platform === "darwin"
			? [
					"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
					"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
					"/Applications/Chromium.app/Contents/MacOS/Chromium",
				]
			: [
					"/usr/bin/brave-browser",
					"/usr/bin/brave-browser-stable",
					"/usr/bin/google-chrome",
					"/usr/bin/google-chrome-stable",
					"/usr/bin/chromium",
					"/usr/bin/chromium-browser",
				];
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return candidate;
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
	for (const candidate of VALID_SEARCH_TYPES) {
		if (candidate === value) {
			return candidate;
		}
	}
	return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export interface LoadConfigOptions {
	readonly cwd?: string;
	readonly isProjectTrusted?: boolean;
	readonly env?: NodeJS.ProcessEnv;
}

/** Load merged config layers (global < trusted project-local < PI_AGENT_BROWSER_CONFIG). */
export function loadConfig(options: LoadConfigOptions = {}): ResolvedConfig {
	const env = options.env ?? process.env;
	const candidatePaths: string[] = [getGlobalConfigPath(env)];
	if (options.cwd && options.isProjectTrusted === true) {
		const projectPath = getProjectConfigPath(options.cwd);
		if (projectPath !== candidatePaths[0]) {
			candidatePaths.push(projectPath);
		}
	}
	if (env.PI_AGENT_BROWSER_CONFIG && env.PI_AGENT_BROWSER_CONFIG.length > 0) {
		candidatePaths.push(resolve(expandHome(env.PI_AGENT_BROWSER_CONFIG)));
	}

	let mode: BrowserMode = "shared";
	let sharedProfile: string | undefined;
	let sharedProfileDir: string | undefined;
	let executablePath: string | undefined;
	let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
	let defaultProfile: BrowserProfileConfig | undefined;

	let enabled = true;
	let preferredProvider: WebSearchProvider = "exa";
	let defaultSearchType: ExaSearchType = "deep";
	let exaApiKey: string | undefined;
	let braveApiKey: string | undefined;

	const sources: string[] = [];

	for (const filePath of candidatePaths) {
		const layer = readLayer(filePath);
		if (!layer) {
			continue;
		}
		sources.push(filePath);
		if (isRecord(layer.browser)) {
			const b = layer.browser;
			const nextMode = parseMode(b.mode);
			if (nextMode !== undefined) {
				mode = nextMode;
			}
			const nextSharedProfile = nonEmptyString(b.sharedProfile);
			if (nextSharedProfile !== undefined) {
				sharedProfile = nextSharedProfile;
			}
			const nextSharedDir = nonEmptyString(b.sharedProfileDir);
			if (nextSharedDir !== undefined) {
				sharedProfileDir = nextSharedDir;
			}
			const nextExe = nonEmptyString(b.executablePath);
			if (nextExe !== undefined) {
				executablePath = nextExe;
			}
			if (
				typeof b.idleTimeoutMs === "number" &&
				Number.isFinite(b.idleTimeoutMs) &&
				b.idleTimeoutMs >= 0
			) {
				idleTimeoutMs = Math.floor(b.idleTimeoutMs);
			}
			if (isRecord(b.defaultProfile)) {
				const name = nonEmptyString(b.defaultProfile.name);
				const path = nonEmptyString(b.defaultProfile.path);
				const policy =
					b.defaultProfile.policy === "always" || b.defaultProfile.policy === "opt-in"
						? b.defaultProfile.policy
						: undefined;
				defaultProfile = {
					...(name !== undefined ? { name } : {}),
					...(path !== undefined ? { path } : {}),
					...(policy !== undefined ? { policy } : {}),
				};
			}
		}
		if (isRecord(layer.webSearch)) {
			const w = layer.webSearch;
			if (typeof w.enabled === "boolean") {
				enabled = w.enabled;
			}
			const nextProvider = parseProvider(w.preferredProvider);
			if (nextProvider !== undefined) {
				preferredProvider = nextProvider;
			}
			const nextType = parseSearchType(w.defaultSearchType);
			if (nextType !== undefined) {
				defaultSearchType = nextType;
			}
			const nextExa = nonEmptyString(w.exaApiKey);
			if (nextExa !== undefined) {
				exaApiKey = nextExa;
			}
			const nextBrave = nonEmptyString(w.braveApiKey);
			if (nextBrave !== undefined) {
				braveApiKey = nextBrave;
			}
		}
	}

	const envMode = parseMode(env.PI_AGENT_BROWSER_MODE);
	if (envMode !== undefined) {
		mode = envMode;
	}

	const browser: BrowserConfig = {
		mode,
		idleTimeoutMs,
		...(sharedProfile !== undefined ? { sharedProfile } : {}),
		...(sharedProfileDir !== undefined ? { sharedProfileDir } : {}),
		...(executablePath !== undefined ? { executablePath } : {}),
		...(defaultProfile !== undefined ? { defaultProfile } : {}),
	};

	const webSearch: WebSearchConfig = {
		enabled,
		preferredProvider,
		defaultSearchType,
		...(exaApiKey !== undefined ? { exaApiKey } : {}),
		...(braveApiKey !== undefined ? { braveApiKey } : {}),
	};

	return { browser, webSearch, sources };
}

/** Resolve Pi-style secret syntax: literal value, `$ENV_VAR`, or `!shell command`. */
export function resolveSecretValue(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (configured !== undefined && configured.length > 0) {
		if (configured.startsWith("$")) {
			const envName = configured.slice(1).trim();
			const val = envName.length > 0 ? env[envName]?.trim() : undefined;
			return val && val.length > 0 ? val : undefined;
		}
		if (configured.startsWith("!")) {
			const command = configured.slice(1).trim();
			if (command.length === 0) {
				return undefined;
			}
			if (commandSecretCache.has(command)) {
				return commandSecretCache.get(command);
			}
			try {
				const out = execSync(command, {
					encoding: "utf8",
					timeout: 10_000,
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
				const resolved = out.length > 0 ? out : undefined;
				commandSecretCache.set(command, resolved);
				return resolved;
			} catch {
				commandSecretCache.set(command, undefined);
				return undefined;
			}
		}
		return configured;
	}
	const fallback = env[fallbackEnvName]?.trim();
	return fallback && fallback.length > 0 ? fallback : undefined;
}

/** Async, signal-aware secret resolver so `!command` credentials never block the event loop or ignore aborts. */
export async function resolveSecretValueAsync(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (signal?.aborted) {
		throw new Error("Secret resolution aborted.");
	}
	if (configured !== undefined && configured.length > 0) {
		if (configured.startsWith("$")) {
			const envName = configured.slice(1).trim();
			const val = envName.length > 0 ? env[envName]?.trim() : undefined;
			return val && val.length > 0 ? val : undefined;
		}
		if (configured.startsWith("!")) {
			const command = configured.slice(1).trim();
			if (command.length === 0) {
				return undefined;
			}
			if (commandSecretCache.has(command)) {
				return commandSecretCache.get(command);
			}
			try {
				const { stdout } = await execAsync(command, {
					encoding: "utf8",
					timeout: 10_000,
					...(signal ? { signal } : {}),
				});
				const trimmed = stdout.trim();
				const resolved = trimmed.length > 0 ? trimmed : undefined;
				commandSecretCache.set(command, resolved);
				return resolved;
			} catch (error) {
				if (signal?.aborted) {
					throw new Error("Secret resolution aborted.", { cause: error });
				}
				commandSecretCache.set(command, undefined);
				return undefined;
			}
		}
		return configured;
	}
	const fallback = env[fallbackEnvName]?.trim();
	return fallback && fallback.length > 0 ? fallback : undefined;
}

export function clearSecretCache(): void {
	commandSecretCache.clear();
}

/** Mutate a single dotted config key (e.g. `browser.mode` or `webSearch.defaultSearchType`). */
export function setConfigKey(filePath: string, dottedKey: string, value: unknown): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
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
	const segments = dottedKey.split(".").filter((s) => s.length > 0);
	if (segments.length === 0) {
		throw new Error("Config key must not be empty.");
	}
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
}

export function formatRedactedConfig(config: ResolvedConfig): Record<string, unknown> {
	return {
		sources: config.sources,
		browser: config.browser,
		webSearch: {
			enabled: config.webSearch.enabled,
			preferredProvider: config.webSearch.preferredProvider,
			defaultSearchType: config.webSearch.defaultSearchType,
			exaApiKey: config.webSearch.exaApiKey ? redactKeySource(config.webSearch.exaApiKey) : null,
			braveApiKey: config.webSearch.braveApiKey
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
