import { randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	commitAtomicWrite,
	openAtomicWrite,
	removeFileQuietly,
	writeAllSync,
	type AtomicWriteHandle,
} from "./atomic-write.js";
import { resolvePathWithinWorkingDirectory } from "./config.js";
import { SPILL_BLOCK_BYTES } from "./json-document.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "./pi-host.js";

export interface SpillWriteResult {
	readonly path?: string;
	readonly bytes: number;
	readonly lines: number;
	readonly head: string;
	readonly saveError?: string;
	readonly saveTarget?: string;
}

interface ContentStreamResult {
	readonly bytes: number;
	readonly lines: number;
	readonly writeFailed: boolean;
	readonly writeError: unknown;
}

interface FinishedSpill {
	readonly path?: string;
	readonly saveError?: string;
}

type SpillDestination =
	| { readonly kind: "temp"; readonly handle: AtomicWriteHandle }
	| { readonly kind: "target"; readonly handle: AtomicWriteHandle }
	| { readonly kind: "failed"; readonly saveError: string; readonly saveTarget?: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function countNewlines(chunk: Buffer): number {
	let count = 0;
	for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
		count += 1;
	}
	return count;
}

function streamContent(
	content: Iterable<string>,
	head: Buffer,
	writeChunk?: (chunk: Buffer) => void,
): ContentStreamResult {
	let bytes = 0;
	let newlines = 0;
	let lastNewline = false;
	let pending = "";
	const writeState: { failed: boolean; error: unknown } = { failed: false, error: undefined };
	const flush = (): void => {
		if (pending.length === 0) {
			return;
		}
		const chunk = Buffer.from(pending);
		pending = "";
		if (bytes < head.length) {
			chunk.copy(head, bytes);
		}
		bytes += chunk.length;
		newlines += countNewlines(chunk);
		lastNewline = chunk.at(-1) === 10;
		if (writeChunk !== undefined && !writeState.failed) {
			try {
				writeChunk(chunk);
			} catch (error) {
				writeState.failed = true;
				writeState.error = error;
			}
		}
	};
	for (const text of content) {
		pending += text;
		if (pending.length >= SPILL_BLOCK_BYTES) {
			flush();
		}
	}
	flush();
	return {
		bytes,
		lines: newlines + Number(bytes > 0 && !lastNewline),
		writeFailed: writeState.failed,
		writeError: writeState.error,
	};
}

function shouldKeepSpillFile(
	forceKeep: boolean,
	stats: { readonly bytes: number; readonly lines: number },
): boolean {
	return forceKeep || stats.bytes > DEFAULT_MAX_BYTES || stats.lines > DEFAULT_MAX_LINES;
}

function resolveSpillDestination(cwd: string, outputPath: string | undefined): SpillDestination {
	const trimmedPath = outputPath?.trim();
	if (trimmedPath === undefined || trimmedPath.length === 0) {
		const path = join(tmpdir(), "pi-agent-browser-output", `output-${randomUUID()}.txt`);
		try {
			return { kind: "temp", handle: openAtomicWrite(path) };
		} catch (error) {
			return { kind: "failed", saveError: errorMessage(error) };
		}
	}
	let target: string;
	try {
		target = resolvePathWithinWorkingDirectory(trimmedPath, cwd);
	} catch (error) {
		return { kind: "failed", saveError: errorMessage(error), saveTarget: trimmedPath };
	}
	try {
		return { kind: "target", handle: openAtomicWrite(target) };
	} catch (error) {
		return { kind: "failed", saveError: errorMessage(error), saveTarget: target };
	}
}

function destinationFd(destination: SpillDestination): number | undefined {
	return destination.kind === "failed" ? undefined : destination.handle.fd;
}

function destinationSaveTarget(destination: SpillDestination): string | undefined {
	if (destination.kind === "target") {
		return destination.handle.targetPath;
	}
	if (destination.kind === "failed") {
		return destination.saveTarget;
	}
	return undefined;
}

function closeSpillFd(fd: number): string | undefined {
	try {
		closeSync(fd);
		return undefined;
	} catch (error) {
		return errorMessage(error);
	}
}

function abortSpillDestination(destination: SpillDestination): void {
	if (destination.kind === "failed") {
		return;
	}
	closeSpillFd(destination.handle.fd);
	removeFileQuietly(destination.handle.tempPath);
}

function discardSpillWrite(handle: AtomicWriteHandle): void {
	closeSpillFd(handle.fd);
	removeFileQuietly(handle.tempPath);
}

function finishTargetSpill(handle: AtomicWriteHandle, stats: ContentStreamResult): FinishedSpill {
	if (stats.writeFailed) {
		discardSpillWrite(handle);
		return { saveError: errorMessage(stats.writeError) };
	}
	try {
		commitAtomicWrite(handle);
		return { path: handle.targetPath };
	} catch (error) {
		return { saveError: errorMessage(error) };
	}
}

function finishTempSpill(
	handle: AtomicWriteHandle,
	stats: ContentStreamResult,
	forceKeep: boolean,
): FinishedSpill {
	if (stats.writeFailed) {
		discardSpillWrite(handle);
		return { saveError: errorMessage(stats.writeError) };
	}
	try {
		commitAtomicWrite(handle);
	} catch (error) {
		return { saveError: errorMessage(error) };
	}
	if (!shouldKeepSpillFile(forceKeep, stats)) {
		removeFileQuietly(handle.targetPath);
		return {};
	}
	return { path: handle.targetPath };
}

function finishSpill(
	destination: SpillDestination,
	stats: ContentStreamResult,
	forceKeep: boolean,
): FinishedSpill {
	if (destination.kind === "temp") {
		return finishTempSpill(destination.handle, stats, forceKeep);
	}
	if (destination.kind === "target") {
		return finishTargetSpill(destination.handle, stats);
	}
	return { saveError: destination.saveError };
}

export function writeSpillStream(
	content: Iterable<string>,
	cwd: string,
	outputPath: string | undefined,
	forceKeep = false,
): SpillWriteResult {
	const destination = resolveSpillDestination(cwd, outputPath);
	// Keep 4 extra bytes so trimming an incomplete trailing multi-byte UTF-8 sequence still leaves >DEFAULT_MAX_BYTES.
	const head = Buffer.alloc(DEFAULT_MAX_BYTES + 4);
	const fd = destinationFd(destination);
	let stats: ContentStreamResult;
	try {
		stats = streamContent(
			content,
			head,
			fd === undefined ? undefined : (chunk: Buffer): void => writeAllSync(fd, chunk),
		);
	} catch (error) {
		abortSpillDestination(destination);
		throw error;
	}
	const finished = finishSpill(destination, stats, forceKeep);
	const saveTarget = destinationSaveTarget(destination);
	return {
		...(finished.path !== undefined ? { path: finished.path } : {}),
		bytes: stats.bytes,
		lines: stats.lines,
		head: new StringDecoder("utf8").write(head.subarray(0, Math.min(stats.bytes, head.length))),
		...(finished.saveError !== undefined ? { saveError: finished.saveError } : {}),
		...(finished.saveError !== undefined && saveTarget !== undefined ? { saveTarget } : {}),
	};
}
