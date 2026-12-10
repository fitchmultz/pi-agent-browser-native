/**
 * Direct local browser process lifecycle helpers.
 *
 * Why direct launches are used when a local Brave/Chrome/Chromium binary is available:
 * `agent-browser` 0.45.0 (`cli/src/native/cdp/chrome.rs`) unconditionally injects
 * `--remote-debugging-port=0` (sets `navigator.webdriver = true`, rejected by Google Sign-In),
 * `--disable-sync`, `--password-store=basic`, and `--use-mock-keychain` (tracked upstream in
 * vercel-labs/agent-browser#1502 and #1503). Cookies written with the real OS keychain during a
 * clean sign-in cannot be decrypted if the headless host later launches with `--use-mock-keychain`.
 * Launching both `/browser-auth` (stock browser, no CDP) and the default (`idleTimeoutMs === 0`)
 * persistent headless host directly keeps both on the real OS keychain with zero Keychain prompts
 * on signed macOS Chrome/Brave bundles. Positive `browser.idleTimeoutMs` or authenticated proxies
 * delegate headless host lifecycle to `agent-browser`.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	resolveWorkingDirectory,
} from "./config.js";
import { DEFAULT_TIMEOUT_MS, getAgentBrowserBinary, runAgentBrowser } from "./process.js";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	resolveUpstreamLaunchFlags,
} from "./upstream-launch-flags.js";

export {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	resolveUpstreamLaunchFlags,
	type UpstreamLaunchFlagsResult,
} from "./upstream-launch-flags.js";

export interface DirectHostEndpoint {
	readonly port: number;
	readonly browserId?: string;
}

export interface OpenSharedAuthResult {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly port?: number;
	readonly pid?: number;
	readonly headed: boolean;
	readonly cleanAuth: boolean;
	readonly url?: string;
}

export interface ProcessMarkerRecord {
	readonly pid: number;
	readonly port?: number;
	readonly browserId?: string;
	readonly executablePath?: string;
}

const POLL_MS = 100;
const CDP_PROBE_TIMEOUT_MS = 1_000;
/** Match `ensureSharedHost`'s 30s upstream launch budget for cold browser startup on slower CI VMs. */
const DIRECT_HOST_READY_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
/** Match `shared-browser`'s existing 5s host-close grace window for graceful profile flush. */
const PROCESS_EXIT_TIMEOUT_MS = 5_000;
const CDP_CLOSE_TIMEOUT_MS = 3_000;

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendSigtermSafely(pid: number): void {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return;
	}
}

function sleepRef(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted === true) {
		return Promise.resolve();
	}
	return new Promise((resolvePromise) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			resolvePromise();
		};
		// Keep timer ref'd so standalone CLI top-level `await` cannot exit 13 mid-poll.
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function resolveDirectBrowserExecutable(
	config: BrowserConfig,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (hasText(config.executablePath)) {
		if (!existsSync(config.executablePath)) {
			throw new Error(`Configured browser executable not found: ${config.executablePath}`);
		}
		return config.executablePath;
	}
	if (hasText(env.AGENT_BROWSER_EXECUTABLE_PATH)) {
		return existsSync(env.AGENT_BROWSER_EXECUTABLE_PATH)
			? env.AGENT_BROWSER_EXECUTABLE_PATH
			: undefined;
	}
	return detectPreferredBrowserExecutable(env);
}

export function authMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-auth.json");
}

export function hostMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-host.json");
}

interface ProcessCmdline {
	readonly argv?: readonly string[];
	readonly raw?: string;
}

const SCRIPT_INTERPRETERS = new Set(["env", "node", "sh", "bash", "dash", "zsh"]);

function readWindowsProcessCmdline(pid: number): ProcessCmdline | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return undefined;
	}
	try {
		const raw = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
			],
			{ encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
		).trim();
		return raw.length > 0 ? { raw } : undefined;
	} catch {
		return undefined;
	}
}

function readProcessCmdline(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): ProcessCmdline | undefined {
	if (platform === "linux" || platform === "android") {
		try {
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			const argv = cmdline.split("\0").filter((part) => part.length > 0);
			return argv.length > 0 ? { argv } : undefined;
		} catch {
			return undefined;
		}
	}
	if (platform === "win32") {
		return readWindowsProcessCmdline(pid);
	}
	try {
		const raw = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "args="], {
			encoding: "utf8",
			timeout: 1_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return raw.length > 0 ? { raw } : undefined;
	} catch {
		return undefined;
	}
}

function isDaemonBinaryToken(
	token: string,
	configuredBin: string,
	configuredBase: string,
): boolean {
	const base = basename(token).toLowerCase();
	if (
		base === "agent-browser" ||
		base.startsWith("agent-browser-") ||
		base.startsWith("agent-browser.")
	) {
		return true;
	}
	return configuredBin !== "agent-browser" && (token === configuredBin || base === configuredBase);
}

function matchesDaemonArgv(
	argv: readonly string[],
	configuredBin: string,
	configuredBase: string,
): boolean {
	const first = argv[0];
	if (first === undefined) {
		return false;
	}
	if (isDaemonBinaryToken(first, configuredBin, configuredBase)) {
		return true;
	}
	if (!SCRIPT_INTERPRETERS.has(basename(first).toLowerCase())) {
		return false;
	}
	for (let i = 1; i < Math.min(argv.length, 4); i++) {
		const token = argv[i];
		if (token === undefined || token.startsWith("-")) {
			return false;
		}
		if (SCRIPT_INTERPRETERS.has(basename(token).toLowerCase())) {
			continue;
		}
		return isDaemonBinaryToken(token, configuredBin, configuredBase);
	}
	return false;
}

/**
 * Verify a live PID belongs to an `agent-browser` daemon (and not an unrelated process that
 * recycled the PID after the daemon exited).
 */
export function matchesAgentBrowserDaemonProcess(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const info = readProcessCmdline(pid, platform);
	if (info === undefined) {
		return false;
	}
	const configuredBin = getAgentBrowserBinary(env);
	const configuredBase = basename(configuredBin).toLowerCase();
	if (info.argv !== undefined) {
		return matchesDaemonArgv(info.argv, configuredBin, configuredBase);
	}
	const raw = info.raw ?? "";
	if (isDaemonBinaryToken(raw, configuredBin, configuredBase)) {
		return true;
	}
	if (configuredBin !== "agent-browser" && raw.includes(configuredBin)) {
		return true;
	}
	return matchesDaemonArgv(raw.split(/\s+/u), configuredBin, configuredBase);
}

/**
 * Verify a live PID actually belongs to a browser launched against `profileDir` so OS PID
 * recycling after a crash cannot make a stale `.pi-auth.json` / `.pi-host.json` marker block
 * shared-mode calls or send `SIGTERM` to an unrelated process.
 */
function matchesProfileBrowserProcess(pid: number, profileDir: string): boolean {
	const expectedArg = `--user-data-dir=${profileDir}`;
	const info = readProcessCmdline(pid);
	if (info === undefined) {
		return false;
	}
	if (info.argv !== undefined) {
		return info.argv.includes(expectedArg);
	}
	const argsLine = info.raw ?? "";
	return [expectedArg, `"${expectedArg}"`].some(
		(arg) => argsLine.includes(` ${arg} `) || argsLine.endsWith(` ${arg}`),
	);
}

function parseProcessMarkerRecord(raw: unknown): ProcessMarkerRecord | undefined {
	if (!isRecord(raw) || typeof raw.pid !== "number" || !Number.isInteger(raw.pid)) {
		return undefined;
	}
	return {
		pid: raw.pid,
		...(typeof raw.port === "number" ? { port: raw.port } : {}),
		...(typeof raw.browserId === "string" ? { browserId: raw.browserId } : {}),
		...(typeof raw.executablePath === "string" ? { executablePath: raw.executablePath } : {}),
	};
}

export function readLiveProcessMarker(
	path: string,
	isAlive: (pid: number) => boolean,
): ProcessMarkerRecord | undefined {
	if (!existsSync(path)) {
		return undefined;
	}
	try {
		const record = parseProcessMarkerRecord(JSON.parse(readFileSync(path, "utf8")));
		if (
			record === undefined ||
			!isAlive(record.pid) ||
			!matchesProfileBrowserProcess(record.pid, dirname(path))
		) {
			rmSync(path, { force: true });
			return undefined;
		}
		return record;
	} catch {
		rmSync(path, { force: true });
		return undefined;
	}
}

export function writeProcessMarker(path: string, record: ProcessMarkerRecord): void {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
	renameSync(temp, path);
}

export async function waitForProcessExit(
	pid: number,
	deadline: number,
	isAlive: (candidate: number) => boolean,
): Promise<boolean> {
	if (!isAlive(pid)) {
		return true;
	}
	if (Date.now() >= deadline) {
		return false;
	}
	await sleepRef(POLL_MS);
	return waitForProcessExit(pid, deadline, isAlive);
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
export async function closeHostViaCdp(endpoint: DirectHostEndpoint): Promise<boolean> {
	const fallbackWs = hasText(endpoint.browserId)
		? `ws://127.0.0.1:${endpoint.port}${endpoint.browserId}`
		: undefined;
	const wsUrl = (await fetchCdpBrowserWebSocketUrl(endpoint.port)) ?? fallbackWs;
	if (wsUrl === undefined) {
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
				finish(sent);
				return;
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

export async function spawnDetachedBrowser(
	executablePath: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	options: { readonly verifyStayAliveMs?: number } = {},
): Promise<number> {
	return new Promise<number>((resolvePromise, rejectPromise) => {
		const child = spawn(executablePath, [...args], {
			cwd: resolveWorkingDirectory(),
			env,
			stdio: "ignore",
			detached: true,
		});
		let settled = false;
		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = (): void => {
			if (settleTimer !== undefined) {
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
				const reason = signal !== null ? `signal ${signal}` : `code ${String(code)}`;
				finishError(
					new Error(`Browser executable (${executablePath}) exited immediately (${reason}).`),
				);
			}
		};
		child.once("error", finishError);
		const verifyMs = options.verifyStayAliveMs ?? 0;
		if (verifyMs > 0) {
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
			if (verifyMs <= 0) {
				settled = true;
				cleanup();
				resolvePromise(pid);
				return;
			}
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

async function waitForDirectHostEndpoint(options: {
	readonly pid: number;
	readonly executablePath: string;
	readonly profileDir: string;
	readonly deadline: number;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
	readonly isAlive: (pid: number) => boolean;
	readonly signal?: AbortSignal;
}): Promise<DirectHostEndpoint> {
	options.signal?.throwIfAborted();
	const endpoint = options.readEndpoint(options.profileDir);
	if (endpoint !== undefined && (await options.probePort(endpoint.port))) {
		options.signal?.throwIfAborted();
		writeProcessMarker(hostMarkerPath(options.profileDir), {
			pid: options.pid,
			port: endpoint.port,
			...(endpoint.browserId !== undefined ? { browserId: endpoint.browserId } : {}),
			executablePath: options.executablePath,
		});
		return endpoint;
	}
	if (!options.isAlive(options.pid)) {
		throw new Error(
			`Shared persistent browser (${options.executablePath}) exited before DevToolsActivePort in ${options.profileDir} became ready.`,
		);
	}
	if (Date.now() >= options.deadline) {
		throw new Error(
			`Timed out waiting for shared persistent browser (${options.executablePath}) DevToolsActivePort in ${options.profileDir}.`,
		);
	}
	await sleepRef(POLL_MS, options.signal);
	return waitForDirectHostEndpoint(options);
}

export async function startDirectHeadlessHost(options: {
	readonly executablePath: string;
	readonly profileDir: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
	readonly isAlive: (pid: number) => boolean;
	readonly signal?: AbortSignal;
}): Promise<DirectHostEndpoint> {
	options.signal?.throwIfAborted();
	rmSync(join(options.profileDir, "DevToolsActivePort"), { force: true });
	const args = [
		`--user-data-dir=${options.profileDir}`,
		"--remote-debugging-port=0",
		"--headless=new",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-blink-features=AutomationControlled",
		"--hide-scrollbars",
		"--window-size=1280,720",
		...buildLinuxContainerBrowserFlags(options.env),
		...buildUpstreamLaunchFlags(options.env, options.cwd),
		"about:blank",
	];
	const pid = await spawnDetachedBrowser(options.executablePath, args, options.env);
	try {
		return await waitForDirectHostEndpoint({
			pid,
			executablePath: options.executablePath,
			profileDir: options.profileDir,
			deadline: Date.now() + DIRECT_HOST_READY_TIMEOUT_MS,
			readEndpoint: options.readEndpoint,
			probePort: options.probePort,
			isAlive: options.isAlive,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
	} catch (error) {
		sendSigtermSafely(pid);
		throw error;
	}
}

export async function stopSharedHostLocked(options: {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
	readonly isAlive: (pid: number) => boolean;
}): Promise<void> {
	const hostRecord = readLiveProcessMarker(hostMarkerPath(options.profileDir), options.isAlive);
	const endpoint = options.readEndpoint(options.profileDir);

	if (hostRecord !== undefined) {
		const closedViaCdp =
			endpoint !== undefined && (await options.probePort(endpoint.port))
				? await closeHostViaCdp(endpoint)
				: false;
		const exitedAfterCdp = closedViaCdp
			? await waitForProcessExit(
					hostRecord.pid,
					Date.now() + PROCESS_EXIT_TIMEOUT_MS,
					options.isAlive,
				)
			: !options.isAlive(hostRecord.pid);
		if (!exitedAfterCdp) {
			sendSigtermSafely(hostRecord.pid);
			await waitForProcessExit(hostRecord.pid, Date.now() + 3_000, options.isAlive);
		}
		rmSync(hostMarkerPath(options.profileDir), { force: true });
		rmSync(join(options.profileDir, "DevToolsActivePort"), { force: true });
		return;
	}

	await runAgentBrowser({
		args: ["--session", options.hostSession, "close"],
		cwd: options.cwd,
		env: options.env,
		timeoutMs: 10_000,
	});
	if (endpoint !== undefined && (await options.probePort(endpoint.port))) {
		await closeHostViaCdp(endpoint);
		await sleepRef(250);
	}
	rmSync(join(options.profileDir, "DevToolsActivePort"), { force: true });
}

export async function openDirectCleanAuthWindow(options: {
	readonly directBin: string;
	readonly hostSession: string;
	readonly profileDir: string;
	readonly requestedUrl: string | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly isAlive: (pid: number) => boolean;
}): Promise<OpenSharedAuthResult> {
	const existingAuth = readLiveProcessMarker(authMarkerPath(options.profileDir), options.isAlive);
	const authArgs = [
		`--user-data-dir=${options.profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		...buildLinuxContainerBrowserFlags(options.env),
		...buildUpstreamLaunchFlags(options.env, options.cwd),
		...(options.requestedUrl !== undefined ? [options.requestedUrl] : []),
	];
	if (existingAuth !== undefined) {
		await spawnDetachedBrowser(options.directBin, authArgs, options.env);
		return {
			hostSession: options.hostSession,
			profileDir: options.profileDir,
			pid: existingAuth.pid,
			headed: true,
			cleanAuth: true,
			...(options.requestedUrl !== undefined ? { url: options.requestedUrl } : {}),
		};
	}
	const pid = await spawnDetachedBrowser(options.directBin, authArgs, options.env, {
		verifyStayAliveMs: POLL_MS,
	});
	writeProcessMarker(authMarkerPath(options.profileDir), {
		pid,
		executablePath: options.directBin,
	});
	return {
		hostSession: options.hostSession,
		profileDir: options.profileDir,
		pid,
		headed: true,
		cleanAuth: true,
		...(options.requestedUrl !== undefined ? { url: options.requestedUrl } : {}),
	};
}

export async function closeLiveAuthWindow(
	profileDir: string,
	isAlive: (pid: number) => boolean,
): Promise<void> {
	const liveAuth = readLiveProcessMarker(authMarkerPath(profileDir), isAlive);
	if (liveAuth === undefined) {
		return;
	}
	sendSigtermSafely(liveAuth.pid);
	const exited = await waitForProcessExit(
		liveAuth.pid,
		Date.now() + PROCESS_EXIT_TIMEOUT_MS,
		isAlive,
	);
	if (!exited) {
		throw new Error(
			`Sign-in browser (PID ${liveAuth.pid}) is still running. Quit that browser window (Cmd+Q) first, then run /browser-auth --headless again.`,
		);
	}
	rmSync(authMarkerPath(profileDir), { force: true });
}

export interface HostLaunchOptions {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly executablePath: string | undefined;
	readonly idleTimeoutMs: number;
	readonly headed: boolean;
	readonly url: string;
}

export function buildHostLaunchArgs(options: HostLaunchOptions): string[] {
	const args = ["--session", options.hostSession, "--profile", options.profileDir];
	if (hasText(options.executablePath)) {
		args.push("--executable-path", options.executablePath);
	}
	if (options.headed) {
		args.push("--headed");
	}
	// Do not pass `--args` here so upstream `AGENT_BROWSER_ARGS` and `agent-browser.json` args remain intact.
	// Per `agent-browser --help`: `--idle-timeout 0` disables auto-shutdown so persistent auth stays alive.
	args.push("--idle-timeout", String(options.headed ? 0 : options.idleTimeoutMs));
	args.push("--json", "open", options.url);
	return args;
}

function formatFailureDetail(stderr: string, stdout: string, exitCode: number): string {
	const combined = (stderr.length > 0 ? stderr : stdout).trim();
	return combined.length > 0 ? combined : `exit ${exitCode}`;
}

export function shouldUseDirectSharedBrowser(
	directBin: string | undefined,
	idleTimeoutMs: number,
	env: NodeJS.ProcessEnv,
	cwd: string,
): directBin is string {
	return (
		directBin !== undefined &&
		idleTimeoutMs === 0 &&
		!resolveUpstreamLaunchFlags(env, cwd).hasProxyAuth
	);
}

async function launchFallbackAuthWindow(options: {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly config: BrowserConfig;
	readonly headed: boolean;
	readonly url: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
}): Promise<OpenSharedAuthResult> {
	const executablePath = hasText(options.config.executablePath)
		? options.config.executablePath
		: detectPreferredBrowserExecutable(options.env);
	const launchArgs = buildHostLaunchArgs({
		hostSession: options.hostSession,
		profileDir: options.profileDir,
		executablePath,
		idleTimeoutMs: options.config.idleTimeoutMs,
		headed: options.headed,
		url: options.url,
	});
	const authEnv = options.headed ? { ...options.env, AGENT_BROWSER_BACKGROUND: "0" } : options.env;
	const result = await runAgentBrowser({
		args: launchArgs,
		cwd: options.cwd,
		env: authEnv,
		timeoutMs: 30_000,
	});
	if (hasText(result.spawnError)) {
		throw new Error(result.spawnError);
	}
	if (result.exitCode !== 0) {
		const detail = formatFailureDetail(result.stderr, result.stdout, result.exitCode);
		const verb = options.headed
			? `open shared auth browser (${options.hostSession})`
			: `switch shared browser (${options.hostSession}) to headless mode`;
		throw new Error(`Failed to ${verb}: ${detail}`);
	}
	const port = options.readEndpoint(options.profileDir)?.port;
	if (port === undefined || !(await options.probePort(port))) {
		throw new Error(
			`Shared auth browser launched (${options.hostSession}), but DevToolsActivePort in ${options.profileDir} is not reachable.`,
		);
	}
	return {
		hostSession: options.hostSession,
		profileDir: options.profileDir,
		port,
		headed: options.headed,
		cleanAuth: false,
		url: options.url,
	};
}

export async function runSharedAuthWindowLocked(options: {
	readonly config: BrowserConfig;
	readonly hostSession: string;
	readonly profileDir: string;
	readonly headed: boolean;
	readonly requestedUrl: string | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
	readonly isAlive: (pid: number) => boolean;
}): Promise<OpenSharedAuthResult> {
	const directBin = resolveDirectBrowserExecutable(options.config, options.env);
	const useDirect = shouldUseDirectSharedBrowser(
		directBin,
		options.config.idleTimeoutMs,
		options.env,
		options.cwd,
	);
	if (options.headed) {
		await stopSharedHostLocked(options);
		if (useDirect) {
			return openDirectCleanAuthWindow({
				directBin,
				hostSession: options.hostSession,
				profileDir: options.profileDir,
				requestedUrl: options.requestedUrl,
				cwd: options.cwd,
				env: options.env,
				isAlive: options.isAlive,
			});
		}
		return launchFallbackAuthWindow({ ...options, url: options.requestedUrl ?? "about:blank" });
	}

	await closeLiveAuthWindow(options.profileDir, options.isAlive);
	await stopSharedHostLocked(options);
	if (useDirect) {
		const endpoint = await startDirectHeadlessHost({
			executablePath: directBin,
			profileDir: options.profileDir,
			cwd: options.cwd,
			env: options.env,
			readEndpoint: options.readEndpoint,
			probePort: options.probePort,
			isAlive: options.isAlive,
		});
		return {
			hostSession: options.hostSession,
			profileDir: options.profileDir,
			port: endpoint.port,
			headed: false,
			cleanAuth: false,
			...(options.requestedUrl !== undefined ? { url: options.requestedUrl } : {}),
		};
	}
	return launchFallbackAuthWindow({ ...options, url: options.requestedUrl ?? "about:blank" });
}

export async function startAgentBrowserHostProcess(options: {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly config: BrowserConfig;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
	readonly signal?: AbortSignal;
}): Promise<DirectHostEndpoint> {
	const { hostSession, profileDir, config, cwd, env } = options;
	const stalePortFile = join(profileDir, "DevToolsActivePort");
	if (existsSync(stalePortFile)) {
		rmSync(stalePortFile, { force: true });
	}
	await runAgentBrowser({
		args: ["--session", hostSession, "close"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	const executablePath = hasText(config.executablePath)
		? config.executablePath
		: detectPreferredBrowserExecutable(env);
	const launchArgs = buildHostLaunchArgs({
		hostSession,
		profileDir,
		executablePath,
		idleTimeoutMs: config.idleTimeoutMs,
		headed: false,
		url: "about:blank",
	});
	const result = await runAgentBrowser({
		args: launchArgs,
		cwd,
		env,
		timeoutMs: 30_000,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	});
	if (hasText(result.spawnError)) {
		throw new Error(result.spawnError);
	}
	if (result.exitCode !== 0) {
		const detail = formatFailureDetail(result.stderr, result.stdout, result.exitCode);
		throw new Error(`Failed to start shared persistent browser (${hostSession}): ${detail}`);
	}
	const endpoint = options.readEndpoint(profileDir);
	if (endpoint === undefined || !(await options.probePort(endpoint.port))) {
		throw new Error(
			`Shared persistent browser started (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
		);
	}
	return endpoint;
}
