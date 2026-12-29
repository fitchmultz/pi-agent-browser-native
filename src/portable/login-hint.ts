import { PARSE_OPTIONS } from "./argv-tables.js";
import { isRecord } from "./schemas.js";
import { batchResults } from "./tab-sync.js";
import { hasText } from "./text.js";

export type LoginHintSurface = "coding-agent" | "host-neutral";

export interface LoginWallSignal {
	readonly url?: string;
}

const INSPECTED_COMMANDS: ReadonlySet<string> = new Set([
	"open",
	"goto",
	"navigate",
	"reload",
	"back",
	"forward",
	"snapshot",
	"eval",
	"get",
	"batch",
]);

const URL_NAV_COMMANDS: ReadonlySet<string> = new Set(["open", "goto", "navigate"]);

const EXACT_IDP_HOSTS: ReadonlySet<string> = new Set([
	"accounts.google.com",
	"login.microsoftonline.com",
	"login.live.com",
	"login.windows.net",
	"signin.aws.amazon.com",
	"id.atlassian.com",
	"appleid.apple.com",
	"authkit.app",
]);

const IDP_HOST_SUFFIXES: readonly string[] = [
	".okta.com",
	".oktapreview.com",
	".auth0.com",
	".onelogin.com",
	".duosecurity.com",
	".authkit.app",
];

const DOC_PATH_PREFIXES: readonly string[] = [
	"/docs/",
	"/doc/",
	"/blog/",
	"/help/",
	"/guide/",
	"/guides/",
	"/reference/",
	"/wiki/",
	"/articles/",
	"/tutorials/",
];

const SIGNED_IN_IDP_PATH_PATTERN =
	/(?:^|\/)(?:accountchooser|consent|oauth\/consent|signin\/oauth\/consent|manageaccount|myaccount)(?:\/|$)/iu;

const SIGNED_IN_IDP_TITLE_PATTERN =
	/\b(?:choose an account|select an account|wants to access|grant access|authorize application)\b/iu;

const SIGNED_IN_IDP_SNAPSHOT_PATTERN =
	/\b(?:choose an account|select an account|wants to access|grant access|authorize application)\b|\bbutton\s+"(?:allow(?:\s+access)?|continue as [^"]+|authorize(?:\s+[^"]*)?|grant access)"/iu;

const LOGIN_PATH_PATTERN =
	/(?:^|\/)(?:login|log-in|signin|sign-in|sign_in|sso|auth\/login|auth\/signin|account\/login|users\/sign_in|session\/new|servicelogin)(?:\/|$)/iu;

const OAUTH_AUTH_PATH_PATTERN =
	/(?:^|\/)(?:oauth2?(?:\/v\d+(?:\.\d+)?)?\/authorize|o\/oauth2\/(?:v\d+(?:\.\d+)?\/)?auth)(?:\/|$)/iu;

const AUTH_SUBDOMAIN_PATTERN = /^(?:auth|login|signin|sso|accounts|id)\./iu;

const AUTH_REDIRECT_QUERY_KEYS: ReadonlySet<string> = new Set([
	"redirect_uri",
	"return_to",
	"continue",
	"callbackurl",
	"next",
	"relaystate",
	"samlrequest",
]);

const AUTH_TITLE_PATTERN =
	/\b(?:sign in|log in|login|single sign-on|authenticate|verify your identity)\b/iu;

const SNAPSHOT_PASSWORD_PATTERN = /\btextbox\s+"[^"]*password[^"]*"|\binput\b[^\n]*\bpassword\b/iu;

const SNAPSHOT_LOGIN_ACTION_PATTERN =
	/\b(?:button|heading|link)\s+"[^"]*(?:sign in|log in|login|continue with (?:google|github|sso|okta|microsoft)|single sign-on)[^"]*"/iu;

const SNAPSHOT_PASSWORD_CHANGE_FIELD_PATTERN =
	/\b(?:textbox|input)\s+"[^"]*(?:new password|confirm(?: new)? password|repeat(?: new)? password|retype(?: new)? password)[^"]*"|\binput\b[^\n]*\b(?:new|confirm|repeat|retype)[-_ ]?password\b/iu;

const SNAPSHOT_DIRECT_AUTH_CUE_PATTERN =
	/\b(?:textbox|searchbox)\s+"[^"]*\b(?:password|code|otp)\b[^"]*"|\binput\b[^\n]*\bpassword\b|\b(?:heading|button)\s+"[^"]*\b(?:sign in|log in|login|passkey|single sign-on|sso|two-factor|2fa|mfa|verification code|one-time code|authenticate|verify your identity|continue with (?:google|github|sso|okta|microsoft|apple)|use another account)\b[^"]*"/iu;

const SNAPSHOT_AUTH_HEADING_PATTERN =
	/\bheading\s+"[^"]*\b(?:sign in|log in|login|single sign-on|two-factor|2fa|mfa|verification code|verify your identity|authenticate|passkey)\b[^"]*"/iu;

const SNAPSHOT_PASSWORDLESS_CONTROL_PATTERN =
	/\b(?:textbox|searchbox)\s+"[^"]*\b(?:email|username|phone|code|otp)\b[^"]*"|\bbutton\s+"[^"]*\b(?:sign in with passkey|use passkey|passkey|continue with (?:google|github|sso|okta|microsoft|apple)|verify)\b[^"]*"/iu;

const ACCOUNT_SETTINGS_PATH_PATTERN =
	/(?:^|\/)(?:settings|preferences|account\/security|myaccount|security-settings)(?:\/|$)/iu;

const VALUE_TAKING_NAV_FLAGS: ReadonlySet<string> = (() => {
	const flags = new Set<string>(["--wait-until", "--referer"]);
	for (const [name, config] of Object.entries(PARSE_OPTIONS)) {
		if (config.type === "string") {
			flags.add(`--${name}`);
			if (config.short !== undefined) {
				flags.add(`-${config.short}`);
			}
		}
	}
	return flags;
})();

const BARE_HOST_PATTERN =
	/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:[:/?#].*)?$/iu;

const SNAPSHOT_EMAIL_IDENTIFIER_PATTERN =
	/\b(?:textbox|searchbox)\s+"[^"]*\b(?:email|username|phone)\b[^"]*"|\binput\b[^\n]*\b(?:email|username)\b/iu;

const SNAPSHOT_STEP_ACTION_PATTERN =
	/\bbutton\s+"[^"]*\b(?:next|continue|sign in|log in|login|verify)\b[^"]*"/iu;

function hasSnapshotAuthCue(snapshot: string): boolean {
	if (SNAPSHOT_DIRECT_AUTH_CUE_PATTERN.test(snapshot)) {
		return true;
	}
	return (
		SNAPSHOT_EMAIL_IDENTIFIER_PATTERN.test(snapshot) && SNAPSHOT_STEP_ACTION_PATTERN.test(snapshot)
	);
}

const BATCH_NAVIGATION_COMMANDS: ReadonlySet<string> = new Set([
	"open",
	"goto",
	"navigate",
	"back",
	"forward",
	"reload",
	"tab",
]);

const AUTH_ERROR_PATTERN =
	/\b(?:401\s+unauthorized|authentication\s+required|login\s+required|sign\s+in\s+required|unauthenticated)\b/iu;

function parseHttpUrl(raw: string | undefined): URL | undefined {
	if (raw === undefined || raw.length === 0) {
		return undefined;
	}
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function isKnownIdpHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	return EXACT_IDP_HOSTS.has(host) || IDP_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isDocumentationPath(pathname: string): boolean {
	const lower = pathname.toLowerCase();
	return DOC_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function hasAuthRedirectQuery(url: URL): boolean {
	for (const key of url.searchParams.keys()) {
		if (AUTH_REDIRECT_QUERY_KEYS.has(key.toLowerCase())) {
			return true;
		}
	}
	return false;
}

function isSignedInChooserOrConsent(
	url: URL,
	title: string | undefined,
	snapshot: string | undefined,
): boolean {
	if (
		snapshot !== undefined &&
		SNAPSHOT_PASSWORD_PATTERN.test(snapshot) &&
		!SNAPSHOT_PASSWORD_CHANGE_FIELD_PATTERN.test(snapshot)
	) {
		return false;
	}
	if (SIGNED_IN_IDP_PATH_PATTERN.test(url.pathname)) {
		return true;
	}
	if (title !== undefined && SIGNED_IN_IDP_TITLE_PATTERN.test(title)) {
		return true;
	}
	return snapshot !== undefined && SIGNED_IN_IDP_SNAPSHOT_PATTERN.test(snapshot);
}

function isLoginWallUrl(
	urlRaw: string,
	requestedUrl: URL | undefined,
	title: string | undefined,
	snapshot: string | undefined,
): boolean {
	const url = parseHttpUrl(urlRaw);
	if (url === undefined) {
		return false;
	}
	if (isSignedInChooserOrConsent(url, title, snapshot)) {
		return false;
	}
	const host = url.hostname.toLowerCase();
	if (isKnownIdpHost(host)) {
		return true;
	}
	if (isDocumentationPath(url.pathname)) {
		return false;
	}
	if (LOGIN_PATH_PATTERN.test(url.pathname)) {
		return true;
	}
	if (
		OAUTH_AUTH_PATH_PATTERN.test(url.pathname) &&
		title !== undefined &&
		AUTH_TITLE_PATTERN.test(title)
	) {
		return true;
	}
	const redirectedCrossHost =
		requestedUrl !== undefined && requestedUrl.hostname.toLowerCase() !== host;
	if (!redirectedCrossHost) {
		return false;
	}
	if (AUTH_SUBDOMAIN_PATTERN.test(host)) {
		return true;
	}
	return hasAuthRedirectQuery(url) && title !== undefined && AUTH_TITLE_PATTERN.test(title);
}

function isLoginWallSnapshot(snapshot: string, allowPasswordless: boolean): boolean {
	if (SNAPSHOT_PASSWORD_CHANGE_FIELD_PATTERN.test(snapshot)) {
		return false;
	}
	if (SNAPSHOT_PASSWORD_PATTERN.test(snapshot) && SNAPSHOT_LOGIN_ACTION_PATTERN.test(snapshot)) {
		return true;
	}
	return (
		allowPasswordless &&
		SNAPSHOT_AUTH_HEADING_PATTERN.test(snapshot) &&
		SNAPSHOT_PASSWORDLESS_CONTROL_PATTERN.test(snapshot)
	);
}

function sanitizeHintUrl(raw: string | URL | undefined): string | undefined {
	const url = typeof raw === "string" ? parseHttpUrl(raw) : raw;
	if (url === undefined) {
		return undefined;
	}
	if (isKnownIdpHost(url.hostname) || OAUTH_AUTH_PATH_PATTERN.test(url.pathname)) {
		return url.origin;
	}
	const cleanPath = url.pathname === "/" ? "" : url.pathname;
	return `${url.origin}${cleanPath}`;
}

function parseRequestedHttpUrl(arg: string): URL | undefined {
	const direct = parseHttpUrl(arg);
	if (direct !== undefined) {
		return direct;
	}
	if (!arg.includes("://") && BARE_HOST_PATTERN.test(arg)) {
		return parseHttpUrl(`https://${arg}`);
	}
	return undefined;
}

function extractNavArgUrl(
	command: string | undefined,
	args: readonly string[] | undefined,
): URL | undefined {
	if (command === undefined || !URL_NAV_COMMANDS.has(command) || args === undefined) {
		return undefined;
	}
	let sawCommand = false;
	let skipNext = false;
	for (const arg of args) {
		if (!sawCommand) {
			if (arg === command) {
				sawCommand = true;
			}
			continue;
		}
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (arg.startsWith("-")) {
			if (!arg.includes("=") && VALUE_TAKING_NAV_FLAGS.has(arg)) {
				skipNext = true;
			}
			continue;
		}
		const parsed = parseRequestedHttpUrl(arg);
		if (parsed !== undefined) {
			return parsed;
		}
	}
	return undefined;
}

function extractRequestedUrl(
	command: string | undefined,
	rawArgs: readonly string[] | undefined,
	data: unknown,
): URL | undefined {
	if (command === "batch") {
		const steps = batchResults(data);
		if (steps === undefined) {
			return undefined;
		}
		let requested: URL | undefined;
		for (const step of steps) {
			if (!isRecord(step) || !Array.isArray(step.command)) {
				continue;
			}
			const stepArgs = step.command.filter((item): item is string => typeof item === "string");
			const stepCmd = stepArgs[0];
			if (stepCmd === undefined) {
				continue;
			}
			if (URL_NAV_COMMANDS.has(stepCmd)) {
				requested = extractNavArgUrl(stepCmd, stepArgs);
			} else if (BATCH_NAVIGATION_COMMANDS.has(stepCmd)) {
				requested = undefined;
			}
		}
		return requested;
	}
	return extractNavArgUrl(command, rawArgs);
}

interface PageCandidate {
	readonly url?: string;
	readonly title?: string;
	readonly snapshot?: string;
}

function readCandidateUrl(value: Record<string, unknown>): string | undefined {
	if (typeof value.url === "string" && value.url.length > 0) {
		return value.url;
	}
	if (typeof value.origin === "string" && value.origin.length > 0) {
		return value.origin;
	}
	return undefined;
}

function candidateFromObject(value: unknown): PageCandidate | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const url = readCandidateUrl(value);
	const title = typeof value.title === "string" && value.title.length > 0 ? value.title : undefined;
	const snapshot =
		typeof value.snapshot === "string" && value.snapshot.length > 0 ? value.snapshot : undefined;
	if (url === undefined && title === undefined && snapshot === undefined) {
		return undefined;
	}
	return {
		...(url !== undefined ? { url } : {}),
		...(title !== undefined ? { title } : {}),
		...(snapshot !== undefined ? { snapshot } : {}),
	};
}

interface SettledPageStep {
	readonly url?: string;
	readonly title?: string;
	readonly snapshot?: string;
	readonly urlCarriedOver?: boolean;
}

function stepCommandName(step: Record<string, unknown>): string | undefined {
	if (!Array.isArray(step.command)) {
		return undefined;
	}
	const first: unknown = step.command[0];
	return typeof first === "string" ? first : undefined;
}

function mergeBatchStep(
	base: SettledPageStep,
	candidate: PageCandidate | undefined,
): SettledPageStep {
	const title = candidate?.title ?? base.title;
	const snapshot = candidate?.snapshot ?? base.snapshot;
	const carried =
		base.url !== undefined && (candidate?.snapshot !== undefined || base.urlCarriedOver === true);
	return {
		...(base.url !== undefined ? { url: base.url } : {}),
		...(title !== undefined ? { title } : {}),
		...(snapshot !== undefined ? { snapshot } : {}),
		...(carried ? { urlCarriedOver: true } : {}),
	};
}

function applyBatchStep(current: SettledPageStep, step: Record<string, unknown>): SettledPageStep {
	const candidate = candidateFromObject(step.result) ?? candidateFromObject(step.data);
	const cmd = stepCommandName(step);
	const isNavigation = cmd !== undefined && BATCH_NAVIGATION_COMMANDS.has(cmd);
	if (candidate?.url !== undefined) {
		if (!isNavigation && candidate.url === current.url) {
			const title = candidate.title ?? current.title;
			const snapshot = candidate.snapshot ?? current.snapshot;
			return {
				url: candidate.url,
				...(title !== undefined ? { title } : {}),
				...(snapshot !== undefined ? { snapshot } : {}),
				...(current.urlCarriedOver === true ? { urlCarriedOver: true } : {}),
			};
		}
		return candidate;
	}
	const base = isNavigation ? {} : current;
	return mergeBatchStep(base, candidate);
}

function collectSettledBatchStep(steps: readonly unknown[]): SettledPageStep | undefined {
	let state: SettledPageStep = {};
	for (const step of steps) {
		if (isRecord(step)) {
			state = applyBatchStep(state, step);
		}
	}
	return state.url === undefined && state.snapshot === undefined ? undefined : state;
}

function collectSettledPageStep(
	command: string | undefined,
	subcommand: string | undefined,
	data: unknown,
): SettledPageStep | undefined {
	if (command === "batch") {
		const steps = batchResults(data);
		return steps === undefined ? undefined : collectSettledBatchStep(steps);
	}
	const single = candidateFromObject(data);
	if (single !== undefined) {
		return single;
	}
	return command === "get" && subcommand === "url" && typeof data === "string"
		? { url: data }
		: undefined;
}

function shouldInspectCommand(
	command: string | undefined,
	subcommand: string | undefined,
	ok: boolean,
): boolean {
	if (!ok) {
		return true;
	}
	if (command === undefined || !INSPECTED_COMMANDS.has(command)) {
		return false;
	}
	return command !== "get" || subcommand === "url" || subcommand === "title";
}

function makeSignal(url: string | URL | undefined): LoginWallSignal {
	const hintUrl = sanitizeHintUrl(url);
	return hintUrl !== undefined ? { url: hintUrl } : {};
}

function matchesSnapshotLoginWall(settled: SettledPageStep): boolean {
	if (settled.snapshot === undefined) {
		return false;
	}
	const parsed = parseHttpUrl(settled.url);
	if (parsed !== undefined && isDocumentationPath(parsed.pathname)) {
		return false;
	}
	const allowPasswordless =
		parsed === undefined || !ACCOUNT_SETTINGS_PATH_PATTERN.test(parsed.pathname);
	return isLoginWallSnapshot(settled.snapshot, allowPasswordless);
}

export function detectLoginWall(options: {
	readonly command: string | undefined;
	readonly subcommand?: string | undefined;
	readonly rawArgs?: readonly string[];
	readonly data: unknown;
	readonly ok: boolean;
	readonly text: string;
}): LoginWallSignal | undefined {
	if (!shouldInspectCommand(options.command, options.subcommand, options.ok)) {
		return undefined;
	}
	const requestedUrl = extractRequestedUrl(options.command, options.rawArgs, options.data);
	const settled = collectSettledPageStep(options.command, options.subcommand, options.data);
	if (settled !== undefined) {
		const staleCarriedUrlCleared =
			settled.urlCarriedOver === true &&
			settled.snapshot !== undefined &&
			!hasSnapshotAuthCue(settled.snapshot);
		if (
			!staleCarriedUrlCleared &&
			settled.url !== undefined &&
			isLoginWallUrl(settled.url, requestedUrl, settled.title, settled.snapshot)
		) {
			return makeSignal(requestedUrl ?? settled.url);
		}
		if (matchesSnapshotLoginWall(settled)) {
			return makeSignal(requestedUrl ?? settled.url);
		}
		return undefined;
	}
	return !options.ok && AUTH_ERROR_PATTERN.test(options.text)
		? makeSignal(requestedUrl)
		: undefined;
}

function quoteSlashProfileArg(profile: string): string {
	if (!/[\s"']/u.test(profile)) {
		return profile;
	}
	return `"${profile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function formatLoginWallHint(options: {
	readonly surface: LoginHintSurface;
	readonly url?: string;
	readonly profile?: string;
}): string {
	if (options.surface === "host-neutral") {
		return "[Auth hint: Login wall or auth redirect detected. Reuse a signed-in shared profile or run `pi-agent-browser auth` on the target machine to sign in once.]";
	}
	const parts = ["/browser-auth"];
	if (hasText(options.url)) {
		parts.push(options.url);
	}
	const trimmedProfile = options.profile?.trim();
	if (hasText(trimmedProfile)) {
		const quoted = quoteSlashProfileArg(trimmedProfile);
		parts.push(trimmedProfile.startsWith("-") ? `--profile=${quoted}` : `--profile ${quoted}`);
	}
	return `[Auth hint: Login wall or auth redirect detected. Use desktop Brave via \`macuse\` if already signed in there, or ask the user to sign in once with \`${parts.join(" ")}\` for the persistent shared profile.]`;
}

export function appendLoginWallHint(
	text: string,
	options: {
		readonly surface: LoginHintSurface;
		readonly command: string | undefined;
		readonly subcommand?: string | undefined;
		readonly rawArgs?: readonly string[];
		readonly explicitJson?: boolean;
		readonly isInspection?: boolean;
		readonly isStatelessLocal?: boolean;
		readonly isClose?: boolean;
		readonly isCloseAll?: boolean;
		readonly hasApproval?: boolean;
		readonly data: unknown;
		readonly ok: boolean;
		readonly profile?: string;
	},
): string {
	if (
		options.explicitJson === true ||
		options.isInspection === true ||
		options.isStatelessLocal === true ||
		options.isClose === true ||
		options.isCloseAll === true ||
		options.hasApproval === true
	) {
		return text;
	}
	const signal = detectLoginWall({
		command: options.command,
		subcommand: options.subcommand,
		...(options.rawArgs !== undefined ? { rawArgs: options.rawArgs } : {}),
		data: options.data,
		ok: options.ok,
		text,
	});
	if (signal === undefined) {
		return text;
	}
	const hint = formatLoginWallHint({
		surface: options.surface,
		...(signal.url !== undefined ? { url: signal.url } : {}),
		...(hasText(options.profile) ? { profile: options.profile } : {}),
	});
	return text.length > 0 ? `${text}\n\n${hint}` : hint;
}
