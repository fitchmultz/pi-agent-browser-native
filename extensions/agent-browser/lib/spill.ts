import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { SENSITIVE_KEY_PATTERN, redactChunks } from "./redact.js";
import type { FileOutput, SpillResult } from "./process.js";

type Span = { start: number; end: number };
const BLOCK = 32 * 1024;

/** Indexed reads let us select envelope fields without loading their values, regardless of field order. */
class Document {
	private readonly block = Buffer.allocUnsafe(BLOCK);
	private offset = -BLOCK;
	constructor(readonly file: FileOutput) {}
	byte(i: number): number {
		if (i >= this.file.bytes) return -1;
		if (i < this.offset || i >= this.offset + BLOCK) {
			this.offset = i;
			readSync(this.file.fd, this.block, 0, BLOCK, i);
		}
		return this.block[i - this.offset] ?? -1;
	}
	space(i: number): number {
		while (this.byte(i) >= 0 && this.byte(i) <= 32) i++;
		return i;
	}
	span(start: number): Span {
		let i = start,
			nesting = 0,
			quoted = false;
		do {
			const b = this.byte(i++);
			if (b === -1) break;
			if (quoted) {
				if (b === 92) i++;
				else if (b === 34) quoted = false;
			} else if (b === 34) quoted = true;
			else if (b === 123 || b === 91) nesting++;
			else if (b === 125 || b === 93) nesting--;
			else if (nesting === 0) {
				while (this.byte(i) > 32 && ![44, 93, 125].includes(this.byte(i))) i++;
				break;
			}
		} while (quoted || nesting > 0);
		if (quoted || nesting !== 0 || i > this.file.bytes)
			throw new SyntaxError("Incomplete JSON output");
		return { start, end: i };
	}
	*chunks({ start, end }: Span, stringValue = false): Generator<string> {
		if (stringValue) {
			start++;
			end--;
		}
		const decoder = new TextDecoder();
		let carry = "",
			surrogate = "";
		for (let i = start; i < end;) {
			const n = Math.min(BLOCK, end - i);
			const buffer = Buffer.allocUnsafe(n);
			const count = readSync(this.file.fd, buffer, 0, n, i);
			if (!count) throw new Error("Unexpected end of output file");
			i += count;
			let text = carry + decoder.decode(buffer.subarray(0, count), { stream: i < end });
			carry = "";
			if (stringValue) {
				// A physical read can split a JSON escape (including a UTF-16 surrogate pair).
				if (i < end) {
					const complete = /^(?:[^\\]|\\(?:u[\da-fA-F]{4}|["\\/bfnrt]))*/u.exec(text)?.[0] ?? "";
					carry = text.slice(complete.length);
					if (carry.length > 5) throw new SyntaxError("Invalid JSON escape");
					text = complete;
				}
				const decoded: unknown = JSON.parse(`"${text}"`);
				if (typeof decoded !== "string") throw new SyntaxError("Invalid JSON string");
				const chars = surrogate + decoded;
				surrogate = i < end && /[\uD800-\uDBFF]$/u.test(chars) ? chars.slice(-1) : "";
				yield surrogate ? chars.slice(0, -1) : chars;
			} else yield text;
		}
	}
	*members(value: Span): Generator<{ key?: string; keySpan?: Span; value: Span }> {
		const object = this.byte(value.start) === 123;
		let i = this.space(value.start + 1);
		while (i < value.end - 1) {
			const keySpan = object ? this.span(i) : undefined;
			if (keySpan) {
				i = this.space(keySpan.end);
				if (this.byte(i) !== 58) throw new SyntaxError("Expected JSON field value");
				i = this.space(i + 1);
			}
			const field = this.span(i);
			const key =
				keySpan && keySpan.end - keySpan.start < 256
					? [...this.chunks(keySpan, true)].join("")
					: undefined;
			yield {
				...(keySpan ? { keySpan } : {}),
				...(key !== undefined ? { key } : {}),
				value: field,
			};
			i = this.space(field.end);
			if (i === value.end - 1) return;
			if (this.byte(i) !== 44) throw new SyntaxError("Expected JSON separator");
			i = this.space(i + 1);
		}
	}
	field(span: Span, name: string): Span | undefined {
		if (this.byte(span.start) === 123)
			for (const member of this.members(span)) if (member.key === name) return member.value;
		return undefined;
	}
	*json(span: Span, cookieArray = false, cookie = false): Generator<string> {
		const type = this.byte(span.start);
		if (type === 34) {
			yield '"';
			for (const text of redactChunks(this.chunks(span, true)))
				yield JSON.stringify(text).slice(1, -1);
			yield '"';
		} else if (type === 123 || type === 91) {
			yield type === 123 ? "{" : "[";
			let first = true;
			for (const { key, keySpan, value } of this.members(span)) {
				if (key === "lifecycle") continue;
				if (!first) yield ",";
				first = false;
				if (keySpan) {
					yield* this.chunks(keySpan);
					yield ":";
				}
				const cookies = key?.toLowerCase() === "cookies" && this.byte(value.start) === 91;
				if (
					!cookies &&
					((key && SENSITIVE_KEY_PATTERN.test(key)) ||
						(cookie && key?.toLowerCase() === "value") ||
						(cookieArray && this.byte(value.start) !== 123))
				)
					yield '"[REDACTED]"';
				else yield* this.json(value, cookies, cookieArray);
			}
			yield type === 123 ? "}" : "]";
		} else yield* this.chunks(span);
	}
}

export function renderOverflow(
	stdout: string | FileOutput,
	stderr: string | FileOutput,
	exitCode: number,
	options: {
		json: boolean;
		explicitJson: boolean;
		cwd: string;
		outputPath?: string;
		screenshot?: (path: string | undefined, batch: boolean) => string | undefined;
		maxScreenshots: number;
	},
): SpillResult | undefined {
	let source = stdout || stderr;
	if (options.json && exitCode && !options.explicitJson && stderr && typeof stdout === "string") {
		// A normal-sized JSON error envelope still takes precedence over diagnostic stderr.
		try {
			const envelope: unknown = JSON.parse(stdout);
			if (
				envelope &&
				typeof envelope === "object" &&
				"error" in envelope &&
				typeof envelope.error === "string" &&
				envelope.error
			)
				return undefined;
		} catch {
			/* Non-JSON failures use stderr. */
		}
		source = stderr;
	}
	if (typeof source === "string") return undefined;
	const doc = new Document(source);
	const full = { start: 0, end: source.bytes };
	let content: Iterable<string> = redactChunks(doc.chunks(full));
	let ok = exitCode === 0;
	const screenshots: string[] = [];
	function screenshot(data: Span, batch: boolean): void {
		if (!options.screenshot || screenshots.length >= options.maxScreenshots) return;
		const changed = doc.field(data, "changed");
		if (changed && doc.byte(changed.start) === 102) return;
		const path = doc.field(data, "path");
		// Only a real filesystem path can refer to a screenshot; do not materialize arbitrary data.
		const name =
			path && doc.byte(path.start) === 34 && path.end - path.start <= BLOCK
				? [...doc.chunks(path, true)].join("")
				: undefined;
		const resolved = options.screenshot(name, batch);
		if (resolved && !screenshots.includes(resolved)) screenshots.push(resolved);
	}
	if (!ok && !options.explicitJson && options.json && stderr && source !== stderr) {
		content =
			typeof stderr === "string"
				? redactChunks([stderr.trim()])
				: redactChunks(new Document(stderr).chunks({ start: 0, end: stderr.bytes }));
	}
	const start = doc.space(0);
	if (options.json && (doc.byte(start) === 123 || doc.byte(start) === 91)) {
		try {
			const root = doc.span(start);
			if (doc.byte(start) === 91) {
				for (const { value } of doc.members(root)) {
					const error = doc.field(value, "error");
					if (error && doc.byte(error.start) === 34 && error.end - error.start > 2) ok = false;
					else if (ok && options.screenshot && screenshots.length < options.maxScreenshots) {
						const result = doc.field(value, "result");
						if (result) screenshot(result, true);
					}
				}
				content =
					!ok && !options.explicitJson ? ["One or more batch steps failed."] : doc.json(root);
			} else {
				const success = doc.field(root, "success");
				if (success && [116, 102].includes(doc.byte(success.start))) {
					ok &&= doc.byte(success.start) === 116;
					const error = doc.field(root, "error");
					const data = doc.field(root, "data");
					const warning = doc.field(root, "warning");
					if (ok && data) screenshot(data, false);
					if (options.explicitJson) content = doc.json(root);
					else if (!ok && error && doc.byte(error.start) === 34)
						content = redactChunks(doc.chunks(error, true));
					else if (ok || !stderr) {
						let rendered = data;
						if (data && doc.byte(data.start) === 123) {
							let single: Span | undefined;
							for (const { key, value } of doc.members(data)) {
								if (key === "lifecycle") continue;
								if (
									single ||
									!key ||
									!["snapshot", "text", "html", "url", "title"].includes(key) ||
									doc.byte(value.start) !== 34
								) {
									single = undefined;
									break;
								}
								single = value;
							}
							rendered = single ?? data;
						}
						const body =
							!rendered || doc.byte(rendered.start) === 110
								? ["OK"]
								: doc.byte(rendered.start) === 34
									? rendered.end - rendered.start === 2
										? ["(empty)"]
										: redactChunks(doc.chunks(rendered, true))
									: doc.json(rendered);
						content =
							warning && doc.byte(warning.start) === 34 && warning.end - warning.start > 2
								? (function* () {
										yield "Warning: ";
										yield* redactChunks(doc.chunks(warning, true));
										yield "\n";
										yield* body;
									})()
								: body;
					}
				}
			}
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	const dir = join(tmpdir(), "pi-agent-browser-output");
	const target = options.outputPath?.trim() ? resolve(options.cwd, options.outputPath) : undefined;
	const path = target ?? join(dir, `output-${randomUUID()}.txt`);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const fd = openSync(path, "w", 0o600);
	let bytes = 0,
		newlines = 0,
		lastNewline = false,
		pending = "";
	const head = Buffer.alloc(DEFAULT_MAX_BYTES + 1);
	function flush(): void {
		if (!pending) return;
		const chunk = Buffer.from(pending);
		pending = "";
		if (bytes < head.length) chunk.copy(head, bytes);
		bytes += chunk.length;
		for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) newlines++;
		lastNewline = chunk.at(-1) === 10;
		for (let n = 0; n < chunk.length;) n += writeSync(fd, chunk, n, chunk.length - n);
	}
	try {
		for (const text of content) {
			pending += text;
			if (pending.length >= BLOCK) flush();
		}
		flush();
	} catch (error) {
		if (!target) rmSync(path, { force: true });
		throw error;
	} finally {
		closeSync(fd);
	}
	return {
		ok,
		path,
		...(ok && screenshots.length ? { screenshots } : {}),
		bytes,
		lines: newlines + Number(bytes > 0 && !lastNewline),
		head: head.subarray(0, Math.min(bytes, head.length)).toString("utf8"),
	};
}
