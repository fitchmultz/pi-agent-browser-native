import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

/**
 * Only the `agent-browser` flags that affect wrapper routing, output formatting, or screenshot extraction.
 * Everything else passes through untouched via `parseArgs({ strict: false, allowPositionals: true, tokens: true })`.
 */
const PARSE_OPTIONS: ParseArgsOptionsConfig = {
	session: { type: "string" },
	namespace: { type: "string" },
	profile: { type: "string" },
	state: { type: "string" },
	cdp: { type: "string" },
	"cdp-headers": { type: "string" },
	capabilities: { type: "string" },
	"executable-path": { type: "string" },
	extension: { type: "string" },
	args: { type: "string" },
	"user-agent": { type: "string" },
	proxy: { type: "string" },
	"proxy-bypass": { type: "string" },
	provider: { type: "string", short: "p" },
	device: { type: "string" },
	"color-scheme": { type: "string" },
	"download-path": { type: "string" },
	"allowed-domains": { type: "string" },
	engine: { type: "string" },
	"init-script": { type: "string" },
	"idle-timeout": { type: "string" },
	config: { type: "string" },
	"session-name": { type: "string" },
	restore: { type: "boolean" },
	"restore-save": { type: "string" },
	"restore-check-url": { type: "string" },
	"restore-check-text": { type: "string" },
	"restore-check-selector": { type: "string" },
	"restore-check-fn": { type: "string" },
	headers: { type: "string" },
	"max-output": { type: "string" },
	"max-sessions": { type: "string" },
	"action-policy": { type: "string" },
	"confirm-actions": { type: "string" },
	"input-mode": { type: "string" },
	"screenshot-dir": { type: "string" },
	"screenshot-quality": { type: "string" },
	"screenshot-format": { type: "string" },
	model: { type: "string" },
	capture: { type: "string" },
	enable: { type: "string" },
	"ca-cert": { type: "string" },
	// `read` may have no URL. These options' values are not URL operands.
	filter: { type: "string" },
	llms: { type: "string" },
	// Screenshot-local value flags so positional output path extraction skips option values.
	selector: { type: "string", short: "s" },
	format: { type: "string" },
	quality: { type: "string" },
	clip: { type: "string" },
	// Per-command timeout flag (e.g. `eval --timeout <ms>`) so its value stays paired with the option.
	timeout: { type: "string" },
	// Boolean flags inspected by the wrapper.
	help: { type: "boolean", short: "h" },
	version: { type: "boolean", short: "V" },
	json: { type: "boolean" },
	all: { type: "boolean" },
	headed: { type: "boolean" },
	background: { type: "boolean" },
	observe: { type: "boolean" },
	"smooth-scrolling": { type: "boolean" },
	debug: { type: "boolean" },
	"auto-connect": { type: "boolean" },
	"no-auto-connect": { type: "boolean" },
	"ignore-https-errors": { type: "boolean" },
	"allow-file-access": { type: "boolean" },
	"hide-scrollbars": { type: "boolean" },
	webgpu: { type: "boolean" },
	"no-webmcp": { type: "boolean" },
	"pin-tab": { type: "boolean" },
	"no-pin-tab": { type: "boolean" },
	"no-ca-cert": { type: "boolean" },
	"use-system-ca": { type: "boolean" },
	annotate: { type: "boolean" },
	"content-boundaries": { type: "boolean" },
	"confirm-interactive": { type: "boolean" },
	"no-auto-dialog": { type: "boolean" },
	relaunch: { type: "boolean" },
	verbose: { type: "boolean", short: "v" },
	quiet: { type: "boolean", short: "q" },
	offline: { type: "boolean" },
	quick: { type: "boolean" },
	fix: { type: "boolean" },
};

const OPTIONAL_BOOL_FLAGS = new Set([
	"json",
	"headed",
	"background",
	"observe",
	"smooth-scrolling",
	"debug",
	"auto-connect",
	"no-auto-connect",
	"ignore-https-errors",
	"allow-file-access",
	"hide-scrollbars",
	"webgpu",
	"no-webmcp",
	"pin-tab",
	"no-pin-tab",
	"no-ca-cert",
	"use-system-ca",
	"annotate",
	"content-boundaries",
	"confirm-interactive",
	"no-auto-dialog",
	"relaunch",
	"verbose",
	"quiet",
	"offline",
	"quick",
	"fix",
]);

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
const STATELESS_ROOT_COMMANDS = new Set(["skills", "install"]);
const STATELESS_SUBCOMMANDS = new Map<string, ReadonlySet<string>>([
	["session", new Set(["list", "id"])],
	["auth", new Set(["list", "show", "save", "delete"])],
	["state", new Set(["list", "show", "clean", "clear", "rename"])],
]);

/** Top-level commands from `agent-browser/cli/src/commands.rs:is_top_level_command`. */
const TOP_LEVEL_COMMANDS = new Set([
	"open",
	"goto",
	"navigate",
	"back",
	"forward",
	"bringtofront",
	"reload",
	"read",
	"click",
	"dblclick",
	"fill",
	"type",
	"hover",
	"focus",
	"check",
	"uncheck",
	"select",
	"drag",
	"upload",
	"download",
	"press",
	"key",
	"keydown",
	"keyup",
	"keyboard",
	"scroll",
	"scrollintoview",
	"scrollinto",
	"wait",
	"screenshot",
	"pdf",
	"snapshot",
	"eval",
	"close",
	"quit",
	"exit",
	"inspect",
	"auth",
	"confirm",
	"deny",
	"connect",
	"stream",
	"get",
	"is",
	"find",
	"mouse",
	"set",
	"network",
	"storage",
	"cookies",
	"tab",
	"window",
	"frame",
	"dialog",
	"trace",
	"profiler",
	"record",
	"console",
	"errors",
	"highlight",
	"clipboard",
	"state",
	"tap",
	"swipe",
	"device",
	"diff",
	"batch",
	"react",
	"vitals",
	"web-vitals",
	"a11y",
	"pushstate",
	"removeinitscript",
	"session",
	"mcp",
	"doctor",
	"install",
	"upgrade",
	"profiles",
	"skills",
	"dashboard",
	"plugin",
	"plugins",
	"poppy",
	"chat",
	"webmcp",
	"flow",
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
	screenshotPath: string | undefined;
	evalTimeoutMs: number | undefined;
	sawOptionTerminator: boolean;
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
		screenshotPath: undefined,
		evalTimeoutMs: undefined,
		sawOptionTerminator: false,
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
	let screenshotPath = state.screenshotPath;
	if (command === "screenshot" && index > commandIndex && screenshotPath === undefined) {
		screenshotPath = value.length > 0 ? value : undefined;
	}
	return { command, commandIndex, subcommand, screenshotPath };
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
			return {
				explicitAutoConnect: !enabled,
				bypassesFromOtherFlags: true,
				bypassEntries: appendBypassEntry(state, `no-auto-connect=${enabled}`),
			};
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

function parseEvalTimeout(
	state: Readonly<ScanState>,
	value: string | undefined,
): number | undefined {
	if (
		state.command !== "eval" ||
		state.subcommand !== undefined ||
		state.sawOptionTerminator ||
		value === undefined
	) {
		return state.evalTimeoutMs;
	}
	const ms = Number(value);
	return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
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
	const value = typeof token.value === "string" ? token.value : undefined;
	if (token.name === "restore" || token.name === "capabilities") {
		return { patch: patchBypass(state, token.name, value, true), consumedNext: false };
	}
	if (token.name === "observe") {
		return { patch: {}, consumedNext: false };
	}
	if (token.name === "background" && (value === "true" || value === "false")) {
		return { patch: { explicitBackground: value === "true" }, consumedNext: false };
	}
	if (token.name === "timeout") {
		return { patch: { evalTimeoutMs: parseEvalTimeout(state, value) }, consumedNext: false };
	}
	// Real `agent-browser` rejects `=` syntax on other global flags as unknown commands.
	const rawToken = args[token.index] ?? token.rawName;
	return { patch: patchPositional(state, rawToken, token.index), consumedNext: false };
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
		return {
			patch: { evalTimeoutMs: parseEvalTimeout(state, value) },
			consumedNext: false,
		};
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

function scanArgvTokens(args: readonly string[]): ScanState {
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
		if (token.kind === "option-terminator") {
			state.sawOptionTerminator = true;
		} else if (token.kind === "positional") {
			Object.assign(state, patchPositional(state, token.value, token.index));
		} else {
			const updated = patchOption(state, token, args, tokens[i + 1]);
			Object.assign(state, updated.patch);
			if (updated.consumedNext) {
				i += 1;
			}
		}
	}
	return state;
}

function doesStateBypassSharedHost(state: Readonly<ScanState>): boolean {
	return (
		state.bypassesFromOtherFlags ||
		state.explicitHeaded ||
		state.explicitAutoConnect ||
		state.command === "connect"
	);
}

/**
 * Parse raw agent-browser argv using Node's native `util.parseArgs` without mutating caller operands.
 * Automatically honors `--` end-of-options so operands like `open -- --draft` stay literal.
 */
export function parseArgv(args: readonly string[]): ParsedArgv {
	const state = scanArgvTokens(args);
	const bypassesSharedHost = doesStateBypassSharedHost(state);
	const bypassSignature =
		bypassesSharedHost && state.explicitSession === undefined
			? computeBypassSignature(state)
			: undefined;
	const isClose = state.command !== undefined && CLOSE_COMMANDS.has(state.command);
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
		screenshotPath: state.screenshotPath,
		evalTimeoutMs: state.evalTimeoutMs,
	};
}
