import { parseArgs } from "node:util";
import {
	GLOBAL_PARSE_OPTIONS,
	GLOBAL_VALUE_OPTIONS,
	GLOBAL_WAIT_BOOL_FLAGS,
	GLOBAL_WAIT_VALUE_FLAGS,
	OPTIONAL_BOOL_FLAGS,
	TOP_LEVEL_COMMANDS,
	batchPositionalCommands,
	consumedWaitOperandIndices,
	findUnsupportedWaitTimeout,
	isBooleanText,
	isGlobalInlineOption,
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

const ADDITIVE_BYPASS_FLAGS = new Set(["extension", "init-script", "enable"]);
const CLOSE_COMMANDS = new Set(["close", "quit", "exit"]);
const STATELESS_ROOT_COMMANDS = new Set([
	"skills",
	"install",
	"upgrade",
	"doctor",
	"dashboard",
	"pip",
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
/** Short aliases for command-local values, without the leading dash. */
const COMMAND_SHORT_VALUES: ReadonlyMap<string, string> = new Map([
	["a11y", "s"],
	["screenshot", "s"],
	["scroll", "s"],
	["snapshot", "ds"],
	["diff snapshot", "bsd"],
	["diff screenshot", "bost"],
	["diff url", "sd"],
	["wait", "ulftd"],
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
		options: typeof GLOBAL_PARSE_OPTIONS;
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
	explicitIdleTimeout: boolean;
	explicitBackground: boolean | undefined;
	explicitCloseAll: boolean;
	readonly scalarBypass: Map<string, string>;
	readonly additiveBypass: string[];
	readonly screenshotPositionals: string[];
	evalTimeoutMs: number | undefined;
	waitPredicate: boolean;
	waitHasFn: boolean;
	waitHasDownload: boolean;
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
		explicitIdleTimeout: false,
		explicitBackground: undefined,
		explicitCloseAll: false,
		scalarBypass: new Map(),
		additiveBypass: [],
		screenshotPositionals: [],
		evalTimeoutMs: undefined,
		waitPredicate: false,
		waitHasFn: false,
		waitHasDownload: false,
		unsupportedWaitTimeout: undefined,
		snapshotUpdatesDelta: false,
	};
}

function applyPositional(state: ScanState, value: string, index: number): void {
	if (state.command === undefined) {
		state.command = value;
		state.commandIndex = index;
		return;
	}
	state.subcommand ??= value;
	if (state.command === "screenshot" && index > state.commandIndex) {
		state.screenshotPositionals.push(value);
	}
}

function applyAutoConnect(state: ScanState, name: string, enabled: boolean): void {
	if (name === "no-auto-connect" && !enabled) {
		return; // Upstream treats --no-auto-connect false as a no-op.
	}
	state.scalarBypass.delete(name === "auto-connect" ? "no-auto-connect" : "auto-connect");
	state.scalarBypass.set(name, String(enabled));
}

function applyEngineOption(state: ScanState, value: string): void {
	const engine = value.toLowerCase();
	if (engine === "chrome" || engine === "chromium") {
		state.scalarBypass.delete("engine");
	} else {
		state.scalarBypass.set("engine", engine);
	}
}

function isCommandLocalBypassFlag(state: Readonly<ScanState>, name: string): boolean {
	return (
		(name === "state" && state.command === "wait") ||
		(name === "capabilities" &&
			(state.command === "plugin" || state.command === "plugins") &&
			(state.subcommand === "add" || state.subcommand === "install"))
	);
}

function applyBypass(
	state: ScanState,
	name: string,
	value: string | undefined,
	enabled: boolean,
): void {
	if (!SHARED_HOST_BYPASS_FLAGS.has(name)) {
		return;
	}
	if (value === undefined && GLOBAL_VALUE_OPTIONS.has(`--${name}`)) {
		return;
	}
	// These similarly named command flags are not launch options.
	if (isCommandLocalBypassFlag(state, name)) {
		return;
	}
	if (value !== undefined) {
		if (name === "session") {
			state.explicitSession = value;
		} else if (name === "namespace") {
			state.namespace = value;
		} else if (name === "config") {
			state.configPath = value;
		}
	}
	const effectiveValue = value ?? String(enabled);
	if (name === "relaunch" && !enabled) {
		state.scalarBypass.delete(name);
	} else if (ADDITIVE_BYPASS_FLAGS.has(name)) {
		state.additiveBypass.push(`${name}=${effectiveValue}`);
	} else {
		state.scalarBypass.set(name, effectiveValue);
	}
}

function applyLaunchOrOutputOption(
	state: ScanState,
	name: string,
	value: string | undefined,
	enabled: boolean,
): void {
	switch (name) {
		case "json":
			state.explicitJson = enabled;
			return;
		case "headed":
			if (enabled) {
				state.scalarBypass.set(name, "true");
			} else {
				state.scalarBypass.delete(name);
			}
			return;
		case "background":
			state.explicitBackground = enabled;
			return;
		case "auto-connect":
		case "no-auto-connect":
			applyAutoConnect(state, name, enabled);
			return;
		case "idle-timeout":
			state.explicitIdleTimeout = true;
			return;
		case "engine":
			if (value !== undefined) {
				applyEngineOption(state, value);
			}
			return;
		default:
			applyBypass(state, name, value, enabled);
	}
}

function resolveCommandTimeout(state: Readonly<ScanState>): number | undefined {
	if (state.command !== "wait" || state.waitPredicate) {
		return state.evalTimeoutMs;
	}
	const durationMs = parseTimeoutMs(state.subcommand);
	if (state.evalTimeoutMs === undefined || durationMs === undefined) {
		return state.evalTimeoutMs ?? durationMs;
	}
	return Math.max(state.evalTimeoutMs, durationMs);
}

function applyRestoreOption(
	state: ScanState,
	nextToken: ParsedToken | undefined,
): number | undefined {
	if (
		state.command === undefined &&
		nextToken?.kind === "positional" &&
		!nextToken.value.startsWith("-") &&
		!TOP_LEVEL_COMMANDS.has(nextToken.value)
	) {
		state.scalarBypass.set("restore", nextToken.value);
		return nextToken.index;
	}
	state.scalarBypass.set("restore", "");
	return undefined;
}

function applyInlineOption(state: ScanState, token: OptionToken, raw: string): void {
	const { name, value } = token;
	if (name === "restore" || name === "capabilities" || name === "cdp-headers") {
		applyBypass(state, name, value, true);
		return;
	}
	if (name === "observe") {
		return;
	}
	if (name === "background" && isBooleanText(value)) {
		state.explicitBackground = value === "true";
		return;
	}
	if (name === "timeout" && (supportsCommandTimeout(state) || state.command === "wait")) {
		if (state.command !== "wait") {
			state.evalTimeoutMs = parseTimeoutMs(value);
		}
		return;
	}
	// Upstream rejects `=` syntax on other flags, leaving the raw token in the command.
	applyPositional(state, raw, token.index);
}

function commandShortValueAliases(state: Readonly<ScanState>): string {
	const { command, subcommand } = state;
	const key = command === "diff" ? `diff ${subcommand ?? ""}` : (command ?? "");
	return COMMAND_SHORT_VALUES.get(key) ?? "";
}

function consumesCommandValue(state: Readonly<ScanState>, raw: string): boolean {
	switch (raw) {
		case "--filter":
			return (
				state.command === "read" || (state.command === "network" && state.subcommand === "requests")
			);
		case "--llms":
			return state.command === "read";
		case "--selector":
		case "-s":
			return commandShortValueAliases(state).includes("s");
		case "--threshold":
			return (
				state.command === "screenshot" ||
				(state.command === "diff" && state.subcommand === "screenshot")
			);
		case "--timeout":
			return state.command === "wait" || supportsCommandTimeout(state);
		default:
			return false;
	}
}

function applyOption(
	state: ScanState,
	token: OptionToken,
	args: readonly string[],
	nextToken: ParsedToken | undefined,
): number | undefined {
	const raw = args[token.index] ?? token.rawName;
	if (token.inlineValue === true) {
		applyInlineOption(state, token, raw);
		return undefined;
	}
	const name = token.name;
	if (consumesCommandValue(state, raw)) {
		if (name === "timeout" && supportsCommandTimeout(state)) {
			state.evalTimeoutMs = parseTimeoutMs(args[token.index + 1]);
		}
		return token.index + 1;
	}
	switch (name) {
		case "restore":
			return applyRestoreOption(state, nextToken);
		case "help":
		case "version":
			state.isInspection = true;
			return undefined;
		case "all":
			if (state.command !== undefined && CLOSE_COMMANDS.has(state.command)) {
				state.explicitCloseAll = true;
			}
			return undefined;
		case "delta":
		case "full":
			if (state.command === "snapshot") {
				state.snapshotUpdatesDelta = true;
			}
			return undefined;
		default: {
			const { enabled, consumedNext } = resolveOptionalBoolFlag(name, nextToken);
			applyLaunchOrOutputOption(state, name, token.value, enabled);
			return consumedNext ? nextToken?.index : undefined;
		}
	}
}

function computeBypassSignature(state: Readonly<ScanState>): string {
	const entries = [
		...Array.from(state.scalarBypass, ([name, value]) => `${name}=${value}`),
		...state.additiveBypass,
		...(state.command === "connect" ? [`connect=${state.subcommand ?? ""}`] : []),
	];
	const withoutRelaunch = entries.filter((item) => !item.startsWith("relaunch="));
	const effective = withoutRelaunch.length > 0 ? withoutRelaunch : entries;
	return effective.sort().join("\0");
}

function cleanWaitRest(
	args: readonly string[],
	commandIndex: number,
	batchItem: boolean,
): string[] {
	const cleaned: string[] = [];
	let positionalOnly = batchItem;
	for (let i = commandIndex + 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) {
			continue;
		}
		positionalOnly ||= arg === "--";
		if (positionalOnly) {
			cleaned.push(arg);
			continue;
		}
		if (arg === "--restore" || isGlobalInlineOption(arg)) {
			continue;
		}
		if (GLOBAL_WAIT_VALUE_FLAGS.has(arg)) {
			i += 1;
			continue;
		}
		if (GLOBAL_WAIT_BOOL_FLAGS.has(arg)) {
			if (isBooleanText(args[i + 1])) {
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

function findWaitFlag(tokens: readonly string[], names: readonly string[]): number {
	return tokens.findIndex((token) => names.includes(token));
}

function hasInlineWaitFlag(tokens: readonly string[], prefixes: readonly string[]): boolean {
	return tokens.some((token) => prefixes.some((prefix) => token.startsWith(prefix)));
}

function analyzeWaitRest(tokens: string[]) {
	let timeoutMs: number | undefined;
	const timeoutIndex = tokens.indexOf("--timeout");
	if (timeoutIndex !== -1) {
		timeoutMs = parseTimeoutMs(tokens[timeoutIndex + 1]);
		tokens.splice(timeoutIndex, timeoutIndex + 1 < tokens.length ? 2 : 1);
	}
	const stateIndex = tokens.indexOf("--state");
	if (stateIndex !== -1) {
		const value = tokens[stateIndex + 1];
		tokens.splice(stateIndex, value !== undefined && !value.startsWith("--") ? 2 : 1);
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
		timeoutMs,
		unsupportedWaitTimeout,
	};
}

function tokenizeArgv(args: readonly string[]): ParsedToken[] {
	return parseArgs({
		args,
		options: GLOBAL_PARSE_OPTIONS,
		strict: false,
		allowPositionals: true,
		tokens: true,
	}).tokens;
}

function isAttachedShortValue(arg: string, aliases: string): boolean {
	return arg.length > 2 && arg.startsWith("-") && aliases.includes(arg.charAt(1));
}

function tokenizeCommandTail(
	args: readonly string[],
	start: number,
	aliases: string,
): ParsedToken[] {
	// Mask only attached values so parseArgs cannot split their contents into global flags
	// or consume the next token as an operand of a fabricated short option.
	const tail = args
		.slice(start)
		.map((arg) => (isAttachedShortValue(arg, aliases) ? `--${arg}` : arg));
	const tokens: ParsedToken[] = [];
	for (const token of tokenizeArgv(tail)) {
		const index = start + token.index;
		const raw = args[index];
		if (token.kind === "option" && raw !== tail[token.index]) {
			continue;
		}
		if (token.kind === "option" && token.inlineValue === false) {
			tokens.push({ ...token, index, value: args[index + 1] ?? token.value });
		} else if (token.kind === "positional") {
			tokens.push({ ...token, index, value: raw ?? token.value });
		} else {
			tokens.push({ ...token, index });
		}
	}
	return tokens;
}

function scanArgvTokens(args: readonly string[], batchItem: boolean): ScanState {
	let tokens = tokenizeArgv(args);
	const state = createScanState();
	let normalizedTail = false;
	let consumedIndex: number | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token) {
			continue;
		}
		if (!normalizedTail && token.kind === "option") {
			const aliases = commandShortValueAliases(state);
			if (isAttachedShortValue(args[token.index] ?? "", aliases)) {
				// Only reparse once the command (and any required subcommand) owns the flag.
				tokens = tokenizeCommandTail(args, token.index, aliases);
				normalizedTail = true;
				i = -1;
				continue;
			}
		}
		if (token.index === consumedIndex) {
			continue;
		}
		if (token.kind === "positional") {
			applyPositional(state, token.value, token.index);
		} else if (token.kind === "option") {
			consumedIndex = applyOption(state, token, args, tokens[i + 1]);
		}
	}
	if (state.command === "wait") {
		const wait = analyzeWaitRest(cleanWaitRest(args, state.commandIndex, batchItem));
		state.waitPredicate = wait.predicate;
		state.waitHasFn = wait.hasFn;
		state.waitHasDownload = wait.hasDownload;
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
		state.scalarBypass.size > 0 || state.additiveBypass.length > 0 || state.command === "connect"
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
const WINDOWS_PATH_PREFIX = /^(?:[A-Za-z]:[\\/]|\\\\.+\\)/u;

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
	return value.includes("/") || SCREENSHOT_IMAGE_EXTENSION.test(value);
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
		readsExplicitUrl:
			state.command === "read" &&
			state.subcommand !== undefined &&
			state.subcommand.trim().length > 0,
		isClose,
		isCloseAll: isClose && state.explicitCloseAll,
		explicitSession: state.explicitSession,
		...(state.namespace !== undefined ? { namespace: state.namespace } : {}),
		...(state.configPath !== undefined ? { configPath: state.configPath } : {}),
		explicitJson: state.explicitJson,
		explicitHeaded: state.scalarBypass.has("headed"),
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
