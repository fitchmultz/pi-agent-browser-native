import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import {
	accessSync,
	closeSync,
	constants,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { writeStringAtomically } from "./atomic-write.js";
import { isLiveSystemBrowserDir as isLiveSystemBrowserDirPath } from "../../../src/portable/config-shared.js";
import {
	expandHome,
	getSharedProfilesRoot,
	resolvePathSafe,
	resolveWorkingDirectory,
	sanitizeProfileName,
	type BrowserConfig,
	type ResolvedConfig,
} from "./config-layers.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
export {
	expandHome,
	getGlobalConfigPath,
	getProjectConfigPath,
	getSharedProfilesRoot,
	isExistingDirectory,
	loadConfig,
	resolveNativePath,
	resolvePathSafe,
	resolvePathWithinWorkingDirectory,
	resolveSelectedWorkingDirectory,
	resolveWorkingDirectory,
	safeProcessCwd,
	sanitizeProfileName,
	type BrowserConfig,
	type ConfigLayerError,
	type LoadConfigOptions,
	type ResolvedConfig,
	type WebSearchConfig,
} from "./config-layers.js";
import { detectWindowsBrowser } from "../../../scripts/windows-paths.mjs";
import {
	CONFIG_KEY_SPECS,
	CONFIG_PRECEDENCE_LAYERS,
	CONFIG_SECRET_SYNTAX,
	formatConfigKeysReference,
	getConfigKeySpec,
	parseConfigCliValue,
	validateConfigValue,
	type ConfigEnvRelation,
	type ConfigKeySpec,
	type ConfigValueKind,
} from "./config-keys.js";
import {
	DEFAULT_IDLE_TIMEOUT_MS,
	VALID_BROWSER_MODES,
	VALID_PROFILE_POLICIES,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
	type BrowserMode,
	type ExaSearchType,
	type ProfilePolicy,
	type WebSearchProvider,
} from "../../../src/portable/config-keys.js";
import { resolveCommandSecret, resolveCommandSecretAsync } from "./config-secrets.js";
import {
	nonEmptyString,
	resolveSecretDescriptor,
	validateSecretSourceSyntax,
} from "../../../src/portable/config-sources.js";

export { hasConfiguredSecretSource } from "../../../src/portable/config-sources.js";
export {
	clearSecretCache,
	getSecretSourceState,
	isUncachedCommandSecret,
	type SecretSourceState,
} from "./config-secrets.js";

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

const SECRET_COMMAND_TIMEOUT_MS = 10_000;
const SECRET_COMMAND_MAX_STDOUT_BYTES = 1024 * 1024;

function runShellSecretCommand(
	command: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<string> {
	return new Promise<string>((resolvePromise, rejectPromise) => {
		const child = spawn(command, {
			shell: true,
			cwd: resolveWorkingDirectory(),
			env,
			signal,
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let settled = false;
		const cleanup = (terminate: boolean): void => {
			clearTimeout(timer);
			abortListener[Symbol.dispose]();
			child.stdout.off("data", onData);
			child.off("close", onClose);
			if (terminate) {
				child.stdout.destroy();
				if (child.exitCode === null && child.signalCode === null) {
					child.kill();
				}
			}
		};
		const finish = (error: Error | undefined, stdout?: string): void => {
			if (settled) {
				return;
			}
			settled = true;
			chunks.length = 0;
			cleanup(error !== undefined);
			if (error !== undefined) {
				rejectPromise(error);
				return;
			}
			resolvePromise(stdout ?? "");
		};
		const onData = (chunk: Buffer): void => {
			if (settled) {
				return;
			}
			totalBytes += chunk.length;
			if (totalBytes > SECRET_COMMAND_MAX_STDOUT_BYTES) {
				finish(
					new Error(
						`Secret command stdout exceeded maxBuffer (${SECRET_COMMAND_MAX_STDOUT_BYTES} bytes).`,
					),
				);
				return;
			}
			chunks.push(chunk);
		};
		const onError = (error: Error): void => {
			finish(new Error(error.message, { cause: error }));
		};
		const onClose = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
			if (code === 0 && exitSignal === null) {
				const output = Buffer.concat(chunks, totalBytes).toString("utf8");
				finish(undefined, output);
				return;
			}
			const reason =
				exitSignal !== null ? `signal ${exitSignal}` : `exit code ${String(code ?? "unknown")}`;
			finish(new Error(`Secret command failed (${reason}).`));
		};
		const abortListener = addAbortListener(signal, () => {
			finish(new Error("Secret command aborted.", { cause: signal.reason }));
		});
		const timer = setTimeout(() => {
			finish(new Error(`Secret command timed out after ${SECRET_COMMAND_TIMEOUT_MS}ms.`));
		}, SECRET_COMMAND_TIMEOUT_MS);
		timer.unref();
		child.stdout.on("error", () => undefined);
		child.stdout.on("data", onData);
		child.on("error", onError);
		child.on("close", onClose);
	});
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
	return (
		isLiveSystemBrowserDirPath(dirPath) ||
		isLiveSystemBrowserDirPath(absolute) ||
		isLiveSystemBrowserDirPath(canonicalizeExistingAncestor(absolute))
	);
}

export function assertIsolatedProfileDir(
	dir: string,
	defaultDir = join(getSharedProfilesRoot(), "profile"),
): void {
	const absolute = resolvePathSafe(dir);
	if (
		isLiveSystemBrowserDirPath(absolute) ||
		isLiveSystemBrowserDirPath(canonicalizeExistingAncestor(absolute))
	) {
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
	const configuredDir = nonEmptyString(config.sharedProfileDir);
	const dir =
		configuredDir !== undefined ? resolvePathSafe(expandHome(configuredDir, env)) : defaultDir;
	assertIsolatedProfileDir(dir, defaultDir);
	return buildDefaultOrCustomSharedProfile(dir, defaultDir);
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

function isExecutableRegularFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) {
			return false;
		}
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function isUsableUnixBrowserBinary(candidate: string): boolean {
	return isExecutableRegularFile(candidate) && !isSnapWrappedExecutable(candidate);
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
		return DARWIN_BROWSER_CANDIDATES.find((candidate) => isExecutableRegularFile(candidate));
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
	return resolveCommandSecret(descriptor.command, env, () =>
		execSync(descriptor.command, {
			cwd: resolveWorkingDirectory(),
			encoding: "utf8",
			timeout: 10_000,
			env,
			stdio: ["ignore", "pipe", "ignore"],
		}),
	);
}

/** Async, signal-aware secret resolver so `!command` credentials never block the event loop or ignore aborts. */
export async function resolveSecretValueAsync(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
	signal?: AbortSignal,
): Promise<string | undefined> {
	signal?.throwIfAborted();
	const descriptor = resolveSecretDescriptor(configured, fallbackEnvName, env);
	if (descriptor.kind === "value") {
		return descriptor.value;
	}
	return resolveCommandSecretAsync(descriptor.command, env, signal, (sharedSignal) =>
		runShellSecretCommand(descriptor.command, env, sharedSignal),
	);
}

type ConfigRootReadResult =
	| { readonly ok: true; readonly exists: boolean; readonly root: Record<string, unknown> }
	| { readonly ok: false; readonly error: string };

function isMissingFileError(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error)) {
		return false;
	}
	return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function readOrInitConfigRoot(filePath: string): ConfigRootReadResult {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) {
			return { ok: true, exists: false, root: { version: 1 } };
		}
		return {
			ok: false,
			error: `Cannot read config file ${filePath}: ${error instanceof Error ? error.message : String(error)}.`,
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			ok: false,
			error: `Malformed config file ${filePath}: invalid JSON. Fix or remove the file before writing config.`,
		};
	}
	if (!isRecord(parsed)) {
		return {
			ok: false,
			error: `Malformed config file ${filePath}: expected a JSON object. Fix or remove the file before writing config.`,
		};
	}
	const root = { ...parsed };
	if (root.version === undefined) {
		root.version = 1;
	}
	return { ok: true, exists: true, root };
}

function writeConfigFile(filePath: string, root: Record<string, unknown>): void {
	const content = `${JSON.stringify(root, null, 2)}\n`;
	if (lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
		writeFileSync(filePath, content, { mode: 0o600 });
		return;
	}
	writeStringAtomically(filePath, content);
}

function unsetInConfigRoot(root: Record<string, unknown>, segments: readonly string[]): boolean {
	const ancestors: Array<{ readonly parent: Record<string, unknown>; readonly key: string }> = [];
	let cursor: Record<string, unknown> = root;
	for (const seg of segments.slice(0, -1)) {
		const existing = cursor[seg];
		if (!isRecord(existing)) {
			return false;
		}
		ancestors.push({ parent: cursor, key: seg });
		cursor = existing;
	}
	const last = segments.at(-1);
	if (last === undefined || !Object.hasOwn(cursor, last)) {
		return false;
	}
	delete cursor[last];
	for (let i = ancestors.length - 1; i >= 0; i--) {
		const entry = ancestors[i];
		if (entry === undefined) {
			break;
		}
		const child = entry.parent[entry.key];
		if (isRecord(child) && Object.keys(child).length === 0) {
			delete entry.parent[entry.key];
		} else {
			break;
		}
	}
	return true;
}

function setInConfigRoot(
	root: Record<string, unknown>,
	segments: readonly string[],
	value: unknown,
): boolean {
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
		return false;
	}
	cursor[last] = value;
	return true;
}

/** Mutate a single dotted config key (e.g. `browser.mode` or `webSearch.defaultSearchType`). */
export function setConfigKey(filePath: string, dottedKey: string, value: unknown): void {
	validateConfigValue(dottedKey, value);
	const segments = dottedKey.split(".").filter((s) => s.length > 0);
	if (value === undefined) {
		const read = readOrInitConfigRoot(filePath);
		if (!read.ok) {
			throw new Error(read.error);
		}
		if (!read.exists) {
			return;
		}
		if (unsetInConfigRoot(read.root, segments)) {
			writeConfigFile(filePath, read.root);
		}
		return;
	}
	const spec = getConfigKeySpec(dottedKey);
	if (spec.kind === "secret" && typeof value === "string") {
		const problem = validateSecretSourceSyntax(value);
		if (problem !== undefined) {
			throw new Error(problem);
		}
	}
	let persistedValue = value;
	if (
		(dottedKey === "browser.sharedProfileDir" || dottedKey === "browser.defaultProfile.path") &&
		typeof value === "string"
	) {
		const trimmed = value.trim();
		assertIsolatedProfileDir(expandHome(trimmed));
		persistedValue = trimmed;
	}
	const read = readOrInitConfigRoot(filePath);
	if (!read.ok) {
		throw new Error(read.error);
	}
	if (setInConfigRoot(read.root, segments, persistedValue)) {
		writeConfigFile(filePath, read.root);
	}
}

export function unsetConfigKey(filePath: string, dottedKey: string): void {
	setConfigKey(filePath, dottedKey, undefined);
}

export function formatRedactedConfig(config: ResolvedConfig): Record<string, unknown> {
	const exaApiKey = nonEmptyString(config.webSearch.exaApiKey);
	const braveApiKey = nonEmptyString(config.webSearch.braveApiKey);
	return {
		sources: config.sources,
		configErrors: config.errors,
		browser: config.browser,
		webSearch: {
			enabled: config.webSearch.enabled,
			preferredProvider: config.webSearch.preferredProvider,
			defaultSearchType: config.webSearch.defaultSearchType,
			exaApiKey: exaApiKey !== undefined ? redactKeySource(exaApiKey) : null,
			braveApiKey: braveApiKey !== undefined ? redactKeySource(braveApiKey) : null,
		},
	};
}

function redactKeySource(source: string): string {
	if (source.startsWith("$") || source.startsWith("!")) {
		return source;
	}
	return "[REDACTED literal]";
}
