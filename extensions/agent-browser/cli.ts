import { parseArgs } from "node:util";
import {
	CONFIG_KEY_SPECS,
	CONFIG_PRECEDENCE_LAYERS,
	CONFIG_SECRET_SYNTAX,
	expandHome,
	formatConfigKeysReference,
	formatRedactedConfig,
	getGlobalConfigPath,
	getProjectConfigPath,
	getSecretSourceState,
	isExistingDirectory,
	loadConfig,
	parseConfigCliValue,
	resolvePathSafe,
	resolveSecretValueAsync,
	resolveWorkingDirectory,
	safeProcessCwd,
	setConfigKey,
	unsetConfigKey,
} from "./lib/config.js";
import { reapWatchedHost } from "./lib/shared-reap.js";
import { authFollowUpCommand, quitBrowserHint } from "./lib/auth-messages.js";
import { inspectSharedHostStatus, openSharedAuthWindow } from "./lib/shared-profile-host.js";

export interface RunCliOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly log?: (line: string) => void;
	readonly error?: (line: string) => void;
}

interface CliRuntime {
	readonly env: NodeJS.ProcessEnv;
	readonly cwd: string | undefined;
	readonly log: (line: string) => void;
	readonly error: (line: string) => void;
}

class CliUsageError extends Error {}

function parseOrUsage<T>(run: () => T): T {
	try {
		return run();
	} catch (error) {
		throw new CliUsageError(error instanceof Error ? error.message : String(error));
	}
}

async function withUsage(
	runtime: CliRuntime,
	usage: string,
	run: () => Promise<number>,
): Promise<number> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof CliUsageError) {
			runtime.error(error.message);
			runtime.error(`Usage: ${usage}`);
			return 2;
		}
		throw error;
	}
}

function createCliRuntime(options: RunCliOptions): CliRuntime {
	return {
		env: options.env ?? process.env,
		cwd: options.cwd ?? safeProcessCwd(),
		log: options.log ?? ((line) => console.log(line)),
		error: options.error ?? ((line) => console.error(line)),
	};
}

function printHelp(log: (line: string) => void): void {
	log(`pi-agent-browser (config & shared-auth CLI)

Usage:
  ${SUBCOMMAND_USAGE.auth}
      Open the persistent shared browser in headed mode so you can sign in once
      (Touch ID / Okta / MFA). Pass --headless to return it to background mode.

  ${SUBCOMMAND_USAGE.status}
      Show resolved config (redacted), shared browser status, and search key status.

  ${SUBCOMMAND_USAGE.keys}
      List every supported config key (type, default, allowed values, env override/fallback),
      layer precedence (Pi project trust vs standalone CLI), and $ENV / !command secret syntax.

  ${SUBCOMMAND_USAGE.set}
      Validate and write a supported config key to global (or --project) config.

  ${SUBCOMMAND_USAGE.unset}
      Remove a supported config key from global (or --project) config.

  pi-agent-browser-doctor
      Check the installed agent-browser CLI, browser binary, config files, and environment health.

${formatConfigKeysReference()}
`);
}

function printSubcommandHelp(
	command: keyof typeof SUBCOMMAND_USAGE,
	log: (line: string) => void,
): void {
	log(`Usage: ${SUBCOMMAND_USAGE[command]}`);
}

function runKeysCommand(rest: readonly string[], runtime: CliRuntime): number {
	const { values } = parseOrUsage(() =>
		parseArgs({
			args: [...rest],
			options: {
				json: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
			strict: true,
		}),
	);
	if (values.help) {
		printSubcommandHelp("keys", runtime.log);
		return 0;
	}
	if (values.json) {
		runtime.log(
			JSON.stringify(
				{
					precedence: CONFIG_PRECEDENCE_LAYERS,
					secretSyntax: CONFIG_SECRET_SYNTAX,
					keys: CONFIG_KEY_SPECS,
				},
				null,
				2,
			),
		);
		return 0;
	}
	runtime.log(formatConfigKeysReference());
	return 0;
}

function formatCliAuthOutput(
	res: Awaited<ReturnType<typeof openSharedAuthWindow>>,
	profile: string | undefined,
	mode: Awaited<ReturnType<typeof loadConfig>>["browser"]["mode"],
): string {
	if (!res.headed) {
		if (res.alreadyHeadless === true) {
			return `Shared browser (${res.hostSession}) is already in headless mode.\n  Profile: ${res.profileDir}`;
		}
		return `Switched shared browser (${res.hostSession}) back to headless mode.\n  Profile: ${res.profileDir}`;
	}
	const urlLine = res.url !== undefined && res.url.length > 0 ? `\n  URL:     ${res.url}` : "";
	const followUp = authFollowUpCommand("cli", profile);
	const quit = quitBrowserHint();
	const reuse =
		mode === "shared"
			? ` so every Pi agent reuses these logins`
			: `; logins stay saved for shared mode only, and browser.mode is "${mode}" so regular calls will not use them unless you switch to shared mode or pass a shared profile`;
	if (res.cleanAuth) {
		return `Opened clean sign-in browser (no remote debugging / automation flags)\n  Profile: ${res.profileDir}${urlLine}\n\nSign in once (Google, GitHub, WorkOS, etc.), then ${quit} or run \`${followUp}\` when done${reuse}.`;
	}
	return `Opened delegated sign-in browser via agent-browser (${res.hostSession}; CDP + mock keychain, so Google Sign-In may reject it)\n  Profile: ${res.profileDir}${urlLine}\n\nUse an unconfined local Brave/Chrome/Chromium with browser.idleTimeoutMs=0 and no proxy auth for clean real-keychain sign-in.\nRun \`${followUp}\` when you want to switch it back to background mode.`;
}

function loadCliConfig(runtime: CliRuntime): {
	readonly config: ReturnType<typeof loadConfig>;
	readonly liveCwd: string | undefined;
} {
	const liveCwd = runtime.cwd;
	const config =
		liveCwd !== undefined
			? loadConfig({ cwd: liveCwd, isProjectTrusted: true, env: runtime.env })
			: loadConfig({ env: runtime.env });
	return { config, liveCwd };
}

function parseProfileOption(raw: string | undefined): string | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new CliUsageError("--profile requires a non-empty profile name.");
	}
	return trimmed;
}

async function runAuthCommand(rest: readonly string[], runtime: CliRuntime): Promise<number> {
	const { values, positionals } = parseOrUsage(() =>
		parseArgs({
			args: [...rest],
			options: {
				profile: { type: "string" },
				headless: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
			allowPositionals: true,
			strict: true,
		}),
	);
	if (values.help) {
		printSubcommandHelp("auth", runtime.log);
		return 0;
	}
	if (positionals.length > 1) {
		throw new CliUsageError("auth accepts at most one URL argument.");
	}
	const profile = parseProfileOption(values.profile);
	const { config, liveCwd } = loadCliConfig(runtime);
	const url = positionals[0];
	const res = await openSharedAuthWindow({
		config: config.browser,
		...(profile !== undefined ? { profileOverride: profile } : {}),
		...(url !== undefined && url.length > 0 ? { url } : {}),
		headless: values.headless,
		cwd: resolveWorkingDirectory(liveCwd),
		env: runtime.env,
		authSurface: "cli",
	});
	runtime.log(formatCliAuthOutput(res, profile, config.browser.mode));
	return 0;
}

function formatSharedHostStatus(
	host: Awaited<ReturnType<typeof inspectSharedHostStatus>>,
	profile: string | undefined,
): string {
	let auth: string | undefined;
	const followUp = authFollowUpCommand("cli", profile);
	const quit = quitBrowserHint();
	if (host.authWindowPid !== undefined) {
		auth = `sign-in window open (PID ${host.authWindowPid}; ${quit} or run \`${followUp}\` when done)`;
	} else if (host.unverifiedAuthWindowPid !== undefined) {
		auth = `sign-in marker present (PID ${host.unverifiedAuthWindowPid}; process identity could not be verified)`;
	} else if (host.headedHoldMarkerPath !== undefined) {
		const pid = host.headedHoldPid !== undefined ? ` (PID ${host.headedHoldPid})` : "";
		auth = `headed sign-in hold active${pid}; run \`${followUp}\` when done`;
	}
	if (host.unverifiedHostPid !== undefined) {
		const warning = `host marker present (PID ${host.unverifiedHostPid}; process identity could not be verified)`;
		return auth === undefined ? warning : `${auth}; ${warning}`;
	}
	if (auth !== undefined) {
		return auth;
	}
	if (host.running && host.port !== undefined) {
		return `running (CDP port ${host.port})`;
	}
	if (host.hostPid !== undefined) {
		return `running (PID ${host.hostPid}; CDP endpoint unavailable)`;
	}
	return "stopped (starts on first call)";
}

function formatSecretStatus(state: ReturnType<typeof getSecretSourceState>): string {
	if (state.resolved) {
		return "configured";
	}
	if (state.configured) {
		return `configured (unresolved: ${state.problem ?? "secret source did not resolve"})`;
	}
	return "not set";
}

async function runStatusCommand(rest: readonly string[], runtime: CliRuntime): Promise<number> {
	const { values } = parseOrUsage(() =>
		parseArgs({
			args: [...rest],
			options: {
				profile: { type: "string" },
				json: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
			strict: true,
		}),
	);
	if (values.help) {
		printSubcommandHelp("status", runtime.log);
		return 0;
	}
	const profile = parseProfileOption(values.profile);
	const { config, liveCwd } = loadCliConfig(runtime);
	const configuredExecutable = config.browser.executablePath?.trim();
	const hostBrowserConfig =
		configuredExecutable !== undefined && configuredExecutable.length > 0
			? {
					...config.browser,
					executablePath: resolvePathSafe(
						expandHome(configuredExecutable, runtime.env),
						resolveWorkingDirectory(liveCwd),
					),
				}
			: config.browser;
	const host = await inspectSharedHostStatus(hostBrowserConfig, profile, runtime.env);
	await Promise.all([
		resolveSecretValueAsync(config.webSearch.exaApiKey, "EXA_API_KEY", runtime.env),
		resolveSecretValueAsync(config.webSearch.braveApiKey, "BRAVE_API_KEY", runtime.env),
	]);
	const exaState = getSecretSourceState(config.webSearch.exaApiKey, "EXA_API_KEY", runtime.env);
	const braveState = getSecretSourceState(
		config.webSearch.braveApiKey,
		"BRAVE_API_KEY",
		runtime.env,
	);
	const payload = {
		...formatRedactedConfig(config),
		sharedBrowser: host,
		credentials: { exa: exaState.resolved, brave: braveState.resolved },
		credentialStates: { exa: exaState, brave: braveState },
	};
	if (values.json) {
		runtime.log(JSON.stringify(payload, null, 2));
		return 0;
	}
	for (const error of config.errors) {
		runtime.log(`Config error:      Malformed config file ${error.path}: ${error.message}`);
	}
	const hostStatus = formatSharedHostStatus(
		host,
		profile ?? (host.profileSource === "named" ? host.profileLabel : undefined),
	);
	runtime.log(`Browser mode:      ${config.browser.mode}`);
	runtime.log(`Shared browser:    ${hostStatus}`);
	runtime.log(`Shared profile:    ${host.profileDir} (${host.profileLabel})`);
	runtime.log(`Browser binary:    ${host.executablePath ?? "(agent-browser default)"}`);
	runtime.log(
		`Web search:        ${config.webSearch.enabled ? `enabled (preferred: ${config.webSearch.preferredProvider}; Exa search type: ${config.webSearch.defaultSearchType})` : "disabled"}`,
	);
	runtime.log(`Exa API key:       ${formatSecretStatus(exaState)}`);
	runtime.log(`Brave API key:     ${formatSecretStatus(braveState)}`);
	runtime.log(
		`Config sources:    ${config.sources.length > 0 ? config.sources.join(", ") : "(defaults)"}`,
	);
	return 0;
}

function runSetUnsetCommand(
	subcommand: "set" | "unset",
	rest: readonly string[],
	runtime: CliRuntime,
): number {
	const { values, positionals } = parseOrUsage(() =>
		parseArgs({
			args: [...rest],
			options: {
				project: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
			allowPositionals: true,
			strict: true,
		}),
	);
	if (values.help) {
		printSubcommandHelp(subcommand, runtime.log);
		return 0;
	}
	if (subcommand === "set" && positionals.length !== 2) {
		throw new CliUsageError("set requires exactly <key> <value>.");
	}
	if (subcommand === "unset" && positionals.length !== 1) {
		throw new CliUsageError("unset requires exactly <key>.");
	}
	const key = positionals[0];
	if (key === undefined || key.trim().length === 0) {
		throw new CliUsageError(`${subcommand} requires a non-empty key.`);
	}
	let targetPath = getGlobalConfigPath(runtime.env);
	if (values.project) {
		const liveCwd = runtime.cwd;
		if (liveCwd === undefined || !isExistingDirectory(liveCwd)) {
			runtime.error("Current working directory does not exist; cannot modify --project config.");
			return 1;
		}
		targetPath = getProjectConfigPath(liveCwd);
	}
	if (subcommand === "unset") {
		unsetConfigKey(targetPath, key);
		runtime.log(`Unset ${key} in ${targetPath}`);
		return 0;
	}
	const rawValue = positionals[1];
	if (rawValue === undefined) {
		throw new CliUsageError("set requires exactly <key> <value>.");
	}
	setConfigKey(targetPath, key, parseConfigCliValue(key, rawValue));
	runtime.log(`Set ${key} in ${targetPath}`);
	return 0;
}

const SUBCOMMAND_USAGE = {
	auth: "pi-agent-browser auth [url] [--profile <name>] [--headless]",
	status: "pi-agent-browser status [--profile <name>] [--json]",
	keys: "pi-agent-browser keys [--json]",
	set: "pi-agent-browser set <key> <value> [--project]",
	unset: "pi-agent-browser unset <key> [--project]",
};

export async function runCli(
	argv: readonly string[] = process.argv.slice(2),
	options: RunCliOptions = {},
): Promise<number> {
	const runtime = createCliRuntime(options);
	const [subcommand, ...rest] = argv;
	switch (subcommand) {
		case undefined:
		case "":
		case "help":
		case "--help":
		case "-h":
			printHelp(runtime.log);
			return 0;
		case "_reap-host":
			return runReaper(rest, runtime);
		case "auth":
			return withUsage(runtime, SUBCOMMAND_USAGE.auth, () => runAuthCommand(rest, runtime));
		case "status":
			return withUsage(runtime, SUBCOMMAND_USAGE.status, () => runStatusCommand(rest, runtime));
		case "keys":
			return withUsage(runtime, SUBCOMMAND_USAGE.keys, async () => runKeysCommand(rest, runtime));
		case "set":
		case "unset":
			return withUsage(runtime, SUBCOMMAND_USAGE[subcommand], async () =>
				runSetUnsetCommand(subcommand, rest, runtime),
			);
		default:
			runtime.error(`Unknown subcommand "${subcommand}". Run with --help for usage.`);
			return 2;
	}
}

async function runReaper(rest: readonly string[], runtime: CliRuntime): Promise<number> {
	const [profileDir, hostSession] = rest;
	if (profileDir === undefined || hostSession === undefined) {
		return 2;
	}
	const done = await reapWatchedHost(
		{ profileDir, hostSession },
		resolveWorkingDirectory(runtime.cwd),
		runtime.env,
	);
	return done ? 0 : 1;
}
