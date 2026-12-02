import { readSync } from "node:fs";
import type { FileOutput } from "./process.js";
import { SENSITIVE_KEY_PATTERN, redactArgv, redactChunks } from "./redact.js";

export type Span = { start: number; end: number };
export const SPILL_BLOCK_BYTES = 32 * 1024;

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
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

/** Parse a small JSON string array (e.g. a batch step `command`) without buffering the whole file. */
export function readSmallStringArray(
	doc: JsonDocument,
	span: Span | undefined,
): string[] | undefined {
	if (!span || doc.byte(span.start) !== 91 || span.end - span.start > 1024) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse([...doc.chunks(span)].join(""));
		if (!Array.isArray(parsed)) {
			return undefined;
		}
		const tokens = parsed.filter((item): item is string => typeof item === "string");
		return tokens.length > 0 ? tokens : undefined;
	} catch {
		return undefined;
	}
}

/** Indexed reads let us select envelope fields without loading their values, regardless of field order. */
export class JsonDocument {
	private readonly block = Buffer.allocUnsafe(SPILL_BLOCK_BYTES);
	private offset = -SPILL_BLOCK_BYTES;
	constructor(readonly file: FileOutput) {}
	byte(i: number): number {
		if (i >= this.file.bytes) {
			return -1;
		}
		if (i < this.offset || i >= this.offset + SPILL_BLOCK_BYTES) {
			this.offset = i;
			readSync(this.file.fd, this.block, 0, SPILL_BLOCK_BYTES, i);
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
			const n = Math.min(SPILL_BLOCK_BYTES, end - i);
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
	private *jsonMemberValue(
		key: string | undefined,
		value: Span,
		cookieArray: boolean,
		cookie: boolean,
	): Generator<string> {
		if (key === "command") {
			const tokens = readSmallStringArray(this, value);
			if (tokens !== undefined) {
				yield JSON.stringify(redactArgv(tokens));
				return;
			}
		}
		const valueByte = this.byte(value.start);
		if (shouldRedactJsonMember(key, valueByte, cookieArray, cookie)) {
			yield '"[REDACTED]"';
			return;
		}
		const cookies = key?.toLowerCase() === "cookies" && valueByte === 91;
		yield* this.json(value, cookies, cookieArray);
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
			yield* this.jsonMemberValue(key, value, cookieArray, cookie);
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
