const SENSITIVE_KEY_PATTERN =
	/^(?:cookie|cookies|set-cookie|authorization|proxy-authorization|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|private[_-]?key|session[_-]?key|csrf[_-]?token|xsrf[_-]?token|samlrequest|samlresponse|relaystate|x-api-key|x-auth-token)$/iu;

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

/** Deep-redact sensitive keys and credential patterns in parsed JSON data for model visibility. */
export function redactValue(value: unknown, depth = 0): unknown {
	if (depth > 20 || value === null || value === undefined) {
		return value;
	}
	if (typeof value === "string") {
		return redactText(value);
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactValue(item, depth + 1));
	}
	if (typeof value !== "object") {
		return value;
	}
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (SENSITIVE_KEY_PATTERN.test(key)) {
			if (key.toLowerCase() === "cookies" && Array.isArray(entry)) {
				out[key] = entry.map((cookie) => redactCookieEntry(cookie));
			} else {
				out[key] = REDACTED;
			}
		} else {
			out[key] = redactValue(entry, depth + 1);
		}
	}
	return out;
}

function redactCookieEntry(entry: unknown): unknown {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
		return REDACTED;
	}
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(entry)) {
		out[key] = key.toLowerCase() === "value" ? REDACTED : val;
	}
	return out;
}

/** Redact credential-bearing arguments before echoing argv into logs or details. */
export function redactArgv(args: readonly string[]): string[] {
	const out: string[] = [];
	let afterEndOfOptions = false;
	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (token === "--") {
			afterEndOfOptions = true;
			out.push(token);
			continue;
		}
		if (!afterEndOfOptions && SENSITIVE_VALUE_FLAGS.has(token)) {
			out.push(token);
			if (i + 1 < args.length) {
				out.push(REDACTED);
				i += 1;
			}
			continue;
		}
		if (!afterEndOfOptions && token.includes("=")) {
			const eqIdx = token.indexOf("=");
			const flag = token.slice(0, eqIdx);
			if (SENSITIVE_VALUE_FLAGS.has(flag)) {
				out.push(`${flag}=${REDACTED}`);
				continue;
			}
		}
		// Redact `cookies set <name> <value>` and `storage local|session set <key> <value>` values.
		if (i >= 3 && out[i - 3] === "cookies" && out[i - 2] === "set" && !token.startsWith("-")) {
			out.push(REDACTED);
			continue;
		}
		if (
			i >= 4 &&
			out[i - 4] === "storage" &&
			(out[i - 3] === "local" || out[i - 3] === "session") &&
			out[i - 2] === "set" &&
			!token.startsWith("-")
		) {
			out.push(REDACTED);
			continue;
		}
		out.push(redactText(token));
	}
	return out;
}
