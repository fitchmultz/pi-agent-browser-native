import { parseArgv } from "./argv.js";
import { splitBatchCommand } from "./argv-tables.js";

export const SENSITIVE_KEY_PATTERN =
	/^(?:capabilities|cookie|cookies|set-cookie|authorization|proxy-authorization|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|private[_-]?key|session[_-]?key|csrf[_-]?token|xsrf[_-]?token|samlrequest|samlresponse|relaystate|x-api-key|x-auth-token)$/iu;

const SENSITIVE_QUERY_KEYS = new Set([
	"access_token",
	"refresh_token",
	"id_token",
	"token",
	"api_key",
	"apikey",
	"key",
	"secret",
	"client_secret",
	"password",
	"passwd",
	"sig",
	"signature",
	"code",
	"samlrequest",
	"samlresponse",
	"relaystate",
]);

const SENSITIVE_VALUE_FLAGS = new Set([
	"--password",
	"--headers",
	"--body",
	"--proxy",
	"--cdp-headers",
	"--capabilities",
]);

const REDACTED = "[REDACTED]";

/** Redact credential-bearing query params and basic-auth userinfo inside a URL string. */
export function redactUrl(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return raw;
	}
	let changed = false;
	if (parsed.username.length > 0 || parsed.password.length > 0) {
		parsed.username = parsed.username.length > 0 ? REDACTED : "";
		parsed.password = parsed.password.length > 0 ? REDACTED : "";
		changed = true;
	}
	for (const key of Array.from(parsed.searchParams.keys())) {
		if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
			parsed.searchParams.set(key, REDACTED);
			changed = true;
		}
	}
	return changed ? parsed.toString() : raw;
}

/** Redact bearer/basic tokens, cookie headers, and sensitive query params from free text. */
export function redactText(text: string): string {
	return text
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gu, `$1 ${REDACTED}`)
		.replace(/(https?:\/\/[^\s"'<>]+)/gu, (match) => redactUrl(match))
		.replace(
			/(\b(?:authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*)([^\r\n]+)/giu,
			`$1${REDACTED}`,
		);
}

/** Redact an unbounded string without treating pipe, UTF-8, or JSON escape boundaries as delimiters. */
export function* redactChunks(chunks: Iterable<string>): Generator<string> {
	yield* redactStage(redactStage(redactStage(chunks, "bearer"), "url"), "header");
}

type RedactStageName = "bearer" | "url" | "header";

function stagePrefix(stage: RedactStageName): RegExp {
	if (stage === "bearer") {
		return /\b(?:Bearer|Basic)/gu;
	}
	if (stage === "url") {
		return /https?:\/\//gu;
	}
	return /\b(?:authorization|cookie|set-cookie|x-api-key|x-auth-token)/giu;
}

class ChunkCursor {
	private readonly input: Iterator<string>;
	buf = "";
	previous = "";
	done = false;

	constructor(chunks: Iterable<string>) {
		this.input = chunks[Symbol.iterator]();
	}

	fill(min: number): void {
		while (!this.done && this.buf.length < min) {
			const next = this.input.next();
			if (next.done === true) {
				this.done = true;
			} else {
				this.buf += next.value;
			}
		}
	}

	take(requested: number): string {
		let count = requested;
		if (
			count < this.buf.length &&
			/[\uD800-\uDBFF]/u.test(this.buf.charAt(count - 1)) &&
			/[\uDC00-\uDFFF]/u.test(this.buf.charAt(count))
		) {
			count -= 1;
		}
		const part = this.buf.slice(0, count);
		this.buf = this.buf.slice(count);
		if (part.length > 0) {
			this.previous = part.slice(-1);
		}
		return part;
	}

	*until(end: RegExp): Generator<string> {
		while (true) {
			this.fill(1);
			const i = this.buf.search(end);
			if (i !== 0 && this.buf.length > 0) {
				yield this.take(i < 0 ? this.buf.length : i);
			}
			if (i >= 0 || this.done) {
				return;
			}
		}
	}
}

function* redactUrlMatch(cursor: ChunkCursor, word: string): Generator<string> {
	let url = word;
	let oversized = false;
	for (const part of cursor.until(/[\s"'<>]/u)) {
		if (url.length + part.length <= 64 * 1024) {
			url += part;
		} else {
			oversized = true;
		}
	}
	yield oversized ? REDACTED : redactUrl(url);
}

function* redactBearerMatch(cursor: ChunkCursor, word: string): Generator<string> {
	yield word;
	cursor.fill(1);
	if (!/^\s/u.test(cursor.buf)) {
		return;
	}
	yield* cursor.until(/\S/u);
	cursor.fill(8);
	if (/^[A-Za-z0-9._~+/=-]{8}/u.test(cursor.buf)) {
		for (const _ of cursor.until(/[^A-Za-z0-9._~+/=-]/u)) {
			/* discard the credential */
		}
		yield REDACTED;
	}
}

function* redactHeaderMatch(cursor: ChunkCursor, word: string): Generator<string> {
	yield word;
	yield* cursor.until(/\S/u);
	if (!cursor.buf.startsWith(":")) {
		return;
	}
	yield cursor.take(1);
	yield* cursor.until(/\S/u);
	if (cursor.buf.length === 0) {
		return;
	}
	for (const _ of cursor.until(/[\r\n]/u)) {
		/* discard the header value */
	}
	yield REDACTED;
}

function* redactStage(chunks: Iterable<string>, stage: RedactStageName): Generator<string> {
	const cursor = new ChunkCursor(chunks);
	const prefix = stagePrefix(stage);
	while (true) {
		cursor.fill(32);
		if (cursor.buf.length === 0) {
			return;
		}
		prefix.lastIndex = cursor.previous.length;
		const match = prefix.exec(cursor.previous + cursor.buf);
		const safe = cursor.done ? cursor.buf.length : cursor.buf.length - 16;
		const index = match ? match.index - cursor.previous.length : safe;
		if (!match || index >= safe) {
			yield cursor.take(safe);
			continue;
		}
		if (index > 0) {
			yield cursor.take(index);
		}
		const word = cursor.take(match[0].length);
		if (stage === "url") {
			yield* redactUrlMatch(cursor, word);
		} else if (stage === "bearer") {
			yield* redactBearerMatch(cursor, word);
		} else {
			yield* redactHeaderMatch(cursor, word);
		}
	}
}

/** Walk parsed JSON iteratively so nesting cannot hide a secret or exhaust the call stack. */
export function redactValue(
	value: unknown,
	options?: { readonly stripLifecycle: boolean },
): unknown {
	const work: (() => void)[] = [];
	const ancestors = new WeakSet<object>();
	function visit(input: unknown, cookie = false): unknown {
		if (cookie && (input === null || typeof input !== "object" || Array.isArray(input))) {
			return REDACTED;
		}
		if (input === null || typeof input !== "object") {
			return typeof input === "string" ? redactText(input) : input;
		}
		if (ancestors.has(input)) {
			return REDACTED;
		}
		const out: object = Array.isArray(input) ? [] : {};
		work.push(() => {
			ancestors.add(input);
			work.push(() => {
				ancestors.delete(input);
			});
			for (const [key, entry] of Object.entries(input)) {
				if (options?.stripLifecycle === true && key === "lifecycle") {
					continue;
				}
				const lower = key.toLowerCase();
				let safe: unknown = REDACTED;
				if (lower === "cookies" && Array.isArray(entry)) {
					safe = entry.map((item: unknown) => visit(item, true));
				} else if (!SENSITIVE_KEY_PATTERN.test(key) && !(cookie && lower === "value")) {
					safe = visit(entry);
				}
				Object.defineProperty(out, key, {
					value: safe,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		});
		return out;
	}
	const result = visit(value);
	while (work.length > 0) {
		work.pop()?.();
	}
	return result;
}

function redactInlineSecretFlag(token: string): string | undefined {
	const eqIdx = token.indexOf("=");
	if (eqIdx === -1) {
		return undefined;
	}
	const flag = token.slice(0, eqIdx);
	return SENSITIVE_VALUE_FLAGS.has(flag) ? `${flag}=${REDACTED}` : undefined;
}

function isPositionalSecretArg(recent: readonly string[], prefix: string): boolean {
	if (prefix.startsWith("-")) {
		return false;
	}
	const len = recent.length;
	if (len >= 3 && recent[len - 3] === "cookies" && recent[len - 2] === "set") {
		return true;
	}
	return (
		len >= 4 &&
		recent[len - 4] === "storage" &&
		(recent[len - 3] === "local" || recent[len - 3] === "session") &&
		recent[len - 2] === "set"
	);
}

export type ArgvTokenDecision =
	| { readonly kind: "replace"; readonly value: string }
	| { readonly kind: "stream" };

/** Streaming state machine shared by inline `redactArgv` and unbounded JSON spill redaction. */
export class ArgvRedactor {
	private afterEndOfOptions = false;
	private redactNext = false;
	private readonly recent: string[] = [];

	private record(token: string): void {
		this.recent.push(token);
		if (this.recent.length > 4) {
			this.recent.shift();
		}
	}

	private replace(value: string): ArgvTokenDecision {
		this.record(value);
		return { kind: "replace", value };
	}

	private stepOptionToken(prefix: string, isComplete: boolean): ArgvTokenDecision | undefined {
		if (isComplete && prefix === "--") {
			this.afterEndOfOptions = true;
			return this.replace("--");
		}
		if (isComplete && SENSITIVE_VALUE_FLAGS.has(prefix)) {
			this.redactNext = true;
			return this.replace(prefix);
		}
		const redactedInline = redactInlineSecretFlag(prefix);
		return redactedInline !== undefined ? this.replace(redactedInline) : undefined;
	}

	/** Classify one string token using only its decoded prefix (handles arbitrarily long tokens). */
	stepString(prefix: string, isComplete: boolean): ArgvTokenDecision {
		if (this.redactNext) {
			this.redactNext = false;
			return this.replace(REDACTED);
		}
		if (!this.afterEndOfOptions) {
			const optionDecision = this.stepOptionToken(prefix, isComplete);
			if (optionDecision !== undefined) {
				return optionDecision;
			}
		}
		if (isPositionalSecretArg(this.recent, prefix)) {
			return this.replace(REDACTED);
		}
		this.record(isComplete ? prefix : "");
		return { kind: "stream" };
	}

	/** Advance state for a non-string JSON array element without silently dropping it. */
	stepNonString(): ArgvTokenDecision {
		if (this.redactNext || isPositionalSecretArg(this.recent, "")) {
			this.redactNext = false;
			return this.replace(REDACTED);
		}
		this.record("");
		return { kind: "stream" };
	}
}

function redactTokens(args: readonly string[]): string[] {
	const redactor = new ArgvRedactor();
	const out: string[] = [];
	for (const token of args) {
		const decision = redactor.stepString(token, true);
		out.push(decision.kind === "replace" ? decision.value : redactText(token));
	}
	return out;
}

/** Redact credential-bearing arguments before echoing argv into logs or details. */
export function redactArgv(args: readonly string[]): string[] {
	const out = redactTokens(args);
	if (!args.includes("batch")) {
		return out;
	}
	const { command, commandIndex } = parseArgv(args, { batchItem: true });
	if (command !== "batch") {
		return out;
	}
	return out.map((arg, index) => {
		if (index <= commandIndex) {
			return arg;
		}
		const tokens = splitBatchCommand(arg);
		const safe = redactTokens(tokens);
		return safe.some((token, i) => token !== tokens[i]) ? redactText(safe.join(" ")) : arg;
	});
}

/** Redact mixed-type JSON command arrays while preserving token positions and non-string elements. */
export function redactArgvItems(items: readonly unknown[]): unknown[] {
	if (items.every((item): item is string => typeof item === "string")) {
		return redactArgv(items);
	}
	const redactor = new ArgvRedactor();
	const out: unknown[] = [];
	for (const item of items) {
		if (typeof item === "string") {
			const decision = redactor.stepString(item, true);
			out.push(decision.kind === "replace" ? decision.value : redactText(item));
		} else {
			const decision = redactor.stepNonString();
			out.push(decision.kind === "replace" ? decision.value : item);
		}
	}
	return out;
}
