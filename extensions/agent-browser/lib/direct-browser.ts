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
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants as fsConstants,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleepRef } from "node:timers/promises";
import { isWindowsExecutable } from "../../../scripts/windows-paths.mjs";
import {
	type BrowserEndpoint,
	browserWebSocketUrl,
	parseBrowserEndpoint,
	readBrowserEndpoint,
	verifyBrowserEndpoint,
} from "./browser-cdp.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText, sliceUtf8Head } from "../../../src/portable/text.js";
import { browserTiming, DAEMON_CLOSE_TIMEOUT_MS } from "./browser-timing.js";
import { darwinAuthWindowProbe } from "./darwin-auth-window.js";
import {
	type BrowserConfig,
	detectPreferredBrowserExecutable,
	expandHome,
	resolveNativePath,
	resolveWorkingDirectory,
} from "./config.js";
import { startHostWatch, stopHostWatch } from "./host-watch.js";
import {
	closeSucceeded,
	inspectActiveDaemonPid,
	readActiveDaemonPid,
	daemonInventory,
	inventoryEnv,
} from "./shared-session.js";
import { DEFAULT_TIMEOUT_MS, runAgentBrowser } from "./process.js";
import { inspectProfileBrowserProcess, probeProcess } from "./process-identity.js";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	resolveUpstreamLaunchFlags,
	upstreamExecutablePath,
	upstreamLaunchRequiresAgentBrowser,
} from "./upstream-launch-flags.js";

export interface OpenSharedAuthResult {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly port?: number;
	readonly pid?: number;
	readonly headed: boolean;
	readonly cleanAuth: boolean;
	readonly alreadyHeadless?: boolean;
	readonly url?: string;
}

interface ProcessMarkerRecord {
	readonly pid: number;
	readonly creationTime?: string;
	readonly executablePath?: string;
	readonly endpoint?: BrowserEndpoint;
	readonly launchedAt?: number;
}

export type VerifiedMarker = ProcessMarkerRecord & {
	readonly identity: "match";
	readonly creationTime: string;
};
type LiveMarker = VerifiedMarker | (ProcessMarkerRecord & { readonly identity: "unknown" });

const POLL_MS = 100;
/** Match `ensureSharedHost`'s 30s upstream launch budget for cold browser startup on slower CI VMs. */
const DIRECT_HOST_READY_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
/** Match `shared-browser`'s existing 5s host-close grace window for graceful profile flush. */
const PROCESS_EXIT_TIMEOUT_MS = 5_000;
const CDP_CLOSE_TIMEOUT_MS = 3_000;

export function buildDirectBrowserFlags(env: NodeJS.ProcessEnv, cwd: string): string[] {
	const args = [...buildLinuxContainerBrowserFlags(env), ...buildUpstreamLaunchFlags(env, cwd)];
	// A sandboxed HOME has no Keychain. Without this flag Chrome/Brave can block on a
	// desktop SecurityAgent prompt instead of launching.
	if (
		process.platform === "darwin" &&
		!existsSync(join(env.HOME ?? homedir(), "Library", "Keychains")) &&
		!args.some((arg) => arg === "--use-mock-keychain" || arg.startsWith("--password-store="))
	) {
		args.push("--use-mock-keychain");
	}
	return args;
}

function sendSigtermSafely(pid: number): void {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return;
	}
}

export function resolveDirectBrowserExecutable(
	config: BrowserConfig,
	env: NodeJS.ProcessEnv,
	cwd: string = resolveWorkingDirectory(),
): string | undefined {
	const isExecutableFile = (candidate: string): boolean => {
		try {
			if (!statSync(candidate).isFile()) {
				return false;
			}
			if (process.platform === "win32") {
				return isWindowsExecutable(candidate);
			}
			accessSync(candidate, fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	if (hasText(config.executablePath)) {
		const candidate = resolveNativePath(expandHome(config.executablePath), cwd);
		if (!isExecutableFile(candidate)) {
			throw new Error(`Configured browser executable not found: ${config.executablePath}`);
		}
		return candidate;
	}
	if (process.platform !== "win32" && hasText(env.AGENT_BROWSER_EXECUTABLE_PATH)) {
		const candidate = resolveNativePath(expandHome(env.AGENT_BROWSER_EXECUTABLE_PATH), cwd);
		return isExecutableFile(candidate) ? candidate : undefined;
	}
	// An injected CLI flag would override the executable selected by upstream config.
	return upstreamExecutablePath(env, cwd) === undefined
		? detectPreferredBrowserExecutable(env)
		: undefined;
}

export function authMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-auth.json");
}

export function hostMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-host.json");
}

export function headedHoldMarkerPath(profileDir: string): string {
	return join(profileDir, ".pi-headed-hold.json");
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
	const endpoint = parseBrowserEndpoint(raw.port, raw.browserId);
	return {
		pid: raw.pid,
		...(typeof raw.creationTime === "string" && raw.creationTime.length > 0
			? { creationTime: raw.creationTime }
			: {}),
		...(endpoint === undefined ? {} : { endpoint }),
		...(typeof raw.executablePath === "string" ? { executablePath: raw.executablePath } : {}),
		...(typeof raw.launchedAt === "number" && Number.isFinite(raw.launchedAt) && raw.launchedAt > 0
			? { launchedAt: raw.launchedAt }
			: {}),
	};
}

export function readProcessMarker(path: string): ProcessMarkerRecord | undefined {
	try {
		const record = parseProcessMarkerRecord(JSON.parse(readFileSync(path, "utf8")));
		if (record !== undefined) {
			return record;
		}
		throw new Error("Invalid process marker");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw new Error(`Cannot verify shared browser process marker ${path}.`, { cause: error });
	}
}

export function readRecordedHostEndpoint(profileDir: string): BrowserEndpoint | null | undefined {
	const marker = readProcessMarker(hostMarkerPath(profileDir));
	return marker === undefined ? undefined : (marker.endpoint ?? null);
}

export async function readLiveProcessMarker(
	path: string,
	options?: { readonly pruneStale?: boolean; readonly env?: NodeJS.ProcessEnv },
): Promise<LiveMarker | undefined> {
	const record = readProcessMarker(path);
	if (record === undefined) {
		return undefined;
	}
	const ownership = await inspectProfileBrowserProcess(record, dirname(path), options?.env);
	switch (ownership.kind) {
		case "match":
			return { ...record, identity: "match", creationTime: ownership.creationTime };
		case "unknown":
			return { ...record, identity: "unknown" };
		case "dead":
		case "mismatch":
			if (options?.pruneStale !== false) {
				rmSync(path, { force: true });
			}
			return undefined;
	}
}

function unverifiedMarkerError(path: string, pid: number): Error {
	return new Error(
		`Cannot use shared browser profile ${dirname(path)}: ${basename(path)} points to PID ${pid}, but its process identity could not be verified. Quit the browser using this profile, then retry.`,
	);
}

export async function readVerifiedProcessMarker(
	path: string,
	env?: NodeJS.ProcessEnv,
): Promise<VerifiedMarker | undefined> {
	const marker = await readLiveProcessMarker(path, env !== undefined ? { env } : undefined);
	if (marker?.identity === "unknown") {
		throw unverifiedMarkerError(path, marker.pid);
	}
	return marker;
}

function writeProcessMarker(path: string, record: ProcessMarkerRecord): void {
	const temp = `${path}.${randomUUID()}.tmp`;
	writeFileSync(
		temp,
		JSON.stringify({
			pid: record.pid,
			creationTime: record.creationTime,
			executablePath: record.executablePath,
			...(record.launchedAt !== undefined ? { launchedAt: record.launchedAt } : {}),
			...record.endpoint,
		}),
		{ mode: 0o600 },
	);
	try {
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

async function waitForProcessExit(pid: number, deadline: number): Promise<boolean> {
	if (probeProcess(pid) === "dead") {
		return true;
	}
	if (Date.now() >= deadline) {
		return false;
	}
	await sleepRef(POLL_MS);
	return waitForProcessExit(pid, deadline);
}

/**
 * Gracefully shut down the recorded CDP browser so Chromium flushes profile data.
 */
async function closeHostViaCdp(endpoint: BrowserEndpoint): Promise<boolean> {
	if ((await verifyBrowserEndpoint(endpoint)) !== "match") {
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
		const ws = new WebSocket(browserWebSocketUrl(endpoint));
		ws.addEventListener("open", () => {
			sent = true;
			ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
		});
		ws.addEventListener("close", () => finish(sent));
		ws.addEventListener("error", () => finish(sent));
	});
}

interface SpawnedBrowser {
	readonly child: ChildProcess;
	readonly pid: number;
	readonly readStderr: () => string;
}

const MAX_LAUNCH_STDERR_BYTES = 4096;

interface UnrefableStream {
	readonly unref: () => void;
}

function isUnrefableStream(stream: object): stream is UnrefableStream {
	return "unref" in stream && typeof stream.unref === "function";
}

function withLaunchStderr(error: unknown, spawned: SpawnedBrowser): Error {
	const message = error instanceof Error ? error.message : String(error);
	const stderr = spawned.readStderr().trim();
	if (stderr.length === 0 || message.includes("Stderr:")) {
		return error instanceof Error ? error : new Error(message);
	}
	return new Error(`${message} Stderr: ${stderr}`, { cause: error });
}

async function spawnDetachedBrowser(
	executablePath: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): Promise<SpawnedBrowser> {
	const child = spawn(executablePath, [...args], {
		cwd: resolveWorkingDirectory(),
		env,
		stdio: ["ignore", "ignore", "pipe"],
		detached: true,
	});
	let stderr = "";
	const stream = child.stderr;
	stream.on("data", (chunk: Buffer | string) => {
		if (Buffer.byteLength(stderr, "utf8") >= MAX_LAUNCH_STDERR_BYTES) {
			return;
		}
		stderr += chunk.toString();
		if (Buffer.byteLength(stderr, "utf8") > MAX_LAUNCH_STDERR_BYTES) {
			stderr = sliceUtf8Head(stderr, MAX_LAUNCH_STDERR_BYTES);
		}
	});
	if (isUnrefableStream(stream)) {
		stream.unref();
	}
	await once(child, "spawn");
	child.unref();
	if (child.pid === undefined) {
		throw new Error(`Failed to obtain PID for browser executable: ${executablePath}`);
	}
	return { child, pid: child.pid, readStderr: () => stderr };
}

async function checkLauncher(
	{ child, pid }: SpawnedBrowser,
	executablePath: string,
	signal?: AbortSignal,
): Promise<void> {
	await sleepRef(POLL_MS, undefined, { signal });
	signal?.throwIfAborted();
	if (child.exitCode !== null || child.signalCode !== null || probeProcess(pid) === "dead") {
		const reason =
			child.signalCode === null ? `code ${String(child.exitCode)}` : `signal ${child.signalCode}`;
		throw new Error(`Browser executable (${executablePath}) exited immediately (${reason}).`);
	}
}

type LaunchedBrowser = VerifiedMarker & { readonly executablePath: string };

function hasChildExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

async function captureLaunchedProcess(
	spawned: SpawnedBrowser,
	executablePath: string,
	markerPath: string,
	deadline: number,
	signal?: AbortSignal,
	unverifiedError: (pid: number) => Error = (targetPid) =>
		unverifiedMarkerError(markerPath, targetPid),
): Promise<LaunchedBrowser> {
	const { child, pid } = spawned;
	signal?.throwIfAborted();
	if (hasChildExited(child)) {
		throw new Error(
			`Browser executable (${executablePath}) did not leave a live, verified profile owner (PID ${pid}).`,
		);
	}
	const ownership = await inspectProfileBrowserProcess(
		{ pid, executablePath },
		dirname(markerPath),
	);
	signal?.throwIfAborted();
	if (hasChildExited(child)) {
		throw new Error(
			`Browser executable (${executablePath}) did not leave a live, verified profile owner (PID ${pid}).`,
		);
	}
	if (ownership.kind === "unknown" && probeProcess(pid) === "live") {
		if (Date.now() >= deadline) {
			throw unverifiedError(pid);
		}
		await sleepRef(POLL_MS, undefined, { signal });
		return captureLaunchedProcess(
			spawned,
			executablePath,
			markerPath,
			deadline,
			signal,
			unverifiedError,
		);
	}
	if (ownership.kind !== "match") {
		throw new Error(
			`Browser executable (${executablePath}) did not leave a live, verified profile owner (PID ${pid}).`,
		);
	}
	return { identity: "match", pid, executablePath, creationTime: ownership.creationTime };
}

async function waitForDirectHostEndpoint(options: {
	readonly browser: LaunchedBrowser;
	readonly profileDir: string;
	readonly deadline: number;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
	options.signal?.throwIfAborted();
	const markerPath = hostMarkerPath(options.profileDir);
	const endpoint = readBrowserEndpoint(options.profileDir);
	if (endpoint !== undefined && (await verifyBrowserEndpoint(endpoint)) === "match") {
		options.signal?.throwIfAborted();
		const ownership = await inspectProfileBrowserProcess(options.browser, options.profileDir);
		if (ownership.kind === "match") {
			writeProcessMarker(markerPath, { ...options.browser, endpoint });
			return endpoint;
		}
		if (ownership.kind === "unknown" && Date.now() >= options.deadline) {
			throw unverifiedMarkerError(markerPath, options.browser.pid);
		}
	}
	if (probeProcess(options.browser.pid) === "dead") {
		throw new Error(
			`Shared persistent browser (${options.browser.executablePath}) exited before DevToolsActivePort in ${options.profileDir} became ready.`,
		);
	}
	if (Date.now() >= options.deadline) {
		throw new Error(
			`Timed out waiting for shared persistent browser (${options.browser.executablePath}) DevToolsActivePort in ${options.profileDir}.`,
		);
	}
	await sleepRef(POLL_MS, undefined, { signal: options.signal });
	return waitForDirectHostEndpoint(options);
}

async function stopUnverifiedChild({ child, pid }: SpawnedBrowser): Promise<void> {
	// The spawn handle proves ownership even before Chrome's SingletonLock can.
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	child.kill("SIGTERM");
	if (!(await waitForProcessExit(pid, Date.now() + browserTiming.sigtermGraceMs))) {
		throw new Error(`Shared browser (PID ${pid}) is still running.`);
	}
}

async function cleanupFailedLaunch(
	spawned: SpawnedBrowser,
	path: string,
	verified: boolean,
): Promise<void> {
	const { pid } = spawned;
	if (!verified) {
		await stopUnverifiedChild(spawned);
	}
	if (readProcessMarker(path)?.pid !== pid) {
		return;
	}
	if (!verified) {
		rmSync(path, { force: true });
	} else {
		const live = await readLiveProcessMarker(path);
		if (live?.identity === "unknown") {
			return;
		}
		if (live !== undefined) {
			await terminateMarkedBrowser(
				path,
				live,
				browserTiming.sigtermGraceMs,
				`Shared browser (PID ${pid}) is still running.`,
			);
		}
	}
	await stopHostWatch(dirname(path), pid);
}

export async function startDirectHeadlessHost(options: {
	readonly hostSession?: string;
	readonly executablePath: string;
	readonly profileDir: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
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
		"--mute-audio",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-default-apps",
		"--disable-sync",
		"--metrics-recording-only",
		...buildDirectBrowserFlags(options.env, options.cwd),
		"about:blank",
	];
	const markerPath = hostMarkerPath(options.profileDir);
	const deadline = Date.now() + DIRECT_HOST_READY_TIMEOUT_MS;
	const spawned = await spawnDetachedBrowser(options.executablePath, args, options.env);
	const { pid } = spawned;
	let verified = false;
	try {
		writeProcessMarker(markerPath, { pid, executablePath: options.executablePath });
		startHostWatch(options, pid);
		await checkLauncher(spawned, options.executablePath, options.signal);
		const browser = await captureLaunchedProcess(
			spawned,
			options.executablePath,
			markerPath,
			deadline,
			options.signal,
		);
		verified = true;
		writeProcessMarker(markerPath, browser);
		return await waitForDirectHostEndpoint({
			browser,
			profileDir: options.profileDir,
			deadline,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
	} catch (error) {
		await cleanupFailedLaunch(spawned, markerPath, verified);
		throw withLaunchStderr(error, spawned);
	}
}

async function terminateMarkedBrowser(
	markerPath: string,
	browser: VerifiedMarker,
	graceMs: number,
	stillRunning: string,
	env?: NodeJS.ProcessEnv,
): Promise<void> {
	const ownership = await inspectProfileBrowserProcess(browser, dirname(markerPath), env);
	if (ownership.kind === "unknown") {
		throw unverifiedMarkerError(markerPath, browser.pid);
	}
	if (ownership.kind === "match") {
		sendSigtermSafely(browser.pid);
		if (!(await waitForProcessExit(browser.pid, Date.now() + graceMs))) {
			throw new Error(stillRunning);
		}
	}
	rmSync(markerPath, { force: true });
}

function delegatedPath(profileDir: string): string {
	return join(profileDir, ".pi-delegated.json");
}

function recordDelegatedHost(profileDir: string, cwd: string, env: NodeJS.ProcessEnv): void {
	writeFileSync(
		delegatedPath(profileDir),
		JSON.stringify({ ...daemonInventory(cwd, env), profileDir }),
		{ mode: 0o600 },
	);
}

function delegatedEnv(profileDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	const path = delegatedPath(profileDir);
	if (!existsSync(path)) {
		// A legacy delegated sign-in window only recorded the headed hold.
		return existsSync(join(profileDir, "DevToolsActivePort")) ||
			existsSync(headedHoldMarkerPath(profileDir))
			? env
			: undefined;
	}
	const data: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(data) || (data.profileDir !== undefined && data.profileDir !== profileDir)) {
		return undefined;
	}
	return typeof data.socketDir === "string" && typeof data.namespace === "string"
		? inventoryEnv({ socketDir: data.socketDir, namespace: data.namespace }, env)
		: undefined;
}

async function closeDelegatedDaemon(options: {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const { profileDir, hostSession, cwd } = options;
	const env = delegatedEnv(profileDir, options.env);
	if (env === undefined) {
		return;
	}
	const daemon = await inspectActiveDaemonPid(hostSession, cwd, env);
	if (daemon.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}.`);
	}
	if (daemon.status === "live") {
		const result = await runAgentBrowser({
			args: ["--json", "--session", hostSession, "close"],
			cwd,
			env,
			timeoutMs: DAEMON_CLOSE_TIMEOUT_MS,
		});
		if (!closeSucceeded(result)) {
			throw new Error(
				result.spawnError ?? formatFailureDetail(result.stderr, result.stdout, result.exitCode),
			);
		}
	}
	rmSync(delegatedPath(profileDir), { force: true });
}

export async function stopSharedHostLocked(options: {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const markerPath = hostMarkerPath(options.profileDir);
	const marker = readProcessMarker(markerPath);
	const host = await readVerifiedProcessMarker(markerPath, options.env);
	if (host !== undefined) {
		const closedViaCdp = host.endpoint !== undefined && (await closeHostViaCdp(host.endpoint));
		if (
			closedViaCdp &&
			(await waitForProcessExit(host.pid, Date.now() + PROCESS_EXIT_TIMEOUT_MS))
		) {
			rmSync(markerPath, { force: true });
		} else {
			await terminateMarkedBrowser(
				markerPath,
				host,
				browserTiming.sigtermGraceMs,
				`Shared browser (PID ${host.pid}) is still running. Quit the browser using this profile, then retry.`,
				options.env,
			);
		}
	} else {
		const endpoint = marker === undefined ? readBrowserEndpoint(options.profileDir) : undefined;
		await closeDelegatedDaemon(options);
		if (endpoint !== undefined && (await closeHostViaCdp(endpoint))) {
			await sleepRef(250);
		}
	}
	if (marker !== undefined) {
		await stopHostWatch(options.profileDir, marker.pid);
	}
	rmSync(headedHoldMarkerPath(options.profileDir), { force: true });
	rmSync(join(options.profileDir, "DevToolsActivePort"), { force: true });
}

async function cleanupFailedAuthLaunch(
	spawned: SpawnedBrowser,
	markerPath: string,
	markerWritten: boolean,
): Promise<void> {
	try {
		if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
			await stopUnverifiedChild(spawned);
		}
	} catch {
		// Best-effort cleanup; preserve the launch failure message.
	}
	if (markerWritten) {
		rmSync(markerPath, { force: true });
	}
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
		...buildDirectBrowserFlags(options.env, options.cwd),
		...(options.requestedUrl !== undefined ? [options.requestedUrl] : []),
	];
	if (options.existingAuth !== undefined) {
		await spawnDetachedBrowser(options.directBin, authArgs, options.env);
		writeProcessMarker(authMarkerPath(options.profileDir), {
			...options.existingAuth,
			launchedAt: Date.now(),
		});
		return {
			hostSession: options.hostSession,
			profileDir: options.profileDir,
			pid: options.existingAuth.pid,
			headed: true,
			cleanAuth: true,
			...(options.requestedUrl !== undefined ? { url: options.requestedUrl } : {}),
		};
	}
	const deadline = Date.now() + DIRECT_HOST_READY_TIMEOUT_MS;
	const markerPath = authMarkerPath(options.profileDir);
	const spawned = await spawnDetachedBrowser(options.directBin, authArgs, options.env);
	const { pid } = spawned;
	let markerWritten = false;
	try {
		await checkLauncher(spawned, options.directBin);
		const captured = await captureLaunchedProcess(
			spawned,
			options.directBin,
			markerPath,
			deadline,
			undefined,
			(targetPid) =>
				new Error(
					`Cannot verify sign-in browser process (PID ${targetPid}). Quit the browser using this profile, then retry.`,
				),
		);
		writeProcessMarker(markerPath, { ...captured, launchedAt: Date.now() });
		markerWritten = true;
		return {
			hostSession: options.hostSession,
			profileDir: options.profileDir,
			pid,
			headed: true,
			cleanAuth: true,
			...(options.requestedUrl !== undefined ? { url: options.requestedUrl } : {}),
		};
	} catch (error) {
		await cleanupFailedAuthLaunch(spawned, markerPath, markerWritten);
		throw withLaunchStderr(error, spawned);
	}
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
		!resolveUpstreamLaunchFlags(env, cwd).hasProxyAuth &&
		!upstreamLaunchRequiresAgentBrowser(env, cwd)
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
}): Promise<OpenSharedAuthResult> {
	const executablePath = resolveDirectBrowserExecutable(options.config, options.env, options.cwd);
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
	const endpoint = readBrowserEndpoint(options.profileDir);
	if (endpoint === undefined || (await verifyBrowserEndpoint(endpoint)) !== "match") {
		throw new Error(
			`Shared auth browser launched (${options.hostSession}), but DevToolsActivePort in ${options.profileDir} is not reachable.`,
		);
	}
	recordDelegatedHost(options.profileDir, options.cwd, authEnv);
	if (options.headed) {
		const pid = await readActiveDaemonPid(options.hostSession, options.cwd, authEnv);
		writeFileSync(headedHoldMarkerPath(options.profileDir), JSON.stringify({ ...endpoint, pid }), {
			mode: 0o600,
		});
	} else {
		rmSync(headedHoldMarkerPath(options.profileDir), { force: true });
	}
	return {
		hostSession: options.hostSession,
		profileDir: options.profileDir,
		port: endpoint.port,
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
	readonly authRetryHint?: string;
}): Promise<OpenSharedAuthResult> {
	const authPath = authMarkerPath(options.profileDir);
	const liveAuth = await readVerifiedProcessMarker(authPath, options.env);
	if (
		!options.headed &&
		liveAuth === undefined &&
		!existsSync(headedHoldMarkerPath(options.profileDir))
	) {
		const existingEndpoint = readBrowserEndpoint(options.profileDir);
		if (
			existingEndpoint !== undefined &&
			(await verifyBrowserEndpoint(existingEndpoint)) === "match"
		) {
			return {
				hostSession: options.hostSession,
				profileDir: options.profileDir,
				port: existingEndpoint.port,
				headed: false,
				cleanAuth: false,
				alreadyHeadless: true,
				...(options.requestedUrl !== undefined ? { url: options.requestedUrl } : {}),
			};
		}
	}
	const directBin = resolveDirectBrowserExecutable(options.config, options.env, options.cwd);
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
				existingAuth: await readVerifiedProcessMarker(authPath, options.env),
			});
		}
		return launchFallbackAuthWindow({ ...options, url: options.requestedUrl ?? "about:blank" });
	}

	if (liveAuth !== undefined) {
		// Preflight the host first, then recheck the auth process immediately before signaling.
		await readVerifiedProcessMarker(hostMarkerPath(options.profileDir), options.env);
		await terminateMarkedBrowser(
			authPath,
			liveAuth,
			PROCESS_EXIT_TIMEOUT_MS,
			`Sign-in browser (PID ${liveAuth.pid}) is still running. ${options.authRetryHint ?? "Quit the browser and retry."}`,
			options.env,
		);
	}
	await stopSharedHostLocked(options);
	if (useDirect) {
		const endpoint = await startDirectHeadlessHost({
			executablePath: directBin,
			profileDir: options.profileDir,
			cwd: options.cwd,
			env: options.env,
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

function readMarkerMtimeMs(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

/**
 * On macOS, closing the last browser window leaves Chromium running with zero windows, blocking
 * agent attachment until Cmd+Q. When a verified `/browser-auth` browser is past its startup grace
 * and confirmed to have no open windows, terminate it cleanly so profile data flushes and the
 * headless host can start.
 */
export async function tryReleaseWindowlessDarwinAuthBrowser(options: {
	readonly profileDir: string;
	readonly liveAuth: VerifiedMarker;
	readonly env: NodeJS.ProcessEnv;
	readonly stillRunningMessage: string;
	readonly signal?: AbortSignal;
}): Promise<boolean> {
	if (darwinAuthWindowProbe.platform() !== "darwin") {
		return false;
	}
	const authPath = authMarkerPath(options.profileDir);
	const launchedAt = options.liveAuth.launchedAt ?? readMarkerMtimeMs(authPath);
	if (launchedAt !== undefined && Date.now() - launchedAt < browserTiming.authWindowGraceMs) {
		return false;
	}
	const state = await darwinAuthWindowProbe.probe(
		options.liveAuth.pid,
		options.env,
		options.signal,
	);
	if (state !== "none") {
		return false;
	}
	await terminateMarkedBrowser(
		authPath,
		options.liveAuth,
		PROCESS_EXIT_TIMEOUT_MS,
		options.stillRunningMessage,
		options.env,
	);
	return true;
}

export async function startAgentBrowserHostProcess(options: {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly config: BrowserConfig;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
	const { hostSession, profileDir, config, cwd, env } = options;
	await closeDelegatedDaemon(options);
	rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
	const executablePath = resolveDirectBrowserExecutable(config, env, cwd);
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
	const endpoint = readBrowserEndpoint(profileDir);
	if (endpoint === undefined || (await verifyBrowserEndpoint(endpoint)) !== "match") {
		throw new Error(
			`Shared persistent browser started (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
		);
	}
	recordDelegatedHost(profileDir, cwd, env);
	rmSync(headedHoldMarkerPath(profileDir), { force: true });
	return endpoint;
}
