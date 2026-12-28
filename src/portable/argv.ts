import { parseArgs } from "node:util";
import {
	GLOBAL_WAIT_BOOL_FLAGS,
	GLOBAL_WAIT_VALUE_FLAGS,
	OPTIONAL_BOOL_FLAGS,
	PARSE_OPTIONS,
	TOP_LEVEL_COMMANDS,
	batchPositionalCommands,
	consumedWaitOperandIndices,
	findUnsupportedWaitTimeout,
	isReadOnlyParsed,
	type ReadOnlyArgvFields,
	splitBatchCommand,
} from "./argv-tables.js";

/** Launch/attach flags where the caller explicitly requests non-shared browser semantics. */
const SHARED_HOST_BYPASS_FLAGS = new Set([
	"session",
	"namespace",
	"profile",
	"state",
	"cdp",
	"cdp-headers",
	"capabilities",
	"auto-connect",
	"no-auto-connect",
	"allowed-domains",
	"provider",
	"device",
	"config",
	"extension",
	"proxy",
	"proxy-bypass",
	"relaunch",
	"ignore-https-errors",
	"allow-file-access",
	"ca-cert",
	"init-script",
	"enable",
	"capture",
	"webgpu",
	"no-webmcp",
	"user-agent",
	"args",
	"restore",
	"session-name",
	"executable-path",
]);

const CLOSE_COMMANDS = new Set(["close", "quit", "exit"]);
const STATELESS_ROOT_COMMANDS = new Set([
	"skills",
	"install",
	"upgrade",
	"doctor",
	"dashboard",
	"profiles",
	"plugin",
	"plugins",
	"mcp",
]);
const STATELESS_SUBCOMMANDS = new Map<string, ReadonlySet<string>>([
	["session", new Set(["list", "id"])],
	["auth", new Set(["list", "show", "save", "delete"])],
	["state", new Set(["list", "show", "clean", "clear", "rename"])],
]);

export interface ParsedArgv {
	readonly command: string | undefined;
	readonly subcommand: string | undefined;
	readonly commandIndex: number;
	readonly isInspection: boolean;
	readonly isStatelessLocal: boolean;
	readonly readsExplicitUrl: boolean;
	readonly isClose: boolean;
	readonly isCloseAll: boolean;
	readonly explicitSession: string | undefined;
	readonly namespace?: string;
	readonly configPath?: string;
	readonly explicitJson: boolean | undefined;
	readonly explicitHeaded: boolean;
	readonly explicitIdleTimeout: boolean;
	readonly explicitBackground: boolean | undefined;
	readonly bypassesSharedHost: boolean;
	readonly bypassSignature?: string;
	readonly screenshotPath: string | undefined;
	readonly evalTimeoutMs: number | undefined;
	readonly waitPredicate: boolean;
	readonly waitHasFn: boolean;
	readonly waitHasDownload: boolean;
	readonly snapshotUpdatesDelta: boolean;
	readonly isReadOnly: boolean;
	readonly unsupportedWaitTimeout?: string;
	/** Original zero-based command order for native `batch --omit-command` results. */
	readonly batchCommands?: readonly ParsedArgv[];
}

function isStatelessLocalCommand(
	command: string | undefined,
	subcommand: string | undefined,
): boolean {
	if (command === undefined) {
		return false;
	}
	if (STATELESS_ROOT_COMMANDS.has(command)) {
		return true;
	}
	const allowed = STATELESS_SUBCOMMANDS.get(command);
	return allowed !== undefined && subcommand !== undefined && allowed.has(subcommand);
}

type ParsedToken = ReturnType<
	typeof parseArgs<{
		options: typeof PARSE_OPTIONS;
		strict: false;
		allowPositionals: true;
		tokens: true;
	}>
>["tokens"][number];
type OptionToken = Extract<ParsedToken, { readonly kind: "option" }>;

function resolveOptionalBoolFlag(
	name: string,
	nextToken: ParsedToken | undefined,
): { readonly enabled: boolean; readonly consumedNext: boolean } {
	if (!OPTIONAL_BOOL_FLAGS.has(name)) {
		return { enabled: true, consumedNext: false };
	}
	if (
		nextToken?.kind === "positional" &&
		(nextToken.value === "true" || nextToken.value === "false")
	) {
		return { enabled: nextToken.value === "true", consumedNext: true };
	}
	return { enabled: true, consumedNext: false };
}

interface ScanState {
	command: string | undefined;
	subcommand: string | undefined;
	commandIndex: number;
	isInspection: boolean;
	explicitSession: string | undefined;
	namespace?: string;
	configPath?: string;
	explicitJson: boolean | undefined;
	explicitHeaded: boolean;
	explicitIdleTimeout: boolean;
	explicitBackground: boolean | undefined;
	explicitAutoConnect: boolean;
	explicitCloseAll: boolean;
	bypassesFromOtherFlags: boolean;
	bypassEntries: string[];
	screenshotPositionals: string[];
	evalTimeoutMs: number | undefined;
	waitPredicate: boolean;
	waitHasFn: boolean;
	waitHasDownload: boolean;
	waitTimeoutSeen: boolean;
	unsupportedWaitTimeout: string | undefined;
	snapshotUpdatesDelta: boolean;
}

function createScanState(): ScanState {
	return {
		command: undefined,
		subcommand: undefined,
		commandIndex: -1,
		isInspection: false,
		explicitSession: undefined,
		explicitJson: undefined,
		explicitHeaded: false,
		explicitIdleTimeout: false,
		explicitBackground: undefined,
		explicitAutoConnect: false,
		explicitCloseAll: false,
		bypassesFromOtherFlags: false,
		bypassEntries: [],
		screenshotPositionals: [],
		evalTimeoutMs: undefined,
		waitPredicate: false,
		waitHasFn: false,
		waitHasDownload: false,
		waitTimeoutSeen: false,
		unsupportedWaitTimeout: undefined,
		snapshotUpdatesDelta: false,
	};
}

function patchPositional(
	state: Readonly<ScanState>,
	value: string,
	index: number,
): Partial<ScanState> {
	const command = state.command ?? value;
	const commandIndex = state.command === undefined ? index : state.commandIndex;
	const subcommand =
		state.command !== undefined && state.subcommand === undefined ? value : state.subcommand;
	const screenshotPositionals =
		command === "screenshot" && index > commandIndex
			? [...state.screenshotPositionals, value]
			: state.screenshotPositionals;
	return {
		command,
		commandIndex,
		subcommand,
		screenshotPositionals,
	};
}

function appendBypassEntry(state: Readonly<ScanState>, entry: string): string[] {
	return [...state.bypassEntries, entry];
}

function patchBoolOption(
	state: Readonly<ScanState>,
	name: string,
	enabled: boolean,
): Partial<ScanState> | undefined {
	switch (name) {
		case "json":
			return { explicitJson: enabled };
		case "headed":
			return { explicitHeaded: enabled };
		case "background":
			return { explicitBackground: enabled };
		case "auto-connect":
			return enabled
				? { explicitAutoConnect: true }
				: {
						explicitAutoConnect: false,
						bypassesFromOtherFlags: true,
						bypassEntries: appendBypassEntry(state, "auto-connect=false"),
					};
		case "no-auto-connect":
			return enabled
				? {
						explicitAutoConnect: false,
						bypassesFromOtherFlags: true,
						bypassEntries: appendBypassEntry(state, "no-auto-connect=true"),
					}
				: {};
		default:
			return undefined;
	}
}

function patchEngineOption(state: Readonly<ScanState>, value: string): Partial<ScanState> {
	const lower = value.toLowerCase();
	if (lower === "chrome" || lower === "chromium") {
		return {};
	}
	return {
		bypassesFromOtherFlags: true,
		bypassEntries: appendBypassEntry(state, `engine=${lower}`),
	};
}

function patchValueOrBypassOption(
	state: Readonly<ScanState>,
	name: string,
	value: string | undefined,
	enabled: boolean,
): Partial<ScanState> {
	if (name === "session" && value !== undefined) {
		return { explicitSession: value, bypassesFromOtherFlags: true };
	}
	if (name === "idle-timeout") {
		return { explicitIdleTimeout: true };
	}
	if (name === "engine" && value !== undefined) {
		return patchEngineOption(state, value);
	}
	// `wait --state <visible|hidden|...>` is a wait predicate, not launch storage state.
	if (name === "state" && state.command === "wait") {
		return {};
	}
	if (name === "relaunch" && !enabled) {
		return {};
	}
	return patchBypass(state, name, value, enabled);
}

function patchBypass(
	state: Readonly<ScanState>,
	name: string,
	value: string | undefined,
	enabled: boolean,
): Partial<ScanState> {
	if (!SHARED_HOST_BYPASS_FLAGS.has(name)) {
		return {};
	}
	return {
		bypassesFromOtherFlags: true,
		...(name === "namespace" && value !== undefined ? { namespace: value } : {}),
		...(name === "config" && value !== undefined ? { configPath: value } : {}),
		bypassEntries: appendBypassEntry(state, `${name}=${value ?? String(enabled)}`),
	};
}

function parseWaitDurationMs(state: Readonly<ScanState>): number | undefined {
	if (state.command !== "wait" || state.waitPredicate || state.subcommand === undefined) {
		return undefined;
	}
	if (!/^\+?\d+$/u.test(state.subcommand)) {
		return undefined;
	}
	const ms = Number(state.subcommand);
	return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

function resolveCommandTimeout(state: Readonly<ScanState>): number | undefined {
	if (state.command !== "wait") {
		return state.evalTimeoutMs;
	}
	const waitDurationMs = parseWaitDurationMs(state);
	const waitTimeoutMs = state.waitTimeoutSeen ? state.evalTimeoutMs : undefined;
	if (waitDurationMs === undefined) {
		return waitTimeoutMs;
	}
	return waitTimeoutMs === undefined ? waitDurationMs : Math.max(waitTimeoutMs, waitDurationMs);
}

function patchRestoreOption(
	state: Readonly<ScanState>,
	nextToken: ParsedToken | undefined,
): { readonly patch: Partial<ScanState>; readonly consumedNext: boolean } {
	const consumesKey =
		state.command === undefined &&
		nextToken?.kind === "positional" &&
		!nextToken.value.startsWith("-") &&
		!TOP_LEVEL_COMMANDS.has(nextToken.value);
	const restoreKey = consumesKey ? nextToken.value : "";
	return {
		patch: {
			bypassesFromOtherFlags: true,
			bypassEntries: appendBypassEntry(state, `restore=${restoreKey}`),
		},
		consumedNext: consumesKey,
	};
}

function patchInlineValueOption(
	state: Readonly<ScanState>,
	token: OptionToken,
	args: readonly string[],
): { readonly patch: Partial<ScanState>; readonly consumedNext: boolean } {
	const special = patchInlineCommandOption(state, token);
	if (special !== undefined) {
		return special;
	}
	const value = typeof token.value === "string" ? token.value : undefined;
	const known = patchKnownInlineOption(state, token.name, value);
	if (known !== undefined) {
		return { patch: known, consumedNext: false };
	}
	// Real `agent-browser` rejects `=` syntax on other global flags as unknown commands.
	const rawToken = args[token.index] ?? token.rawName;
	return { patch: patchPositional(state, rawToken, token.index), consumedNext: false };
}

function patchKnownInlineOption(
	state: Readonly<ScanState>,
	name: string,
	value: string | undefined,
): Partial<ScanState> | undefined {
	if (name === "restore" || name === "capabilities" || name === "cdp-headers") {
		return patchBypass(state, name, value, true);
	}
	if (name === "observe") {
		return {};
	}
	if (name === "background" && (value === "true" || value === "false")) {
		return { explicitBackground: value === "true" };
	}
	if (name === "timeout") {
		return patchCommandTimeout(state, value);
	}
	return undefined;
}

function patchInlineCommandOption(
	state: Readonly<ScanState>,
	token: OptionToken,
): { readonly patch: Partial<ScanState>; readonly consumedNext: boolean } | undefined {
	if (state.command === "snapshot" && (token.name === "delta" || token.name === "full")) {
		return { patch: { snapshotUpdatesDelta: true }, consumedNext: false };
	}
	return undefined;
}

function patchCommandSpecificOption(
	state: Readonly<ScanState>,
	name: string,
): { readonly patch: Partial<ScanState>; readonly consumedNext: boolean } | undefined {
	if (state.command === "snapshot" && (name === "delta" || name === "full")) {
		return { patch: { snapshotUpdatesDelta: true }, consumedNext: false };
	}
	return undefined;
}

function patchOption(
	state: Readonly<ScanState>,
	token: OptionToken,
	args: readonly string[],
	nextToken: ParsedToken | undefined,
): { readonly patch: Partial<ScanState>; readonly consumedNext: boolean } {
	if (token.inlineValue === true) {
		return patchInlineValueOption(state, token, args);
	}
	const name = token.name;
	const value = typeof token.value === "string" ? token.value : undefined;
	const special = patchCommandSpecificOption(state, name);
	if (special !== undefined) {
		return special;
	}
	if (name === "restore") {
		return patchRestoreOption(state, nextToken);
	}
	if (name === "help" || name === "version") {
		return { patch: { isInspection: true }, consumedNext: false };
	}
	if (name === "all") {
		return { patch: { explicitCloseAll: true }, consumedNext: false };
	}
	if (name === "timeout") {
		return { patch: patchCommandTimeout(state, value), consumedNext: false };
	}
	const { enabled, consumedNext } = resolveOptionalBoolFlag(name, nextToken);
	const patch =
		patchBoolOption(state, name, enabled) ?? patchValueOrBypassOption(state, name, value, enabled);
	return { patch, consumedNext };
}

function computeBypassSignature(state: Readonly<ScanState>): string {
	const entries = [
		...state.bypassEntries,
		...(state.explicitHeaded ? ["headed=true"] : []),
		...(state.explicitAutoConnect ? ["auto-connect=true"] : []),
		...(state.command === "connect" ? [`connect=${state.subcommand ?? ""}`] : []),
	];
	const withoutRelaunch = entries.filter((item) => !item.startsWith("relaunch="));
	const effective = withoutRelaunch.length > 0 ? withoutRelaunch : entries;
	return effective.toSorted((a, b) => a.localeCompare(b)).join("\0");
}

const DROPPED_WAIT_INLINE_FLAG =
	/^(?:--restore=|--cdp-headers=|--capabilities=|--observe=|--background=(?:true|false)$)/u;

function isDroppedWaitGlobalFlag(arg: string): boolean {
	return arg === "--restore" || DROPPED_WAIT_INLINE_FLAG.test(arg);
}

function isBooleanText(value: string | undefined): boolean {
	return value === "true" || value === "false";
}

function cleanWaitRest(args: readonly string[], commandIndex: number): string[] {
	const rest = args.slice(commandIndex + 1);
	const cleaned: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === undefined) {
			continue;
		}
		if (arg === "--") {
			cleaned.push(...rest.slice(i));
			break;
		}
		if (isDroppedWaitGlobalFlag(arg)) {
			continue;
		}
		if (arg === "--state") {
			cleaned.push(arg);
			continue;
		}
		if (GLOBAL_WAIT_VALUE_FLAGS.has(arg)) {
			i += 1;
			continue;
		}
		if (GLOBAL_WAIT_BOOL_FLAGS.has(arg)) {
			if (isBooleanText(rest[i + 1])) {
				i += 1;
			}
			continue;
		}
		cleaned.push(arg);
	}
	return cleaned;
}

function parseTimeoutMs(raw: string | undefined): number | undefined {
	if (raw === undefined || !/^\+?\d+$/u.test(raw)) {
		return undefined;
	}
	const ms = Number(raw);
	return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

function supportsCommandTimeout(state: Readonly<ScanState>): boolean {
	if (state.command === "read") {
		return true;
	}
	if (state.command === "flow") {
		return state.subcommand === "save" || state.subcommand === "run";
	}
	return (
		state.command === "webmcp" && (state.subcommand === "invoke" || state.subcommand === "result")
	);
}

function patchCommandTimeout(
	state: Readonly<ScanState>,
	value: string | undefined,
): Partial<ScanState> {
	if (!supportsCommandTimeout(state)) {
		return {};
	}
	return { evalTimeoutMs: parseTimeoutMs(value) };
}

function findWaitFlag(tokens: readonly string[], names: readonly string[]): number {
	return tokens.findIndex((token) => names.includes(token));
}

function hasInlineWaitFlag(tokens: readonly string[], prefixes: readonly string[]): boolean {
	return tokens.some((token) => prefixes.some((prefix) => token.startsWith(prefix)));
}

function analyzeWaitRest(rest: readonly string[]) {
	const tokens = [...rest];
	let timeoutSeen = false;
	let timeoutMs: number | undefined;
	const timeoutIndex = tokens.indexOf("--timeout");
	if (timeoutIndex !== -1) {
		timeoutSeen = true;
		timeoutMs = parseTimeoutMs(tokens[timeoutIndex + 1]);
		tokens.splice(timeoutIndex, timeoutIndex + 1 < tokens.length ? 2 : 1);
	}
	const stateIndex = tokens.indexOf("--state");
	if (stateIndex !== -1) {
		tokens.splice(stateIndex, stateIndex + 1 < tokens.length ? 2 : 1);
	}
	const hasFn =
		findWaitFlag(tokens, ["--fn", "-f"]) !== -1 || hasInlineWaitFlag(tokens, ["--fn=", "-f="]);
	const hasDownload =
		findWaitFlag(tokens, ["--download", "-d"]) !== -1 ||
		hasInlineWaitFlag(tokens, ["--download=", "-d="]);
	const consumedIndices = consumedWaitOperandIndices(tokens);
	const unsupportedWaitTimeout = findUnsupportedWaitTimeout(tokens, consumedIndices);
	return {
		predicate:
			hasFn ||
			hasDownload ||
			unsupportedWaitTimeout !== undefined ||
			findWaitFlag(tokens, ["--url", "-u", "--load", "-l", "--text", "-t"]) !== -1,
		hasFn,
		hasDownload,
		timeoutSeen,
		timeoutMs,
		unsupportedWaitTimeout,
	};
}

function scanArgvTokens(args: readonly string[], batchItem: boolean): ScanState {
	const { tokens } = parseArgs({
		args: [...args],
		options: PARSE_OPTIONS,
		strict: false,
		allowPositionals: true,
		tokens: true,
	});
	const state = createScanState();
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token) {
			continue;
		}
		if (token.kind === "positional") {
			Object.assign(state, patchPositional(state, token.value, token.index));
		} else if (token.kind === "option") {
			const updated = patchOption(state, token, args, tokens[i + 1]);
			Object.assign(state, updated.patch);
			if (updated.consumedNext) {
				i += 1;
			}
		}
	}
	if (state.command === "wait" && state.commandIndex >= 0) {
		const waitRest = batchItem
			? args.slice(state.commandIndex + 1)
			: cleanWaitRest(args, state.commandIndex);
		const wait = analyzeWaitRest(waitRest);
		state.waitPredicate = wait.predicate;
		state.waitHasFn = wait.hasFn;
		state.waitHasDownload = wait.hasDownload;
		state.waitTimeoutSeen = wait.timeoutSeen;
		state.evalTimeoutMs = wait.timeoutMs;
		state.unsupportedWaitTimeout = wait.unsupportedWaitTimeout;
	}
	return state;
}

type BatchStdin =
	| { readonly kind: "absent" }
	| { readonly kind: "invalid" }
	| { readonly kind: "steps"; readonly steps: readonly (readonly string[])[] };

function parseBatchStdin(stdin: string | undefined): BatchStdin {
	const trimmed = stdin?.trim();
	if (trimmed === undefined || trimmed.length === 0) {
		return { kind: "absent" };
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!Array.isArray(parsed)) {
			return { kind: "invalid" };
		}
		const steps: (readonly string[])[] = [];
		for (const step of parsed) {
			if (!Array.isArray(step) || !step.every((item): item is string => typeof item === "string")) {
				return { kind: "invalid" };
			}
			steps.push(step);
		}
		return { kind: "steps", steps };
	} catch {
		return { kind: "invalid" };
	}
}

function summarizeBatchDurations(steps: readonly ParsedArgv[]): {
	readonly total: number;
	readonly found: boolean;
} {
	let total = 0;
	let found = false;
	for (const step of steps) {
		if (step.evalTimeoutMs !== undefined) {
			total += step.evalTimeoutMs;
			found = true;
		}
	}
	return { total, found };
}

function summarizeBatchSteps(steps: readonly ParsedArgv[]): {
	readonly unsupportedWaitTimeout?: string;
	readonly waitHasFn: boolean;
	readonly waitHasDownload: boolean;
} {
	let unsupportedWaitTimeout: string | undefined;
	let waitHasFn = false;
	let waitHasDownload = false;
	for (const step of steps) {
		unsupportedWaitTimeout ??= step.unsupportedWaitTimeout;
		waitHasFn ||= step.waitHasFn;
		waitHasDownload ||= step.waitHasDownload;
	}
	return {
		...(unsupportedWaitTimeout !== undefined ? { unsupportedWaitTimeout } : {}),
		waitHasFn,
		waitHasDownload,
	};
}

function maxBatchTimeout(
	positional: { readonly total: number; readonly found: boolean },
	stdin: { readonly total: number; readonly found: boolean },
): number | undefined {
	const positionalTimeoutMs = positional.found
		? Math.min(positional.total, Number.MAX_SAFE_INTEGER)
		: undefined;
	const stdinTimeoutMs = stdin.found ? Math.min(stdin.total, Number.MAX_SAFE_INTEGER) : undefined;
	if (positionalTimeoutMs === undefined) {
		return stdinTimeoutMs;
	}
	if (stdinTimeoutMs === undefined) {
		return positionalTimeoutMs;
	}
	return Math.max(positionalTimeoutMs, stdinTimeoutMs);
}

function parseBatchSteps(steps: readonly (readonly string[])[]): ParsedArgv[] {
	return steps.map((tokens) => parseArgv(tokens, { batchItem: true }));
}

function analyzeBatchSteps(
	args: readonly string[],
	commandIndex: number,
	stdin: string | undefined,
) {
	const positionalSteps = batchPositionalCommands(args, commandIndex).map(splitBatchCommand);
	const stdinResult = parseBatchStdin(stdin);
	const positionalParsed = parseBatchSteps(positionalSteps);
	const stdinParsed = stdinResult.kind === "steps" ? parseBatchSteps(stdinResult.steps) : [];
	const allSteps = [...positionalParsed, ...stdinParsed];
	const summary = summarizeBatchSteps(allSteps);
	const hasInput = positionalSteps.length > 0 || stdinResult.kind !== "absent";
	const allReadOnly =
		stdinResult.kind !== "invalid" && hasInput && allSteps.every((step) => isReadOnlyParsed(step));
	const timeoutMs = maxBatchTimeout(
		summarizeBatchDurations(positionalParsed),
		summarizeBatchDurations(stdinParsed),
	);
	return {
		// Native batch uses positional commands in preference to stdin.
		batchCommands: positionalParsed.length > 0 ? positionalParsed : stdinParsed,
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		...(summary.unsupportedWaitTimeout !== undefined
			? { unsupportedWaitTimeout: summary.unsupportedWaitTimeout }
			: {}),
		waitHasFn: summary.waitHasFn,
		waitHasDownload: summary.waitHasDownload,
		allReadOnly,
	};
}

function doesStateBypassSharedHost(state: Readonly<ScanState>): boolean {
	return (
		state.bypassesFromOtherFlags ||
		state.explicitHeaded ||
		state.explicitAutoConnect ||
		state.command === "connect"
	);
}

function resolveParsedTimeouts(
	args: readonly string[],
	state: Readonly<ScanState>,
	options: ParseOptions,
): {
	readonly evalTimeoutMs: number | undefined;
	readonly unsupportedWaitTimeout: string | undefined;
	readonly waitHasFn: boolean;
	readonly waitHasDownload: boolean;
	readonly batchReadOnly: boolean | undefined;
	readonly batchCommands?: readonly ParsedArgv[];
} {
	if (state.command === "batch" && options.batchItem !== true) {
		const analysis = analyzeBatchSteps(args, state.commandIndex, options.batchStdin);
		return {
			evalTimeoutMs: analysis.timeoutMs,
			unsupportedWaitTimeout: state.unsupportedWaitTimeout ?? analysis.unsupportedWaitTimeout,
			waitHasFn: state.waitHasFn || analysis.waitHasFn,
			waitHasDownload: state.waitHasDownload || analysis.waitHasDownload,
			batchReadOnly: analysis.allReadOnly,
			batchCommands: analysis.batchCommands,
		};
	}
	return {
		evalTimeoutMs: resolveCommandTimeout(state),
		unsupportedWaitTimeout: state.unsupportedWaitTimeout,
		waitHasFn: state.waitHasFn,
		waitHasDownload: state.waitHasDownload,
		batchReadOnly: undefined,
	};
}

function resolveBypassSignature(
	state: Readonly<ScanState>,
	bypassesSharedHost: boolean,
): string | undefined {
	return bypassesSharedHost && state.explicitSession === undefined
		? computeBypassSignature(state)
		: undefined;
}

function resolveReadOnly(
	batchItem: boolean,
	batchReadOnly: boolean | undefined,
	fields: ReadOnlyArgvFields,
): boolean {
	if (!batchItem && batchReadOnly !== undefined) {
		return batchReadOnly;
	}
	return isReadOnlyParsed(fields);
}

interface ParseOptions {
	readonly batchItem?: boolean;
	readonly batchStdin?: string;
}

const SCREENSHOT_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp)$/iu;
const SCREENSHOT_SELECTOR_PREFIX = /^[.#@[>+~*:]/u;
const WINDOWS_PATH_PREFIX = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

function looksLikeScreenshotPath(value: string): boolean {
	if (value.length === 0) {
		return false;
	}
	if (value.startsWith("./") || value.startsWith("../") || value.startsWith("~/")) {
		return true;
	}
	if (WINDOWS_PATH_PREFIX.test(value)) {
		return true;
	}
	if (SCREENSHOT_SELECTOR_PREFIX.test(value)) {
		return false;
	}
	return value.includes("/") || value.includes("\\") || SCREENSHOT_IMAGE_EXTENSION.test(value);
}

function resolveScreenshotPath(positionals: readonly string[]): string | undefined {
	if (positionals.length >= 2) {
		const path = positionals[1];
		return path !== undefined && path.length > 0 ? path : undefined;
	}
	const only = positionals[0];
	return only !== undefined && looksLikeScreenshotPath(only) ? only : undefined;
}
/**
 * Parse raw agent-browser argv using Node's native `util.parseArgs` without mutating caller operands.
 * Automatically honors `--` end-of-options so operands like `open -- --draft` stay literal.
 */
export function parseArgv(args: readonly string[], options: ParseOptions = {}): ParsedArgv {
	const state = scanArgvTokens(args, options.batchItem === true);
	const {
		evalTimeoutMs,
		unsupportedWaitTimeout,
		waitHasFn,
		waitHasDownload,
		batchReadOnly,
		batchCommands,
	} = resolveParsedTimeouts(args, state, options);
	const bypassesSharedHost = doesStateBypassSharedHost(state);
	const bypassSignature = resolveBypassSignature(state, bypassesSharedHost);
	const isClose = state.command !== undefined && CLOSE_COMMANDS.has(state.command);
	const isReadOnly = resolveReadOnly(options.batchItem === true, batchReadOnly, {
		command: state.command,
		subcommand: state.subcommand,
		isInspection: state.isInspection,
		waitHasFn,
		waitHasDownload,
		snapshotUpdatesDelta: state.snapshotUpdatesDelta,
	});
	return {
		command: state.command,
		subcommand: state.subcommand,
		commandIndex: state.commandIndex,
		isInspection: state.isInspection,
		isStatelessLocal: isStatelessLocalCommand(state.command, state.subcommand),
		readsExplicitUrl: state.command === "read" && state.subcommand !== undefined,
		isClose,
		isCloseAll: isClose && state.explicitCloseAll,
		explicitSession: state.explicitSession,
		...(state.namespace !== undefined ? { namespace: state.namespace } : {}),
		...(state.configPath !== undefined ? { configPath: state.configPath } : {}),
		explicitJson: state.explicitJson,
		explicitHeaded: state.explicitHeaded,
		explicitIdleTimeout: state.explicitIdleTimeout,
		explicitBackground: state.explicitBackground,
		bypassesSharedHost,
		...(bypassSignature !== undefined ? { bypassSignature } : {}),
		screenshotPath: resolveScreenshotPath(state.screenshotPositionals),
		evalTimeoutMs,
		waitPredicate: state.waitPredicate,
		waitHasFn,
		waitHasDownload,
		snapshotUpdatesDelta: state.snapshotUpdatesDelta,
		isReadOnly,
		...(batchCommands !== undefined ? { batchCommands } : {}),
		...(unsupportedWaitTimeout !== undefined ? { unsupportedWaitTimeout } : {}),
	};
}
