import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
	DEFAULT_IDLE_TIMEOUT_MS,
	VALID_BROWSER_MODES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	type BrowserMode,
	type ExaSearchType,
	type ProfilePolicy,
	type WebSearchProvider,
} from "../../../src/portable/config-keys.js";

export interface BrowserProfileConfig {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

/** Check whether `dirPath` points to an existing directory on disk. */
export function isExistingDirectory(dirPath: string): boolean {
	if (dirPath.length === 0 || dirPath.includes("\0")) {
		return false;
	}
	if (!isAbsolute(dirPath) && rawProcessCwd() === undefined) {
		return false;
	}
	try {
		return statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function rawProcessCwd(): string | undefined {
	try {
		return process.cwd();
	} catch {
		return undefined;
	}
}

/** Return `process.cwd()` when the current working directory still exists, or `undefined` on `ENOENT`. */
export function safeProcessCwd(): string | undefined {
	const cwd = rawProcessCwd();
	return cwd !== undefined && isExistingDirectory(cwd) ? cwd : undefined;
}

/** Project trust belongs to the physical project, never to a fallback or change_dir destination. */
export function isTrustedDirectory(
	ctx: { readonly cwd: string; readonly isProjectTrusted: () => boolean },
	cwd: string,
): boolean {
	if (!ctx.isProjectTrusted()) {
		return false;
	}
	try {
		return realpathSync.native(ctx.cwd) === realpathSync.native(cwd);
	} catch {
		return false;
	}
}

/** Resolve a live working directory for subprocess spawns and path resolution when `cwd` was deleted. */
export function resolveWorkingDirectory(preferred?: string): string {
	if (preferred !== undefined && isExistingDirectory(preferred)) {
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
		if (candidate !== undefined && isExistingDirectory(candidate)) {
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

/**
 * Resolve a selected working directory without falling back to another directory when it is
 * missing. A relative path is anchored to the live process cwd only; a deleted process cwd leaves
 * the relative path unresolved so callers fail explicitly.
 */
export function resolveSelectedWorkingDirectory(cwd: string): string {
	if (cwd.length === 0) {
		return cwd;
	}
	if (isAbsolute(cwd)) {
		if (!hasParentSegment(cwd)) {
			return resolve(cwd);
		}
		return resolvePhysicalParentPath(cwd) ?? cwd;
	}
	const current = safeProcessCwd();
	if (current === undefined) {
		return cwd;
	}
	if (!hasParentSegment(cwd)) {
		return resolve(current, cwd);
	}
	const targetPath = joinRawPath(current, cwd);
	return resolvePhysicalParentPath(targetPath) ?? targetPath;
}

/** Resolve a relative artifact path against the selected working directory, failing if it vanished. */
export function resolvePathWithinWorkingDirectory(targetPath: string, cwd: string): string {
	if (isAbsolute(targetPath)) {
		if (!hasParentSegment(targetPath)) {
			return resolve(targetPath);
		}
		const resolved = resolvePhysicalParentPath(targetPath);
		if (resolved === undefined) {
			throw new Error(`Path does not exist: ${targetPath}`);
		}
		return resolved;
	}
	const base = resolveSelectedWorkingDirectory(cwd);
	if (!isExistingDirectory(base)) {
		throw new Error(`Working directory does not exist: ${base}`);
	}
	if (!hasParentSegment(targetPath)) {
		return resolve(base, targetPath);
	}
	const inputPath = joinRawPath(base, targetPath);
	const resolved = resolvePhysicalParentPath(inputPath);
	if (resolved === undefined) {
		throw new Error(`Path does not exist: ${inputPath}`);
	}
	return resolved;
}

const PATH_SEPARATOR_PATTERN = process.platform === "win32" ? /[\\/]+/u : /\/+/u;
const TRAILING_SEPARATOR_PATTERN = process.platform === "win32" ? /[\\/]$/u : /\/$/u;

function hasParentSegment(targetPath: string): boolean {
	return targetPath.split(PATH_SEPARATOR_PATTERN).includes("..");
}

function joinRawPath(base: string, relativePath: string): string {
	const trimmed = base.replace(TRAILING_SEPARATOR_PATTERN, "");
	return `${trimmed}${sep}${relativePath}`;
}

/** Resolve `..` after resolving any symlinks in the existing prefix, preserving physical paths. */
function resolvePhysicalParentPath(inputPath: string): string | undefined {
	const root = parse(inputPath).root;
	if (root === "") {
		return resolve(inputPath);
	}
	const components = inputPath
		.slice(root.length)
		.split(PATH_SEPARATOR_PATTERN)
		.filter((component) => component.length > 0);
	let current = root;
	for (const component of components) {
		if (component === ".") {
			continue;
		}
		if (component === "..") {
			const parent = resolvePhysicalParent(current);
			if (parent === undefined) {
				return undefined;
			}
			current = parent;
			continue;
		}
		current = joinRawPath(current, component);
	}
	return current;
}

function resolvePhysicalParent(prefix: string): string | undefined {
	try {
		const physical = realpathSync(prefix);
		if (!statSync(physical).isDirectory()) {
			return undefined;
		}
		const parent = dirname(physical);
		return parent.length > 0 ? parent : physical;
	} catch {
		return undefined;
	}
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

export function expandHome(input: string): string {
	if (input === "~") {
		return homedir();
	}
	if (input.startsWith("~/")) {
		return join(homedir(), input.slice(2));
	}
	return input;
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

function parseDefaultProfile(raw: Record<string, unknown>): BrowserProfileConfig {
	const name = nonEmptyString(raw.name);
	const path = nonEmptyString(raw.path);
	return {
		...(name !== undefined ? { name } : {}),
		...(path !== undefined ? { path } : {}),
		// Only an omitted policy gets the default. Legacy "explicit-only" and typos stay opt-in.
		policy: raw.policy === undefined || raw.policy === "always" ? "always" : "opt-in",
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
		options.cwd !== undefined &&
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

function resolveConfig(
	candidatePaths: readonly string[],
	envModeRaw: string | undefined,
	read = readLayer,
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
		const layer = read(filePath);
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

/** Reuse only unchanged factory layers on the first session start. Re-evaluate trust and precedence every time. */
export function createStartupConfigLoader(env: NodeJS.ProcessEnv) {
	const layers = new Map<string, { stamp: string; layer: RawConfigLayer }>();
	let initial = true;
	function read(filePath: string): RawConfigLayer | undefined {
		let stat;
		try {
			stat = statSync(filePath, { bigint: true, throwIfNoEntry: false });
		} catch {
			return undefined;
		}
		if (!stat) {
			return undefined;
		}
		const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		const saved = layers.get(filePath);
		if (saved?.stamp === stamp) {
			return saved.layer;
		}
		const layer = readLayer(filePath);
		if (initial && layer) {
			layers.set(filePath, { stamp, layer });
		}
		return layer;
	}
	return (options: Omit<LoadConfigOptions, "env"> = {}): ResolvedConfig => {
		if (!initial && layers.size === 0) {
			return loadConfig({ ...options, env });
		}
		const config = resolveConfig(collectConfigPaths(options, env), env.PI_AGENT_BROWSER_MODE, read);
		if (!initial) {
			layers.clear();
		}
		initial = false;
		return config;
	};
}

/** Load merged config layers (global < trusted project-local < PI_AGENT_BROWSER_CONFIG). */
export function loadConfig(options: LoadConfigOptions = {}): ResolvedConfig {
	const env = options.env ?? process.env;
	const candidatePaths = collectConfigPaths(options, env);
	return resolveConfig(candidatePaths, env.PI_AGENT_BROWSER_MODE);
}
