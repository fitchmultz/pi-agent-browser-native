import { randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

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
		n += writeSync(fd, chunk, n, chunk.length - n);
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
	const stats = statSync(targetPath, { throwIfNoEntry: false });
	if (stats === undefined) {
		return;
	}
	if (stats.isDirectory()) {
		throw new Error(`Output target is a directory: ${targetPath}`);
	}
	accessSync(targetPath, constants.W_OK);
}

export function openAtomicWrite(targetPath: string): AtomicWriteHandle {
	ensureTargetParent(targetPath);
	assertReplacementTarget(targetPath);
	const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`);
	const fd = openSync(tempPath, "wx", 0o600);
	return { targetPath, tempPath, fd };
}

export function commitAtomicWrite(handle: AtomicWriteHandle): void {
	let closed = false;
	try {
		closeSync(handle.fd);
		closed = true;
		renameSync(handle.tempPath, handle.targetPath);
	} catch (error) {
		if (!closed) {
			closeFdQuietly(handle.fd);
		}
		removeFileQuietly(handle.tempPath);
		throw error;
	}
}

export function writeStringAtomically(targetPath: string, content: string): void {
	const handle = openAtomicWrite(targetPath);
	try {
		writeAllSync(handle.fd, Buffer.from(content, "utf8"));
	} catch (error) {
		closeFdQuietly(handle.fd);
		removeFileQuietly(handle.tempPath);
		throw error;
	}
	commitAtomicWrite(handle);
}
