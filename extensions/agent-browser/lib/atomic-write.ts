import { randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface AtomicWriteHandle {
	readonly targetPath: string;
	readonly tempPath: string;
	readonly fd: number;
}

export function removeFileQuietly(path: string | undefined): void {
	if (path === undefined) {
		return;
	}
	try {
		rmSync(path, { force: true });
	} catch {
		// Best-effort cleanup must never mask the browser outcome.
	}
}

export function closeFdQuietly(fd: number): void {
	try {
		closeSync(fd);
	} catch {
		// Best-effort close must never mask the browser outcome.
	}
}

export function writeAllSync(fd: number, chunk: Buffer): void {
	for (let n = 0; n < chunk.length;) {
		const written = writeSync(fd, chunk, n, chunk.length - n);
		if (written <= 0) {
			throw new Error("Output write made no progress");
		}
		n += written;
	}
}

function ensureTargetParent(targetPath: string): void {
	const parent = dirname(targetPath);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	if (!statSync(parent).isDirectory()) {
		throw new Error(`Output directory is not a directory: ${parent}`);
	}
}

function assertReplacementTarget(targetPath: string): void {
	const stats = lstatSync(targetPath, { throwIfNoEntry: false });
	if (stats === undefined) {
		return;
	}
	if (stats.isDirectory()) {
		throw new Error(`Output target is a directory: ${targetPath}`);
	}
	if (!stats.isFile()) {
		throw new Error(`Output target is not a regular file: ${targetPath}`);
	}
	accessSync(targetPath, constants.W_OK);
}

export function openAtomicWrite(targetPath: string): AtomicWriteHandle {
	ensureTargetParent(targetPath);
	assertReplacementTarget(targetPath);
	const tempPath = join(dirname(targetPath), `.agent-browser-${randomUUID()}.tmp`);
	const fd = openSync(tempPath, "wx", 0o600);
	return { targetPath, tempPath, fd };
}

export function commitAtomicWrite(handle: AtomicWriteHandle): void {
	try {
		// A single close attempt: POSIX may release the descriptor even when close reports an error.
		closeSync(handle.fd);
		renameSync(handle.tempPath, handle.targetPath);
	} catch (error) {
		removeFileQuietly(handle.tempPath);
		throw error;
	}
}

export function writeStringAtomically(
	targetPath: string,
	content: string,
	options?: { readonly flush: boolean },
): void {
	const handle = openAtomicWrite(targetPath);
	try {
		writeAllSync(handle.fd, Buffer.from(content, "utf8"));
		if (options?.flush === true) {
			fsyncSync(handle.fd);
		}
	} catch (error) {
		closeFdQuietly(handle.fd);
		removeFileQuietly(handle.tempPath);
		throw error;
	}
	commitAtomicWrite(handle);
	if (options?.flush === true) {
		syncParentDirectory(targetPath);
	}
}

function syncParentDirectory(targetPath: string): void {
	// Windows cannot open directories with O_RDONLY for POSIX fsync.
	if (process.platform === "win32") {
		return;
	}
	const dirFd = openSync(dirname(targetPath), constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		fsyncSync(dirFd);
	} finally {
		closeSync(dirFd);
	}
}
