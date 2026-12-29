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
	DurableToolResult,
	ImageBlock,
	JsonObject,
} from "../portable/env-types.js";
import type { BrowserCall, Machine } from "./browser-process.js";
import { resolveMachinePath, spill, unwrap } from "./files.js";
export { MAX_BATCH_IMAGES };
const NOTICE_TEXT_LIMIT = 400;
function clipText(value: string): string {
	const safe = redactText(value).replace(/\s+/gu, " ").trim();
	return safe.length > NOTICE_TEXT_LIMIT ? safe.slice(0, NOTICE_TEXT_LIMIT - 1) + "…" : safe;
}
function paths(data: unknown, call: BrowserCall): string[] {
	const candidates: unknown[] = [];
	if (call.parsed.command === "batch" && Array.isArray(data)) {
		for (const item of data) {
			if (!isRecord(item) || item.success !== true) {
				continue;
			}
			const payload = isRecord(item.result) ? item.result : item.data;
			if (!isRecord(payload) || payload.changed === false) {
				continue;
			}
			if (resolveBatchCommand(item, call.parsed.batchCommands)?.command === "screenshot") {
				candidates.push(payload.path);
			}
		}
	} else if (call.parsed.command === "screenshot" && isRecord(data) && data.changed !== false) {
		candidates.push(data.path ?? call.parsed.screenshotPath);
	}
	return [
		...new Set(candidates.filter((p): p is string => typeof p === "string" && p.length > 0)),
	].slice(0, MAX_BATCH_IMAGES);
}
async function loadImage(machine: Machine, path: string): Promise<ImageBlock | undefined> {
	const mimeType = IMAGE_MIME_BY_EXT.get(path.slice(path.lastIndexOf(".")).toLowerCase());
	if (mimeType === undefined) {
		return undefined;
	}
	const { env, context } = machine;
	const absolute = await resolveMachinePath(machine, path);
	const info = await env.fileInfo(absolute, context);
	if (info.ok && (info.value.kind !== "file" || info.value.size > MAX_IMAGE_BYTES)) {
		return undefined;
	}
	const file = await env.readBinaryFile(absolute, context);
	if (!file.ok || file.value.length === 0 || file.value.length > MAX_IMAGE_BYTES) {
		return undefined;
	}
	return { type: "image", data: Buffer.from(file.value).toString("base64"), mimeType };
}
function bound(structured: JsonObject): JsonObject {
	if (Buffer.byteLength(stringify(structured)) <= DEFAULT_MAX_BYTES) {
		return structured;
	}
	const { data: _data, error: _error, text: _text, ...base } = structured;
	if (Buffer.byteLength(stringify(base)) <= DEFAULT_MAX_BYTES) {
		return base;
	}
	return { ok: structured.ok ?? false, exitCode: structured.exitCode ?? 1 };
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
		structured.text === undefined &&
		(structured.data !== undefined || structured.error !== undefined)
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
	if (path === undefined || path.length === 0) {
		return spill(env, context, full, "piab-browser-");
	}
	const absolute = await resolveMachinePath(machine, path);
	unwrap(await env.writeFile(absolute, full, context));
	return absolute;
}
async function display(
	call: BrowserCall,
	rendered: ReturnType<typeof renderBrowser>,
): Promise<{
	readonly text: string;
	readonly spilled: boolean;
	readonly failure?: DisplayFailure;
}> {
	const { full, inline, structured } = rendered;
	const truncated = truncateHead(inline);
	const explicit = call.params.outputPath;
	if ((explicit ?? "").length === 0 && !truncated.truncated && bound(structured) === structured) {
		return { text: inline, spilled: false };
	}
	const bytes = formatSize(Buffer.byteLength(full));
	try {
		const path = await save(call.machine, full, explicit);
		structured.outputPath = path;
		const summary = `Full output saved to ${path} (${bytes}).`;
		if (explicit !== undefined && explicit.length > 0 && rendered.ok) {
			return { text: summary, spilled: true };
		}
		return { text: truncated.content + "\n\n[" + summary + "]", spilled: true };
	} catch (error) {
		const target = explicit !== undefined && explicit.length > 0 ? ` to ${clipText(explicit)}` : "";
		const cause = clipText(error instanceof Error ? error.message : String(error));
		const notice = `\n\n[Could not save the full browser output${target}${cause.length > 0 ? `: ${cause}` : ""}]`;
		const budget = Math.max(0, DEFAULT_MAX_BYTES - Buffer.byteLength(notice));
		const prefix = Buffer.alloc(budget);
		const written = prefix.write(truncated.content.length > 0 ? truncated.content : inline);
		const text = prefix.toString("utf8", 0, written);
		return {
			text: text + notice,
			spilled: true,
			failure: { prefix: text, notice },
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
	const images: ImageBlock[] = [];
	for (const path of paths(rendered.attachmentData, call)) {
		const image = await loadImage(call.machine, path).catch(() => undefined);
		if (image) {
			images.push(image);
			structured.screenshotPath ??= path;
		}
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
		output: [{ type: "text", text }, ...images],
		structuredOutput:
			displayed.failure === undefined
				? bound(structured)
				: fallbackStructured(structured, displayed.failure),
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
