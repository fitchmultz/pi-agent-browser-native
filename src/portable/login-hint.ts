import { parseArgv, type ParsedArgv } from "./argv.js";
import { VALUE_TAKING_OPTIONS, batchPositionalCommands, splitBatchCommand } from "./argv-tables.js";
import { isRecord } from "./schemas.js";
import { batchResults, classifyTabAction } from "./tab-sync.js";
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
	"tab",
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

const DOC_PATH_SEGMENTS: readonly string[] = [
	"/docs",
	"/doc",
	"/blog",
	"/help",
	"/guide",
	"/guides",
	"/reference",
	"/wiki",
	"/articles",
	"/tutorials",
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

const VALUE_TAKING_NAV_FLAGS: ReadonlySet<string> = new Set([
	...VALUE_TAKING_OPTIONS,
	"--wait-until",
	"--referer",
]);

const BARE_LOCALHOST_PATTERN = /^localhost(?:[:/?#].*)?$/iu;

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

function normalizeHostname(hostname: string): string {
	const lower = hostname.toLowerCase();
	return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

function isKnownIdpHost(hostname: string): boolean {
	const host = normalizeHostname(hostname);
	return EXACT_IDP_HOSTS.has(host) || IDP_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isDocumentationPath(pathname: string): boolean {
	const lower = pathname.toLowerCase();
	return DOC_PATH_SEGMENTS.some((segment) => lower === segment || lower.startsWith(`${segment}/`));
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
	if (isDocumentationPath(url.pathname)) {
		return false;
	}
	const host = normalizeHostname(url.hostname);
	if (isKnownIdpHost(host)) {
		return true;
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
		requestedUrl !== undefined && normalizeHostname(requestedUrl.hostname) !== host;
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
	if (arg.includes("://")) {
		return undefined;
	}
	if (BARE_LOCALHOST_PATTERN.test(arg)) {
		return parseHttpUrl(`http://${arg}`);
	}
	if (BARE_HOST_PATTERN.test(arg)) {
		return parseHttpUrl(`https://${arg}`);
	}
	return undefined;
}

function scanNavUrlAfterCommand(
	args: readonly string[],
	startIndex: number,
	skipSubcommand: boolean,
): URL | undefined {
	let skipNext = false;
	let positionalOnly = false;
	let sawSubcommand = !skipSubcommand;
	for (let i = startIndex; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) {
			continue;
		}
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && arg.startsWith("-")) {
			if (!arg.includes("=") && VALUE_TAKING_NAV_FLAGS.has(arg)) {
				skipNext = true;
			}
			continue;
		}
		if (!sawSubcommand) {
			sawSubcommand = true;
			continue;
		}
		const parsed = parseRequestedHttpUrl(arg);
		if (parsed !== undefined) {
			return parsed;
		}
	}
	return undefined;
}

function extractNavArgUrl(
	command: string | undefined,
	args: readonly string[] | undefined,
	batchItem = false,
): URL | undefined {
	if (command === undefined || args === undefined) {
		return undefined;
	}
	const isTab = command === "tab";
	if (!isTab && !URL_NAV_COMMANDS.has(command)) {
		return undefined;
	}
	const parsed = parseArgv(args, batchItem ? { batchItem: true } : {});
	if (parsed.command !== command || parsed.commandIndex < 0) {
		return undefined;
	}
	if (isTab && parsed.subcommand !== "new") {
		return undefined;
	}
	return scanNavUrlAfterCommand(args, parsed.commandIndex + 1, isTab);
}

function extractBatchRawStepArgs(
	rawArgs: readonly string[] | undefined,
): readonly (readonly string[])[] | undefined {
	if (rawArgs === undefined) {
		return undefined;
	}
	const parsed = parseArgv(rawArgs);
	if (parsed.command !== "batch" || parsed.commandIndex < 0) {
		return undefined;
	}
	return batchPositionalCommands(rawArgs, parsed.commandIndex).map(splitBatchCommand);
}

function resolveBatchStepArgs(
	step: Record<string, unknown>,
	fallbackStepArgs: readonly (readonly string[])[] | undefined,
): readonly string[] | undefined {
	if (Array.isArray(step["command"])) {
		return step["command"].filter((item): item is string => typeof item === "string");
	}
	if (typeof step["index"] === "number" && Number.isInteger(step["index"]) && step["index"] >= 0) {
		return fallbackStepArgs?.[step["index"]];
	}
	return undefined;
}

function isNavigatingStep(parsed: ParsedArgv | undefined): boolean {
	if (parsed?.command === undefined) {
		return false;
	}
	if (parsed.command === "tab") {
		return classifyTabAction(parsed.command, parsed.subcommand) !== undefined;
	}
	return BATCH_NAVIGATION_COMMANDS.has(parsed.command);
}

function isUrlNavStep(parsed: ParsedArgv | undefined): boolean {
	if (parsed?.command === undefined) {
		return false;
	}
	return (
		URL_NAV_COMMANDS.has(parsed.command) ||
		(parsed.command === "tab" && parsed.subcommand === "new")
	);
}

function extractRequestedUrl(
	command: string | undefined,
	rawArgs: readonly string[] | undefined,
	data: unknown,
): URL | undefined {
	if (command !== "batch") {
		return extractNavArgUrl(command, rawArgs);
	}
	const steps = batchResults(data);
	if (steps === undefined) {
		return undefined;
	}
	const fallbackStepArgs = extractBatchRawStepArgs(rawArgs);
	let requested: URL | undefined;
	for (const step of steps) {
		if (!isRecord(step)) {
			continue;
		}
		const stepArgs = resolveBatchStepArgs(step, fallbackStepArgs);
		const parsedStep =
			stepArgs !== undefined ? parseArgv(stepArgs, { batchItem: true }) : undefined;
		if (step["success"] === false) {
			if (requested === undefined && isUrlNavStep(parsedStep)) {
				requested = extractNavArgUrl(parsedStep?.command, stepArgs, true);
			}
			continue;
		}
		if (isUrlNavStep(parsedStep)) {
			requested = extractNavArgUrl(parsedStep?.command, stepArgs, true);
		} else if (isNavigatingStep(parsedStep)) {
			requested = undefined;
		}
	}
	return requested;
}

interface PageCandidate {
	readonly url?: string;
	readonly title?: string;
	readonly snapshot?: string;
}

function readCandidateUrl(value: Record<string, unknown>): string | undefined {
	if (typeof value["url"] === "string" && value["url"].length > 0) {
		return value["url"];
	}
	if (typeof value["origin"] === "string" && value["origin"].length > 0) {
		return value["origin"];
	}
	return undefined;
}

function candidateFromObject(value: unknown): PageCandidate | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const url = readCandidateUrl(value);
	const title =
		typeof value["title"] === "string" && value["title"].length > 0 ? value["title"] : undefined;
	const snapshot =
		typeof value["snapshot"] === "string" && value["snapshot"].length > 0
			? value["snapshot"]
			: undefined;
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

function readNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBatchStepCandidate(
	step: Record<string, unknown>,
	parsedStep: ParsedArgv | undefined,
): PageCandidate | undefined {
	const candidate = candidateFromObject(step["result"]) ?? candidateFromObject(step["data"]);
	if (candidate !== undefined) {
		return candidate;
	}
	if (parsedStep?.command === "get" && parsedStep.subcommand === "url") {
		const url = readNonEmptyString(step["result"]) ?? readNonEmptyString(step["data"]);
		return url !== undefined ? { url } : undefined;
	}
	return undefined;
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

function mergeSameUrlStep(
	current: SettledPageStep,
	candidate: PageCandidate & { readonly url: string },
): SettledPageStep {
	const title = candidate.title ?? current.title;
	const snapshot = candidate.snapshot ?? current.snapshot;
	return {
		url: candidate.url,
		...(title !== undefined ? { title } : {}),
		...(snapshot !== undefined ? { snapshot } : {}),
		...(current.urlCarriedOver === true ? { urlCarriedOver: true } : {}),
	};
}

function applyBatchStep(
	current: SettledPageStep,
	step: Record<string, unknown>,
	fallbackStepArgs: readonly (readonly string[])[] | undefined,
): SettledPageStep {
	const stepArgs = resolveBatchStepArgs(step, fallbackStepArgs);
	const parsedStep = stepArgs !== undefined ? parseArgv(stepArgs, { batchItem: true }) : undefined;
	const candidate = readBatchStepCandidate(step, parsedStep);
	const isNavigation = isNavigatingStep(parsedStep);
	if (candidate?.url !== undefined) {
		if (!isNavigation && candidate.url === current.url) {
			return mergeSameUrlStep(current, { ...candidate, url: candidate.url });
		}
		return candidate;
	}
	if (isNavigation && step["success"] === false) {
		return current;
	}
	const base = isNavigation ? {} : current;
	return mergeBatchStep(base, candidate);
}

function collectSettledBatchStep(
	steps: readonly unknown[],
	rawArgs: readonly string[] | undefined,
): SettledPageStep | undefined {
	const fallbackStepArgs = extractBatchRawStepArgs(rawArgs);
	let state: SettledPageStep = {};
	for (const step of steps) {
		if (isRecord(step)) {
			state = applyBatchStep(state, step, fallbackStepArgs);
		}
	}
	return state.url === undefined && state.snapshot === undefined ? undefined : state;
}

function collectSettledPageStep(
	command: string | undefined,
	subcommand: string | undefined,
	data: unknown,
	rawArgs: readonly string[] | undefined,
): SettledPageStep | undefined {
	if (command === "batch") {
		const steps = batchResults(data);
		return steps === undefined ? undefined : collectSettledBatchStep(steps, rawArgs);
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
	if (command === "get") {
		return subcommand === "url" || subcommand === "title";
	}
	if (command === "tab") {
		const action = classifyTabAction(command, subcommand);
		return action === "new" || action === "switch";
	}
	return true;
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
	const settled = collectSettledPageStep(
		options.command,
		options.subcommand,
		options.data,
		options.rawArgs,
	);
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
	}
	return !options.ok && AUTH_ERROR_PATTERN.test(options.text)
		? makeSignal(requestedUrl ?? settled?.url)
		: undefined;
}

function quoteSlashProfileArg(profile: string): string {
	if (!/[\s"']/u.test(profile)) {
		return profile;
	}
	return `"${profile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function formatInlineCodeSpan(code: string): string {
	let maxRun = 0;
	for (const match of code.matchAll(/`+/gu)) {
		if (match[0].length > maxRun) {
			maxRun = match[0].length;
		}
	}
	const fence = "`".repeat(maxRun + 1);
	const needsPadding =
		code.startsWith("`") || code.endsWith("`") || (code.startsWith(" ") && code.endsWith(" "));
	return needsPadding ? `${fence} ${code} ${fence}` : `${fence}${code}${fence}`;
}

function formatLoginWallHint(options: {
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
	const slashCommand = formatInlineCodeSpan(parts.join(" "));
	return `[Auth hint: Login wall or auth redirect detected. Use desktop Brave via \`macuse\` if already signed in there, or ask the user to sign in once with ${slashCommand} for the persistent shared profile.]`;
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
