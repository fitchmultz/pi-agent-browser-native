import { readSync } from "node:fs";
import type { FileOutput } from "./process.js";
import { parseArgv } from "../../../src/portable/argv.js";
import {
	ArgvRedactor,
	SENSITIVE_KEY_PATTERN,
	redactArgv,
	redactChunks,
	redactText,
} from "../../../src/portable/redact.js";
import { hasText } from "../../../src/portable/text.js";

export function isStructuredJsonEnvelopeText(stdout: string): boolean {
	try {
		const envelope: unknown = JSON.parse(stdout);
		if (Array.isArray(envelope)) {
			return true;
		}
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

export type Span = { start: number; end: number };
export interface PreRenderedMember {
	readonly key: string;
	readonly span: Span;
	readonly chunks: Iterable<string>;
}
export const SPILL_BLOCK_BYTES = 32 * 1024;
const SMALL_STRING_BYTES = 4096;
const MAX_INDEX_MEMBERS = 64;
const MAX_INDEXED_OBJECTS = 64;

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

const MAX_LEADING_COMMAND_TOKENS = 32;
const MAX_COMMAND_TOKEN_CHARS = 256;

/** Parse a JSON string array (e.g. a batch step `command`) without buffering the whole file. */
export function readSmallStringArray(
	doc: JsonDocument,
	span: Span | undefined,
): string[] | undefined {
	if (!span || doc.byte(span.start) !== 91) {
		return undefined;
	}
	if (span.end - span.start > 1024) {
		const tokens: string[] = [];
		try {
			for (const { value } of doc.members(span)) {
				if (tokens.length >= MAX_LEADING_COMMAND_TOKENS) {
					break;
				}
				if (doc.byte(value.start) !== 34) {
					return tokens.length > 0 ? tokens : undefined;
				}
				tokens.push(doc.readStringPrefix(value, MAX_COMMAND_TOKEN_CHARS).prefix);
			}
		} catch {
			return undefined;
		}
		return tokens.length > 0 ? tokens : undefined;
	}
	try {
		const parsed: unknown = JSON.parse(doc.readBlock(span));
		if (!Array.isArray(parsed) || parsed.length === 0) {
			return undefined;
		}
		const tokens = parsed.filter((item): item is string => typeof item === "string");
		return tokens.length === parsed.length ? tokens : undefined;
	} catch {
		return undefined;
	}
}

export function readRedactedStringPrefix(doc: JsonDocument, span: Span, maxChars: number): string {
	let out = "";
	for (const chunk of redactChunks(doc.chunks(span, true))) {
		out += chunk;
		if (out.length > maxChars) {
			return `${sliceStringPrefix(out, maxChars)}…`;
		}
	}
	return out;
}

function sliceStringPrefix(text: string, maxChars: number): string {
	const splitsPair = maxChars > 0 && (text.codePointAt(maxChars - 1) ?? 0) > 0xffff;
	return text.slice(0, splitsPair ? maxChars - 1 : maxChars);
}

function nestedBatchCommandIndex(
	doc: JsonDocument,
	span: Span,
	maxTokens = Number.POSITIVE_INFINITY,
): number {
	const args: string[] = [];
	for (const { value } of doc.members(span)) {
		if (args.length >= maxTokens || doc.byte(value.start) !== 34) {
			break;
		}
		const token = doc.readStringPrefix(value, MAX_COMMAND_TOKEN_CHARS).prefix;
		if (args.length === 0 && !token.startsWith("-")) {
			return token === "batch" ? 0 : -1;
		}
		args.push(token);
		if (token === "batch" || args.length === MAX_LEADING_COMMAND_TOKENS) {
			const parsed = parseArgv(args, { batchItem: true });
			if (parsed.command !== undefined) {
				return parsed.command === "batch" ? parsed.commandIndex : -1;
			}
		}
	}
	return -1;
}

function redactNestedBatchArg(doc: JsonDocument, span: Span): string {
	if (span.end - span.start > SPILL_BLOCK_BYTES) {
		return "[REDACTED]";
	}
	const arg = doc.readString(span);
	// The portable redactor uses splitBatchCommand and preserves unchanged shell quoting.
	return redactArgv(["batch", arg])[1] ?? arg;
}

function formatCommandSummaryToken(
	doc: JsonDocument,
	redactor: ArgvRedactor,
	value: Span,
	maxTokenChars: number,
	nestedBatchArg: boolean,
): string {
	if (doc.byte(value.start) !== 34) {
		const decision = redactor.stepNonString();
		return decision.kind === "replace" ? decision.value : "…";
	}
	const decoded = doc.readStringPrefix(value, 64);
	const decision = redactor.stepString(decoded.prefix, decoded.isComplete);
	if (decision.kind === "replace") {
		return decision.value;
	}
	if (nestedBatchArg) {
		const text = redactNestedBatchArg(doc, value);
		return text.length <= maxTokenChars ? text : `${sliceStringPrefix(text, maxTokenChars)}…`;
	}
	return readRedactedStringPrefix(doc, value, maxTokenChars);
}

/** Build a bounded, redacted command summary for a batch step even when arguments exceed 1 KiB. */
export function readRedactedCommandSummary(
	doc: JsonDocument,
	span: Span | undefined,
	maxTokens = 16,
	maxTokenChars = 96,
): string | undefined {
	if (!span || doc.byte(span.start) !== 91) {
		return undefined;
	}
	const redactor = new ArgvRedactor();
	const batchIndex = nestedBatchCommandIndex(doc, span, maxTokens);
	const parts: string[] = [];
	let truncated = false;
	for (const { value } of doc.members(span)) {
		if (parts.length >= maxTokens) {
			truncated = true;
			break;
		}
		const nestedBatchArg = batchIndex >= 0 && parts.length > batchIndex;
		parts.push(formatCommandSummaryToken(doc, redactor, value, maxTokenChars, nestedBatchArg));
	}
	if (parts.length === 0) {
		return undefined;
	}
	return truncated ? `${parts.join(" ")} …` : parts.join(" ");
}

function matchesPreRenderedMember(
	pending: PreRenderedMember | undefined,
	key: string | undefined,
	value: Span,
	cookieArray: boolean,
	cookie: boolean,
): pending is PreRenderedMember {
	return (
		pending !== undefined &&
		!cookieArray &&
		!cookie &&
		key === pending.key &&
		value.start === pending.span.start &&
		value.end === pending.span.end
	);
}

/** Indexed reads let us select envelope fields without loading their values, regardless of field order. */
export class JsonDocument {
	readonly file: FileOutput;
	private readonly block = Buffer.allocUnsafe(SPILL_BLOCK_BYTES);
	private readonly indexes = new Map<number, Map<string, Span> | null>();
	private offset = 0;
	private loadedBytes = 0;
	constructor(file: FileOutput) {
		this.file = file;
	}
	private load(start: number, minBytes = 1): void {
		if (minBytes > SPILL_BLOCK_BYTES) {
			throw new RangeError("JSON span exceeds the spill block size");
		}
		this.offset = start;
		this.loadedBytes = 0;
		while (this.loadedBytes < minBytes) {
			const n = readSync(
				this.file.fd,
				this.block,
				this.loadedBytes,
				SPILL_BLOCK_BYTES - this.loadedBytes,
				start + this.loadedBytes,
			);
			if (n === 0) {
				throw new Error("Unexpected end of output file");
			}
			this.loadedBytes += n;
		}
	}
	byte(i: number): number {
		if (i >= this.file.bytes) {
			return -1;
		}
		if (i < this.offset || i >= this.offset + this.loadedBytes) {
			this.load(i);
		}
		return this.block[i - this.offset] ?? -1;
	}
	private residentStart({ start, end }: Span): number {
		if (start < this.offset || end > this.offset + this.loadedBytes) {
			this.load(start, end - start);
		}
		return start - this.offset;
	}
	readBlock(span: Span): string {
		if (span.end - span.start > SPILL_BLOCK_BYTES) {
			throw new RangeError("JSON span exceeds the spill block size");
		}
		const start = this.residentStart(span);
		const text = this.block.toString("utf8", start, span.end - this.offset);
		return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	}
	/** Callers bound the span before requesting a materialized string. */
	readString(span: Span): string {
		if (span.end - span.start > SMALL_STRING_BYTES || this.byte(span.start) !== 34) {
			return [...this.chunks(span, true)].join("");
		}
		const start = this.residentStart(span);
		const end = span.end - this.offset;
		if (this.isPlainAscii(start + 1, end - 1)) {
			return this.block.toString("latin1", start + 1, end - 1);
		}
		const raw = this.block.toString("utf8", start, end);
		// The streaming decoder consumes an initial BOM *inside* the quotes.
		if (raw.charCodeAt(1) !== 0xfeff && !raw.includes("\uFFFD")) {
			try {
				const decoded: unknown = JSON.parse(raw);
				if (typeof decoded === "string") {
					return decoded;
				}
			} catch {
				// Let the streaming decoder report invalid escapes and control bytes.
			}
		}
		return [...this.chunks(span, true)].join("");
	}
	private isPlainAscii(start: number, end: number): boolean {
		for (let i = start; i < end; i++) {
			const b = this.block[i] ?? 0;
			if (b < 32 || b > 126 || b === 92 || b === 34) {
				return false;
			}
		}
		return true;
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
			if (i < this.offset || i >= this.offset + this.loadedBytes) {
				this.load(i);
			}
			let pos = i - this.offset;
			while (pos < this.loadedBytes) {
				const b = this.block[pos++];
				if (b === 92) {
					pos++;
				} else if (b === 34) {
					return { end: this.offset + pos, closed: true };
				}
			}
			i = this.offset + pos;
		}
		return { end: i, closed: false };
	}
	private skipQuotedOrThrow(start: number): number {
		const quoted = this.skipQuoted(start);
		if (!quoted.closed || quoted.end > this.file.bytes) {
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
		const delimiters: number[] = [];
		do {
			const b = this.byte(i++);
			switch (b) {
				case -1:
					throw new SyntaxError("Incomplete JSON output");
				case 34:
					i = this.skipQuotedOrThrow(i);
					break;
				case 123:
					delimiters.push(125);
					break;
				case 91:
					delimiters.push(93);
					break;
				case 125:
				case 93:
					if (delimiters.pop() !== b) {
						throw new SyntaxError("Mismatched JSON delimiter");
					}
					break;
				default:
					if (delimiters.length === 0) {
						if (b === 44 || b <= 32) {
							throw new SyntaxError("Expected JSON value");
						}
						return { start, end: this.skipPrimitive(i) };
					}
					break;
			}
		} while (delimiters.length > 0);
		return { start, end: i };
	}
	*chunks(span: Span, stringValue = false): Generator<string> {
		const start = stringValue ? span.start + 1 : span.start;
		const end = stringValue ? span.end - 1 : span.end;
		if (start >= end) {
			return;
		}
		const decoder = new TextDecoder();
		const buffer = Buffer.allocUnsafe(Math.min(SPILL_BLOCK_BYTES, end - start));
		let carry = "";
		let surrogate = "";
		for (let i = start; i < end;) {
			const n = Math.min(buffer.length, end - i);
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
	private isSensitiveFallbackMember(key: Span, valueStart: number): boolean {
		if (key.end - key.start > 256) {
			return false;
		}
		try {
			const name = this.readString(key);
			return (
				SENSITIVE_KEY_PATTERN.test(name) || (name === "command" && this.byte(valueStart) === 91)
			);
		} catch (error) {
			if (!(error instanceof SyntaxError)) {
				throw error;
			}
			return false;
		}
	}
	private fallbackValueEnd(start: number): number {
		try {
			return this.span(start).end;
		} catch (error) {
			if (!(error instanceof SyntaxError)) {
				throw error;
			}
			return this.file.bytes;
		}
	}
	/** Keep JSON field secrets redacted when malformed output has to be displayed as text. */
	*malformedJsonChunks(): Generator<string> {
		let kept = 0;
		for (let i = 0; i < this.file.bytes;) {
			if (this.byte(i) !== 34) {
				i++;
				continue;
			}
			const start = i;
			const quoted = this.skipQuoted(i + 1);
			if (!quoted.closed || quoted.end > this.file.bytes) {
				break;
			}
			i = quoted.end;
			const colon = this.space(i);
			const valueStart = this.space(colon + 1);
			if (
				this.byte(colon) !== 58 ||
				!this.isSensitiveFallbackMember({ start, end: i }, valueStart)
			) {
				continue;
			}
			yield* this.chunks({ start: kept, end: valueStart });
			yield '"[REDACTED]"';
			kept = this.fallbackValueEnd(valueStart);
			i = kept;
		}
		yield* this.chunks({ start: kept, end: this.file.bytes });
	}
	private readMemberHeader(
		object: boolean,
		start: number,
	): { readonly key?: string; readonly keySpan?: Span; readonly valueStart: number } {
		if (!object) {
			return { valueStart: start };
		}
		if (this.byte(start) !== 34) {
			throw new SyntaxError("Expected JSON field name");
		}
		const keySpan = this.span(start);
		const colonIndex = this.space(keySpan.end);
		if (this.byte(colonIndex) !== 58) {
			throw new SyntaxError("Expected JSON field value");
		}
		const key = keySpan.end - keySpan.start < 256 ? this.readString(keySpan) : undefined;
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
			if (i >= value.end - 1) {
				throw new SyntaxError("Trailing comma in JSON output");
			}
		}
	}
	private indexFields(span: Span, name: string): Map<string, Span> | null {
		const fields = new Map<string, Span>();
		let count = 0;
		try {
			for (const { key, value } of this.members(span)) {
				if (++count > MAX_INDEX_MEMBERS) {
					return null;
				}
				if (key !== undefined && !fields.has(key)) {
					fields.set(key, value);
				}
			}
		} catch (error) {
			// A lookup used to stop at the first match, even before a malformed tail.
			if (!(error instanceof SyntaxError) || !fields.has(name)) {
				throw error;
			}
			return null;
		}
		return fields;
	}
	field(span: Span, name: string): Span | undefined {
		let fields = this.indexes.get(span.start);
		if (fields === undefined) {
			if (this.byte(span.start) !== 123) {
				return undefined;
			}
			fields = this.indexFields(span, name);
			// A long batch can contain arbitrarily many small step objects.
			if (this.indexes.size >= MAX_INDEXED_OBJECTS) {
				this.indexes.clear();
			}
			this.indexes.set(span.start, fields);
		}
		if (fields !== null) {
			return fields.get(name);
		}
		for (const member of this.members(span)) {
			if (member.key === name) {
				return member.value;
			}
		}
		return undefined;
	}
	readStringPrefix(
		span: Span,
		maxChars = 64,
	): { readonly prefix: string; readonly isComplete: boolean } {
		if (span.end - span.start <= SMALL_STRING_BYTES) {
			const text = this.readString(span);
			return { prefix: sliceStringPrefix(text, maxChars), isComplete: text.length <= maxChars };
		}
		let buf = "";
		for (const chunk of this.chunks(span, true)) {
			buf += chunk;
			if (buf.length > maxChars) {
				return { prefix: sliceStringPrefix(buf, maxChars), isComplete: false };
			}
		}
		return { prefix: buf, isComplete: true };
	}
	private *jsonCommandArray(span: Span): Generator<string> {
		const redactor = new ArgvRedactor();
		const batchIndex = nestedBatchCommandIndex(this, span);
		yield "[";
		let index = 0;
		for (const { value: item } of this.members(span)) {
			if (index > 0) {
				yield ",";
			}
			yield* this.jsonCommandToken(item, redactor, batchIndex >= 0 && index > batchIndex);
			index += 1;
		}
		yield "]";
	}
	private *jsonCommandToken(
		item: Span,
		redactor: ArgvRedactor,
		nestedBatchArg: boolean,
	): Generator<string> {
		const decoded = this.byte(item.start) === 34 ? this.readStringPrefix(item, 64) : undefined;
		const decision =
			decoded === undefined
				? redactor.stepNonString()
				: redactor.stepString(decoded.prefix, decoded.isComplete);
		if (decision.kind === "replace") {
			yield JSON.stringify(decision.value);
		} else if (nestedBatchArg && decoded !== undefined) {
			yield JSON.stringify(redactNestedBatchArg(this, item));
		} else {
			yield* this.json(item);
		}
	}
	private *jsonMemberValue(
		key: string | undefined,
		value: Span,
		cookieArray: boolean,
		cookie: boolean,
		preRendered?: Iterable<string>,
		stripLifecycle?: (span: Span) => boolean,
	): Generator<string> {
		if (preRendered !== undefined) {
			yield* preRendered;
			return;
		}
		const valueByte = this.byte(value.start);
		if (key === "command" && valueByte === 91) {
			yield* this.jsonCommandArray(value);
			return;
		}
		if (shouldRedactJsonMember(key, valueByte, cookieArray, cookie)) {
			yield '"[REDACTED]"';
			return;
		}
		const cookies = key?.toLowerCase() === "cookies" && valueByte === 91;
		yield* this.json(value, cookies, cookieArray, undefined, stripLifecycle);
	}
	private *jsonContainer(
		span: Span,
		type: number,
		cookieArray: boolean,
		cookie: boolean,
		preRendered?: PreRenderedMember,
		stripLifecycle?: (span: Span) => boolean,
	): Generator<string> {
		let pending = preRendered;
		const skipLifecycle = stripLifecycle?.(span) === true;
		yield type === 123 ? "{" : "[";
		let first = true;
		for (const { key, keySpan, value } of this.members(span)) {
			if (skipLifecycle && key === "lifecycle") {
				continue;
			}
			if (!first) {
				yield ",";
			}
			first = false;
			if (keySpan) {
				if (keySpan.end - keySpan.start <= SPILL_BLOCK_BYTES) {
					yield this.readBlock(keySpan);
				} else {
					yield* this.chunks(keySpan);
				}
				yield ":";
			}
			let memberChunks: Iterable<string> | undefined;
			if (matchesPreRenderedMember(pending, key, value, cookieArray, cookie)) {
				memberChunks = pending.chunks;
				pending = undefined;
			}
			yield* this.jsonMemberValue(key, value, cookieArray, cookie, memberChunks, stripLifecycle);
		}
		yield type === 123 ? "}" : "]";
	}
	private jsonSmallString(span: Span): string {
		const decoded = this.readString(span);
		// The streaming redactor leaves an empty header's trailing whitespace intact.
		const redacted = /:\s+$/u.test(decoded)
			? [...redactChunks([decoded])].join("")
			: redactText(decoded);
		if (redacted === decoded) {
			const raw = this.readBlock(span);
			// JSON.stringify normalizes Unicode and slash escapes, and never restores a stripped BOM.
			if (raw.charCodeAt(1) !== 0xfeff && !raw.includes("\\u") && !raw.includes("\\/")) {
				return raw;
			}
		}
		return JSON.stringify(redacted);
	}
	*json(
		span: Span,
		cookieArray = false,
		cookie = false,
		preRendered?: PreRenderedMember,
		stripLifecycle?: (span: Span) => boolean,
	): Generator<string> {
		const type = this.byte(span.start);
		if (type === 34) {
			if (span.end - span.start <= SMALL_STRING_BYTES) {
				yield this.jsonSmallString(span);
				return;
			}
			yield '"';
			for (const text of redactChunks(this.chunks(span, true))) {
				yield JSON.stringify(text).slice(1, -1);
			}
			yield '"';
		} else if (type === 123 || type === 91) {
			yield* this.jsonContainer(span, type, cookieArray, cookie, preRendered, stripLifecycle);
		} else if (span.end - span.start <= SPILL_BLOCK_BYTES) {
			yield this.readBlock(span);
		} else {
			yield* this.chunks(span);
		}
	}
}
