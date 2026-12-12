import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_TIMEOUT_MS } from "./process.js";
import { probeProcess, readProcessCreationTime } from "./process-identity.js";

const LOCK_POLL_MS = 100;
let selfCreationTime: string | undefined;

function code(error: unknown): unknown {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

function readOwner(path: string): { pid: number; creationTime?: string } | undefined {
	const [pidText, creationTime] = readFileSync(path, "utf8").trim().split("\n");
	const pid = Number(pidText);
	if (Number.isSafeInteger(pid) && pid > 0) {
		return { pid, ...(creationTime === undefined ? {} : { creationTime }) };
	}
	return undefined;
}

async function isStale(owner: NonNullable<ReturnType<typeof readOwner>>): Promise<boolean> {
	const liveness = probeProcess(owner.pid);
	if (liveness !== "live") {
		return liveness === "dead";
	}
	if (owner.creationTime === undefined) {
		return false;
	}
	const actual = await readProcessCreationTime(owner.pid);
	return actual !== undefined && actual !== owner.creationTime;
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

async function reclaimLock(lockPath: string): Promise<void> {
	try {
		const stat = lstatSync(lockPath);
		if (stat.isFile()) {
			// Legacy locks were PID text files, sometimes left empty by a crashed writer.
			// unlink cannot remove a replacement lock directory.
			const owner = readOwner(lockPath);
			if (owner === undefined ? Date.now() - stat.mtimeMs > 2_000 : await isStale(owner)) {
				unlinkSync(lockPath);
			}
		} else if (stat.isDirectory()) {
			await reclaimDirectory(lockPath);
		}
	} catch (error) {
		if (!["ENOENT", "ENOTDIR", "EISDIR", "EPERM", "EACCES"].includes(String(code(error)))) {
			throw error;
		}
	}
}

async function reclaimDirectory(lockPath: string): Promise<void> {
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
	if (owner !== undefined && (await isStale(owner))) {
		unlinkSync(ownerPath);
		// Every published replacement is nonempty and has a unique owner entry.
		// Neither this rmdir nor the unlink above can remove another generation.
		removeEmptyLock(lockPath);
	}
}

async function acquireLock(stage: string, lockPath: string, signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
	for (;;) {
		signal?.throwIfAborted();
		try {
			renameSync(stage, lockPath);
			return;
		} catch (error) {
			if (
				!existsSync(lockPath) &&
				!["EACCES", "EPERM", "EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(String(code(error)))
			) {
				throw error;
			}
			await reclaimLock(lockPath);
			signal?.throwIfAborted();
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for shared browser startup lock (${lockPath}).`, {
					cause: error,
				});
			}
			await sleep(LOCK_POLL_MS, undefined, { signal });
		}
	}
}

export async function withProfileLock<T>(
	lockPath: string,
	fn: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted();
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	selfCreationTime ??= await readProcessCreationTime(process.pid);
	const stage = mkdtempSync(`${lockPath}.pending-`);
	const entry = `owner-${randomUUID()}`;
	try {
		writeFileSync(join(stage, entry), `${process.pid}\n${selfCreationTime ?? ""}\n`, {
			mode: 0o600,
		});
		await acquireLock(stage, lockPath, signal);
	} catch (error) {
		rmSync(stage, { recursive: true, force: true });
		throw error;
	}
	try {
		signal?.throwIfAborted();
		return await fn();
	} finally {
		unlinkSync(join(lockPath, entry));
		removeEmptyLock(lockPath);
	}
}
