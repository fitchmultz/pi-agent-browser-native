/**
 * Pure upstream `agent-browser` 0.45.0 launch-flag parity helpers for direct browser spawns:
 * - Linux container/root `--no-sandbox` and 256 MiB available `/dev/shm` guards (`chrome.rs`).
 * - Trusted `~/.agent-browser/config.json` / explicit `AGENT_BROWSER_CONFIG` loading with
 *   upstream's `PROJECT_CONFIG_ALLOWED_KEYS` boundary on untrusted `<cwd>/agent-browser.json`.
 * - Upstream `split_launch_args` / `push_launch_arg` splitting and `HTTP(S)_PROXY`/`ALL_PROXY`
 *   fallback, bypass precedence, trailing-slash normalization, and credential stripping.
 */
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import { expandHome, resolveNativePath, resolveWorkingDirectory } from "./config.js";

export interface UpstreamLaunchFlagsResult {
	readonly flags: string[];
	readonly hasProxyAuth: boolean;
}

export interface UpstreamLaunchState extends UpstreamLaunchFlagsResult {
	readonly executablePath?: string;
	readonly requiresAgentBrowser: boolean;
}

interface UpstreamLaunchConfig {
	readonly args?: string[];
	readonly proxy?: string;
	readonly proxyBypass?: string;
	readonly userAgent?: string;
	readonly ignoreHttpsErrors?: boolean;
	readonly namespace?: string;
	readonly executablePath?: string;
}

interface LoadedUpstreamConfig {
	readonly config: UpstreamLaunchConfig;
	readonly requiresAgentBrowser: boolean;
}

const MIN_DEV_SHM_AVAILABLE_BYTES = 256 * 1024 * 1024;

function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string | undefined {
	for (const value of values) {
		if (value !== undefined && value.trim().length > 0) {
			return value.trim();
		}
	}
	return undefined;
}

function readProc1Cgroup(): string | undefined {
	try {
		return readFileSync("/proc/1/cgroup", "utf8");
	} catch {
		return undefined;
	}
}

function detectDevShmAvailableBytes(override: number | null | undefined): number | undefined {
	if (override !== undefined) {
		return override ?? undefined;
	}
	try {
		const stats = statfsSync("/dev/shm");
		return stats.bavail * stats.bsize;
	} catch {
		return undefined;
	}
}

function hasContainerEnvironment(
	env: NodeJS.ProcessEnv,
	hasContainerMarker: boolean | undefined,
	proc1Cgroup: string | null | undefined,
): boolean {
	const cgroupText = proc1Cgroup === undefined ? readProc1Cgroup() : (proc1Cgroup ?? undefined);
	const hasCgroup =
		cgroupText !== undefined &&
		(cgroupText.includes("docker") ||
			cgroupText.includes("kubepods") ||
			cgroupText.includes("lxc"));
	const hasMarker =
		hasContainerMarker ??
		(existsSync("/.dockerenv") ||
			existsSync("/run/.containerenv") ||
			hasText(env["KUBERNETES_SERVICE_HOST"]));
	return hasMarker || hasCgroup;
}

function resolveLinuxEuid(override: number | undefined): number | undefined {
	if (override !== undefined) {
		return override;
	}
	return typeof process.geteuid === "function" ? process.geteuid() : undefined;
}

function needsDevShmDisableFlag(
	override: number | null | undefined,
	shouldDisableSandbox: boolean,
): boolean {
	const available = detectDevShmAvailableBytes(override);
	return available !== undefined ? available < MIN_DEV_SHM_AVAILABLE_BYTES : shouldDisableSandbox;
}

interface LinuxContainerProbe {
	readonly platform?: NodeJS.Platform;
	readonly euid?: number;
	readonly hasContainerMarker?: boolean;
	readonly proc1Cgroup?: string | null;
	readonly devShmAvailableBytes?: number | null;
}

function shouldDisableLinuxSandbox(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	probe: LinuxContainerProbe,
): boolean {
	return (
		platform === "android" ||
		resolveLinuxEuid(probe.euid) === 0 ||
		hasText(env["CI"]) ||
		hasContainerEnvironment(env, probe.hasContainerMarker, probe.proc1Cgroup)
	);
}

/**
 * Mirror `agent-browser` 0.45.0 (`cli/src/native/cdp/chrome.rs`) Linux sandbox and `/dev/shm`
 * guards (plus Android/Termux, which uses a Linux kernel without Chrome's userns sandbox or
 * `/dev/shm`) so direct browser launches work in root, CI, containers, and Termux environments.
 */
export function buildLinuxContainerBrowserFlags(
	env: NodeJS.ProcessEnv = process.env,
	probe: LinuxContainerProbe = {},
): string[] {
	const platform = probe.platform ?? process.platform;
	if (platform !== "linux" && platform !== "android") {
		return [];
	}
	const flags: string[] = [];
	const shouldDisableSandbox = shouldDisableLinuxSandbox(platform, env, probe);
	if (shouldDisableSandbox) {
		flags.push("--no-sandbox");
	}
	if (needsDevShmDisableFlag(probe.devShmAvailableBytes, shouldDisableSandbox)) {
		flags.push("--disable-dev-shm-usage");
	}
	return flags;
}

function trimArgToken(token: string): string {
	return token.replace(/^[,\s]+|[,\s]+$/gu, "");
}

function splitArgLine(line: string, out: string[]): void {
	let current = "";
	for (let i = 0; i < line.length; i++) {
		const ch = line[i] ?? "";
		if (
			ch === "," &&
			line
				.slice(i + 1)
				.trimStart()
				.startsWith("--")
		) {
			const trimmed = trimArgToken(current);
			if (trimmed.length > 0) {
				out.push(trimmed);
			}
			current = "";
			continue;
		}
		current += ch;
	}
	const trimmed = trimArgToken(current);
	if (trimmed.length > 0) {
		out.push(trimmed);
	}
}

function splitAgentBrowserArgs(raw: string): string[] {
	const result: string[] = [];
	for (const line of raw.split(/[\r\n]+/u)) {
		splitArgLine(line, result);
	}
	return result;
}

function parseJsonArgsField(raw: unknown): string[] | undefined {
	if (typeof raw === "string" && raw.trim().length > 0) {
		return splitAgentBrowserArgs(raw);
	}
	if (!Array.isArray(raw)) {
		return undefined;
	}
	return raw
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim());
}

function readTrimmedStringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readTrustedConfigFields(parsed: Record<string, unknown>): UpstreamLaunchConfig {
	const parsedArgs = parseJsonArgsField(parsed["args"]);
	const proxy = readTrimmedStringField(parsed, "proxy");
	const proxyBypass = readTrimmedStringField(parsed, "proxyBypass");
	const executablePath = readTrimmedStringField(parsed, "executablePath");
	return {
		...(executablePath !== undefined ? { executablePath } : {}),
		...(parsedArgs !== undefined ? { args: parsedArgs } : {}),
		...(proxy !== undefined ? { proxy } : {}),
		...(proxyBypass !== undefined ? { proxyBypass } : {}),
		...(typeof parsed["ignoreHttpsErrors"] === "boolean"
			? { ignoreHttpsErrors: parsed["ignoreHttpsErrors"] }
			: {}),
	};
}

function upstreamHome(env: NodeJS.ProcessEnv): string {
	return firstNonEmpty(env["HOME"], env["USERPROFILE"]) ?? homedir();
}

function configHasDirectUnsupportedOptions(parsed: Record<string, unknown>): boolean {
	const hasNonEmptyValue = (value: unknown): boolean => {
		if (value === undefined || value === null || value === false) {
			return false;
		}
		if (typeof value === "string") {
			return value.trim().length > 0;
		}
		if (Array.isArray(value)) {
			return value.length > 0;
		}
		if (isRecord(value)) {
			return Object.keys(value).length > 0;
		}
		return true;
	};
	return [
		"caCert",
		"webgpu",
		"extensions",
		"initScripts",
		"enable",
		"allowFileAccess",
		"executablePath",
	].some((key) => hasNonEmptyValue(parsed[key]));
}

function readConfigText(path: string, strict: boolean): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (!strict) {
			return undefined;
		}
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			throw new Error(`Agent-browser config not found: ${path}`, { cause: error });
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read agent-browser config ${path}: ${message}`, { cause: error });
	}
}

function readAgentBrowserJsonConfig(
	path: string,
	projectAllowlistOnly: boolean,
	strict = false,
): LoadedUpstreamConfig {
	const raw = readConfigText(path, strict);
	if (raw === undefined) {
		return { config: {}, requiresAgentBrowser: false };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		if (strict) {
			throw new Error(`Invalid JSON in agent-browser config ${path}`, { cause: error });
		}
		return { config: {}, requiresAgentBrowser: false };
	}
	if (!isRecord(parsed)) {
		if (strict) {
			throw new Error(`Agent-browser config ${path} must contain a JSON object.`);
		}
		return { config: {}, requiresAgentBrowser: false };
	}
	const userAgent = readTrimmedStringField(parsed, "userAgent");
	return {
		config: {
			...(userAgent !== undefined ? { userAgent } : {}),
			...(projectAllowlistOnly
				? {}
				: {
						...readTrustedConfigFields(parsed),
						...(typeof parsed["namespace"] === "string" ? { namespace: parsed["namespace"] } : {}),
					}),
		},
		requiresAgentBrowser: !projectAllowlistOnly && configHasDirectUnsupportedOptions(parsed),
	};
}

function mergeUpstreamConfigLayers(
	env: NodeJS.ProcessEnv,
	cwd: string | undefined,
): LoadedUpstreamConfig {
	const explicitConfig = firstNonEmpty(env["AGENT_BROWSER_CONFIG"]);
	if (explicitConfig !== undefined) {
		const path = resolveNativePath(expandHome(explicitConfig), cwd ?? resolveWorkingDirectory());
		return readAgentBrowserJsonConfig(path, false, true);
	}
	const homeLayer = readAgentBrowserJsonConfig(
		join(upstreamHome(env), ".agent-browser", "config.json"),
		false,
	);
	const projectLayer = hasText(cwd)
		? readAgentBrowserJsonConfig(join(cwd, "agent-browser.json"), true)
		: { config: {}, requiresAgentBrowser: false };
	return {
		config: { ...homeLayer.config, ...projectLayer.config },
		requiresAgentBrowser: homeLayer.requiresAgentBrowser,
	};
}

export function upstreamExecutablePath(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
	return mergeUpstreamConfigLayers(env, cwd).config.executablePath;
}

export function resolveUpstreamNamespace(
	env: NodeJS.ProcessEnv,
	cwd: string,
	home: string,
): string {
	if (env["AGENT_BROWSER_NAMESPACE"] !== undefined) {
		return env["AGENT_BROWSER_NAMESPACE"];
	}
	const explicit = firstNonEmpty(env["AGENT_BROWSER_CONFIG"]);
	if (explicit !== undefined) {
		const path = resolveNativePath(expandHome(explicit), cwd);
		return readAgentBrowserJsonConfig(path, false, true).config.namespace ?? "";
	}
	const path = join(home.length > 0 ? home : upstreamHome(env), ".agent-browser", "config.json");
	return readAgentBrowserJsonConfig(path, false).config.namespace ?? "";
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (value === undefined) {
		return false;
	}
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

function trimProxyTrailingSlashes(server: string): string {
	const trimmed = server.replace(/\/+$/u, "");
	return trimmed.endsWith(":") ? server : trimmed;
}

function sanitizeProxyServer(rawProxy: string): {
	readonly server: string;
	readonly hasCredentials: boolean;
} {
	const schemeIdx = rawProxy.indexOf("://");
	let prefix = "";
	let afterScheme = rawProxy;
	if (schemeIdx >= 0) {
		prefix = rawProxy.slice(0, schemeIdx + 3);
		afterScheme = rawProxy.slice(schemeIdx + 3);
	} else if (rawProxy.startsWith("//")) {
		prefix = "//";
		afterScheme = rawProxy.slice(2);
	}
	const authorityEnd = /[/?#]/u.exec(afterScheme);
	const authority = authorityEnd === null ? afterScheme : afterScheme.slice(0, authorityEnd.index);
	const atIdx = authority.lastIndexOf("@");
	if (atIdx >= 0) {
		const hostPort = authority.slice(atIdx + 1);
		return {
			server: trimProxyTrailingSlashes(`${prefix}${hostPort}`),
			hasCredentials: true,
		};
	}
	return {
		server: trimProxyTrailingSlashes(rawProxy),
		hasCredentials: false,
	};
}

function resolveProxyLaunchFlags(
	env: NodeJS.ProcessEnv,
	merged: UpstreamLaunchConfig,
): UpstreamLaunchFlagsResult {
	const rawProxy = firstNonEmpty(
		env["AGENT_BROWSER_PROXY"],
		merged.proxy,
		env["HTTP_PROXY"],
		env["http_proxy"],
		env["HTTPS_PROXY"],
		env["https_proxy"],
		env["ALL_PROXY"],
		env["all_proxy"],
	);
	if (rawProxy === undefined) {
		return { flags: [], hasProxyAuth: false };
	}
	const sanitized = sanitizeProxyServer(rawProxy);
	const hasProxyAuth =
		sanitized.hasCredentials ||
		firstNonEmpty(env["AGENT_BROWSER_PROXY_USERNAME"], env["AGENT_BROWSER_PROXY_PASSWORD"]) !==
			undefined;
	const flags = [`--proxy-server=${sanitized.server}`];
	const proxyBypass = firstNonEmpty(
		env["AGENT_BROWSER_PROXY_BYPASS"],
		merged.proxyBypass,
		env["NO_PROXY"],
		env["no_proxy"],
	);
	if (proxyBypass !== undefined) {
		flags.push(`--proxy-bypass-list=${proxyBypass}`);
	}
	return { flags, hasProxyAuth };
}

function envRequiresAgentBrowser(env: NodeJS.ProcessEnv): boolean {
	return (
		isTruthyEnvFlag(env["AGENT_BROWSER_WEBGPU"]) ||
		isTruthyEnvFlag(env["AGENT_BROWSER_ALLOW_FILE_ACCESS"]) ||
		firstNonEmpty(
			env["AGENT_BROWSER_CA_CERT"],
			env["AGENT_BROWSER_EXTENSIONS"],
			env["AGENT_BROWSER_INIT_SCRIPTS"],
			env["AGENT_BROWSER_ENABLE"],
		) !== undefined
	);
}

function computeUpstreamLaunchFlags(
	env: NodeJS.ProcessEnv,
	merged: UpstreamLaunchConfig,
): UpstreamLaunchFlagsResult {
	const proxyResult = resolveProxyLaunchFlags(env, merged);
	const flags = [...proxyResult.flags];
	const userAgent = firstNonEmpty(env["AGENT_BROWSER_USER_AGENT"], merged.userAgent);
	if (userAgent !== undefined) {
		flags.push(`--user-agent=${userAgent}`);
	}
	const ignoreHttpsErrors =
		env["AGENT_BROWSER_IGNORE_HTTPS_ERRORS"] !== undefined
			? isTruthyEnvFlag(env["AGENT_BROWSER_IGNORE_HTTPS_ERRORS"])
			: (merged.ignoreHttpsErrors ?? false);
	if (ignoreHttpsErrors) {
		flags.push("--ignore-certificate-errors");
	}
	const envArgs = firstNonEmpty(env["AGENT_BROWSER_ARGS"]);
	flags.push(...(envArgs !== undefined ? splitAgentBrowserArgs(envArgs) : (merged.args ?? [])));
	return { flags, hasProxyAuth: proxyResult.hasProxyAuth };
}

/**
 * Resolve upstream `agent-browser` launch flags, proxy auth status, executable override, and
 * delegation requirements in a single config-layer read pass.
 */
export function resolveUpstreamLaunchState(
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): UpstreamLaunchState {
	const loaded = mergeUpstreamConfigLayers(env, cwd);
	const { flags, hasProxyAuth } = computeUpstreamLaunchFlags(env, loaded.config);
	return {
		flags,
		hasProxyAuth,
		requiresAgentBrowser: envRequiresAgentBrowser(env) || loaded.requiresAgentBrowser,
		...(loaded.config.executablePath !== undefined
			? { executablePath: loaded.config.executablePath }
			: {}),
	};
}

/**
 * Resolve upstream `agent-browser` launch configuration for direct browser spawns, matching
 * `agent-browser` 0.45.0 (`cli/src/flags.rs`) precedence and security boundaries.
 */
export function resolveUpstreamLaunchFlags(
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): UpstreamLaunchFlagsResult {
	const { config: merged } = mergeUpstreamConfigLayers(env, cwd);
	return computeUpstreamLaunchFlags(env, merged);
}

export function upstreamLaunchRequiresAgentBrowser(
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): boolean {
	if (envRequiresAgentBrowser(env)) {
		return true;
	}
	return mergeUpstreamConfigLayers(env, cwd).requiresAgentBrowser;
}

export function buildUpstreamLaunchFlags(
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): string[] {
	return resolveUpstreamLaunchFlags(env, cwd).flags;
}
