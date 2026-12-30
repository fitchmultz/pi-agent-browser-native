import { randomUUID } from "node:crypto";
import {
	IMAGE_MIME_BY_EXT,
	MAX_BATCH_IMAGES,
	MAX_IMAGE_BYTES,
	renderBrowser,
	stringify,
} from "../portable/browser-output.js";
import { appendLoginWallHint } from "../portable/login-hint.js";
import { redactArgv, redactText } from "../portable/redact.js";
import { isRecord } from "../portable/schemas.js";
import { resolveBatchCommand } from "../portable/tab-sync.js";
import { DEFAULT_MAX_BYTES, formatSize, sliceUtf8Head, truncateHead } from "../portable/text.js";
import type {
	BrowserProcessResult,
	DurableContext,
	DurableToolResult,
	ImageBlock,
	JsonObject,
} from "../portable/env-types.js";
import {
	isAbortFailure,
	withContextSignal,
	type BrowserCall,
	type Machine,
} from "./browser-process.js";
import { resolveMachinePath, spill, unwrap } from "./files.js";
import { LOCK_LEASE_LOST } from "./locks.js";

const NOTICE_TEXT_LIMIT = 400;
function clipText(value: string): string {
	const safe = redactText(value).replace(/\s+/gu, " ").trim();
	return safe.length > NOTICE_TEXT_LIMIT ? safe.slice(0, NOTICE_TEXT_LIMIT - 1) + "…" : safe;
}
function batchPaths(data: unknown[], call: BrowserCall): string[] {
	const candidates = new Set<string>();
	for (const item of data) {
		if (!isRecord(item) || item["success"] !== true) {
			continue;
		}
		const payload = isRecord(item["result"]) ? item["result"] : item["data"];
		if (!isRecord(payload) || payload["changed"] === false) {
			continue;
		}
		if (
			typeof payload["path"] === "string" &&
			payload["path"].length > 0 &&
			resolveBatchCommand(item, call.parsed.batchCommands)?.command === "screenshot"
		) {
			candidates.add(payload["path"]);
			if (candidates.size === MAX_BATCH_IMAGES) {
				break;
			}
		}
	}
	return [...candidates];
}
interface Screenshot {
	readonly path: string;
	readonly image: ImageBlock;
}
function rethrowInterruption(error: unknown, context: DurableContext): undefined {
	context.abortSignal?.throwIfAborted();
	if (isAbortFailure(error) || (error instanceof Error && error.message === LOCK_LEASE_LOST)) {
		throw error instanceof Error
			? error
			: new Error("The browser operation was aborted.", { cause: error });
	}
}
function isSmallImage({ kind, size }: { kind: string; size: number }): boolean {
	return kind === "file" && size > 0 && size <= MAX_IMAGE_BYTES;
}
async function readableSymlinkTarget(
	{ env, context }: Machine,
	path: string,
): Promise<string | undefined> {
	const canonical = await env.canonicalPath?.(path, context);
	context.abortSignal?.throwIfAborted();
	if (canonical === undefined) {
		return undefined;
	}
	if (!canonical.ok) {
		if (isAbortFailure(canonical.error)) {
			unwrap(canonical);
		}
		return undefined;
	}
	const info = await env.fileInfo(canonical.value, context);
	context.abortSignal?.throwIfAborted();
	if (!info.ok && isAbortFailure(info.error)) {
		unwrap(info);
	}
	return info.ok && isSmallImage(info.value) ? canonical.value : undefined;
}
async function screenshotReadPath(machine: Machine, path: string): Promise<string | undefined> {
	const { env, context } = machine;
	const info = await env.fileInfo(path, context);
	context.abortSignal?.throwIfAborted();
	if (!info.ok) {
		if (isAbortFailure(info.error)) {
			unwrap(info);
		}
		return info.error.code === "not_found" || info.error.code === "permission_denied"
			? undefined
			: path;
	}
	if (info.value.kind === "symlink") {
		return readableSymlinkTarget(machine, path);
	}
	return isSmallImage(info.value) ? path : undefined;
}
async function readScreenshot(machine: Machine, path: string): Promise<Screenshot | undefined> {
	const mimeType = IMAGE_MIME_BY_EXT.get(path.slice(path.lastIndexOf(".")).toLowerCase());
	if (mimeType === undefined) {
		return undefined;
	}
	const { env, context } = machine;
	const absolute = await resolveMachinePath(machine, path);
	context.abortSignal?.throwIfAborted();
	const readable = await screenshotReadPath(machine, absolute);
	if (readable === undefined) {
		return undefined;
	}
	const file = await env.readBinaryFile(readable, context);
	context.abortSignal?.throwIfAborted();
	if (!file.ok && !isAbortFailure(file.error)) {
		return undefined;
	}
	const bytes = unwrap(file);
	if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
		return undefined;
	}
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
	return { path: absolute, image: { type: "image", data, mimeType } };
}
async function screenshots(
	call: BrowserCall,
	{ attachmentData: data, ok }: ReturnType<typeof renderBrowser>,
): Promise<Screenshot[]> {
	const load = (path: string) =>
		readScreenshot(call.machine, path).catch((error: unknown) =>
			rethrowInterruption(error, call.machine.context),
		);
	if (call.parsed.command === "batch" && Array.isArray(data)) {
		const images = await Promise.all(batchPaths(data, call).map(load));
		return images.filter((image) => image !== undefined);
	}
	if (
		call.parsed.command !== "screenshot" ||
		!ok ||
		(isRecord(data) && data["changed"] === false)
	) {
		return [];
	}
	const path = isRecord(data) ? data["path"] : undefined;
	const fallback = call.parsed.screenshotPath;
	const candidates = new Set([path, fallback]);
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.length > 0) {
			const image = await load(candidate);
			if (image !== undefined) {
				return [image];
			}
		}
	}
	return [];
}
function bound(structured: JsonObject): JsonObject {
	if (Buffer.byteLength(stringify(structured)) <= DEFAULT_MAX_BYTES) {
		return structured;
	}
	const { data: _data, error: _error, text: _text, ...base } = structured;
	if (Buffer.byteLength(stringify(base)) <= DEFAULT_MAX_BYTES) {
		return base;
	}
	return { ok: structured["ok"] ?? false, exitCode: structured["exitCode"] ?? 1 };
}
interface DisplayFailure {
	readonly prefix: string;
	readonly notice: string;
}
function fallbackStructured(
	structured: JsonObject,
	{ prefix, notice }: DisplayFailure,
): JsonObject {
	const fits = (value: JsonObject) => Buffer.byteLength(stringify(value)) <= DEFAULT_MAX_BYTES;
	const candidate = { ...structured, text: prefix + notice };
	if (fits(candidate)) {
		return candidate;
	}
	if (
		structured["text"] === undefined &&
		(structured["data"] !== undefined || structured["error"] !== undefined)
	) {
		const withNotice = { ...structured, text: notice };
		if (fits(withNotice)) {
			return withNotice;
		}
	}
	const { data: _data, error: _error, text: _text, ...base } = structured;
	const withText = (text: string): JsonObject => ({ ...base, text });
	if (!fits(withText(notice))) {
		return bound(base);
	}
	if (fits(withText(prefix + notice))) {
		return withText(prefix + notice);
	}
	let low = 0;
	let high = Buffer.byteLength(prefix);
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (fits(withText(sliceUtf8Head(prefix, mid) + notice))) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	return withText(sliceUtf8Head(prefix, low) + notice);
}
async function save(machine: Machine, full: string, path?: string): Promise<string> {
	const { env, context } = machine;
	if (path === undefined) {
		return spill(env, context, full, "piab-browser-");
	}
	const absolute = await resolveMachinePath(machine, path);
	const temp = absolute + "." + randomUUID() + ".tmp";
	try {
		context.abortSignal?.throwIfAborted();
		unwrap(await env.writeFile(temp, full, context));
		context.abortSignal?.throwIfAborted();
		unwrap(await env.renameFile(temp, absolute, context));
	} catch (error) {
		const cleanup = withContextSignal(context, undefined);
		await env.remove(temp, { force: true }, cleanup).catch(() => undefined);
		throw error;
	}
	return absolute;
}
async function display(
	call: BrowserCall,
	rendered: ReturnType<typeof renderBrowser>,
): Promise<{
	readonly text: string;
	readonly spilled: boolean;
	readonly structured: JsonObject;
}> {
	const { full, inline, structured } = rendered;
	const truncated = truncateHead(inline);
	const { outputPath } = call.params;
	const explicit =
		outputPath !== undefined && outputPath.trim().length > 0 ? outputPath : undefined;
	if (explicit === undefined && !truncated.truncated && bound(structured) === structured) {
		return { text: inline, spilled: false, structured };
	}
	const preview = truncated.firstLineExceedsLimit
		? sliceUtf8Head(inline, DEFAULT_MAX_BYTES)
		: truncated.content;
	const bytes = formatSize(Buffer.byteLength(full));
	try {
		const path = await save(call.machine, full, explicit);
		const saved = bound({ ...structured, outputPath: path });
		const summary = `Full output saved to ${path} (${bytes}).`;
		if (explicit !== undefined && rendered.ok) {
			return { text: summary, spilled: true, structured: saved };
		}
		return { text: preview + "\n\n[" + summary + "]", spilled: true, structured: saved };
	} catch (error) {
		rethrowInterruption(error, call.machine.context);
		const target = explicit !== undefined ? ` to ${clipText(explicit)}` : "";
		const cause = clipText(error instanceof Error ? error.message : String(error));
		const notice = `\n\n[Could not save the full browser output${target}${cause.length > 0 ? `: ${cause}` : ""}]`;
		const budget = Math.max(0, DEFAULT_MAX_BYTES - Buffer.byteLength(notice));
		const prefix = sliceUtf8Head(preview.length > 0 ? preview : inline, budget);
		return {
			text: prefix + notice,
			spilled: true,
			structured: fallbackStructured(structured, { prefix, notice }),
		};
	}
}
export async function browserResult(
	call: BrowserCall,
	proc: BrowserProcessResult,
	session?: string,
): Promise<DurableToolResult> {
	const rendered = renderBrowser(proc, call.parsed, session);
	const { structured, approval } = rendered;
	const images = await screenshots(call, rendered);
	const first = images[0];
	if (first !== undefined) {
		structured["screenshotPath"] = first.path;
	}
	const displayed = await display(call, rendered);
	const baseText =
		displayed.spilled && approval
			? displayed.text + "\n\n[" + approval.message + "]"
			: displayed.text;
	const text = appendLoginWallHint(baseText, {
		surface: "host-neutral",
		command: call.parsed.command,
		subcommand: call.parsed.subcommand,
		rawArgs: redactArgv(call.params.args),
		...(call.parsed.explicitJson !== undefined ? { explicitJson: call.parsed.explicitJson } : {}),
		isInspection: call.parsed.isInspection,
		isStatelessLocal: call.parsed.isStatelessLocal,
		isClose: call.parsed.isClose,
		isCloseAll: call.parsed.isCloseAll,
		hasApproval: approval !== undefined,
		data: rendered.attachmentData,
		ok: rendered.ok,
	});
	return {
		isError: !rendered.ok,
		output: [{ type: "text", text }, ...images.map(({ image }) => image)],
		structuredOutput: displayed.structured,
		details: {
			args: redactArgv(call.params.args),
			timedOut: proc.timedOut,
			aborted: proc.aborted,
			exitCode: proc.exitCode ?? 1,
			...(session !== undefined ? { session } : {}),
			...(approval !== undefined
				? {
						confirmationRequired: true as const,
						confirmationAction: approval.action,
						confirmationId: approval.id,
						confirmationMessage: approval.message,
					}
				: {}),
		},
	};
}
export function failure(error: unknown): DurableToolResult {
	const text = redactText(error instanceof Error ? error.message : "Tool execution failed.");
	return { isError: true, output: [{ type: "text", text }] };
}
