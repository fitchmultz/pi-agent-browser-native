import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { SENSITIVE_KEY_PATTERN, redactChunks } from "./redact.js";
import type { FileOutput, SpillResult } from "./process.js";

type Span = { start: number; end: number };
const BLOCK = 32 * 1024;
const UNWRAP_TEXT_KEYS = new Set(["snapshot", "text", "html", "url", "title"]);

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

function hasOutput(value: string | FileOutput): boolean {
	return typeof value === "string" ? value.length > 0 : value.bytes > 0;
}

function decodeStringSlice(
	raw: string,
	hasMore: boolean,
	prevSurrogate: string,
): { readonly output: string; readonly carry: string; readonly surrogate: string } {
	let text = raw;
	let carry = "";
	if (hasMore) {
		const complete = /^(?:[^\\]|\\(?:u[\da-fA-F]{4}|["\\/bfnrt]))*/u.exec(text)?.[0] ?? "";
		carry = text.slice(complete.length);
		if (carry.length > 5) {
			throw new SyntaxError("Invalid JSON escape");
		}
		text = complete;
	}
	const decoded: unknown = JSON.parse(`"${text}"`);
	if (typeof decoded !== "string") {
		throw new SyntaxError("Invalid JSON string");
	}
	const chars = prevSurrogate + decoded;
	const surrogate = hasMore && /[\uD800-\uDBFF]$/u.test(chars) ? chars.slice(-1) : "";
	return {
		output: surrogate.length > 0 ? chars.slice(0, -1) : chars,
		carry,
		surrogate,
	};
}

function shouldRedactJsonMember(
	key: string | undefined,
	valueStartByte: number,
	cookieArray: boolean,
	cookie: boolean,
): boolean {
	const isCookiesArray = key?.toLowerCase() === "cookies" && valueStartByte === 91;
	if (isCookiesArray) {
		return false;
	}
	if (hasText(key) && SENSITIVE_KEY_PATTERN.test(key)) {
		return true;
	}
	if (cookie && key?.toLowerCase() === "value") {
		return true;
	}
	return cookieArray && valueStartByte !== 123;
}

/** Indexed reads let us select envelope fields without loading their values, regardless of field order. */
class Document {
	private readonly block = Buffer.allocUnsafe(BLOCK);
	private offset = -BLOCK;
	constructor(readonly file: FileOutput) {}
	byte(i: number): number {
		if (i >= this.file.bytes) {
			return -1;
		}
		if (i < this.offset || i >= this.offset + BLOCK) {
			this.offset = i;
			readSync(this.file.fd, this.block, 0, BLOCK, i);
		}
		return this.block[i - this.offset] ?? -1;
	}
	space(start: number): number {
		let i = start;
		while (this.byte(i) >= 0 && this.byte(i) <= 32) {
			i++;
		}
		return i;
	}
	private skipQuoted(start: number): { readonly end: number; readonly closed: boolean } {
		let i = start;
		while (i < this.file.bytes) {
			const b = this.byte(i++);
			if (b === 92) {
				i++;
			} else if (b === 34) {
				return { end: i, closed: true };
			}
		}
		return { end: i, closed: false };
	}
	private skipQuotedOrThrow(start: number): number {
		const quoted = this.skipQuoted(start);
		if (!quoted.closed) {
			throw new SyntaxError("Incomplete JSON output");
		}
		return quoted.end;
	}
	private skipPrimitive(start: number): number {
		let i = start;
		while (this.byte(i) > 32 && ![44, 93, 125].includes(this.byte(i))) {
			i++;
		}
		return i;
	}
	span(start: number): Span {
		let i = start;
		let nesting = 0;
		do {
			const b = this.byte(i++);
			switch (b) {
				case -1:
					throw new SyntaxError("Incomplete JSON output");
				case 34:
					i = this.skipQuotedOrThrow(i);
					break;
				case 123:
				case 91:
					nesting++;
					break;
				case 125:
				case 93:
					nesting--;
					break;
				default:
					if (nesting === 0) {
						return { start, end: this.skipPrimitive(i) };
					}
					break;
			}
		} while (nesting > 0);
		if (nesting !== 0 || i > this.file.bytes) {
			throw new SyntaxError("Incomplete JSON output");
		}
		return { start, end: i };
	}
	*chunks(span: Span, stringValue = false): Generator<string> {
		const start = stringValue ? span.start + 1 : span.start;
		const end = stringValue ? span.end - 1 : span.end;
		const decoder = new TextDecoder();
		let carry = "";
		let surrogate = "";
		for (let i = start; i < end;) {
			const n = Math.min(BLOCK, end - i);
			const buffer = Buffer.allocUnsafe(n);
			const count = readSync(this.file.fd, buffer, 0, n, i);
			if (count === 0) {
				throw new Error("Unexpected end of output file");
			}
			i += count;
			const raw = carry + decoder.decode(buffer.subarray(0, count), { stream: i < end });
			carry = "";
			if (stringValue) {
				const decoded = decodeStringSlice(raw, i < end, surrogate);
				carry = decoded.carry;
				surrogate = decoded.surrogate;
				yield decoded.output;
			} else {
				yield raw;
			}
		}
	}
	private readMemberHeader(
		object: boolean,
		start: number,
	): { readonly key?: string; readonly keySpan?: Span; readonly valueStart: number } {
		if (!object) {
			return { valueStart: start };
		}
		const keySpan = this.span(start);
		const colonIndex = this.space(keySpan.end);
		if (this.byte(colonIndex) !== 58) {
			throw new SyntaxError("Expected JSON field value");
		}
		const key =
			keySpan.end - keySpan.start < 256 ? [...this.chunks(keySpan, true)].join("") : undefined;
		return {
			keySpan,
			...(key !== undefined ? { key } : {}),
			valueStart: this.space(colonIndex + 1),
		};
	}
	*members(value: Span): Generator<{ key?: string; keySpan?: Span; value: Span }> {
		const object = this.byte(value.start) === 123;
		let i = this.space(value.start + 1);
		while (i < value.end - 1) {
			const header = this.readMemberHeader(object, i);
			const field = this.span(header.valueStart);
			yield {
				...(header.keySpan ? { keySpan: header.keySpan } : {}),
				...(header.key !== undefined ? { key: header.key } : {}),
				value: field,
			};
			i = this.space(field.end);
			if (i === value.end - 1) {
				return;
			}
			if (this.byte(i) !== 44) {
				throw new SyntaxError("Expected JSON separator");
			}
			i = this.space(i + 1);
		}
	}
	field(span: Span, name: string): Span | undefined {
		if (this.byte(span.start) === 123) {
			for (const member of this.members(span)) {
				if (member.key === name) {
					return member.value;
				}
			}
		}
		return undefined;
	}
	private *jsonContainer(
		span: Span,
		type: number,
		cookieArray: boolean,
		cookie: boolean,
	): Generator<string> {
		yield type === 123 ? "{" : "[";
		let first = true;
		for (const { key, keySpan, value } of this.members(span)) {
			if (key === "lifecycle") {
				continue;
			}
			if (!first) {
				yield ",";
			}
			first = false;
			if (keySpan) {
				yield* this.chunks(keySpan);
				yield ":";
			}
			const valueByte = this.byte(value.start);
			const cookies = key?.toLowerCase() === "cookies" && valueByte === 91;
			if (shouldRedactJsonMember(key, valueByte, cookieArray, cookie)) {
				yield '"[REDACTED]"';
			} else {
				yield* this.json(value, cookies, cookieArray);
			}
		}
		yield type === 123 ? "}" : "]";
	}
	*json(span: Span, cookieArray = false, cookie = false): Generator<string> {
		const type = this.byte(span.start);
		if (type === 34) {
			yield '"';
			for (const text of redactChunks(this.chunks(span, true))) {
				yield JSON.stringify(text).slice(1, -1);
			}
			yield '"';
		} else if (type === 123 || type === 91) {
			yield* this.jsonContainer(span, type, cookieArray, cookie);
		} else {
			yield* this.chunks(span);
		}
	}
}

interface OverflowOptions {
	readonly json: boolean;
	readonly explicitJson: boolean;
	readonly cwd: string;
	readonly outputPath?: string;
	readonly screenshot?: (path: string | undefined, batch: boolean) => string | undefined;
	readonly maxScreenshots: number;
}

function hasJsonEnvelopeError(stdout: string): boolean {
	try {
		const envelope: unknown = JSON.parse(stdout);
		return (
			typeof envelope === "object" &&
			envelope !== null &&
			"error" in envelope &&
			typeof envelope.error === "string" &&
			envelope.error.length > 0
		);
	} catch {
		return false;
	}
}

function selectOverflowSource(
	stdout: string | FileOutput,
	stderr: string | FileOutput,
	exitCode: number,
	options: OverflowOptions,
): FileOutput | undefined {
	let source: string | FileOutput = hasOutput(stdout) ? stdout : stderr;
	if (
		options.json &&
		exitCode !== 0 &&
		!options.explicitJson &&
		hasOutput(stderr) &&
		typeof stdout === "string"
	) {
		// A normal-sized JSON error envelope still takes precedence over diagnostic stderr.
		if (hasJsonEnvelopeError(stdout)) {
			return undefined;
		}
		source = stderr;
	}
	return typeof source === "string" ? undefined : source;
}

function resolveScreenshotFromSpan(
	doc: Document,
	data: Span,
	batch: boolean,
	options: OverflowOptions,
): string | undefined {
	if (!options.screenshot) {
		return undefined;
	}
	const changed = doc.field(data, "changed");
	if (changed && doc.byte(changed.start) === 102) {
		return undefined;
	}
	const path = doc.field(data, "path");
	// Only a real filesystem path can refer to a screenshot; do not materialize arbitrary data.
	const name =
		path && doc.byte(path.start) === 34 && path.end - path.start <= BLOCK
			? [...doc.chunks(path, true)].join("")
			: undefined;
	return options.screenshot(name, batch);
}

function unwrapSingleTextField(doc: Document, data: Span | undefined): Span | undefined {
	if (!data || doc.byte(data.start) !== 123) {
		return data;
	}
	let single: Span | undefined;
	for (const { key, value } of doc.members(data)) {
		if (key === "lifecycle") {
			continue;
		}
		if (
			single !== undefined ||
			!hasText(key) ||
			!UNWRAP_TEXT_KEYS.has(key) ||
			doc.byte(value.start) !== 34
		) {
			return data;
		}
		single = value;
	}
	return single ?? data;
}

function renderValueBody(doc: Document, rendered: Span | undefined): Iterable<string> {
	if (!rendered || doc.byte(rendered.start) === 110) {
		return ["OK"];
	}
	if (doc.byte(rendered.start) === 34) {
		return rendered.end - rendered.start === 2
			? ["(empty)"]
			: redactChunks(doc.chunks(rendered, true));
	}
	return doc.json(rendered);
}

function withWarningPrefix(
	doc: Document,
	warning: Span | undefined,
	body: Iterable<string>,
): Iterable<string> {
	if (!warning || doc.byte(warning.start) !== 34 || warning.end - warning.start <= 2) {
		return body;
	}
	return (function* (): Generator<string> {
		yield "Warning: ";
		yield* redactChunks(doc.chunks(warning, true));
		yield "\n";
		yield* body;
	})();
}

function isNonEmptyJsonString(doc: Document, span: Span | undefined): span is Span {
	return span !== undefined && doc.byte(span.start) === 34 && span.end - span.start > 2;
}

function renderBatchOverflow(
	doc: Document,
	root: Span,
	options: OverflowOptions,
	initialOk: boolean,
): { readonly ok: boolean; readonly content: Iterable<string>; readonly screenshots: string[] } {
	let ok = initialOk;
	const screenshots: string[] = [];
	for (const { value } of doc.members(root)) {
		if (isNonEmptyJsonString(doc, doc.field(value, "error"))) {
			ok = false;
			continue;
		}
		if (ok && screenshots.length < options.maxScreenshots) {
			const result = doc.field(value, "result");
			const resolved = result ? resolveScreenshotFromSpan(doc, result, true, options) : undefined;
			if (hasText(resolved) && !screenshots.includes(resolved)) {
				screenshots.push(resolved);
			}
		}
	}
	const content =
		!ok && !options.explicitJson ? ["One or more batch steps failed."] : doc.json(root);
	return { ok, content, screenshots };
}

function selectObjectOverflowContent(
	doc: Document,
	root: Span,
	options: OverflowOptions,
	state: { readonly ok: boolean; readonly hasStderr: boolean; readonly fallback: Iterable<string> },
): Iterable<string> {
	if (options.explicitJson) {
		return doc.json(root);
	}
	const error = doc.field(root, "error");
	if (!state.ok && error && doc.byte(error.start) === 34) {
		return redactChunks(doc.chunks(error, true));
	}
	if (state.ok || !state.hasStderr) {
		const body = renderValueBody(doc, unwrapSingleTextField(doc, doc.field(root, "data")));
		return withWarningPrefix(doc, doc.field(root, "warning"), body);
	}
	return state.fallback;
}

function renderObjectOverflow(
	doc: Document,
	root: Span,
	options: OverflowOptions,
	hasStderr: boolean,
	initial: { readonly ok: boolean; readonly content: Iterable<string> },
): { readonly ok: boolean; readonly content: Iterable<string>; readonly screenshots: string[] } {
	const success = doc.field(root, "success");
	if (!success || ![116, 102].includes(doc.byte(success.start))) {
		return { ok: initial.ok, content: initial.content, screenshots: [] };
	}
	const ok = initial.ok && doc.byte(success.start) === 116;
	const data = doc.field(root, "data");
	const screenshots: string[] = [];
	if (ok && data && options.maxScreenshots > 0) {
		const resolved = resolveScreenshotFromSpan(doc, data, false, options);
		if (hasText(resolved)) {
			screenshots.push(resolved);
		}
	}
	const content = selectObjectOverflowContent(doc, root, options, {
		ok,
		hasStderr,
		fallback: initial.content,
	});
	return { ok, content, screenshots };
}

function writeSpillStream(
	content: Iterable<string>,
	cwd: string,
	outputPath: string | undefined,
): {
	readonly path: string;
	readonly bytes: number;
	readonly lines: number;
	readonly head: string;
} {
	const dir = join(tmpdir(), "pi-agent-browser-output");
	const trimmedPath = outputPath?.trim();
	const target = hasText(trimmedPath) ? resolve(cwd, trimmedPath) : undefined;
	const path = target ?? join(dir, `output-${randomUUID()}.txt`);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const fd = openSync(path, "w", 0o600);
	let bytes = 0;
	let newlines = 0;
	let lastNewline = false;
	let pending = "";
	const head = Buffer.alloc(DEFAULT_MAX_BYTES + 1);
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
		for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
			newlines++;
		}
		lastNewline = chunk.at(-1) === 10;
		for (let n = 0; n < chunk.length;) {
			n += writeSync(fd, chunk, n, chunk.length - n);
		}
	};
	try {
		for (const text of content) {
			pending += text;
			if (pending.length >= BLOCK) {
				flush();
			}
		}
		flush();
	} catch (error) {
		if (target === undefined) {
			rmSync(path, { force: true });
		}
		throw error;
	} finally {
		closeSync(fd);
	}
	return {
		path,
		bytes,
		lines: newlines + Number(bytes > 0 && !lastNewline),
		head: head.subarray(0, Math.min(bytes, head.length)).toString("utf8"),
	};
}

function resolveInitialOverflowContent(
	doc: Document,
	source: FileOutput,
	stderr: string | FileOutput,
	ok: boolean,
	options: OverflowOptions,
): Iterable<string> {
	if (!ok && !options.explicitJson && options.json && hasOutput(stderr) && source !== stderr) {
		return typeof stderr === "string"
			? redactChunks([stderr.trim()])
			: redactChunks(new Document(stderr).chunks({ start: 0, end: stderr.bytes }));
	}
	return redactChunks(doc.chunks({ start: 0, end: source.bytes }));
}

export function renderOverflow(
	stdout: string | FileOutput,
	stderr: string | FileOutput,
	exitCode: number,
	options: OverflowOptions,
): SpillResult | undefined {
	const source = selectOverflowSource(stdout, stderr, exitCode, options);
	if (!source) {
		return undefined;
	}
	const doc = new Document(source);
	let ok = exitCode === 0;
	let content = resolveInitialOverflowContent(doc, source, stderr, ok, options);
	let screenshots: string[] = [];

	const start = doc.space(0);
	if (options.json && (doc.byte(start) === 123 || doc.byte(start) === 91)) {
		try {
			const root = doc.span(start);
			const rendered =
				doc.byte(start) === 91
					? renderBatchOverflow(doc, root, options, ok)
					: renderObjectOverflow(doc, root, options, hasOutput(stderr), { ok, content });
			ok = rendered.ok;
			content = rendered.content;
			screenshots = rendered.screenshots;
		} catch (error) {
			if (!(error instanceof SyntaxError)) {
				throw error;
			}
		}
	}

	const written = writeSpillStream(content, options.cwd, options.outputPath);
	return {
		ok,
		path: written.path,
		...(ok && screenshots.length > 0 ? { screenshots } : {}),
		bytes: written.bytes,
		lines: written.lines,
		head: written.head,
	};
}
