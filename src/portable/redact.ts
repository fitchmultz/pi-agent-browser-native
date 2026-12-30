import { parseArgv } from "./argv.js";
import {
	BOOLEAN_OPTIONS,
	OPTIONAL_BOOL_FLAGS,
	TOP_LEVEL_COMMANDS,
	VALUE_TAKING_OPTIONS,
	splitBatchCommand,
} from "./argv-tables.js";

export const SENSITIVE_KEY_PATTERN =
	/^(?:capabilities|cookie|cookies|set-cookie|authorization|proxy-authorization|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|api[_-]?key|apikey|client[_-]?secret|secret[_-]?key|private[_-]?key|session[_-]?key|csrf[_-]?token|xsrf[_-]?token|samlrequest|samlresponse|relaystate|x-api-key|x-auth-token|x-subscription-token)$/iu;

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
	"session_key",
	"csrf_token",
	"xsrf_token",
	"private_key",
	"x_api_key",
	"x_auth_token",
]);

const SENSITIVE_VALUE_FLAGS = new Set([
	"--password",
	"--headers",
	"--body",
	"--proxy",
	"--cdp-headers",
	"--capabilities",
]);

const SUBCOMMAND_VALUE_FLAGS = new Set([
	"--url",
	"--domain",
	"--path",
	"--expires",
	"--same-site",
	"--sameSite",
	"--curl",
]);

const SUBCOMMAND_BOOL_FLAGS = new Set(["--http-only", "--httpOnly", "--secure"]);

const NON_SECRET_VALUE_FLAGS = new Set(
	[...VALUE_TAKING_OPTIONS, ...SUBCOMMAND_VALUE_FLAGS].filter(
		(flag) => !SENSITIVE_VALUE_FLAGS.has(flag),
	),
);

const KNOWN_BOOL_FLAGS = new Set([...BOOLEAN_OPTIONS, ...SUBCOMMAND_BOOL_FLAGS]);

const REDACTED = "[REDACTED]";

const URL_SCHEME_PATTERN = "(?:https?|wss?|socks5h?):\\/\\/";
const BEARER_PREFIX_PATTERN = "\\b(?:[Bb][Ee][Aa][Rr][Ee][Rr]|Basic)";
const CREDENTIAL_HEADER_PREFIX_PATTERN =
	"\\b(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key|api-key|x-auth-token|x-subscription-token)";

const BEARER_TEXT_RE = /\b([Bb][Ee][Aa][Rr][Ee][Rr]|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gu;
const URL_TEXT_RE = new RegExp(`(${URL_SCHEME_PATTERN}[^\\s"'<>]+)`, "giu");
const CREDENTIAL_HEADER_TEXT_RE = new RegExp(
	`(${CREDENTIAL_HEADER_PREFIX_PATTERN}[ \\t]*:[ \\t]*)([^\\r\\n \\t][^\\r\\n]*)`,
	"giu",
);

const STAGE_TAIL_CHARS = 24;
const STAGE_FILL_CHARS = 48;

function isSensitiveQueryKey(key: string): boolean {
	return SENSITIVE_QUERY_KEYS.has(key.toLowerCase().replace(/-/gu, "_"));
}

function redactUrlHash(parsed: URL): boolean {
	if (!parsed.hash.includes("=")) {
		return false;
	}
	const fragment = parsed.hash.slice(1);
	const queryIndex = fragment.indexOf("?");
	const eqIndex = fragment.indexOf("=");
	const hasRoutePrefix = queryIndex >= 0 && queryIndex < eqIndex;
	const prefix = hasRoutePrefix ? fragment.slice(0, queryIndex + 1) : "";
	const paramsPart = hasRoutePrefix ? fragment.slice(queryIndex + 1) : fragment;
	const hashParams = new URLSearchParams(paramsPart);
	let changed = false;
	for (const key of Array.from(hashParams.keys())) {
		if (isSensitiveQueryKey(key)) {
			hashParams.set(key, REDACTED);
			changed = true;
		}
	}
	if (changed) {
		parsed.hash = `#${prefix}${hashParams.toString()}`;
	}
	return changed;
}

function decodeKeyBestEffort(rawKey: string): string {
	try {
		return decodeURIComponent(rawKey);
	} catch {
		return rawKey;
	}
}

function redactMalformedUrl(raw: string): string {
	let out = raw.replace(
		/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@\s]+)@/iu,
		(_match, scheme: string, userinfo: string) => {
			const colon = userinfo.indexOf(":");
			if (colon === -1) {
				return `${scheme}${REDACTED}@`;
			}
			const user = colon > 0 ? REDACTED : "";
			const pass = colon + 1 < userinfo.length ? REDACTED : "";
			return `${scheme}${user}:${pass}@`;
		},
	);
	const suffixStart = out.search(/[?#]/u);
	if (suffixStart === -1) {
		return out;
	}
	const head = out.slice(0, suffixStart);
	const tail = out
		.slice(suffixStart)
		.replace(/([?&#])([^=&#?\s]+)=([^&#\s]*)/gu, (match, sep: string, rawKey: string) =>
			isSensitiveQueryKey(decodeKeyBestEffort(rawKey)) ? `${sep}${rawKey}=${REDACTED}` : match,
		);
	out = head + tail;
	return out;
}

/** Redact credential-bearing query params, OAuth fragments, and userinfo inside a URL string. */
export function redactUrl(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return redactMalformedUrl(raw);
	}
	let changed = false;
	if (parsed.username.length > 0 || parsed.password.length > 0) {
		parsed.username = parsed.username.length > 0 ? REDACTED : "";
		parsed.password = parsed.password.length > 0 ? REDACTED : "";
		changed = true;
	}
	for (const key of Array.from(parsed.searchParams.keys())) {
		if (isSensitiveQueryKey(key)) {
			parsed.searchParams.set(key, REDACTED);
			changed = true;
		}
	}
	if (redactUrlHash(parsed)) {
		changed = true;
	}
	return changed ? parsed.toString() : raw;
}

/** Redact bearer/basic tokens, cookie headers, and sensitive query params from free text. */
export function redactText(text: string): string {
	return text
		.replace(BEARER_TEXT_RE, `$1 ${REDACTED}`)
		.replace(URL_TEXT_RE, (match) => redactUrl(match))
		.replace(CREDENTIAL_HEADER_TEXT_RE, `$1${REDACTED}`);
}

/** Redact an unbounded string without treating pipe, UTF-8, or JSON escape boundaries as delimiters. */
export function* redactChunks(chunks: Iterable<string>): Generator<string> {
	yield* redactStage(redactStage(redactStage(chunks, "bearer"), "url"), "header");
}

type RedactStageName = "bearer" | "url" | "header";

function stagePrefix(stage: RedactStageName): RegExp {
	if (stage === "bearer") {
		return new RegExp(BEARER_PREFIX_PATTERN, "gu");
	}
	if (stage === "url") {
		return new RegExp(URL_SCHEME_PATTERN, "giu");
	}
	return new RegExp(CREDENTIAL_HEADER_PREFIX_PATTERN, "giu");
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
	yield* cursor.until(/[^ \t]/u);
	if (!cursor.buf.startsWith(":")) {
		return;
	}
	yield cursor.take(1);
	yield* cursor.until(/[^ \t]/u);
	if (cursor.buf.length === 0 || cursor.buf.startsWith("\r") || cursor.buf.startsWith("\n")) {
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
		cursor.fill(STAGE_FILL_CHARS);
		if (cursor.buf.length === 0) {
			return;
		}
		prefix.lastIndex = cursor.previous.length;
		const match = prefix.exec(cursor.previous + cursor.buf);
		const safe = cursor.done ? cursor.buf.length : cursor.buf.length - STAGE_TAIL_CHARS;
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
export function redactValue(value: unknown): unknown {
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

type RedactCommandState =
	| { readonly kind: "start" }
	| { readonly kind: "cookies" }
	| { readonly kind: "storage" }
	| { readonly kind: "storage-scope" }
	| { readonly kind: "set" }
	| { readonly kind: "secret-slot"; readonly secretIndex: number; readonly positionalIndex: number }
	| { readonly kind: "done" };

function isInlineKnownFlag(prefix: string): boolean {
	const eqIdx = prefix.indexOf("=");
	if (eqIdx === -1) {
		return false;
	}
	const flag = prefix.slice(0, eqIdx);
	return NON_SECRET_VALUE_FLAGS.has(flag) || KNOWN_BOOL_FLAGS.has(flag);
}

function transitionNonSlotState(
	kind: Exclude<RedactCommandState["kind"], "secret-slot" | "done">,
	token: string,
): RedactCommandState {
	if (kind === "start") {
		return token === "cookies" || token === "storage" || token === "set"
			? { kind: token }
			: { kind: "done" };
	}
	if (kind === "cookies" || kind === "storage-scope") {
		return token === "set"
			? { kind: "secret-slot", secretIndex: 1, positionalIndex: 0 }
			: { kind: "done" };
	}
	if (kind === "storage") {
		return token === "local" || token === "session" ? { kind: "storage-scope" } : { kind: "done" };
	}
	if (token === "credentials") {
		return { kind: "secret-slot", secretIndex: 1, positionalIndex: 0 };
	}
	if (token === "headers") {
		return { kind: "secret-slot", secretIndex: 0, positionalIndex: 0 };
	}
	return { kind: "done" };
}

function transitionCommandState(
	state: RedactCommandState,
	token: string,
	isComplete: boolean,
): { readonly next: RedactCommandState; readonly redact: boolean } {
	if (state.kind === "secret-slot") {
		return {
			next: { ...state, positionalIndex: state.positionalIndex + 1 },
			redact: state.positionalIndex === state.secretIndex,
		};
	}
	if (!isComplete || state.kind === "done") {
		return { next: { kind: "done" }, redact: false };
	}
	return { next: transitionNonSlotState(state.kind, token), redact: false };
}

export type ArgvTokenDecision =
	| { readonly kind: "replace"; readonly value: string }
	| { readonly kind: "stream" };

/** Streaming state machine shared by inline `redactArgv` and unbounded JSON spill redaction. */
export class ArgvRedactor {
	private afterEndOfOptions = false;
	private redactNext = false;
	private skipNextOptionValue = false;
	private optionalBoolPending = false;
	private restoreKeyPending = false;
	private commandState: RedactCommandState = { kind: "start" };

	private consumePendingOperand(
		prefix: string,
		isComplete: boolean,
	): ArgvTokenDecision | undefined {
		if (this.redactNext) {
			this.redactNext = false;
			return { kind: "replace", value: REDACTED };
		}
		if (this.skipNextOptionValue) {
			this.skipNextOptionValue = false;
			return { kind: "stream" };
		}
		if (this.optionalBoolPending) {
			this.optionalBoolPending = false;
			if (isComplete && (prefix === "true" || prefix === "false")) {
				return { kind: "stream" };
			}
		}
		if (this.restoreKeyPending) {
			this.restoreKeyPending = false;
			if (!prefix.startsWith("-") && !(isComplete && TOP_LEVEL_COMMANDS.has(prefix))) {
				return { kind: "stream" };
			}
		}
		return undefined;
	}

	private stepKnownNonSecretFlag(
		prefix: string,
		isComplete: boolean,
	): ArgvTokenDecision | undefined {
		if (isComplete && NON_SECRET_VALUE_FLAGS.has(prefix)) {
			this.skipNextOptionValue = true;
			return { kind: "stream" };
		}
		if (isComplete && KNOWN_BOOL_FLAGS.has(prefix)) {
			if (prefix === "--restore" && this.commandState.kind === "start") {
				this.restoreKeyPending = true;
			} else if (prefix.startsWith("--") && OPTIONAL_BOOL_FLAGS.has(prefix.slice(2))) {
				this.optionalBoolPending = true;
			}
			return { kind: "stream" };
		}
		if (
			isInlineKnownFlag(prefix) ||
			(this.commandState.kind === "start" && prefix.startsWith("-"))
		) {
			return { kind: "stream" };
		}
		return undefined;
	}

	private stepOptionToken(prefix: string, isComplete: boolean): ArgvTokenDecision | undefined {
		if (isComplete && prefix === "--") {
			this.afterEndOfOptions = true;
			return { kind: "replace", value: "--" };
		}
		if (isComplete && SENSITIVE_VALUE_FLAGS.has(prefix)) {
			this.redactNext = true;
			return { kind: "replace", value: prefix };
		}
		const redactedInline = redactInlineSecretFlag(prefix);
		if (redactedInline !== undefined) {
			return { kind: "replace", value: redactedInline };
		}
		return this.stepKnownNonSecretFlag(prefix, isComplete);
	}

	/** Classify one string token using only its decoded prefix (handles arbitrarily long tokens). */
	stepString(prefix: string, isComplete: boolean): ArgvTokenDecision {
		const pending = this.consumePendingOperand(prefix, isComplete);
		if (pending !== undefined) {
			return pending;
		}
		if (!this.afterEndOfOptions) {
			const optionDecision = this.stepOptionToken(prefix, isComplete);
			if (optionDecision !== undefined) {
				return optionDecision;
			}
		}
		const transition = transitionCommandState(this.commandState, prefix, isComplete);
		this.commandState = transition.next;
		return transition.redact ? { kind: "replace", value: REDACTED } : { kind: "stream" };
	}

	/** Advance state for a non-string JSON array element without silently dropping it. */
	stepNonString(): ArgvTokenDecision {
		if (this.redactNext) {
			this.redactNext = false;
			return { kind: "replace", value: REDACTED };
		}
		this.optionalBoolPending = false;
		this.restoreKeyPending = false;
		if (this.skipNextOptionValue) {
			this.skipNextOptionValue = false;
			return { kind: "stream" };
		}
		const transition = transitionCommandState(this.commandState, "", false);
		this.commandState = transition.next;
		return transition.redact ? { kind: "replace", value: REDACTED } : { kind: "stream" };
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
