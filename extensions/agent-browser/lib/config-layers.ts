import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
	DEFAULT_BROWSER_CONFIG,
	DEFAULT_WEB_SEARCH_CONFIG,
	mergeBrowserLayer,
	mergeWebSearchLayer,
	parseMode,
	type BrowserConfig,
	type ResolvedConfig as PortableResolvedConfig,
	type WebSearchConfig,
} from "../../../src/portable/config-shared.js";
import { nonEmptyString } from "../../../src/portable/config-sources.js";
import { isRecord } from "../../../src/portable/schemas.js";

export type {
	BrowserConfig,
	DefaultProfileConfig,
	WebSearchConfig,
} from "../../../src/portable/config-shared.js";
export { sanitizeProfileName } from "../../../src/portable/config-shared.js";

export interface ConfigLayerError {
	readonly path: string;
	readonly message: string;
}

export interface ResolvedConfig extends PortableResolvedConfig {
	readonly errors: readonly ConfigLayerError[];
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

type ReadLayerResult =
	| { readonly ok: true; readonly layer: RawConfigLayer | undefined }
	| { readonly ok: false; readonly error: string };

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

function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
	return nonEmptyString(env["HOME"]) ?? nonEmptyString(env["USERPROFILE"]) ?? homedir();
}

function isMissingFileError(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error)) {
		return false;
	}
	return error.code === "ENOENT" || error.code === "ENOTDIR";
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = nonEmptyString(env["PI_AGENT_BROWSER_GLOBAL_CONFIG"]);
	if (override !== undefined) {
		return resolvePathSafe(expandHome(override, env));
	}
	return join(resolveHomeDir(env), ".pi", "config", "pi-agent-browser-native", "config.json");
}

export function getProjectConfigPath(cwd: string): string {
	return join(resolvePathSafe(cwd), ".pi", "config", "pi-agent-browser-native", "config.json");
}

export function expandHome(input: string, env: NodeJS.ProcessEnv = process.env): string {
	if (input === "~") {
		return resolveHomeDir(env);
	}
	if (input.startsWith("~/") || input.startsWith("~\\")) {
		return join(resolveHomeDir(env), input.slice(2));
	}
	return input;
}

export function getSharedProfilesRoot(env: NodeJS.ProcessEnv = process.env): string {
	const override = nonEmptyString(env["PI_AGENT_BROWSER_PROFILE_ROOT"]);
	if (override !== undefined) {
		return resolvePathSafe(expandHome(override, env));
	}
	return join(resolveHomeDir(env), ".pi", "agent-browser");
}

function readLayer(filePath: string): ReadLayerResult {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) {
			return { ok: true, layer: undefined };
		}
		return {
			ok: false,
			error: `cannot read (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false, error: "invalid JSON" };
	}
	if (!isRecord(parsed)) {
		return { ok: false, error: "expected a JSON object" };
	}
	return { ok: true, layer: parsed };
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
	const explicitOverride = nonEmptyString(env["PI_AGENT_BROWSER_CONFIG"]);
	if (explicitOverride !== undefined) {
		const explicitPath = resolvePathSafe(expandHome(explicitOverride, env));
		if (explicitPath !== candidatePaths.at(-1)) {
			candidatePaths.push(explicitPath);
		}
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
	read: (filePath: string) => ReadLayerResult = readLayer,
): ResolvedConfig {
	let browser: BrowserConfig = DEFAULT_BROWSER_CONFIG;
	let webSearch: WebSearchConfig = DEFAULT_WEB_SEARCH_CONFIG;
	const sources: string[] = [];
	const errors: ConfigLayerError[] = [];

	for (const filePath of candidatePaths) {
		const result = read(filePath);
		if (!result.ok) {
			errors.push({ path: filePath, message: result.error });
			continue;
		}
		const layer = result.layer;
		if (layer === undefined) {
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

	return { browser, webSearch, sources, errors };
}

/** Reuse only unchanged factory layers on the first session start. Re-evaluate trust and precedence every time. */
export function createStartupConfigLoader(env: NodeJS.ProcessEnv) {
	const layers = new Map<string, { stamp: string; result: ReadLayerResult }>();
	let initial = true;
	function read(filePath: string): ReadLayerResult {
		let stat;
		try {
			stat = statSync(filePath, { bigint: true, throwIfNoEntry: false });
		} catch (error) {
			if (isMissingFileError(error)) {
				return { ok: true, layer: undefined };
			}
			return {
				ok: false,
				error: `cannot read (${error instanceof Error ? error.message : String(error)})`,
			};
		}
		if (stat === undefined) {
			return { ok: true, layer: undefined };
		}
		const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		const saved = layers.get(filePath);
		if (saved?.stamp === stamp) {
			return saved.result;
		}
		const result = readLayer(filePath);
		if (initial && result.ok && result.layer !== undefined) {
			layers.set(filePath, { stamp, result });
		}
		return result;
	}
	return (options: Omit<LoadConfigOptions, "env"> = {}): ResolvedConfig => {
		if (!initial && layers.size === 0) {
			return loadConfig({ ...options, env });
		}
		const config = resolveConfig(
			collectConfigPaths(options, env),
			env["PI_AGENT_BROWSER_MODE"],
			read,
		);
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
	return resolveConfig(candidatePaths, env["PI_AGENT_BROWSER_MODE"]);
}
