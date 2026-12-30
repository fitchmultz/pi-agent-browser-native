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
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleepRef } from "node:timers/promises";
import { isWindowsExecutable } from "../../../scripts/windows-paths.mjs";
import {
	type BrowserEndpoint,
	closeHostViaCdp,
	parseBrowserEndpoint,
	readBrowserEndpoint,
	verifyBrowserEndpoint,
} from "./browser-cdp.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import {
	browserTiming,
	DAEMON_CLOSE_TIMEOUT_MS,
	type DaemonCloseTiming,
} from "./browser-timing.js";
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
	resolveUpstreamLaunchState,
	upstreamExecutablePath,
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

function resolveDarwinHome(env: NodeJS.ProcessEnv): string {
	for (const candidate of [env.HOME, homedir()]) {
		const trimmed = candidate?.trim();
		if (hasText(trimmed)) {
			return trimmed;
		}
	}
	try {
		return userInfo().homedir.trim();
	} catch {
		return "";
	}
}

export function buildDirectBrowserFlags(env: NodeJS.ProcessEnv, cwd: string): string[] {
	const upstreamFlags = buildUpstreamLaunchFlags(env, cwd);
	const args = [
		...buildLinuxContainerBrowserFlags(env).filter((flag) => !upstreamFlags.includes(flag)),
		...upstreamFlags,
	];
	// A sandboxed HOME has no Keychain. Without this flag Chrome/Brave can block on a
	// desktop SecurityAgent prompt instead of launching.
	const darwinHome = process.platform === "darwin" ? resolveDarwinHome(env) : "";
	if (
		process.platform === "darwin" &&
		!(darwinHome.length > 0 && existsSync(join(darwinHome, "Library", "Keychains"))) &&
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
		// Process already exited.
	}
}

function isExecutableFile(candidate: string): boolean {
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
}

export function resolveDirectBrowserExecutable(
	config: BrowserConfig,
	env: NodeJS.ProcessEnv,
	cwd: string = resolveWorkingDirectory(),
): string | undefined {
	const configuredPath = config.executablePath?.trim();
	if (hasText(configuredPath)) {
		const candidate = resolveNativePath(expandHome(configuredPath), cwd);
		if (!isExecutableFile(candidate)) {
			throw new Error(`Configured browser executable not found: ${configuredPath}`);
		}
		return candidate;
	}
	const envPath = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
	if (hasText(envPath)) {
		const candidate = resolveNativePath(expandHome(envPath), cwd);
		return isExecutableFile(candidate) ? candidate : undefined;
	}
	// An injected CLI flag would override the executable selected by upstream config.
	return upstreamExecutablePath(env, cwd) === undefined
		? detectPreferredBrowserExecutable(env)
		: undefined;
}

export const authMarkerPath = (profileDir: string): string => join(profileDir, ".pi-auth.json");
export const hostMarkerPath = (profileDir: string): string => join(profileDir, ".pi-host.json");
export const headedHoldMarkerPath = (profileDir: string): string =>
	join(profileDir, ".pi-headed-hold.json");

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
	const { creationTime, executablePath, launchedAt } = raw;
	return {
		pid: raw.pid,
		...(typeof creationTime === "string" && creationTime.length > 0 ? { creationTime } : {}),
		...(endpoint !== undefined ? { endpoint } : {}),
		...(typeof executablePath === "string" ? { executablePath } : {}),
		...(typeof launchedAt === "number" && Number.isFinite(launchedAt) && launchedAt > 0
			? { launchedAt }
			: {}),
	};
}

const isEnoent = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

export function readProcessMarker(path: string): ProcessMarkerRecord | undefined {
	try {
		const record = parseProcessMarkerRecord(JSON.parse(readFileSync(path, "utf8")));
		if (record !== undefined) {
			return record;
		}
		throw new Error("Invalid process marker");
	} catch (error) {
		if (isEnoent(error)) {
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

function writeJsonFileAtomic(path: string, data: unknown): void {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

function writeProcessMarker(path: string, record: ProcessMarkerRecord): void {
	const { pid, creationTime, executablePath, launchedAt, endpoint } = record;
	writeJsonFileAtomic(path, {
		pid,
		creationTime,
		executablePath,
		...(launchedAt !== undefined ? { launchedAt } : {}),
		...endpoint,
	});
}

async function waitForProcessExit(
	pid: number,
	deadline: number,
	signal?: AbortSignal,
): Promise<boolean> {
	while (true) {
		if (probeProcess(pid) === "dead") {
			return true;
		}
		signal?.throwIfAborted();
		if (Date.now() >= deadline) {
			return false;
		}
		await sleepRef(POLL_MS, undefined, signal !== undefined ? { signal } : undefined);
	}
}

interface SpawnedBrowser {
	readonly child: ChildProcess;
	readonly pid: number;
	readonly readStderr: () => string;
	readonly stopStderr: () => void;
}

const MAX_LAUNCH_STDERR_BYTES = 4096;

const isAbortFailure = (error: unknown, signal?: AbortSignal): boolean =>
	(signal?.aborted === true && error === signal.reason) ||
	(error instanceof Error && error.name === "AbortError");

const isUnrefableStream = (stream: object): stream is { readonly unref: () => void } =>
	"unref" in stream && typeof stream.unref === "function";

const hasChildExited = (child: ChildProcess): boolean =>
	child.exitCode !== null || child.signalCode !== null;

function withLaunchStderr(error: unknown, spawned: SpawnedBrowser, signal?: AbortSignal): Error {
	if (error instanceof Error && isAbortFailure(error, signal)) {
		return error;
	}
	const message = error instanceof Error ? error.message : String(error);
	const stderr = spawned.readStderr().trim();
	if (stderr.length === 0 || message.includes("Stderr:")) {
		return error instanceof Error ? error : new Error(message);
	}
	return new Error(`${message} Stderr: ${stderr}`, { cause: error });
}

function attachLaunchStderr(stream: NodeJS.ReadableStream): {
	readonly readStderr: () => string;
	readonly stopStderr: () => void;
} {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	let truncated = false;
	const onData = (chunk: Buffer | string): void => {
		if (totalBytes >= MAX_LAUNCH_STDERR_BYTES) {
			truncated = true;
			return;
		}
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		if (buf.length === 0) {
			return;
		}
		const remaining = MAX_LAUNCH_STDERR_BYTES - totalBytes;
		const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
		chunks.push(slice);
		totalBytes += slice.length;
		truncated = truncated || buf.length > remaining;
	};
	stream.on("error", () => {
		// Ignore pipe errors on detached browser stderr.
	});
	stream.on("data", onData);
	if (isUnrefableStream(stream)) {
		stream.unref();
	}
	return {
		stopStderr: () => {
			stream.off("data", onData);
			stream.resume();
		},
		readStderr: () => {
			if (chunks.length === 0) {
				return "";
			}
			const combined = Buffer.concat(chunks, totalBytes);
			return truncated ? new StringDecoder("utf8").write(combined) : combined.toString("utf8");
		},
	};
}

async function spawnDetachedBrowser(
	executablePath: string,
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<SpawnedBrowser> {
	const child = spawn(executablePath, [...args], {
		cwd: resolveWorkingDirectory(cwd),
		env,
		stdio: ["ignore", "ignore", "pipe"],
		detached: true,
	});
	const stderr = attachLaunchStderr(child.stderr);
	try {
		await once(child, "spawn");
		child.unref();
		if (child.pid === undefined) {
			throw new Error(`Failed to obtain PID for browser executable: ${executablePath}`);
		}
		return { child, pid: child.pid, ...stderr };
	} catch (error) {
		stderr.stopStderr();
		throw error;
	}
}

async function checkLauncher(
	{ child, pid }: SpawnedBrowser,
	executablePath: string,
	signal?: AbortSignal,
): Promise<void> {
	await sleepRef(POLL_MS, undefined, { signal });
	signal?.throwIfAborted();
	if (hasChildExited(child) || probeProcess(pid) === "dead") {
		const reason =
			child.signalCode === null ? `code ${String(child.exitCode)}` : `signal ${child.signalCode}`;
		throw new Error(`Browser executable (${executablePath}) exited immediately (${reason}).`);
	}
}

type LaunchedBrowser = VerifiedMarker & { readonly executablePath: string };

async function captureLaunchedProcess(options: {
	readonly spawned: SpawnedBrowser;
	readonly executablePath: string;
	readonly markerPath: string;
	readonly env: NodeJS.ProcessEnv;
	readonly deadline: number;
	readonly signal?: AbortSignal;
	readonly unverifiedError?: (pid: number) => Error;
}): Promise<LaunchedBrowser> {
	const { spawned, executablePath, markerPath, env, deadline, signal } = options;
	const unverifiedError =
		options.unverifiedError ??
		((targetPid: number) => unverifiedMarkerError(markerPath, targetPid));
	const { child, pid } = spawned;
	const profileDir = dirname(markerPath);
	const notVerifiedMessage = `Browser executable (${executablePath}) did not leave a live, verified profile owner (PID ${pid}).`;
	while (true) {
		signal?.throwIfAborted();
		if (hasChildExited(child)) {
			throw new Error(notVerifiedMessage);
		}
		const ownership = await inspectProfileBrowserProcess({ pid, executablePath }, profileDir, env);
		signal?.throwIfAborted();
		if (hasChildExited(child)) {
			throw new Error(notVerifiedMessage);
		}
		if (ownership.kind === "match") {
			return { identity: "match", pid, executablePath, creationTime: ownership.creationTime };
		}
		if (ownership.kind === "unknown" && probeProcess(pid) === "live") {
			if (Date.now() >= deadline) {
				throw unverifiedError(pid);
			}
			await sleepRef(POLL_MS, undefined, { signal });
			continue;
		}
		throw new Error(notVerifiedMessage);
	}
}

interface WaitForEndpointOptions {
	readonly browser: LaunchedBrowser;
	readonly profileDir: string;
	readonly env: NodeJS.ProcessEnv;
	readonly deadline: number;
	readonly signal?: AbortSignal;
}

async function tryVerifyDirectHostEndpoint(
	options: WaitForEndpointOptions,
	markerPath: string,
): Promise<BrowserEndpoint | undefined> {
	const { browser, profileDir, env, deadline, signal } = options;
	const endpoint = readBrowserEndpoint(profileDir);
	if (endpoint === undefined || (await verifyBrowserEndpoint(endpoint, signal)) !== "match") {
		return undefined;
	}
	signal?.throwIfAborted();
	const ownership = await inspectProfileBrowserProcess(browser, profileDir, env);
	signal?.throwIfAborted();
	switch (ownership.kind) {
		case "match":
			writeProcessMarker(markerPath, { ...browser, endpoint });
			return endpoint;
		case "dead":
			throw new Error(
				`Shared persistent browser (${browser.executablePath}) exited before DevToolsActivePort in ${profileDir} became ready.`,
			);
		case "mismatch":
			throw new Error(
				`Shared persistent browser (${browser.executablePath}) lost profile ownership for ${profileDir} before DevToolsActivePort became ready.`,
			);
		case "unknown":
			if (Date.now() >= deadline) {
				throw unverifiedMarkerError(markerPath, browser.pid);
			}
			return undefined;
	}
}

async function waitForDirectHostEndpoint(
	options: WaitForEndpointOptions,
): Promise<BrowserEndpoint> {
	const { browser, profileDir, deadline, signal } = options;
	const markerPath = hostMarkerPath(profileDir);
	while (true) {
		signal?.throwIfAborted();
		const ready = await tryVerifyDirectHostEndpoint(options, markerPath);
		if (ready !== undefined) {
			return ready;
		}
		if (probeProcess(browser.pid) === "dead") {
			throw new Error(
				`Shared persistent browser (${browser.executablePath}) exited before DevToolsActivePort in ${profileDir} became ready.`,
			);
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`Timed out waiting for shared persistent browser (${browser.executablePath}) DevToolsActivePort in ${profileDir}.`,
			);
		}
		await sleepRef(POLL_MS, undefined, { signal });
	}
}

async function stopUnverifiedChild({ child, pid }: SpawnedBrowser): Promise<void> {
	// The spawn handle proves ownership even before Chrome's SingletonLock can.
	if (hasChildExited(child)) {
		return;
	}
	child.kill("SIGTERM");
	if (await waitForProcessExit(pid, Date.now() + browserTiming.sigtermGraceMs)) {
		return;
	}
	if (!hasChildExited(child)) {
		child.kill("SIGKILL");
	}
	if (!(await waitForProcessExit(pid, Date.now() + browserTiming.sigtermGraceMs))) {
		throw new Error(`Shared browser (PID ${pid}) is still running.`);
	}
}

async function cleanupFailedLaunch(
	spawned: SpawnedBrowser,
	path: string,
	verified: boolean,
	env: NodeJS.ProcessEnv,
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
		const live = await readLiveProcessMarker(path, { env });
		if (live?.identity === "unknown") {
			return;
		}
		if (live !== undefined) {
			await terminateMarkedBrowser(
				path,
				live,
				browserTiming.sigtermGraceMs,
				`Shared browser (PID ${pid}) is still running.`,
				env,
			);
		}
	}
	await stopHostWatch(dirname(path), pid);
}

const HEADLESS_BROWSER_FLAGS = [
	"--remote-debugging-port=0 --headless=new --no-first-run --no-default-browser-check",
	"--disable-blink-features=AutomationControlled --hide-scrollbars --window-size=1280,720",
	"--mute-audio --disable-background-networking --disable-component-update",
	"--disable-default-apps --disable-sync --metrics-recording-only",
]
	.join(" ")
	.split(" ");

export async function startDirectHeadlessHost(options: {
	readonly hostSession?: string;
	readonly executablePath: string;
	readonly profileDir: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
	const { executablePath, profileDir, cwd, env, signal } = options;
	signal?.throwIfAborted();
	rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
	const args = [
		`--user-data-dir=${profileDir}`,
		...HEADLESS_BROWSER_FLAGS,
		...buildDirectBrowserFlags(env, cwd),
		"about:blank",
	];
	const markerPath = hostMarkerPath(profileDir);
	const deadline = Date.now() + DIRECT_HOST_READY_TIMEOUT_MS;
	const spawned = await spawnDetachedBrowser(executablePath, args, cwd, env);
	const { pid } = spawned;
	let verified = false;
	const sig = signal !== undefined ? { signal } : {};
	try {
		writeProcessMarker(markerPath, { pid, executablePath });
		startHostWatch(options, pid);
		await checkLauncher(spawned, executablePath, signal);
		const browser = await captureLaunchedProcess({
			spawned,
			executablePath,
			markerPath,
			env,
			deadline,
			...sig,
		});
		verified = true;
		writeProcessMarker(markerPath, browser);
		return await waitForDirectHostEndpoint({ browser, profileDir, env, deadline, ...sig });
	} catch (error) {
		try {
			await cleanupFailedLaunch(spawned, markerPath, verified, env);
		} catch {
			// Best-effort cleanup; preserve the original launch or abort error.
		}
		if (signal?.aborted === true && error === signal.reason) {
			throw error;
		}
		throw withLaunchStderr(error, spawned, signal);
	} finally {
		spawned.stopStderr();
	}
}

async function terminateMarkedBrowser(
	markerPath: string,
	browser: VerifiedMarker,
	graceMs: number,
	stillRunning: string,
	env?: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<void> {
	const ownership = await inspectProfileBrowserProcess(browser, dirname(markerPath), env);
	signal?.throwIfAborted();
	if (ownership.kind === "unknown") {
		throw unverifiedMarkerError(markerPath, browser.pid);
	}
	if (ownership.kind === "match") {
		sendSigtermSafely(browser.pid);
		if (!(await waitForProcessExit(browser.pid, Date.now() + graceMs, signal))) {
			throw new Error(stillRunning);
		}
	}
	rmSync(markerPath, { force: true });
}

interface SharedHostTarget {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}

const delegatedPath = (profileDir: string): string => join(profileDir, ".pi-delegated.json");

function recordDelegatedHost(profileDir: string, cwd: string, env: NodeJS.ProcessEnv): void {
	writeJsonFileAtomic(delegatedPath(profileDir), { ...daemonInventory(cwd, env), profileDir });
}

function delegatedEnv(profileDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	const path = delegatedPath(profileDir);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (isEnoent(error)) {
			// A legacy delegated sign-in window only recorded the headed hold.
			return existsSync(join(profileDir, "DevToolsActivePort")) ||
				existsSync(headedHoldMarkerPath(profileDir))
				? env
				: undefined;
		}
		throw new Error(`Cannot read delegated browser metadata ${path}.`, { cause: error });
	}
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch (error) {
		throw new Error(`Malformed delegated browser metadata ${path}.`, { cause: error });
	}
	if (!isRecord(data) || (data.profileDir !== undefined && data.profileDir !== profileDir)) {
		return undefined;
	}
	return typeof data.socketDir === "string" && typeof data.namespace === "string"
		? inventoryEnv({ socketDir: data.socketDir, namespace: data.namespace }, env)
		: undefined;
}

async function closeDelegatedDaemon(options: DaemonCloseTiming & SharedHostTarget): Promise<void> {
	const { profileDir, hostSession, cwd, signal, shutdown } = options;
	signal?.throwIfAborted();
	const env = delegatedEnv(profileDir, options.env);
	if (env === undefined) {
		return;
	}
	const daemon = await inspectActiveDaemonPid(hostSession, cwd, env);
	signal?.throwIfAborted();
	if (daemon.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}.`);
	}
	if (daemon.status === "live") {
		const result = await runAgentBrowser({
			args: ["--json", "--session", hostSession, "close"],
			cwd,
			env,
			timeoutMs: shutdown === true ? 0 : DAEMON_CLOSE_TIMEOUT_MS,
			...(signal !== undefined ? { signal } : {}),
		});
		if (!closeSucceeded(result)) {
			throw new Error(
				result.spawnError ?? formatFailureDetail(result.stderr, result.stdout, result.exitCode),
			);
		}
	}
	rmSync(delegatedPath(profileDir), { force: true });
}

export async function stopSharedHostLocked(
	options: DaemonCloseTiming & SharedHostTarget,
): Promise<void> {
	const { profileDir, env, signal } = options;
	signal?.throwIfAborted();
	const markerPath = hostMarkerPath(profileDir);
	const marker = readProcessMarker(markerPath);
	const host = await readVerifiedProcessMarker(markerPath, env);
	signal?.throwIfAborted();
	if (host !== undefined) {
		const closedViaCdp =
			host.endpoint !== undefined && (await closeHostViaCdp(host.endpoint, signal));
		if (
			closedViaCdp &&
			(await waitForProcessExit(host.pid, Date.now() + PROCESS_EXIT_TIMEOUT_MS, signal))
		) {
			rmSync(markerPath, { force: true });
		} else {
			await terminateMarkedBrowser(
				markerPath,
				host,
				browserTiming.sigtermGraceMs,
				`Shared browser (PID ${host.pid}) is still running. Quit the browser using this profile, then retry.`,
				env,
				signal,
			);
		}
	} else {
		const endpoint = marker === undefined ? readBrowserEndpoint(profileDir) : undefined;
		await closeDelegatedDaemon(options);
		if (endpoint !== undefined && (await closeHostViaCdp(endpoint, signal))) {
			await sleepRef(250, undefined, signal !== undefined ? { signal } : undefined);
		}
	}
	if (marker !== undefined) {
		await stopHostWatch(profileDir, marker.pid);
	}
	rmSync(headedHoldMarkerPath(profileDir), { force: true });
	rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
}

async function cleanupFailedAuthLaunch(spawned: SpawnedBrowser): Promise<void> {
	try {
		if (!hasChildExited(spawned.child)) {
			await stopUnverifiedChild(spawned);
		}
	} catch {
		// Best-effort cleanup; preserve the launch failure message.
	}
}

function authResult(
	base: { readonly hostSession: string; readonly profileDir: string },
	fields: Omit<OpenSharedAuthResult, "hostSession" | "profileDir">,
): OpenSharedAuthResult {
	return { hostSession: base.hostSession, profileDir: base.profileDir, ...fields };
}

async function openDirectCleanAuthWindow(
	options: SharedHostTarget & {
		readonly directBin: string;
		readonly requestedUrl: string | undefined;
		readonly existingAuth: ProcessMarkerRecord | undefined;
	},
): Promise<OpenSharedAuthResult> {
	const { directBin, profileDir, requestedUrl, cwd, env, existingAuth } = options;
	const urlOption = requestedUrl !== undefined ? { url: requestedUrl } : {};
	const authArgs = [
		`--user-data-dir=${profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		...buildDirectBrowserFlags(env, cwd),
		...(requestedUrl !== undefined ? [requestedUrl] : []),
	];
	const markerPath = authMarkerPath(profileDir);
	if (existingAuth !== undefined) {
		(await spawnDetachedBrowser(directBin, authArgs, cwd, env)).stopStderr();
		writeProcessMarker(markerPath, { ...existingAuth, launchedAt: Date.now() });
		return authResult(options, {
			pid: existingAuth.pid,
			headed: true,
			cleanAuth: true,
			...urlOption,
		});
	}
	const deadline = Date.now() + DIRECT_HOST_READY_TIMEOUT_MS;
	const spawned = await spawnDetachedBrowser(directBin, authArgs, cwd, env);
	try {
		await checkLauncher(spawned, directBin);
		const captured = await captureLaunchedProcess({
			spawned,
			executablePath: directBin,
			markerPath,
			env,
			deadline,
			unverifiedError: (targetPid) =>
				new Error(
					`Cannot verify sign-in browser process (PID ${targetPid}). Quit the browser using this profile, then retry.`,
				),
		});
		writeProcessMarker(markerPath, { ...captured, launchedAt: Date.now() });
		return authResult(options, { pid: spawned.pid, headed: true, cleanAuth: true, ...urlOption });
	} catch (error) {
		await cleanupFailedAuthLaunch(spawned);
		throw withLaunchStderr(error, spawned);
	} finally {
		spawned.stopStderr();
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
	if (directBin === undefined || idleTimeoutMs !== 0) {
		return false;
	}
	const upstream = resolveUpstreamLaunchState(env, cwd);
	return !upstream.hasProxyAuth && !upstream.requiresAgentBrowser;
}

async function launchDelegatedBrowserEndpoint(
	options: SharedHostTarget & {
		readonly config: BrowserConfig;
		readonly headed: boolean;
		readonly url: string;
		readonly signal?: AbortSignal;
		readonly failureVerb: string;
		readonly unreachablePrefix: string;
	},
): Promise<BrowserEndpoint> {
	const { hostSession, profileDir, config, headed, url, cwd, env, signal } = options;
	const executablePath = resolveDirectBrowserExecutable(config, env, cwd);
	const args = buildHostLaunchArgs({
		hostSession,
		profileDir,
		executablePath,
		idleTimeoutMs: config.idleTimeoutMs,
		headed,
		url,
	});
	const result = await runAgentBrowser({
		args,
		cwd,
		env,
		timeoutMs: 30_000,
		...(signal !== undefined ? { signal } : {}),
	});
	if (hasText(result.spawnError)) {
		throw new Error(result.spawnError);
	}
	if (result.exitCode !== 0) {
		throw new Error(
			`Failed to ${options.failureVerb}: ${formatFailureDetail(result.stderr, result.stdout, result.exitCode)}`,
		);
	}
	const endpoint = readBrowserEndpoint(profileDir);
	if (endpoint === undefined || (await verifyBrowserEndpoint(endpoint)) !== "match") {
		throw new Error(
			`${options.unreachablePrefix} (${hostSession}), but DevToolsActivePort in ${profileDir} is not reachable.`,
		);
	}
	recordDelegatedHost(profileDir, cwd, env);
	return endpoint;
}

async function launchFallbackAuthWindow(
	options: SharedHostTarget & {
		readonly config: BrowserConfig;
		readonly headed: boolean;
		readonly url: string;
	},
): Promise<OpenSharedAuthResult> {
	const { hostSession, profileDir, headed, url, cwd, env } = options;
	const authEnv = headed ? { ...env, AGENT_BROWSER_BACKGROUND: "0" } : env;
	const endpoint = await launchDelegatedBrowserEndpoint({
		...options,
		env: authEnv,
		failureVerb: headed
			? `open shared auth browser (${hostSession})`
			: `switch shared browser (${hostSession}) to headless mode`,
		unreachablePrefix: "Shared auth browser launched",
	});
	if (headed) {
		const pid = await readActiveDaemonPid(hostSession, cwd, authEnv);
		writeJsonFileAtomic(headedHoldMarkerPath(profileDir), { ...endpoint, pid });
	} else {
		rmSync(headedHoldMarkerPath(profileDir), { force: true });
	}
	return authResult(options, { port: endpoint.port, headed, cleanAuth: false, url });
}

export async function runSharedAuthWindowLocked(
	options: SharedHostTarget & {
		readonly config: BrowserConfig;
		readonly headed: boolean;
		readonly requestedUrl: string | undefined;
		readonly authRetryHint?: string;
	},
): Promise<OpenSharedAuthResult> {
	const { config, profileDir, headed, requestedUrl, cwd, env, authRetryHint } = options;
	const authPath = authMarkerPath(profileDir);
	const liveAuth = await readVerifiedProcessMarker(authPath, env);
	const urlOption = requestedUrl !== undefined ? { url: requestedUrl } : {};
	if (!headed && liveAuth === undefined && !existsSync(headedHoldMarkerPath(profileDir))) {
		const existing = readBrowserEndpoint(profileDir);
		if (existing !== undefined && (await verifyBrowserEndpoint(existing)) === "match") {
			return authResult(options, {
				port: existing.port,
				headed: false,
				cleanAuth: false,
				alreadyHeadless: true,
				...urlOption,
			});
		}
	}
	const directBin = resolveDirectBrowserExecutable(config, env, cwd);
	const useDirect = shouldUseDirectSharedBrowser(directBin, config.idleTimeoutMs, env, cwd);
	if (headed) {
		await stopSharedHostLocked(options);
		if (useDirect) {
			return openDirectCleanAuthWindow({
				...options,
				directBin,
				existingAuth: await readVerifiedProcessMarker(authPath, env),
			});
		}
		return launchFallbackAuthWindow({ ...options, url: requestedUrl ?? "about:blank" });
	}
	if (liveAuth !== undefined) {
		// Preflight the host first, then recheck the auth process immediately before signaling.
		await readVerifiedProcessMarker(hostMarkerPath(profileDir), env);
		await terminateMarkedBrowser(
			authPath,
			liveAuth,
			PROCESS_EXIT_TIMEOUT_MS,
			`Sign-in browser (PID ${liveAuth.pid}) is still running. ${authRetryHint ?? "Quit the browser and retry."}`,
			env,
		);
	}
	await stopSharedHostLocked(options);
	if (useDirect) {
		const endpoint = await startDirectHeadlessHost({
			executablePath: directBin,
			profileDir,
			cwd,
			env,
		});
		return authResult(options, {
			port: endpoint.port,
			headed: false,
			cleanAuth: false,
			...urlOption,
		});
	}
	return launchFallbackAuthWindow({ ...options, url: requestedUrl ?? "about:blank" });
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
	const { profileDir, liveAuth, env, stillRunningMessage, signal } = options;
	if (darwinAuthWindowProbe.platform() !== "darwin") {
		return false;
	}
	const authPath = authMarkerPath(profileDir);
	const launchedAt = liveAuth.launchedAt ?? readMarkerMtimeMs(authPath);
	if (launchedAt !== undefined && Date.now() - launchedAt < browserTiming.authWindowGraceMs) {
		return false;
	}
	if ((await darwinAuthWindowProbe.probe(liveAuth.pid, env, signal)) !== "none") {
		return false;
	}
	await terminateMarkedBrowser(
		authPath,
		liveAuth,
		PROCESS_EXIT_TIMEOUT_MS,
		stillRunningMessage,
		env,
		signal,
	);
	return true;
}

export async function startAgentBrowserHostProcess(
	options: SharedHostTarget & {
		readonly config: BrowserConfig;
		readonly signal?: AbortSignal;
	},
): Promise<BrowserEndpoint> {
	await closeDelegatedDaemon(options);
	rmSync(join(options.profileDir, "DevToolsActivePort"), { force: true });
	const endpoint = await launchDelegatedBrowserEndpoint({
		...options,
		headed: false,
		url: "about:blank",
		failureVerb: `start shared persistent browser (${options.hostSession})`,
		unreachablePrefix: "Shared persistent browser started",
	});
	rmSync(headedHoldMarkerPath(options.profileDir), { force: true });
	return endpoint;
}
