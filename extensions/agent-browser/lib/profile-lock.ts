import { randomUUID } from "node:crypto";
import {
	existsSync,
	type FSWatcher,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	rmdirSync,
	unlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_TIMEOUT_MS, MAX_DERIVED_EVAL_WATCHDOG_MS } from "./process.js";
import { getLocalMachineId, isLocalMachine } from "./machine-id.js";
import { probeProcess, readProcessCreationTime } from "./process-observation.js";

const LOCK_RETRY_MS = [4, 8, 16, 50];
const CREATION_TIME_RECHECK_MS = 250;
const LOCK_WAIT_MS = {
	startup: DEFAULT_TIMEOUT_MS,
	// The holder can be running an eval with the longest supported watchdog.
	session: MAX_DERIVED_EVAL_WATCHDOG_MS,
} as const;
type LockKind = keyof typeof LOCK_WAIT_MS;
interface LockRequest {
	readonly path: string;
	readonly kind: LockKind;
	readonly signal: AbortSignal | undefined;
	readonly env: NodeJS.ProcessEnv;
	readonly deadline: number;
	lastLiveCheck?: {
		readonly entry: string;
		readonly pid: number;
		readonly creationTime: string;
		readonly checkedAt: number;
	};
}
const localQueues = new Map<string, Set<() => void>>();
let selfCreationTime: string | undefined;

function code(error: unknown): unknown {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

interface LockOwner {
	readonly pid: number;
	readonly creationTime?: string;
	readonly machineId?: string;
}

function readOwner(path: string): LockOwner | undefined {
	const [pidText, creationTime, machineId] = readFileSync(path, "utf8").trim().split(/\r?\n/u);
	const pid = Number(pidText);
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return undefined;
	}
	return {
		pid,
		...(creationTime !== undefined && creationTime.length > 0 ? { creationTime } : {}),
		...(machineId !== undefined ? { machineId } : {}),
	};
}

function hasNoLocalSingleton(lockPath: string): boolean {
	const profile = lockPath.replace(/\.lock$/u, "");
	let target: string;
	try {
		target = readlinkSync(join(profile, "SingletonLock"));
	} catch (error) {
		return (
			code(error) === "ENOENT" || (code(error) === "ENOTDIR" && lockPath.endsWith(".json.lock"))
		);
	}
	const match = /^(.+)-(\d+)$/u.exec(target);
	if (match === null) {
		return false;
	}
	return match[1] !== hostname() || probeProcess(Number(match[2])) === "dead";
}

async function isStale(owner: LockOwner, entry: string, request: LockRequest): Promise<boolean> {
	// For copied machine-local profiles, only the local Chromium singleton
	// can identify a local holder. Never probe the foreign lock's PID.
	if (!isLocalMachine(owner, request.env)) {
		return hasNoLocalSingleton(request.path);
	}
	const liveness = probeProcess(owner.pid);
	if (liveness !== "live") {
		delete request.lastLiveCheck;
		return liveness === "dead";
	}
	if (owner.creationTime === undefined) {
		return false;
	}
	const last = request.lastLiveCheck;
	if (
		last?.entry === entry &&
		last.pid === owner.pid &&
		last.creationTime === owner.creationTime &&
		performance.now() - last.checkedAt < CREATION_TIME_RECHECK_MS
	) {
		return false;
	}
	const actual = await readProcessCreationTime(owner.pid, request.env);
	if (actual !== undefined && actual !== owner.creationTime) {
		return true;
	}
	request.lastLiveCheck = {
		entry,
		pid: owner.pid,
		creationTime: owner.creationTime,
		checkedAt: performance.now(),
	};
	return false;
}

function removeEmptyLock(lockPath: string): void {
	try {
		rmdirSync(lockPath);
	} catch (error) {
		// A contender may have already claimed the empty directory.
		if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(String(code(error)))) {
			throw error;
		}
	}
}

async function reclaimLock(request: LockRequest): Promise<void> {
	try {
		const stat = lstatSync(request.path);
		if (stat.isDirectory()) {
			await reclaimDirectory(request);
		}
	} catch (error) {
		if (!["ENOENT", "ENOTDIR", "EISDIR", "EPERM", "EACCES"].includes(String(code(error)))) {
			throw error;
		}
	}
}

async function reclaimDirectory(request: LockRequest): Promise<void> {
	const { path: lockPath } = request;
	const entries = readdirSync(lockPath);
	const entry = entries[0];
	if (entry === undefined) {
		removeEmptyLock(lockPath);
		return;
	}
	if (entries.length !== 1 || !entry.startsWith("owner-")) {
		return;
	}
	const ownerPath = join(lockPath, entry);
	const owner = readOwner(ownerPath);
	if (owner !== undefined && (await isStale(owner, entry, request))) {
		unlinkSync(ownerPath);
		// Every published replacement is nonempty and has a unique owner entry.
		// Neither this rmdir nor the unlink above can remove another generation.
		removeEmptyLock(lockPath);
	}
}

function lockTimeout({ kind, path }: LockRequest, cause?: unknown): Error {
	return new Error(
		`Timed out after ${LOCK_WAIT_MS[kind] / 1000}s waiting for shared browser ${kind} lock (${path}).`,
		{ cause },
	);
}

function remainingMs(request: LockRequest, cause?: unknown): number {
	request.signal?.throwIfAborted();
	const remaining = request.deadline - Date.now();
	if (remaining <= 0) {
		throw lockTimeout(request, cause);
	}
	return remaining;
}

async function waitForWake(
	turn: PromiseWithResolvers<void>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	onTimeout: () => void = turn.resolve,
): Promise<void> {
	signal?.throwIfAborted();
	const wake = () => turn.resolve();
	const timer = setTimeout(onTimeout, timeoutMs);
	signal?.addEventListener("abort", wake, { once: true });
	try {
		await turn.promise;
		signal?.throwIfAborted();
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", wake);
	}
}

function watchLock(path: string, wake: () => void): FSWatcher | undefined {
	// macOS FSEvents coalesces directory events and uv__fsevents_close can block
	// the event loop for hundreds of milliseconds while tearing down the stream.
	if (process.platform === "darwin") {
		return undefined;
	}
	try {
		const watcher = watch(dirname(path), () => {
			if (!existsSync(path)) {
				wake();
			}
		});
		watcher.once("error", () => watcher.close());
		return watcher;
	} catch {
		// Some filesystems don't support watching. The timer still drives retries.
		return undefined;
	}
}

async function waitForRelease(
	request: LockRequest,
	delay: number,
	error: unknown,
	setWake: (wake: (() => void) | undefined) => void,
): Promise<void> {
	const { path, signal } = request;
	const occupied = existsSync(path);
	if (occupied) {
		await reclaimLock(request);
	} else if (!["EACCES", "EPERM", "EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(String(code(error)))) {
		throw error instanceof Error ? error : new Error(String(error));
	}
	const timeout = Math.min(delay, remainingMs(request, error));
	const turn: PromiseWithResolvers<void> = Promise.withResolvers();
	setWake(turn.resolve);
	try {
		// Reclamation or a release before the watcher was installed needs no sleep.
		if (!existsSync(path) && (occupied || ["EEXIST", "ENOTEMPTY"].includes(String(code(error))))) {
			return;
		}
		await waitForWake(turn, timeout, signal);
	} finally {
		setWake(undefined);
	}
}

async function acquireLock(stage: string, request: LockRequest): Promise<void> {
	let attempt = 0;
	let watcher: FSWatcher | undefined;
	let wake: (() => void) | undefined;
	try {
		for (;;) {
			request.signal?.throwIfAborted();
			try {
				renameSync(stage, request.path);
				return;
			} catch (error) {
				watcher ??= watchLock(request.path, () => wake?.());
				await waitForRelease(request, LOCK_RETRY_MS[attempt] ?? 100, error, (next) => {
					wake = next;
				});
				attempt += 1;
			}
		}
	} finally {
		watcher?.close();
	}
}

async function withDiskLock<T>(request: LockRequest, fn: () => Promise<T>): Promise<T> {
	const { path: lockPath, signal } = request;
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	selfCreationTime ??= await readProcessCreationTime(process.pid, request.env);
	const stage = mkdtempSync(`${lockPath}.pending-`);
	const entry = `owner-${randomUUID()}`;
	try {
		writeFileSync(
			join(stage, entry),
			`${process.pid}\n${selfCreationTime ?? ""}\n${getLocalMachineId(request.env)}\n`,
			{
				mode: 0o600,
			},
		);
		await acquireLock(stage, request);
	} catch (error) {
		rmSync(stage, { recursive: true, force: true });
		throw error;
	}
	try {
		signal?.throwIfAborted();
		return await fn();
	} finally {
		rmSync(join(lockPath, entry), { force: true });
		removeEmptyLock(lockPath);
	}
}

async function withLock<T>(
	lockPath: string,
	fn: () => Promise<T>,
	kind: LockKind,
	signal: AbortSignal | undefined,
	env: NodeJS.ProcessEnv,
): Promise<T> {
	signal?.throwIfAborted();
	const key = resolve(lockPath);
	const request = { path: lockPath, kind, signal, env, deadline: Date.now() + LOCK_WAIT_MS[kind] };
	const queue = localQueues.get(key) ?? new Set<() => void>();
	localQueues.set(key, queue);
	const turn: PromiseWithResolvers<void> = Promise.withResolvers();
	queue.add(turn.resolve);
	try {
		if (queue.size > 1) {
			await waitForWake(turn, remainingMs(request), signal, () =>
				turn.reject(lockTimeout(request)),
			);
			remainingMs(request);
		}
		return await withDiskLock(request, fn);
	} finally {
		const wasHead = queue.values().next().value === turn.resolve;
		queue.delete(turn.resolve);
		if (queue.size === 0) {
			localQueues.delete(key);
		} else if (wasHead) {
			queue.values().next().value?.();
		}
	}
}

export function withProfileLock<T>(
	lockPath: string,
	fn: () => Promise<T>,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
	return withLock(lockPath, fn, "startup", signal, env);
}

/** Order: root session first, then the profile. Never reap or wait for
 * another root session from inside the profile critical section. */
export async function withTabProfileLock<T>(
	profileDir: string | undefined,
	fn: () => Promise<T>,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
	if (profileDir === undefined) {
		signal?.throwIfAborted();
		return fn();
	}
	return withProfileLock(`${profileDir}.lock`, fn, signal, env);
}

export function withSessionLock<T>(
	lockPath: string,
	fn: () => Promise<T>,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
	return withLock(lockPath, fn, "session", signal, env);
}
