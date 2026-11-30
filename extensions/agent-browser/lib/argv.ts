/** Global flags in agent-browser 0.45+ that consume the next argv token as a value. */
const GLOBAL_VALUE_FLAGS = new Set([
	"--session",
	"--namespace",
	"--profile",
	"--state",
	"--cdp",
	"--cdp-headers",
	"--executable-path",
	"--extension",
	"--args",
	"--user-agent",
	"--proxy",
	"--proxy-bypass",
	"--provider",
	"-p",
	"--device",
	"--color-scheme",
	"--download-path",
	"--allowed-domains",
	"--engine",
	"--init-script",
	"--idle-timeout",
	"--config",
	"--session-name",
	"--restore",
	"--restore-save",
	"--restore-check-url",
	"--restore-check-text",
	"--restore-check-selector",
	"--capture",
	"--enable",
	"--ca-cert",
]);

/** Global boolean flags that may optionally take a separated `true` or `false` token. */
const GLOBAL_OPTIONAL_BOOL_FLAGS = new Set([
	"--headed",
	"--auto-connect",
	"--no-auto-connect",
	"--ignore-https-errors",
	"--allow-file-access",
	"--hide-scrollbars",
	"--webgpu",
	"--no-webmcp",
	"--pin-tab",
	"--relaunch",
]);

/** Global flags that signal the caller wants custom browser launch/attach semantics, bypassing shared host. */
const SHARED_HOST_BYPASS_FLAGS = new Set([
	"--session",
	"--namespace",
	"--profile",
	"--state",
	"--cdp",
	"--cdp-headers",
	"--auto-connect",
	"--no-auto-connect",
	"--allowed-domains",
	"--provider",
	"-p",
	"--device",
	"--config",
	"--extension",
	"--proxy",
	"--proxy-bypass",
	"--ignore-https-errors",
	"--allow-file-access",
	"--ca-cert",
	"--init-script",
	"--user-agent",
	"--args",
	"--restore",
	"--session-name",
	"--executable-path",
]);

const INSPECTION_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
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
	readonly bypassesSharedHost: boolean;
	readonly bypassesProfileDefault: boolean;
	readonly screenshotPath: string | undefined;
}

function splitFlagToken(token: string): { flag: string; inlineValue: string | undefined } {
	const eq = token.indexOf("=");
	if (eq <= 0) {
		return { flag: token, inlineValue: undefined };
	}
	return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
}

function isCommandWaitState(command: string | undefined, flag: string): boolean {
	return command === "wait" && flag === "--state";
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

function extractScreenshotPath(args: readonly string[], commandIndex: number): string | undefined {
	const VALUE_OPTS = new Set(["--selector", "-s", "--format", "--quality", "--clip"]);
	let endOfOptions = false;
	for (let i = commandIndex + 1; i < args.length; i++) {
		const token = args[i] ?? "";
		if (!endOfOptions && token === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && token.startsWith("-")) {
			const { flag, inlineValue } = splitFlagToken(token);
			if (inlineValue === undefined && (VALUE_OPTS.has(flag) || GLOBAL_VALUE_FLAGS.has(flag))) {
				i += 1;
			}
			continue;
		}
		return token.length > 0 ? token : undefined;
	}
	return undefined;
}

/**
 * Parse raw agent-browser argv faithfully without mutating caller operands.
 * Stops flag scanning at `--` so operands like `open -- --draft` stay literal.
 */
export function parseArgv(args: readonly string[]): ParsedArgv {
	let command: string | undefined;
	let subcommand: string | undefined;
	let commandIndex = -1;
	let isInspection = false;
	let explicitSession: string | undefined;
	let explicitJson = false;
	let explicitEngine: string | undefined;
	let explicitHeaded = false;
	let bypassesSharedHost = false;
	let bypassesProfileDefault = false;
	let isCloseAll = false;
	let afterEndOfOptions = false;

	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (afterEndOfOptions) {
			if (command === undefined) {
				command = token;
				commandIndex = i;
			} else if (subcommand === undefined) {
				subcommand = token;
			}
			continue;
		}
		if (token === "--") {
			afterEndOfOptions = true;
			continue;
		}
		if (token.startsWith("-")) {
			const { flag, inlineValue } = splitFlagToken(token);
			if (INSPECTION_FLAGS.has(flag)) {
				isInspection = true;
				continue;
			}
			if (flag === "--json") {
				explicitJson = inlineValue !== "false";
				continue;
			}
			if (flag === "--all" && command !== undefined && CLOSE_COMMANDS.has(command)) {
				isCloseAll = true;
				continue;
			}
			if (GLOBAL_VALUE_FLAGS.has(flag) && !isCommandWaitState(command, flag)) {
				let value = inlineValue;
				if (value === undefined && i + 1 < args.length) {
					value = args[i + 1];
					i += 1;
				}
				if (flag === "--session" && value !== undefined && value.length > 0) {
					explicitSession = value;
				}
				if (flag === "--engine" && value !== undefined && value.length > 0) {
					explicitEngine = value.toLowerCase();
					if (explicitEngine !== "chrome") {
						bypassesSharedHost = true;
						bypassesProfileDefault = true;
					}
				}
				if (SHARED_HOST_BYPASS_FLAGS.has(flag)) {
					bypassesSharedHost = true;
				}
				if (
					flag === "--session" ||
					flag === "--profile" ||
					flag === "--state" ||
					flag === "--allowed-domains" ||
					flag === "--cdp" ||
					flag === "--provider" ||
					flag === "-p" ||
					flag === "--device"
				) {
					bypassesProfileDefault = true;
				}
				continue;
			}
			if (GLOBAL_OPTIONAL_BOOL_FLAGS.has(flag)) {
				let boolVal = true;
				if (inlineValue !== undefined) {
					boolVal = inlineValue !== "false";
				} else if (i + 1 < args.length && (args[i + 1] === "true" || args[i + 1] === "false")) {
					boolVal = args[i + 1] === "true";
					i += 1;
				}
				if (flag === "--headed") {
					explicitHeaded = boolVal;
					if (boolVal) {
						bypassesSharedHost = true;
					}
				}
				if (SHARED_HOST_BYPASS_FLAGS.has(flag) && boolVal) {
					bypassesSharedHost = true;
				}
				if (flag === "--auto-connect" && boolVal) {
					bypassesProfileDefault = true;
				}
				continue;
			}
			continue;
		}
		if (command === undefined) {
			command = token;
			commandIndex = i;
		} else if (subcommand === undefined) {
			subcommand = token;
		}
	}

	const isClose = command !== undefined && CLOSE_COMMANDS.has(command);
	const isStatelessLocal = isStatelessLocalCommand(command, subcommand);
	const screenshotPath =
		command === "screenshot" && commandIndex >= 0
			? extractScreenshotPath(args, commandIndex)
			: undefined;

	return {
		command,
		subcommand,
		commandIndex,
		isInspection,
		isStatelessLocal,
		isClose,
		isCloseAll,
		explicitSession,
		explicitJson,
		explicitEngine,
		explicitHeaded,
		bypassesSharedHost,
		bypassesProfileDefault,
		screenshotPath,
	};
}
