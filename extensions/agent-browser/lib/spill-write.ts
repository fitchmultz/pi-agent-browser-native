import { StringDecoder } from "node:string_decoder";
import {
	closeFdQuietly,
	commitAtomicWrite,
	openAtomicWrite,
	removeFileQuietly,
	writeAllSync,
	type AtomicWriteHandle,
} from "./atomic-write.js";
import { resolvePathWithinWorkingDirectory } from "./config.js";
import { SPILL_BLOCK_BYTES } from "./json-document.js";
import { newTempSpillPath, pruneTempSpills } from "./output-save.js";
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
	writeChunk: (chunk: Buffer, previousBytes: number, lines: number) => void,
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
		const previousBytes = bytes;
		if (previousBytes < head.length) {
			chunk.copy(head, bytes);
		}
		bytes += chunk.length;
		newlines += countNewlines(chunk);
		lastNewline = chunk.at(-1) === 10;
		if (!writeState.failed) {
			try {
				writeChunk(chunk, previousBytes, newlines + Number(!lastNewline));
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

function resolveSpillDestination(cwd: string, outputPath: string | undefined): SpillDestination {
	if (outputPath === undefined) {
		try {
			return { kind: "temp", handle: openAtomicWrite(newTempSpillPath()) };
		} catch (error) {
			return { kind: "failed", saveError: errorMessage(error) };
		}
	}
	let target: string;
	try {
		target = resolvePathWithinWorkingDirectory(outputPath, cwd);
	} catch (error) {
		return { kind: "failed", saveError: errorMessage(error), saveTarget: outputPath };
	}
	try {
		return { kind: "target", handle: openAtomicWrite(target) };
	} catch (error) {
		return { kind: "failed", saveError: errorMessage(error), saveTarget: target };
	}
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

function discardSpillWrite(handle: AtomicWriteHandle): void {
	closeFdQuietly(handle.fd);
	removeFileQuietly(handle.tempPath);
}

function finishSpill(
	destination: SpillDestination | undefined,
	stats: ContentStreamResult,
): FinishedSpill {
	if (destination === undefined) {
		return {};
	}
	if (destination.kind === "failed") {
		return { saveError: destination.saveError };
	}
	const { handle } = destination;
	if (stats.writeFailed) {
		discardSpillWrite(handle);
		return { saveError: errorMessage(stats.writeError) };
	}
	try {
		commitAtomicWrite(handle);
	} catch (error) {
		return { saveError: errorMessage(error) };
	}
	if (destination.kind === "temp") {
		pruneTempSpills(handle.targetPath);
	}
	return { path: handle.targetPath };
}

export function writeSpillStream(
	content: Iterable<string>,
	cwd: string,
	outputPath: string | undefined,
	forceKeep = false,
): SpillWriteResult {
	const state: { destination?: SpillDestination } = {};
	if (outputPath !== undefined || forceKeep) {
		state.destination = resolveSpillDestination(cwd, outputPath);
	}
	// Keep 4 extra bytes so trimming an incomplete trailing multi-byte UTF-8 sequence still leaves >DEFAULT_MAX_BYTES.
	const head = Buffer.alloc(DEFAULT_MAX_BYTES + 4);
	let stats: ContentStreamResult;
	try {
		stats = streamContent(content, head, (chunk, previousBytes, lines) => {
			if (state.destination === undefined) {
				if (previousBytes + chunk.length <= DEFAULT_MAX_BYTES && lines <= DEFAULT_MAX_LINES) {
					return;
				}
				state.destination = resolveSpillDestination(cwd, undefined);
				if (state.destination.kind !== "failed") {
					writeAllSync(state.destination.handle.fd, head.subarray(0, previousBytes));
				}
			}
			if (state.destination.kind !== "failed") {
				writeAllSync(state.destination.handle.fd, chunk);
			}
		});
	} catch (error) {
		if (state.destination !== undefined && state.destination.kind !== "failed") {
			discardSpillWrite(state.destination.handle);
		}
		throw error;
	}
	const finished = finishSpill(state.destination, stats);
	const saveTarget =
		state.destination === undefined ? undefined : destinationSaveTarget(state.destination);
	return {
		...(finished.path !== undefined ? { path: finished.path } : {}),
		bytes: stats.bytes,
		lines: stats.lines,
		head: new StringDecoder("utf8").write(head.subarray(0, Math.min(stats.bytes, head.length))),
		...(finished.saveError !== undefined ? { saveError: finished.saveError } : {}),
		...(finished.saveError !== undefined && saveTarget !== undefined ? { saveTarget } : {}),
	};
}
