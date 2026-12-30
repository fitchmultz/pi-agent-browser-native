import type { ParseArgsOptionsConfig } from "node:util";

/** Flags affecting wrapper routing or output independently of the command. */
export const GLOBAL_PARSE_OPTIONS = {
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
} satisfies ParseArgsOptionsConfig;

const COMMAND_VALUE_PARSE_OPTIONS = {
	filter: { type: "string" },
	llms: { type: "string" },
	selector: { type: "string", short: "s" },
	threshold: { type: "string" },
	timeout: { type: "string" },
} satisfies ParseArgsOptionsConfig;

export const PARSE_OPTIONS: ParseArgsOptionsConfig = {
	...GLOBAL_PARSE_OPTIONS,
	...COMMAND_VALUE_PARSE_OPTIONS,
} satisfies ParseArgsOptionsConfig;

const NON_OPTIONAL_BOOL_FLAGS = new Set(["help", "version", "all", "restore"]);
export const OPTIONAL_BOOL_FLAGS = new Set(
	Object.entries(PARSE_OPTIONS)
		.filter(([name, option]) => option.type === "boolean" && !NON_OPTIONAL_BOOL_FLAGS.has(name))
		.map(([name]) => name),
);

/** Canonical long and short value-taking option names derived from `PARSE_OPTIONS`. */
function collectOptionFlags(
	options: ParseArgsOptionsConfig,
	includes: (name: string, type: "string" | "boolean") => boolean,
): Set<string> {
	const flags = new Set<string>();
	for (const [name, option] of Object.entries(options)) {
		if (!includes(name, option.type)) {
			continue;
		}
		flags.add(`--${name}`);
		if (option.short !== undefined) {
			flags.add(`-${option.short}`);
		}
	}
	return flags;
}
export const GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = collectOptionFlags(
	GLOBAL_PARSE_OPTIONS,
	(_name, type) => type === "string",
);
export const VALUE_TAKING_OPTIONS: ReadonlySet<string> = collectOptionFlags(
	PARSE_OPTIONS,
	(_name, type) => type === "string",
);
/** Canonical long and short boolean option names derived from `PARSE_OPTIONS`. */
export const BOOLEAN_OPTIONS: ReadonlySet<string> = collectOptionFlags(
	PARSE_OPTIONS,
	(_name, type) => type === "boolean",
);
export const GLOBAL_WAIT_BOOL_FLAGS = collectOptionFlags(GLOBAL_PARSE_OPTIONS, (name) =>
	OPTIONAL_BOOL_FLAGS.has(name),
);
export const GLOBAL_WAIT_VALUE_FLAGS = new Set(
	[...GLOBAL_VALUE_OPTIONS].filter((flag) => flag !== "--state"),
);

const GLOBAL_INLINE_FLAG =
	/^(?:--restore=|--cdp-headers=|--capabilities=|--observe=|--background=(?:true|false)$)/u;

export function isGlobalInlineOption(arg: string): boolean {
	return GLOBAL_INLINE_FLAG.test(arg);
}

export function isBooleanText(value: string | undefined): boolean {
	return value === "true" || value === "false";
}

/**
 * Match upstream `commands::shell_words_split` (`cli/src/commands.rs`): split only on spaces,
 * keep `#` literal, toggle quotes, and unescape `\x` outside single quotes.
 */
export function splitBatchCommand(command: string): string[] {
	const args: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let escaped = false;
	for (const char of command) {
		if (escaped) {
			current += char;
			escaped = false;
		} else if (char === "\\" && quote !== "'") {
			escaped = true;
		} else if (char === quote) {
			quote = undefined;
		} else if (quote === undefined && (char === "'" || char === '"')) {
			quote = char;
		} else if (quote === undefined && char === " ") {
			if (current.length > 0) {
				args.push(current);
				current = "";
			}
		} else {
			current += char;
		}
	}
	if (current.length > 0) {
		args.push(current);
	}
	return args;
}

const BATCH_SWITCHES = new Set([
	"--bail",
	"--omit-command",
	"--restore",
	"--help",
	"-h",
	"--version",
	"-V",
]);

function batchOptionWidth(arg: string, next: string | undefined): number {
	if (GLOBAL_VALUE_OPTIONS.has(arg)) {
		return 2;
	}
	if (GLOBAL_WAIT_BOOL_FLAGS.has(arg)) {
		return isBooleanText(next) ? 2 : 1;
	}
	return BATCH_SWITCHES.has(arg) || isGlobalInlineOption(arg) ? 1 : 0;
}

export function batchPositionalCommands(args: readonly string[], commandIndex: number): string[] {
	const commands: string[] = [];
	for (let i = commandIndex + 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) {
			continue;
		}
		if (arg === "--") {
			return commands.concat(args.slice(i));
		}
		const width = batchOptionWidth(arg, args[i + 1]);
		if (width === 0) {
			commands.push(arg);
		} else {
			i += width - 1;
		}
	}
	return commands;
}

/** Top-level commands from `agent-browser/cli/src/commands.rs:is_top_level_command`. */
export const TOP_LEVEL_COMMANDS = new Set([
	"open",
	"goto",
	"navigate",
	"back",
	"forward",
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
	"bringtofront",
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
	"pip",
	"plugin",
	"plugins",
	"poppy",
	"chat",
	"webmcp",
	"flow",
]);

const WAIT_OPERAND_FLAG_GROUPS = [
	{ names: new Set(["--url", "-u"]), optional: false },
	{ names: new Set(["--load", "-l"]), optional: false },
	{ names: new Set(["--fn", "-f"]), optional: false },
	{ names: new Set(["--text", "-t"]), optional: false },
	{ names: new Set(["--download", "-d"]), optional: true },
] as const;

const NO_WAIT_OPERAND_INDICES: ReadonlySet<number> = new Set();

export function consumedWaitOperandIndices(tokens: readonly string[]): ReadonlySet<number> {
	for (const group of WAIT_OPERAND_FLAG_GROUPS) {
		const index = tokens.findIndex((token) => group.names.has(token));
		if (index === -1) {
			continue;
		}
		const next = tokens[index + 1];
		return next === undefined || (group.optional && next.startsWith("--"))
			? NO_WAIT_OPERAND_INDICES
			: new Set([index + 1]);
	}
	return NO_WAIT_OPERAND_INDICES;
}

export function findUnsupportedWaitTimeout(
	tokens: readonly string[],
	consumed: ReadonlySet<number>,
): string | undefined {
	return tokens.find((token, index) => token.startsWith("--timeout=") && !consumed.has(index));
}

export interface ReadOnlyArgvFields {
	readonly command: string | undefined;
	readonly subcommand: string | undefined;
	readonly isInspection: boolean;
	readonly waitHasFn: boolean;
	readonly waitHasDownload: boolean;
	readonly snapshotUpdatesDelta: boolean;
}

const READ_ONLY_COMMANDS = new Set(["get", "is", "snapshot", "wait", "read"]);
const READ_ONLY_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["tab", new Set(["list"])],
	["cookies", new Set(["get"])],
	["state", new Set(["list", "show"])],
	["auth", new Set(["list", "show"])],
	["session", new Set(["list", "info", "id"])],
]);

function hasReadOnlyCommandFlags(command: string, parsed: ReadOnlyArgvFields): boolean {
	if (command === "wait") {
		return !parsed.waitHasFn && !parsed.waitHasDownload;
	}
	return !(command === "snapshot" && parsed.snapshotUpdatesDelta);
}

function isReadOnlySubcommand(command: string, subcommand: string | undefined): boolean {
	const allowed = READ_ONLY_SUBCOMMANDS.get(command);
	return allowed !== undefined && subcommand !== undefined && allowed.has(subcommand);
}

export function isReadOnlyParsed(parsed: ReadOnlyArgvFields): boolean {
	const command = parsed.command;
	if (parsed.isInspection || command === undefined) {
		return false;
	}
	if (!hasReadOnlyCommandFlags(command, parsed)) {
		return false;
	}
	if (READ_ONLY_COMMANDS.has(command)) {
		return true;
	}
	if (command === "cookies" && parsed.subcommand === undefined) {
		return true;
	}
	return isReadOnlySubcommand(command, parsed.subcommand);
}
