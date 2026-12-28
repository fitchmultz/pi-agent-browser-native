import type { ParseArgsOptionsConfig } from "node:util";

/** Flags affecting wrapper routing, output formatting, or screenshot extraction; others pass through. */
export const PARSE_OPTIONS: ParseArgsOptionsConfig = {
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
	// `read` may have no URL. These options' values are not URL operands.
	filter: { type: "string" },
	llms: { type: "string" },
	// Screenshot-local value flags so positional output path extraction skips option values.
	selector: { type: "string", short: "s" },
	threshold: { type: "string" },
	// `wait --timeout <ms>` keeps its value paired with the option for wait analysis.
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

export const OPTIONAL_BOOL_FLAGS = new Set([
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

/** Global flags stripped by upstream `clean_args` before command parsing. */
const WAIT_LOCAL_VALUE_OPTION_NAMES = new Set([
	"state",
	"timeout",
	"filter",
	"llms",
	"selector",
	"threshold",
]);
/** Canonical long and short value-taking option names derived from `PARSE_OPTIONS`. */
function collectOptionFlags(type: "string" | "boolean"): ReadonlySet<string> {
	const flags = new Set<string>();
	for (const [name, option] of Object.entries(PARSE_OPTIONS)) {
		if (option.type !== type) {
			continue;
		}
		flags.add(`--${name}`);
		if (option.short !== undefined) {
			flags.add(`-${option.short}`);
		}
	}
	return flags;
}
export const VALUE_TAKING_OPTIONS = collectOptionFlags("string");
/** Canonical long and short boolean option names derived from `PARSE_OPTIONS`. */
export const BOOLEAN_OPTIONS = collectOptionFlags("boolean");
export const GLOBAL_WAIT_VALUE_FLAGS = new Set<string>();
export const GLOBAL_WAIT_BOOL_FLAGS = new Set<string>();
for (const [name, option] of Object.entries(PARSE_OPTIONS)) {
	const rawName = `--${name}`;
	if (option.type === "string" && !WAIT_LOCAL_VALUE_OPTION_NAMES.has(name)) {
		GLOBAL_WAIT_VALUE_FLAGS.add(rawName);
		if (option.short !== undefined) {
			GLOBAL_WAIT_VALUE_FLAGS.add(`-${option.short}`);
		}
	} else if (option.type === "boolean" && OPTIONAL_BOOL_FLAGS.has(name)) {
		GLOBAL_WAIT_BOOL_FLAGS.add(rawName);
		if (option.short !== undefined) {
			GLOBAL_WAIT_BOOL_FLAGS.add(`-${option.short}`);
		}
	}
}

/**
 * Match upstream `commands::shell_words_split` (`cli/src/commands.rs`): split only on spaces,
 * keep `#` literal, toggle quotes, and unescape `\x` outside single quotes.
 */
export function splitBatchCommand(command: string): string[] {
	const splitter = new ShellWordSplitter();
	const chars = Array.from(command);
	let index = 0;
	while (index < chars.length) {
		index = splitter.consume(chars, index);
	}
	splitter.finishWord();
	return splitter.args;
}

class ShellWordSplitter {
	readonly args: string[] = [];
	private current = "";
	private inDouble = false;
	private inSingle = false;

	consume(chars: readonly string[], index: number): number {
		const char = chars[index];
		if (char === undefined) {
			return index + 1;
		}
		if (char === "\\" && !this.inSingle) {
			return this.consumeEscape(chars, index);
		}
		if (this.toggleQuote(char)) {
			return index + 1;
		}
		if (char === " " && !this.inDouble && !this.inSingle) {
			this.finishWord();
			return index + 1;
		}
		this.current += char;
		return index + 1;
	}

	finishWord(): void {
		if (this.current.length > 0) {
			this.args.push(this.current);
			this.current = "";
		}
	}

	private consumeEscape(chars: readonly string[], index: number): number {
		if (index + 1 < chars.length) {
			this.current += chars[index + 1] ?? "";
			return index + 2;
		}
		return index + 1;
	}

	private toggleQuote(char: string): boolean {
		if (char === '"' && !this.inSingle) {
			this.inDouble = !this.inDouble;
			return true;
		}
		if (char === "'" && !this.inDouble) {
			this.inSingle = !this.inSingle;
			return true;
		}
		return false;
	}
}

function consumesBatchOptionOperand(args: readonly string[], index: number, arg: string): boolean {
	if (GLOBAL_WAIT_VALUE_FLAGS.has(arg) || arg === "--state") {
		return true;
	}
	const next = args[index + 1];
	return GLOBAL_WAIT_BOOL_FLAGS.has(arg) && (next === "true" || next === "false");
}

export function batchPositionalCommands(args: readonly string[], commandIndex: number): string[] {
	const commands: string[] = [];
	let positionalOnly = false;
	for (let i = commandIndex + 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) {
			continue;
		}
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && arg.startsWith("-")) {
			if (consumesBatchOptionOperand(args, i, arg)) {
				i += 1;
			}
			continue;
		}
		commands.push(arg);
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

const WAIT_OPERAND_FLAG_GROUPS = [
	{ names: new Set(["--url", "-u"]), optional: false },
	{ names: new Set(["--load", "-l"]), optional: false },
	{ names: new Set(["--fn", "-f"]), optional: false },
	{ names: new Set(["--text", "-t"]), optional: false },
	{ names: new Set(["--download", "-d"]), optional: true },
] as const;

export function consumedWaitOperandIndices(tokens: readonly string[]): ReadonlySet<number> {
	for (const group of WAIT_OPERAND_FLAG_GROUPS) {
		const index = tokens.findIndex((token) => group.names.has(token));
		if (index === -1) {
			continue;
		}
		const next = tokens[index + 1];
		return next === undefined || (group.optional && next.startsWith("--"))
			? new Set<number>()
			: new Set([index + 1]);
	}
	return new Set<number>();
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
