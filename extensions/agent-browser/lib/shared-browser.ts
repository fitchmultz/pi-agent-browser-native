import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statfsSync,
	statSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	closeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	getSharedProfilesRoot,
	resolveSharedProfileDir,
} from "./config.js";
import { DEFAULT_TIMEOUT_MS, runAgentBrowser, withBackgroundEnv } from "./process.js";

interface HostEndpoint {
	readonly port: number;
	readonly browserId?: string;
}

export interface SharedHostInfo extends HostEndpoint {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

interface AttachedSessionRecord extends HostEndpoint {
	readonly pid?: number;
	readonly targetId?: string;
	readonly owners: number[];
}

interface ProcessMarkerRecord {
	readonly pid: number;
	readonly port?: number;
	readonly browserId?: string;
	readonly executablePath?: string;
}

/**
 * Persistent shared browser orchestration.
 *
 * Why direct browser launches are used when a local Brave/Chrome/Chromium binary is available:
 * `agent-browser` 0.45.0 (`cli/src/native/cdp/chrome.rs`) unconditionally injects
 * `--remote-debugging-port=0` (sets `navigator.webdriver = true`, rejected by Google Sign-In),
 * `--disable-sync`, `--password-store=basic`, and `--use-mock-keychain`. Cookies written with the
 * real OS keychain during a clean sign-in cannot be decrypted if the headless host later launches
 * with `--use-mock-keychain`. Launching both `/browser-auth` (stock browser, no CDP) and the
 * default (`idleTimeoutMs === 0`) persistent headless host directly keeps both on the real OS
 * keychain with zero Keychain prompts on signed macOS Chrome/Brave bundles. Positive
 * `browser.idleTimeoutMs` delegates headless host lifecycle to `agent-browser --idle-timeout`
 * rather than adding a custom idle-watchdog daemon.
 */

const LOCK_POLL_MS = 100;
/** Localhost loopback TCP connect/refuse settles in <5ms; 1s absorbs cold CI startup jitter. */
const CDP_PROBE_TIMEOUT_MS = 1_000;
/** Match `ensureSharedHost`'s 30s upstream launch budget for cold browser startup on slower CI VMs. */
const DIRECT_HOST_READY_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
/** Match `shared-browser`'s existing 5s host-close grace window for graceful profile flush. */
const PROCESS_EXIT_TIMEOUT_MS = 5_000;
const CDP_CLOSE_TIMEOUT_MS = 3_000;

function readEndpoint(profileDir: string): HostEndpoint | undefined {
	const portFile = join(profileDir, "DevToolsActivePort");
	if (!existsSync(portFile)) {
		return undefined;
	}
	try {
		const [firstLine, browserId] = readFileSync(portFile, "utf8").trim().split(/\r?\n/u);
		if (!firstLine) {
			return undefined;
		}
		const port = Number.parseInt(firstLine, 10);
		return Number.isInteger(port) && port > 0 && port <= 65_535
			? { port, ...(browserId ? { browserId } : {}) }
			: undefined;
	} catch {
		return undefined;
	}
}

/** Fast loopback probe (~1 ms) to confirm the shared browser CDP endpoint is actually serving. */
export async function probeCdpPort(port: number): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
		});
		await response.body?.cancel();
		return response.ok;
	} catch {
		return false;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (getErrorCode(error) === "ESRCH") return false;
		if (getErrorCode(error) === "EPERM") return true;
		throw error;
	}
}

function isLockStale(lockPath: string): boolean {
	try {
		const content = readFileSync(lockPath, "utf8").trim();
		const pid = Number(content);
		// A competing process may not have published its PID yet.
		return Number.isInteger(pid) && pid > 0
			? !isProcessAlive(pid)
			: Date.now() - statSync(lockPath).mtimeMs > 2_000;
	} catch {
		return false;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolvePromise) => {
		// Keep timer ref'd so standalone CLI top-level `await` cannot exit 13 mid-poll.
		setTimeout(resolvePromise, ms);
	});
}

async function acquireLockFile(lockPath: string, deadline: number): Promise<void> {
	try {
		const fd = openSync(lockPath, "wx", 0o600);
		writeFileSync(fd, `${process.pid}\n`);
		closeSync(fd);
		return;
	} catch (error) {
		if (getErrorCode(error) !== "EEXIST") {
			throw error;
		}
		if (isLockStale(lockPath)) {
			try {
				unlinkSync(lockPath);
			} catch {
				// Another process beat us to removing the stale lock.
			}
			return acquireLockFile(lockPath, deadline);
		}
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for shared browser startup lock (${lockPath}).`, {
				cause: error,
			});
		}
		await sleep(LOCK_POLL_MS);
		return acquireLockFile(lockPath, deadline);
	}
}

async function withProfileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	await acquireLockFile(lockPath, Date.now() + DEFAULT_TIMEOUT_MS);
	try {
		return await fn();
	} finally {
		try {
			unlinkSync(lockPath);
		} catch {
			// Ignore if already cleaned up.
		}
	}
}

function resolveExecutable(config: BrowserConfig, env: NodeJS.ProcessEnv): string | undefined {
	if (config.executablePath && config.executablePath.length > 0) {
		return config.executablePath;
	}
	return detectPreferredBrowserExecutable(env);
}

/**
 * Resolve a local browser executable for direct spawning (clean no-CDP sign-in and real-keychain
 * persistent host). Returns undefined when no local browser binary exists on disk (e.g. relying
 * on `agent-browser`'s managed browser binary).
 */
function resolveDirectBrowserExecutable(
	config: BrowserConfig,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (config.executablePath && config.executablePath.length > 0) {
		if (!existsSync(config.executablePath)) {
			throw new Error(`Configured browser executable not found: ${config.executablePath}`);
		}
		return config.executablePath;
	}
	if (env.AGENT_BROWSER_EXECUTABLE_PATH && env.AGENT_BROWSER_EXECUTABLE_PATH.length > 0) {
		return existsSync(env.AGENT_BROWSER_EXECUTABLE_PATH)
			? env.AGENT_BROWSER_EXECUTABLE_PATH
			: undefined;
	}
	return detectPreferredBrowserExecutable(env);
}

const MIN_DEV_SHM_AVAILABLE_BYTES = 256 * 1024 * 1024;

function readProc1Cgroup(): string | undefined {
	try {
		return readFileSync("/proc/1/cgroup", "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Mirror `agent-browser` 0.45.0 (`cli/src/native/cdp/chrome.rs`) Linux sandbox and `/dev/shm`
 * guards so direct browser launches work in root, CI, Docker/Podman/Kubernetes/LXC, and small or
 * uninspectable `/dev/shm` environments.
 */
export function buildLinuxContainerBrowserFlags(
	env: NodeJS.ProcessEnv = process.env,
	probe: {
		readonly platform?: NodeJS.Platform;
		readonly euid?: number;
		readonly hasContainerMarker?: boolean;
		readonly proc1Cgroup?: string | null;
		readonly devShmAvailableBytes?: number | null;
	} = {},
): string[] {
	const platform = probe.platform ?? process.platform;
	if (platform !== "linux") {
		return [];
	}
	const flags: string[] = [];
	const euid =
		probe.euid ?? (typeof process.geteuid === "function" ? process.geteuid() : undefined);
	const cgroupText =
		probe.proc1Cgroup === undefined ? readProc1Cgroup() : (probe.proc1Cgroup ?? undefined);
	const hasContainerCgroup =
		cgroupText !== undefined &&
		(cgroupText.includes("docker") ||
			cgroupText.includes("kubepods") ||
			cgroupText.includes("lxc"));
	const inContainer =
		(probe.hasContainerMarker ??
			(existsSync("/.dockerenv") ||
				existsSync("/run/.containerenv") ||
				Boolean(env.KUBERNETES_SERVICE_HOST))) ||
		hasContainerCgroup;
	const shouldDisableSandbox = euid === 0 || Boolean(env.CI) || inContainer;
	if (shouldDisableSandbox) {
		flags.push("--no-sandbox");
	}
	let devShmAvailableBytes: number | undefined;
	if (probe.devShmAvailableBytes !== undefined) {
		devShmAvailableBytes = probe.devShmAvailableBytes ?? undefined;
	} else {
		try {
			const stats = statfsSync("/dev/shm");
			devShmAvailableBytes = stats.bavail * stats.bsize;
		} catch {
			devShmAvailableBytes = undefined;
		}
	}
	if (
		devShmAvailableBytes !== undefined
			? devShmAvailableBytes < MIN_DEV_SHM_AVAILABLE_BYTES
			: shouldDisableSandbox
	) {
		flags.push("--disable-dev-shm-usage");
	}
	return flags;
}

/**
 * Port of `agent-browser` 0.45.0 (`cli/src/flags.rs` `split_launch_args` + `push_launch_arg`):
 * `\n` and `\r` always split; commas split only when the next non-space characters start with `--`;
 * each resulting token trims leading/trailing commas and whitespace.
 */
function trimArgToken(token: string): string {
	return token.replace(/^[,\s]+|[,\s]+$/gu, "");
}

function splitAgentBrowserArgs(raw: string): string[] {
	const result: string[] = [];
	for (const line of raw.split(/[\r\n]+/u)) {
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
					result.push(trimmed);
				}
				current = "";
				continue;
			}
			current += ch;
		}
		const trimmed = trimArgToken(current);
		if (trimmed.length > 0) {
			result.push(trimmed);
		}
	}
	return result;
}

interface UpstreamLaunchConfig {
	args?: string[];
	proxy?: string;
	proxyBypass?: string;
	userAgent?: string;
	ignoreHttpsErrors?: boolean;
}

/**
 * Read an `agent-browser` JSON config file. When `projectAllowlistOnly` is true (automatic
 * `<cwd>/agent-browser.json` discovery), honor upstream's `PROJECT_CONFIG_ALLOWED_KEYS` trust
 * boundary and ignore launch-sensitive keys (`args`, `proxy`, `proxyBypass`, `ignoreHttpsErrors`).
 */
function readAgentBrowserJsonConfig(
	path: string,
	projectAllowlistOnly: boolean,
): UpstreamLaunchConfig {
	if (!existsSync(path)) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed)) {
			return {};
		}
		const out: UpstreamLaunchConfig = {};
		if (typeof parsed.userAgent === "string" && parsed.userAgent.trim().length > 0) {
			out.userAgent = parsed.userAgent.trim();
		}
		if (projectAllowlistOnly) {
			return out;
		}
		if (typeof parsed.args === "string" && parsed.args.trim().length > 0) {
			out.args = splitAgentBrowserArgs(parsed.args);
		} else if (Array.isArray(parsed.args)) {
			out.args = parsed.args
				.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				.map((item) => item.trim());
		}
		if (typeof parsed.proxy === "string" && parsed.proxy.trim().length > 0) {
			out.proxy = parsed.proxy.trim();
		}
		if (typeof parsed.proxyBypass === "string" && parsed.proxyBypass.trim().length > 0) {
			out.proxyBypass = parsed.proxyBypass.trim();
		}
		if (typeof parsed.ignoreHttpsErrors === "boolean") {
			out.ignoreHttpsErrors = parsed.ignoreHttpsErrors;
		}
		return out;
	} catch {
		return {};
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) {
		return false;
	}
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string | undefined {
	for (const value of values) {
		if (value && value.trim().length > 0) {
			return value.trim();
		}
	}
	return undefined;
}

function trimProxyTrailingSlashes(server: string): string {
	const trimmed = server.replace(/\/+$/u, "");
	return trimmed.endsWith(":") ? server : trimmed;
}

/**
 * String-based proxy sanitizer matching `agent-browser` 0.45.0 (`cli/src/session_settings/proxy.rs`
 * + `cli/src/native/cdp/chrome.rs`): strips embedded userinfo even when the port/host fails strict
 * `new URL()` parsing so credentials never appear in browser argv, and trims trailing slashes so
 * Chromium does not fail with `net::ERR_NO_SUPPORTED_PROXIES`.
 */
function sanitizeProxyServer(rawProxy: string): {
	readonly server: string;
	readonly hasCredentials: boolean;
} {
	const schemeIdx = rawProxy.indexOf("://");
	const scheme = schemeIdx >= 0 ? rawProxy.slice(0, schemeIdx + 3) : "";
	const afterScheme = schemeIdx >= 0 ? rawProxy.slice(schemeIdx + 3) : rawProxy;
	const slashIdx = afterScheme.indexOf("/");
	const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
	const atIdx = authority.lastIndexOf("@");
	if (atIdx >= 0) {
		const hostAndRest = afterScheme.slice(atIdx + 1);
		return {
			server: trimProxyTrailingSlashes(`${scheme}${hostAndRest}`),
			hasCredentials: true,
		};
	}
	return {
		server: trimProxyTrailingSlashes(rawProxy),
		hasCredentials: false,
	};
}

export interface UpstreamLaunchFlagsResult {
	readonly flags: string[];
	readonly hasProxyAuth: boolean;
}

/**
 * Resolve upstream `agent-browser` launch configuration for direct browser spawns, matching
 * `agent-browser` 0.45.0 (`cli/src/flags.rs`) precedence and security boundaries:
 * - Explicit `AGENT_BROWSER_CONFIG` replaces automatic discovery (does not merge home/project).
 * - Automatic `<cwd>/agent-browser.json` is untrusted for `args`/`proxy`/`proxyBypass`/`ignoreHttpsErrors`.
 * - Proxy falls back to `HTTP(S)_PROXY`/`ALL_PROXY` (upper/lower); bypass follows
 *   `AGENT_BROWSER_PROXY_BYPASS` -> config `proxyBypass` -> `NO_PROXY` -> `no_proxy`.
 * - Proxy credentials are never placed into browser argv (`hasProxyAuth` signals callers to
 *   delegate headless hosts to `agent-browser`'s CDP proxy-auth daemon).
 */
export function resolveUpstreamLaunchFlags(
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): UpstreamLaunchFlagsResult {
	const layers: UpstreamLaunchConfig[] = [];
	const explicitConfig = firstNonEmpty(env.AGENT_BROWSER_CONFIG);
	if (explicitConfig) {
		layers.push(readAgentBrowserJsonConfig(explicitConfig, false));
	} else {
		if (env.HOME) {
			layers.push(
				readAgentBrowserJsonConfig(join(env.HOME, ".agent-browser", "config.json"), false),
			);
		}
		if (cwd) {
			layers.push(readAgentBrowserJsonConfig(join(cwd, "agent-browser.json"), true));
		}
	}
	const merged: UpstreamLaunchConfig = {};
	for (const layer of layers) {
		if (layer.args !== undefined) merged.args = layer.args;
		if (layer.proxy !== undefined) merged.proxy = layer.proxy;
		if (layer.proxyBypass !== undefined) merged.proxyBypass = layer.proxyBypass;
		if (layer.userAgent !== undefined) merged.userAgent = layer.userAgent;
		if (layer.ignoreHttpsErrors !== undefined) merged.ignoreHttpsErrors = layer.ignoreHttpsErrors;
	}

	const rawProxy = firstNonEmpty(
		env.AGENT_BROWSER_PROXY,
		merged.proxy,
		env.HTTP_PROXY,
		env.http_proxy,
		env.HTTPS_PROXY,
		env.https_proxy,
		env.ALL_PROXY,
		env.all_proxy,
	);
	const proxyBypass = firstNonEmpty(
		env.AGENT_BROWSER_PROXY_BYPASS,
		merged.proxyBypass,
		env.NO_PROXY,
		env.no_proxy,
	);
	const userAgent = firstNonEmpty(env.AGENT_BROWSER_USER_AGENT, merged.userAgent);
	const ignoreHttpsErrors =
		env.AGENT_BROWSER_IGNORE_HTTPS_ERRORS !== undefined
			? isTruthyEnvFlag(env.AGENT_BROWSER_IGNORE_HTTPS_ERRORS)
			: (merged.ignoreHttpsErrors ?? false);
	const extraArgs =
		env.AGENT_BROWSER_ARGS && env.AGENT_BROWSER_ARGS.trim().length > 0
			? splitAgentBrowserArgs(env.AGENT_BROWSER_ARGS)
			: (merged.args ?? []);

	const flags: string[] = [];
	let hasProxyAuth = false;
	if (rawProxy) {
		const sanitized = sanitizeProxyServer(rawProxy);
		hasProxyAuth =
			sanitized.hasCredentials ||
			Boolean(firstNonEmpty(env.AGENT_BROWSER_PROXY_USERNAME, env.AGENT_BROWSER_PROXY_PASSWORD));
		flags.push(`--proxy-server=${sanitized.server}`);
		if (proxyBypass) {
			flags.push(`--proxy-bypass-list=${proxyBypass}`);
		}
	}
	if (userAgent) {
		flags.push(`--user-agent=${userAgent}`);
	}
	if (ignoreHttpsErrors) {
		flags.push("--ignore-certificate-errors");
	}
	flags.push(...extraArgs);
	return { flags, hasProxyAuth };
}

export function buildUpstreamLaunchFlags(
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): string[] {
	return resolveUpstreamLaunchFlags(env, cwd).flags;
}

function authMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-auth.json");
}

function hostMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-host.json");
}

function readLiveProcessMarker(path: string): ProcessMarkerRecord | undefined {
	if (!existsSync(path)) {
		return undefined;
	}
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(raw) || typeof raw.pid !== "number" || !Number.isInteger(raw.pid)) {
			rmSync(path, { force: true });
			return undefined;
		}
		if (!isProcessAlive(raw.pid)) {
			rmSync(path, { force: true });
			return undefined;
		}
		return {
			pid: raw.pid,
			...(typeof raw.port === "number" ? { port: raw.port } : {}),
			...(typeof raw.browserId === "string" ? { browserId: raw.browserId } : {}),
			...(typeof raw.executablePath === "string" ? { executablePath: raw.executablePath } : {}),
		};
	} catch {
		rmSync(path, { force: true });
		return undefined;
	}
}

function writeProcessMarker(path: string, record: ProcessMarkerRecord): void {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
	renameSync(temp, path);
}

async function waitForProcessExit(pid: number, deadline: number): Promise<boolean> {
	if (!isProcessAlive(pid)) {
		return true;
	}
	if (Date.now() >= deadline) {
		return false;
	}
	await sleep(LOCK_POLL_MS);
	return waitForProcessExit(pid, deadline);
}

async function fetchCdpBrowserWebSocketUrl(port: number): Promise<string | undefined> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return undefined;
		}
		const payload: unknown = await response.json();
		return isRecord(payload) && typeof payload.webSocketDebuggerUrl === "string"
			? payload.webSocketDebuggerUrl
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Gracefully shut down a CDP browser host via `Browser.close` over Node's native WebSocket so
 * Chromium flushes all cookies, localStorage, and IndexedDB to disk cleanly before exiting.
 */
async function closeHostViaCdp(endpoint: HostEndpoint): Promise<boolean> {
	const wsUrl =
		(await fetchCdpBrowserWebSocketUrl(endpoint.port)) ??
		(endpoint.browserId ? `ws://127.0.0.1:${endpoint.port}${endpoint.browserId}` : undefined);
	if (!wsUrl) {
		return false;
	}
	return new Promise<boolean>((resolvePromise) => {
		let settled = false;
		let sent = false;
		const finish = (ok: boolean): void => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				resolvePromise(ok);
			}
		};
		const timer = setTimeout(() => {
			try {
				ws.close();
			} catch {
				// Ignore close errors on timeout.
			}
			finish(sent);
		}, CDP_CLOSE_TIMEOUT_MS);
		const ws = new WebSocket(wsUrl);
		ws.addEventListener("open", () => {
			sent = true;
			ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
		});
		ws.addEventListener("close", () => finish(sent));
		ws.addEventListener("error", () => finish(sent));
	});
}

async function stopSharedHostLocked(
	profileDir: string,
	hostSession: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const hostRecord = readLiveProcessMarker(hostMarkerPath(profileDir));
	const endpoint = readEndpoint(profileDir);

	if (hostRecord) {
		const closedViaCdp =
			endpoint && (await probeCdpPort(endpoint.port)) ? await closeHostViaCdp(endpoint) : false;
		const exitedAfterCdp = closedViaCdp
			? await waitForProcessExit(hostRecord.pid, Date.now() + PROCESS_EXIT_TIMEOUT_MS)
			: !isProcessAlive(hostRecord.pid);
		if (!exitedAfterCdp) {
			try {
				process.kill(hostRecord.pid, "SIGTERM");
			} catch {
				// Process already exited.
			}
			await waitForProcessExit(hostRecord.pid, Date.now() + 3_000);
		}
		rmSync(hostMarkerPath(profileDir), { force: true });
		rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
		return;
	}

	// Legacy or fallback host started via `agent-browser --session <hostSession>`.
	await runAgentBrowser({
		args: ["--session", hostSession, "close"],
		cwd,
		env,
		timeoutMs: 10_000,
	});
	if (endpoint && (await probeCdpPort(endpoint.port))) {
		await closeHostViaCdp(endpoint);
		await sleep(250);
	}
	rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
}

async function spawnDetachedBrowser(
	executablePath: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	options: { readonly verifyStayAliveMs?: number } = {},
): Promise<number> {
	return new Promise<number>((resolvePromise, rejectPromise) => {
		const child = spawn(executablePath, [...args], {
			env,
			stdio: "ignore",
			detached: true,
		});
		let settled = false;
		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = (): void => {
			if (settleTimer) {
				clearTimeout(settleTimer);
				settleTimer = undefined;
			}
			child.removeListener("error", finishError);
			child.removeListener("exit", onExit);
		};
		const finishError = (err: Error): void => {
			if (!settled) {
				settled = true;
				cleanup();
				rejectPromise(err);
			}
		};
		const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (!settled && (code !== 0 || signal !== null)) {
				finishError(
					new Error(
						`Browser executable (${executablePath}) exited immediately (${signal ? `signal ${signal}` : `code ${code}`}).`,
					),
				);
			}
		};
		child.once("error", finishError);
		if (options.verifyStayAliveMs && options.verifyStayAliveMs > 0) {
			child.once("exit", onExit);
		}
		child.once("spawn", () => {
			if (settled) {
				return;
			}
			const pid = child.pid;
			if (pid === undefined) {
				finishError(new Error(`Failed to obtain PID for browser executable: ${executablePath}`));
				return;
			}
			child.unref();
			const verifyMs = options.verifyStayAliveMs ?? 0;
			if (verifyMs <= 0) {
				settled = true;
				cleanup();
				resolvePromise(pid);
				return;
			}
			// Keep timer ref'd briefly for headed auth (no DevToolsActivePort to poll) so immediate
			// launch crashes reject cleanly instead of writing a dead PID to `.pi-auth.json`.
			settleTimer = setTimeout(() => {
				if (!settled) {
					settled = true;
					cleanup();
					resolvePromise(pid);
				}
			}, verifyMs);
		});
	});
}

async function waitForDirectHostEndpoint(
	pid: number,
	executablePath: string,
	profileDir: string,
	deadline: number,
	signal?: AbortSignal,
): Promise<HostEndpoint> {
	signal?.throwIfAborted();
	const endpoint = readEndpoint(profileDir);
	if (endpoint && (await probeCdpPort(endpoint.port))) {
		writeProcessMarker(hostMarkerPath(profileDir), {
			pid,
			port: endpoint.port,
			...(endpoint.browserId ? { browserId: endpoint.browserId } : {}),
			executablePath,
		});
		return endpoint;
	}
	if (!isProcessAlive(pid)) {
		throw new Error(
			`Shared persistent browser (${executablePath}) exited before DevToolsActivePort in ${profileDir} became ready.`,
		);
	}
	if (Date.now() >= deadline) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// Ignore cleanup errors.
		}
		throw new Error(
			`Timed out waiting for shared persistent browser (${executablePath}) DevToolsActivePort in ${profileDir}.`,
		);
	}
	await sleep(LOCK_POLL_MS);
	return waitForDirectHostEndpoint(pid, executablePath, profileDir, deadline, signal);
}

async function startDirectHeadlessHost(
	executablePath: string,
	profileDir: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<HostEndpoint> {
	rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
	const args = [
		`--user-data-dir=${profileDir}`,
		"--remote-debugging-port=0",
		"--headless=new",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-blink-features=AutomationControlled",
		"--hide-scrollbars",
		"--window-size=1280,720",
		...buildLinuxContainerBrowserFlags(env),
		...buildUpstreamLaunchFlags(env, cwd),
		"about:blank",
	];
	const pid = await spawnDetachedBrowser(executablePath, args, env);
	return waitForDirectHostEndpoint(
		pid,
		executablePath,
		profileDir,
		Date.now() + DIRECT_HOST_READY_TIMEOUT_MS,
		signal,
	);
}

function buildHostLaunchArgs(
	hostSession: string,
	profileDir: string,
	executablePath: string | undefined,
	idleTimeoutMs: number,
	headed: boolean,
	url: string,
): string[] {
	const args = ["--session", hostSession, "--profile", profileDir];
	if (executablePath) {
		args.push("--executable-path", executablePath);
	}
	if (headed) {
		args.push("--headed");
	}
	// Do not pass `--args` here so upstream `AGENT_BROWSER_ARGS` and `agent-browser.json` args remain intact.
	// Per `agent-browser --help`: `--idle-timeout 0` disables auto-shutdown so persistent auth stays alive.
	args.push("--idle-timeout", String(headed ? 0 : idleTimeoutMs));
	args.push("--json", "open", url);
	return args;
}

/** Gracefully stop the persistent shared browser host for a profile so cookies and storage flush cleanly. */
export async function stopSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	await withProfileLock(`${profileDir}.lock`, async () => {
		await stopSharedHostLocked(profileDir, hostSession, options.cwd, env);
	});
}

/**
 * Ensure the persistent shared browser host is running for the selected profile and return its live CDP port.
 * Fast path when already running: reads DevToolsActivePort + 1 ms loopback check (zero subprocesses).
 */
export async function ensureSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<SharedHostInfo> {
	const env = options.env ?? process.env;
	const { profileDir, hostSession, profileLabel } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);

	const existing = readEndpoint(profileDir);
	if (existing && (await probeCdpPort(existing.port))) {
		return { ...existing, profileDir, hostSession, profileLabel };
	}

	const lockPath = `${profileDir}.lock`;
	return withProfileLock(lockPath, async () => {
		const rechecked = readEndpoint(profileDir);
		if (rechecked && (await probeCdpPort(rechecked.port))) {
			return { ...rechecked, profileDir, hostSession, profileLabel };
		}

		const liveAuth = readLiveProcessMarker(authMarkerPath(profileDir));
		if (liveAuth) {
			throw new Error(
				`Shared browser sign-in window is currently open (PID ${liveAuth.pid}, profile ${profileDir}). ` +
					`Finish signing in and quit that browser (Cmd+Q), or run /browser-auth --headless so agents can attach.`,
			);
		}

		mkdirSync(profileDir, { recursive: true, mode: 0o700 });
		const directBin = resolveDirectBrowserExecutable(options.config, env);
		const { hasProxyAuth } = resolveUpstreamLaunchFlags(env, options.cwd);
		// Positive `idleTimeoutMs` or authenticated proxies delegate headless host lifecycle to
		// `agent-browser` (`--idle-timeout` / CDP proxy-auth daemon).
		if (directBin && options.config.idleTimeoutMs === 0 && !hasProxyAuth) {
			await stopSharedHostLocked(profileDir, hostSession, options.cwd, env);
			const endpoint = await startDirectHeadlessHost(
				directBin,
				profileDir,
				options.cwd,
				env,
				options.signal,
			);
			return { ...endpoint, profileDir, hostSession, profileLabel };
		}

		const stalePortFile = join(profileDir, "DevToolsActivePort");
		if (existsSync(stalePortFile)) {
			rmSync(stalePortFile, { force: true });
		}

		// Close any lingering host daemon whose browser exited or crashed.
		await runAgentBrowser({
			args: ["--session", hostSession, "close"],
			cwd: options.cwd,
			env,
			timeoutMs: 5_000,
		});

		const executablePath = resolveExecutable(options.config, env);
		const launchArgs = buildHostLaunchArgs(
			hostSession,
			profileDir,
			executablePath,
			options.config.idleTimeoutMs,
			false,
			"about:blank",
		);
		const result = await runAgentBrowser({
			args: launchArgs,
			cwd: options.cwd,
			env,
			timeoutMs: 30_000,
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (result.spawnError) {
			throw new Error(result.spawnError);
		}
		if (result.exitCode !== 0) {
			const detail = (result.stderr || result.stdout).trim();
			throw new Error(
				`Failed to start shared persistent browser (${hostSession}): ${detail || `exit ${result.exitCode}`}`,
			);
		}

		const endpoint = readEndpoint(profileDir);
		if (!endpoint || !(await probeCdpPort(endpoint.port))) {
			throw new Error(
				`Shared persistent browser started (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
			);
		}
		return { ...endpoint, profileDir, hostSession, profileLabel };
	});
}

function markerPath(directory: string, sessionName: string): string {
	return join(directory, ".pi-tabs", `${sessionName}.json`);
}

function readAttachedMarker(path: string): AttachedSessionRecord | undefined {
	try {
		const record: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!isRecord(record) ||
			typeof record.port !== "number" ||
			!Number.isInteger(record.port) ||
			record.port <= 0 ||
			record.port > 65_535
		) {
			return undefined;
		}
		return {
			port: record.port,
			...(typeof record.browserId === "string" ? { browserId: record.browserId } : {}),
			...(typeof record.pid === "number" ? { pid: record.pid } : {}),
			...(typeof record.targetId === "string" ? { targetId: record.targetId } : {}),
			owners: Array.isArray(record.owners)
				? record.owners.filter((pid): pid is number => typeof pid === "number")
				: [],
		};
	} catch (error) {
		if (error instanceof SyntaxError || getErrorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function writeAttachedMarker(path: string, record: AttachedSessionRecord): void {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
	renameSync(temp, path);
}

function extractTargetId(stdout: string): string | undefined {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!isRecord(parsed) || !isRecord(parsed.data)) {
			return undefined;
		}
		return typeof parsed.data.targetId === "string" && parsed.data.targetId.length > 0
			? parsed.data.targetId
			: undefined;
	} catch {
		return undefined;
	}
}

async function queryAttachedDaemonInfo(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly active: boolean; readonly pid?: number; readonly cdpConnected: boolean }> {
	const info = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "session", "info"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	const inactive = { active: false, cdpConnected: false };
	if (info.exitCode !== 0) return inactive;
	let parsed: unknown;
	try {
		parsed = JSON.parse(info.stdout);
	} catch {
		return inactive;
	}
	if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
		return inactive;
	}
	const active = parsed.data.active === true;
	const pid =
		typeof parsed.data.pid === "number" && Number.isInteger(parsed.data.pid)
			? parsed.data.pid
			: undefined;
	const runtime = parsed.data.runtime;
	const effectiveLaunch =
		isRecord(runtime) && isRecord(runtime.effectiveLaunch) ? runtime.effectiveLaunch : undefined;
	// When attached via `--cdp`, effectiveLaunch.browserLaunched is false (or runtime.cdpUrl/cdpPort is set).
	const cdpConnected =
		isRecord(runtime) &&
		(typeof runtime.cdpUrl === "string" ||
			typeof runtime.cdpPort === "number" ||
			effectiveLaunch?.browserLaunched === false ||
			runtime.browserLaunched === true);
	return { active, ...(pid !== undefined ? { pid } : {}), cdpConnected };
}

/**
 * Close an orphaned page target directly through Chromium's loopback CDP HTTP endpoint
 * (`PUT /json/close/<targetId>`). Bypasses the host daemon's cached tab list and never
 * spawns a subprocess or throwaway browser when the shared host is already stopped.
 */
async function closeTargetViaCdp(
	port: number,
	targetId: string,
): Promise<"closed" | "not-found" | "host-down" | "failed"> {
	try {
		const response = await fetch(
			`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`,
			{
				method: "PUT",
				signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
			},
		);
		await response.body?.cancel();
		if (response.ok) {
			return "closed";
		}
		if (response.status === 404 || !(await hasTarget(port, targetId))) return "not-found";
		return "failed";
	} catch (error) {
		return error instanceof Error && getErrorCode(error.cause) === "ECONNREFUSED"
			? "host-down"
			: "failed";
	}
}

type CloseResult = { readonly closed: boolean; readonly stdout: string; readonly stderr: string };
const CLOSED: CloseResult = { closed: true, stdout: "", stderr: "" };

async function disconnectDaemon(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<CloseResult> {
	const result = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "close"],
		cwd,
		env,
		timeoutMs: 10_000,
	});
	return {
		closed: result.exitCode === 0,
		stdout: result.stdout,
		stderr: result.spawnError ?? result.stderr,
	};
}

async function closeRecordedTarget(record: AttachedSessionRecord): Promise<CloseResult> {
	if (record.targetId && (await closeTargetViaCdp(record.port, record.targetId)) === "failed") {
		return {
			closed: false,
			stdout: "",
			stderr: `Failed to close tab ${record.targetId} on shared CDP port ${record.port}.`,
		};
	}
	return CLOSED;
}

async function hasTarget(port: number, targetId: string): Promise<boolean> {
	const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
		signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`Cannot list shared browser targets: HTTP ${res.status}`);
	const targets: unknown = await res.json();
	if (!Array.isArray(targets)) throw new Error("Invalid shared browser target list.");
	return targets.some(
		(target: unknown) => isRecord(target) && target.type === "page" && target.id === targetId,
	);
}

/** One daemon name per Pi root, including when its selected profile changes. */
export async function ensureSessionAttachedToSharedHost(options: {
	readonly sessionName: string;
	readonly host: SharedHostInfo;
	readonly cwd: string;
	readonly ownerPid?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly background?: boolean;
	readonly forceReattach?: boolean;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { sessionName, host, cwd } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	const legacy = markerPath(host.profileDir, sessionName);
	await withProfileLock(`${path}.lock`, async () => {
		options.signal?.throwIfAborted();
		const prev = readAttachedMarker(path) ?? readAttachedMarker(legacy);
		const owners = [
			...new Set([...(prev?.owners ?? []).filter(isProcessAlive), options.ownerPid ?? process.pid]),
		];
		const sameHost =
			prev?.port === host.port && (!prev.browserId || prev.browserId === host.browserId);
		const info =
			prev?.pid === undefined ? await queryAttachedDaemonInfo(sessionName, cwd, env) : undefined;
		const alive = prev?.pid !== undefined ? isProcessAlive(prev.pid) : info?.active;
		// Reconnect legacy daemons once so they pick up the positive idle timeout.
		if (
			sameHost &&
			prev.owners.length &&
			alive &&
			info?.cdpConnected !== false &&
			!options.forceReattach
		) {
			if (!existsSync(path) || JSON.stringify(owners) !== JSON.stringify(prev.owners)) {
				writeAttachedMarker(path, { ...prev, owners });
				if (legacy !== path) rmSync(legacy, { force: true });
			}
			return;
		}
		if (prev && !sameHost) {
			const closed = await closeRecordedTarget(prev);
			if (!closed.closed) throw new Error(closed.stderr);
		}
		if (alive || options.forceReattach) {
			const closed = await disconnectDaemon(sessionName, cwd, env);
			if (!closed.closed) throw new Error(closed.stderr || closed.stdout);
		}
		const existingTarget =
			sameHost && prev.targetId && (await hasTarget(host.port, prev.targetId))
				? prev.targetId
				: undefined;
		const result = await runAgentBrowser({
			args: [
				"--session",
				sessionName,
				"--cdp",
				String(host.port),
				"--pin-tab",
				"--idle-timeout",
				"1800000",
				"--json",
				"tab",
				...(existingTarget ? [existingTarget] : ["new", "about:blank"]),
			],
			cwd,
			env: withBackgroundEnv(env, options.background ?? true),
			timeoutMs: 15_000,
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (result.exitCode !== 0) {
			throw new Error(
				result.spawnError ??
					`Failed to attach session "${sessionName}": ${(result.stderr || result.stdout).trim()}`,
			);
		}
		const targetId = existingTarget ?? extractTargetId(result.stdout);
		const record = {
			port: host.port,
			...(host.browserId ? { browserId: host.browserId } : {}),
			owners,
			...(targetId ? { targetId } : {}),
		};
		writeAttachedMarker(path, record);
		const { pid } = await queryAttachedDaemonInfo(sessionName, cwd, env);
		if (pid !== undefined) writeAttachedMarker(path, { ...record, pid });
		if (legacy !== path) rmSync(legacy, { force: true });
	});
}

/** Explicit close tears down the root tab; Pi shutdown releases just this owner's lease. */
export async function closeSharedAttachedSession(options: {
	readonly sessionName: string;
	readonly config?: BrowserConfig;
	readonly profileOverride?: string;
	readonly ownerPid?: number;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<CloseResult> {
	const env = options.env ?? process.env;
	const { sessionName, cwd, ownerPid } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	const legacy =
		options.config &&
		markerPath(
			resolveSharedProfileDir(options.config, options.profileOverride, env).profileDir,
			sessionName,
		);
	if (!existsSync(path) && !(legacy && existsSync(legacy)) && !existsSync(`${path}.lock`))
		return CLOSED;
	return withProfileLock(`${path}.lock`, async () => {
		const location = !existsSync(path) && legacy ? legacy : path;
		const record = readAttachedMarker(location);
		if (!record) return CLOSED;
		const owners = record.owners.filter((pid) => pid !== ownerPid && isProcessAlive(pid));
		if (ownerPid !== undefined) {
			writeAttachedMarker(location, { ...record, owners });
			if (owners.length) return CLOSED;
		}
		const target = await closeRecordedTarget(record);
		const alive =
			record.pid !== undefined
				? isProcessAlive(record.pid)
				: (await queryAttachedDaemonInfo(sessionName, cwd, env)).active;
		const daemon = alive ? await disconnectDaemon(sessionName, cwd, env) : CLOSED;
		if (target.closed && daemon.closed) rmSync(location, { force: true });
		return target.closed ? daemon : target;
	});
}

/**
 * Open the shared persistent browser in clean sign-in mode (no `--remote-debugging-port`, no
 * automation flags, real OS keychain) so Google, passkeys/Touch ID, Cloudflare, and Okta accept
 * the sign-in once for all agents. Passing `headless: true` closes the sign-in window and starts
 * the persistent headless CDP host on the exact same profile so every agent reuses the saved logins.
 */
export async function openSharedAuthWindow(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly url?: string;
	readonly headless?: boolean;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<{
	readonly hostSession: string;
	readonly profileDir: string;
	readonly port?: number;
	readonly pid?: number;
	readonly headed: boolean;
	readonly cleanAuth: boolean;
	readonly url?: string;
}> {
	const env = options.env ?? process.env;
	const headed = options.headless !== true;
	const requestedUrl =
		options.url && options.url.trim().length > 0 ? options.url.trim() : undefined;
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	const directBin = resolveDirectBrowserExecutable(options.config, env);

	const lockPath = `${profileDir}.lock`;
	return withProfileLock(lockPath, async () => {
		mkdirSync(profileDir, { recursive: true, mode: 0o700 });

		if (headed) {
			await stopSharedHostLocked(profileDir, hostSession, options.cwd, env);

			if (directBin) {
				const existingAuth = readLiveProcessMarker(authMarkerPath(profileDir));
				const authArgs = [
					`--user-data-dir=${profileDir}`,
					"--no-first-run",
					"--no-default-browser-check",
					...buildLinuxContainerBrowserFlags(env),
					...buildUpstreamLaunchFlags(env, options.cwd),
					...(requestedUrl ? [requestedUrl] : []),
				];
				if (existingAuth) {
					// Bring the existing sign-in browser forward (or open a new window/tab via ProcessSingleton).
					await spawnDetachedBrowser(directBin, authArgs, env);
					return {
						hostSession,
						profileDir,
						pid: existingAuth.pid,
						headed: true,
						cleanAuth: true,
						...(requestedUrl ? { url: requestedUrl } : {}),
					};
				}

				const pid = await spawnDetachedBrowser(directBin, authArgs, env, {
					verifyStayAliveMs: LOCK_POLL_MS,
				});
				writeProcessMarker(authMarkerPath(profileDir), { pid, executablePath: directBin });
				return {
					hostSession,
					profileDir,
					pid,
					headed: true,
					cleanAuth: true,
					...(requestedUrl ? { url: requestedUrl } : {}),
				};
			}

			// Fallback when no direct local browser binary is available (or in fake-bin unit tests).
			const fallbackUrl = requestedUrl ?? "about:blank";
			const launchArgs = buildHostLaunchArgs(
				hostSession,
				profileDir,
				resolveExecutable(options.config, env),
				options.config.idleTimeoutMs,
				true,
				fallbackUrl,
			);
			const result = await runAgentBrowser({
				args: launchArgs,
				cwd: options.cwd,
				env: { ...env, AGENT_BROWSER_BACKGROUND: "0" },
				timeoutMs: 30_000,
			});
			if (result.spawnError) {
				throw new Error(result.spawnError);
			}
			if (result.exitCode !== 0) {
				const detail = (result.stderr || result.stdout).trim();
				throw new Error(
					`Failed to open shared auth browser (${hostSession}): ${detail || `exit ${result.exitCode}`}`,
				);
			}
			const port = readEndpoint(profileDir)?.port;
			if (port === undefined || !(await probeCdpPort(port))) {
				throw new Error(
					`Shared auth browser launched (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
				);
			}
			return {
				hostSession,
				profileDir,
				port,
				headed: true,
				cleanAuth: false,
				url: fallbackUrl,
			};
		}

		// Switching back to background headless mode: gracefully close any live sign-in window first.
		const liveAuth = readLiveProcessMarker(authMarkerPath(profileDir));
		if (liveAuth) {
			try {
				process.kill(liveAuth.pid, "SIGTERM");
			} catch {
				// Already exited.
			}
			const exited = await waitForProcessExit(liveAuth.pid, Date.now() + PROCESS_EXIT_TIMEOUT_MS);
			if (!exited) {
				throw new Error(
					`Sign-in browser (PID ${liveAuth.pid}) is still running. Quit that browser window (Cmd+Q) first, then run /browser-auth --headless again.`,
				);
			}
			rmSync(authMarkerPath(profileDir), { force: true });
		}

		await stopSharedHostLocked(profileDir, hostSession, options.cwd, env);

		const { hasProxyAuth } = resolveUpstreamLaunchFlags(env, options.cwd);
		if (directBin && options.config.idleTimeoutMs === 0 && !hasProxyAuth) {
			const endpoint = await startDirectHeadlessHost(directBin, profileDir, options.cwd, env);
			return {
				hostSession,
				profileDir,
				port: endpoint.port,
				headed: false,
				cleanAuth: false,
				...(requestedUrl ? { url: requestedUrl } : {}),
			};
		}

		const fallbackUrl = requestedUrl ?? "about:blank";
		const launchArgs = buildHostLaunchArgs(
			hostSession,
			profileDir,
			resolveExecutable(options.config, env),
			options.config.idleTimeoutMs,
			false,
			fallbackUrl,
		);
		const result = await runAgentBrowser({
			args: launchArgs,
			cwd: options.cwd,
			env,
			timeoutMs: 30_000,
		});
		if (result.spawnError) {
			throw new Error(result.spawnError);
		}
		if (result.exitCode !== 0) {
			const detail = (result.stderr || result.stdout).trim();
			throw new Error(
				`Failed to switch shared browser (${hostSession}) to headless mode: ${detail || `exit ${result.exitCode}`}`,
			);
		}
		const port = readEndpoint(profileDir)?.port;
		if (port === undefined || !(await probeCdpPort(port))) {
			throw new Error(
				`Shared headless browser launched (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
			);
		}
		return {
			hostSession,
			profileDir,
			port,
			headed: false,
			cleanAuth: false,
			url: fallbackUrl,
		};
	});
}

export async function inspectSharedHostStatus(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{
	readonly running: boolean;
	readonly port?: number;
	readonly authWindowPid?: number;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
	readonly executablePath?: string;
}> {
	const { profileDir, hostSession, profileLabel } = resolveSharedProfileDir(
		config,
		profileOverride,
		env,
	);
	const executablePath = resolveExecutable(config, env);
	const liveAuth = readLiveProcessMarker(authMarkerPath(profileDir));
	const port = readEndpoint(profileDir)?.port;
	const running = port !== undefined && (await probeCdpPort(port));
	return {
		running,
		...(running ? { port } : {}),
		...(liveAuth ? { authWindowPid: liveAuth.pid } : {}),
		profileDir,
		hostSession,
		profileLabel,
		...(executablePath ? { executablePath } : {}),
	};
}

/** Detect stale CDP disconnection errors after a shared browser host restarts. */
export function isStaleCdpError(output: string): boolean {
	return /ECONNREFUSED|WebSocket.*closed|target closed|browser has been closed|Failed to connect to CDP|cannot connect to/iu.test(
		output,
	);
}

/**
 * Defense-in-depth check: on a shared-CDP route, if upstream's `data.lifecycle` reports
 * `launched === true` or `reused === false`, the pinned daemon exited and upstream
 * silently launched a fresh unattached local daemon/browser instead of reusing the shared host.
 * Note: `effectiveLaunch.browserLaunched` is `true` even for healthy reused attached sessions,
 * so we key strictly on the per-call `launched` / `reused` fields.
 */
export function didUnexpectedlyLaunchLocalBrowser(stdout: string): boolean {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!isRecord(parsed) || !isRecord(parsed.data) || !isRecord(parsed.data.lifecycle)) {
			return false;
		}
		const lifecycle = parsed.data.lifecycle;
		if (lifecycle.relaunchedBrowser === true) {
			return false;
		}
		return lifecycle.launched === true || lifecycle.reused === false;
	} catch {
		return false;
	}
}
