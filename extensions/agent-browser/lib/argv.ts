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
	restore: { type: "string" },
	"restore-save": { type: "string" },
	"restore-check-url": { type: "string" },
	"restore-check-text": { type: "string" },
	"restore-check-selector": { type: "string" },
	"restore-check-fn": { type: "string" },
	headers: { type: "string" },
	"max-output": { type: "string" },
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
	"user-agent",
	"args",
	"restore",
	"session-name",
	"executable-path",
]);

const CLOSE_COMMANDS = new Set(["close", "quit", "exit"]);

export interface ParsedArgv {
	readonly command: string | undefined;
	readonly subcommand: string | undefined;
	readonly commandIndex: number;
	readonly isInspection: boolean;
	readonly isStatelessLocal: boolean;
	readonly isClose: boolean;
	readonly isCloseAll: boolean;
	readonly explicitSession: string | undefined;
	readonly explicitJson: boolean;
	readonly explicitEngine: string | undefined;
	readonly explicitHeaded: boolean;
	readonly explicitBackground: boolean | undefined;
	readonly bypassesSharedHost: boolean;
	readonly bypassesProfileDefault: boolean;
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
	if (command === "skills" || command === "install") {
		return true;
	}
	if (command === "session" && (subcommand === "list" || subcommand === "id")) {
		return true;
	}
	if (
		command === "auth" &&
		(subcommand === "list" ||
			subcommand === "show" ||
			subcommand === "save" ||
			subcommand === "delete")
	) {
		return true;
	}
	if (
		command === "state" &&
		(subcommand === "list" ||
			subcommand === "show" ||
			subcommand === "clean" ||
			subcommand === "clear" ||
			subcommand === "rename")
	) {
		return true;
	}
	return false;
}

/**
 * Parse raw agent-browser argv using Node's native `util.parseArgs` without mutating caller operands.
 * Automatically honors `--` end-of-options so operands like `open -- --draft` stay literal.
 */
export function parseArgv(args: readonly string[]): ParsedArgv {
	const { tokens } = parseArgs({
		args: [...args],
		options: PARSE_OPTIONS,
		strict: false,
		allowPositionals: true,
		tokens: true,
	});

	let command: string | undefined;
	let subcommand: string | undefined;
	let commandIndex = -1;
	let isInspection = false;
	let explicitSession: string | undefined;
	let explicitJson = false;
	let explicitEngine: string | undefined;
	let explicitHeaded = false;
	let explicitBackground: boolean | undefined;
	let explicitAutoConnect = false;
	let explicitCloseAll = false;
	let bypassesFromOtherFlags = false;
	let screenshotPath: string | undefined;
	let evalTimeoutMs: number | undefined;
	let sawOptionTerminator = false;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token) {
			continue;
		}
		if (token.kind === "option-terminator") {
			sawOptionTerminator = true;
			continue;
		}
		if (token.kind === "positional") {
			if (command === undefined) {
				command = token.value;
				commandIndex = token.index;
			} else if (subcommand === undefined) {
				subcommand = token.value;
			}
			if (command === "screenshot" && token.index > commandIndex && screenshotPath === undefined) {
				screenshotPath = token.value.length > 0 ? token.value : undefined;
			}
			continue;
		}

		// `token.kind === "option"`
		const name = token.name;
		const value = typeof token.value === "string" ? token.value : undefined;

		if (name === "help" || name === "version") {
			isInspection = true;
			continue;
		}
		if (name === "all") {
			explicitCloseAll = true;
			continue;
		}
		if (
			name === "timeout" &&
			command === "eval" &&
			subcommand === undefined &&
			!sawOptionTerminator &&
			value !== undefined
		) {
			const ms = Number(value);
			evalTimeoutMs = Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
			continue;
		}

		// Handle both `--flag=false` inline values and optional separated `true`/`false` tokens.
		let boolEnabled = true;
		if (OPTIONAL_BOOL_FLAGS.has(name)) {
			const rawToken = args[token.index] ?? "";
			const eqIdx = rawToken.indexOf("=");
			if (eqIdx > 0) {
				boolEnabled = rawToken.slice(eqIdx + 1) !== "false";
			} else {
				const next = tokens[i + 1];
				if (next?.kind === "positional" && (next.value === "true" || next.value === "false")) {
					boolEnabled = next.value === "true";
					i += 1;
				}
			}
		}

		if (name === "json") {
			explicitJson = boolEnabled;
			continue;
		}
		if (name === "headed") {
			explicitHeaded = boolEnabled;
			continue;
		}
		if (name === "background") {
			explicitBackground = boolEnabled;
			continue;
		}
		if (name === "auto-connect") {
			explicitAutoConnect = boolEnabled;
			continue;
		}
		if (name === "no-auto-connect") {
			explicitAutoConnect = !boolEnabled;
			bypassesFromOtherFlags = true;
			continue;
		}
		if (name === "session" && value !== undefined) {
			explicitSession = value;
			bypassesFromOtherFlags = true;
			continue;
		}
		if (name === "engine" && value !== undefined) {
			explicitEngine = value;
			const lower = value.toLowerCase();
			if (lower !== "chrome" && lower !== "chromium") {
				bypassesFromOtherFlags = true;
			}
			continue;
		}
		// `wait --state <visible|hidden|...>` is a wait predicate, not launch storage state.
		if (name === "state" && command === "wait") {
			continue;
		}
		if (SHARED_HOST_BYPASS_FLAGS.has(name)) {
			bypassesFromOtherFlags = true;
		}
	}

	const bypassesSharedHost = bypassesFromOtherFlags || explicitHeaded || explicitAutoConnect;

	const isClose = command !== undefined && CLOSE_COMMANDS.has(command);
	const isCloseAll = isClose && explicitCloseAll;

	return {
		command,
		subcommand,
		commandIndex,
		isInspection,
		isStatelessLocal: isStatelessLocalCommand(command, subcommand),
		isClose,
		isCloseAll,
		explicitSession,
		explicitJson,
		explicitEngine,
		explicitHeaded,
		explicitBackground,
		bypassesSharedHost,
		bypassesProfileDefault: bypassesSharedHost,
		screenshotPath,
		evalTimeoutMs,
	};
}
