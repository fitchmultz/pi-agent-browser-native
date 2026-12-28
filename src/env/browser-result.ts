import { renderBrowser, stringify } from "../portable/browser-output.js";
import { parseArgv } from "../portable/argv.js";
import { redactArgv, redactText } from "../portable/redact.js";
import { isRecord } from "../portable/schemas.js";
import { DEFAULT_MAX_BYTES, truncateHead, formatSize } from "../portable/text.js";
import type {
	BrowserProcessResult,
	DurableToolResult,
	ImageBlock,
	JsonObject,
} from "../portable/env-types.js";
import type { BrowserCall, Machine } from "./browser-process.js";
import { spill, unwrap } from "./files.js";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_BATCH_IMAGES = 4;

const IMAGE_MIME_BY_EXT = new Map<string, string>([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
	[".bmp", "image/bmp"],
]);
function paths(data: unknown, call: BrowserCall): string[] {
	const candidates: unknown[] = [];
	if (call.parsed.command === "batch" && Array.isArray(data)) {
		for (const item of data) {
			if (!isRecord(item) || item.success !== true || !Array.isArray(item.command)) {
				continue;
			}
			const payload = isRecord(item.result) ? item.result : item.data;
			if (!isRecord(payload) || payload.changed === false) {
				continue;
			}
			const args = item.command.filter(
				(token: unknown): token is string => typeof token === "string",
			);
			if (parseArgv(args, { batchItem: true }).command === "screenshot") {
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
async function loadImage({ env, context }: Machine, path: string): Promise<ImageBlock | undefined> {
	const mimeType = IMAGE_MIME_BY_EXT.get(path.slice(path.lastIndexOf(".")).toLowerCase());
	if (mimeType === undefined) {
		return undefined;
	}
	const info = await env.fileInfo(path, context);
	if (info.ok && (info.value.kind !== "file" || info.value.size > MAX_IMAGE_BYTES)) {
		return undefined;
	}
	const file = await env.readBinaryFile(path, context);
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
async function save(machine: Machine, full: string, path?: string): Promise<string> {
	const { env, context } = machine;
	if (path === undefined || path.length === 0) {
		return spill(env, context, full, "piab-browser-");
	}
	const absolute = unwrap(await env.absolutePath(path, context));
	unwrap(await env.writeFile(absolute, full, context));
	return absolute;
}
async function display(
	call: BrowserCall,
	rendered: ReturnType<typeof renderBrowser>,
): Promise<string> {
	const { full, inline, structured } = rendered;
	const truncated = truncateHead(inline);
	const explicit = call.params.outputPath;
	if ((explicit ?? "").length === 0 && !truncated.truncated && bound(structured) === structured) {
		return inline;
	}
	const bytes = formatSize(Buffer.byteLength(full));
	try {
		const path = await save(call.machine, full, explicit);
		structured.outputPath = path;
		const summary = `Full output saved to ${path} (${bytes}).`;
		if (explicit !== undefined && explicit.length > 0 && rendered.ok) {
			return summary;
		}
		return truncated.content + "\n\n[" + summary + "]";
	} catch {
		const notice = "\n\n[Could not save the full browser output.]";
		const prefix = Buffer.alloc(DEFAULT_MAX_BYTES - Buffer.byteLength(notice));
		const written = prefix.write(truncated.content.length > 0 ? truncated.content : inline);
		return prefix.toString("utf8", 0, written) + notice;
	}
}
export async function browserResult(
	call: BrowserCall,
	proc: BrowserProcessResult,
	session?: string,
): Promise<DurableToolResult> {
	const rendered = renderBrowser(proc, call.parsed, session);
	const { structured } = rendered;
	const images: ImageBlock[] = [];
	for (const path of paths(rendered.attachmentData, call)) {
		const image = await loadImage(call.machine, path).catch(() => undefined);
		if (image) {
			images.push(image);
			structured.screenshotPath ??= path;
		}
	}
	const text = await display(call, rendered);
	return {
		isError: !rendered.ok,
		output: [{ type: "text", text }, ...images],
		structuredOutput: bound(structured),
		details: {
			args: redactArgv(call.params.args),
			timedOut: proc.timedOut,
			aborted: proc.aborted,
			exitCode: proc.exitCode ?? 1,
			...(session !== undefined ? { session } : {}),
		},
	};
}
export function failure(error: unknown): DurableToolResult {
	const text = redactText(error instanceof Error ? error.message : "Tool execution failed.");
	return { isError: true, output: [{ type: "text", text }] };
}
