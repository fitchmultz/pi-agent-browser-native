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
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	resolveWorkingDirectory,
} from "./config.js";
import { DEFAULT_TIMEOUT_MS, runAgentBrowser } from "./process.js";
import { inspectProfileBrowserProcess } from "./process-identity.js";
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

function parseProcessMarkerRecord(raw: unknown): ProcessMarkerRecord | undefined {
	if (
		!isRecord(raw) ||
		typeof raw.pid !== "number" ||
		!Number.isSafeInteger(raw.pid) ||
		raw.pid <= 0
	) {
		return undefined;
	}
	return {
		pid: raw.pid,
		...(typeof raw.port === "number" ? { port: raw.port } : {}),
		...(typeof raw.browserId === "string" ? { browserId: raw.browserId } : {}),
		...(typeof raw.executablePath === "string" ? { executablePath: raw.executablePath } : {}),
	};
}

export async function readLiveProcessMarker(
	path: string,
	isAlive: (pid: number) => boolean,
	options?: { readonly pruneStale?: boolean },
): Promise<(ProcessMarkerRecord & { readonly identity: "match" | "unknown" }) | undefined> {
	if (!existsSync(path)) {
		return undefined;
	}
	let record: ProcessMarkerRecord | undefined;
	try {
		record = parseProcessMarkerRecord(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		// Unreadable marker contents cannot identify a browser.
	}
	if (record !== undefined) {
		try {
			const identity = isAlive(record.pid)
				? await inspectProfileBrowserProcess(record.pid, dirname(path), record.executablePath)
				: "mismatch";
			if (identity !== "mismatch") {
				return { ...record, identity };
			}
		} catch {
			// An inspection error is not evidence that the recorded browser is gone.
			return { ...record, identity: "unknown" };
		}
	}
	if (options?.pruneStale !== false) {
		rmSync(path, { force: true });
	}
	return undefined;
}

export async function readVerifiedProcessMarker(
	path: string,
	isAlive: (pid: number) => boolean,
): Promise<ProcessMarkerRecord | undefined> {
	const marker = await readLiveProcessMarker(path, isAlive);
	if (marker?.identity === "unknown") {
		throw new Error(
			`Cannot use shared browser profile ${dirname(path)}: ${basename(path)} points to PID ${marker.pid}, but its process identity could not be verified. Quit the browser using this profile, then retry.`,
		);
	}
	return marker;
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

async function resolveHostRecord(
	markerPath: string,
	isAlive: (pid: number) => boolean,
	existingHost: ProcessMarkerRecord | null | undefined,
): Promise<ProcessMarkerRecord | undefined> {
	if (existingHost !== undefined) {
		return existingHost ?? undefined;
	}
	return readVerifiedProcessMarker(markerPath, isAlive);
}

export async function stopSharedHostLocked(options: {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly readEndpoint: (profileDir: string) => DirectHostEndpoint | undefined;
	readonly probePort: (port: number) => Promise<boolean>;
	readonly isAlive: (pid: number) => boolean;
	readonly existingHost?: ProcessMarkerRecord | null | undefined;
}): Promise<void> {
	const markerPath = hostMarkerPath(options.profileDir);
	const hostRecord = await resolveHostRecord(markerPath, options.isAlive, options.existingHost);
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
		// CDP shutdown can take seconds; the old numeric PID may have been recycled meanwhile.
		if (
			!exitedAfterCdp &&
			(await readVerifiedProcessMarker(markerPath, options.isAlive))?.pid === hostRecord.pid
		) {
			sendSigtermSafely(hostRecord.pid);
			await waitForProcessExit(hostRecord.pid, Date.now() + 3_000, options.isAlive);
		}
		rmSync(markerPath, { force: true });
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

async function openDirectCleanAuthWindow(options: {
	readonly directBin: string;
	readonly hostSession: string;
	readonly profileDir: string;
	readonly requestedUrl: string | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly existingAuth: ProcessMarkerRecord | undefined;
}): Promise<OpenSharedAuthResult> {
	const authArgs = [
		`--user-data-dir=${options.profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		...buildLinuxContainerBrowserFlags(options.env),
		...buildUpstreamLaunchFlags(options.env, options.cwd),
		...(options.requestedUrl !== undefined ? [options.requestedUrl] : []),
	];
	if (options.existingAuth !== undefined) {
		await spawnDetachedBrowser(options.directBin, authArgs, options.env);
		return {
			hostSession: options.hostSession,
			profileDir: options.profileDir,
			pid: options.existingAuth.pid,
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

async function closeLiveAuthWindow(
	profileDir: string,
	pid: number,
	isAlive: (pid: number) => boolean,
): Promise<void> {
	sendSigtermSafely(pid);
	const exited = await waitForProcessExit(pid, Date.now() + PROCESS_EXIT_TIMEOUT_MS, isAlive);
	if (!exited) {
		throw new Error(
			`Sign-in browser (PID ${pid}) is still running. Quit that browser window (Cmd+Q) first, then run /browser-auth --headless again.`,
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
	const authPath = authMarkerPath(options.profileDir);
	const liveAuth = await readVerifiedProcessMarker(authPath, options.isAlive);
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
				existingAuth: await readVerifiedProcessMarker(authPath, options.isAlive),
			});
		}
		return launchFallbackAuthWindow({ ...options, url: options.requestedUrl ?? "about:blank" });
	}

	let existingHost: ProcessMarkerRecord | null | undefined;
	if (liveAuth !== undefined) {
		// Block before closing the auth window if a host also has unverified ownership.
		existingHost =
			(await readVerifiedProcessMarker(hostMarkerPath(options.profileDir), options.isAlive)) ??
			null;
		await closeLiveAuthWindow(options.profileDir, liveAuth.pid, options.isAlive);
	}
	await stopSharedHostLocked({ ...options, existingHost });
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
