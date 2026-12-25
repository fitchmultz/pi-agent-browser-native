import { parseArgs } from "node:util";
import {
	CONFIG_KEY_SPECS,
	CONFIG_PRECEDENCE_LAYERS,
	CONFIG_SECRET_SYNTAX,
	formatConfigKeysReference,
	formatRedactedConfig,
	getGlobalConfigPath,
	getProjectConfigPath,
	loadConfig,
	parseConfigCliValue,
	resolveSecretValueAsync,
	resolveWorkingDirectory,
	safeProcessCwd,
	setConfigKey,
} from "./lib/config.js";
import { reapWatchedHost } from "./lib/shared-reap.js";
import { inspectSharedHostStatus, openSharedAuthWindow } from "./lib/shared-browser.js";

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
  pi-agent-browser auth [url] [--profile <name>] [--headless]
      Open the persistent shared browser in headed mode so you can sign in once
      (Touch ID / Okta / MFA). Pass --headless to return it to background mode.

  pi-agent-browser status [--profile <name>] [--json]
      Show resolved config (redacted), shared browser status, and search key status.

  pi-agent-browser keys [--json]
      List every supported config key (type, default, allowed values, env override/fallback),
      layer precedence (Pi project trust vs standalone CLI), and $ENV / !command secret syntax.

  pi-agent-browser set <key> <value> [--project]
      Validate and write a supported config key to global (or --project) config.

  pi-agent-browser unset <key> [--project]
      Remove a supported config key from global (or --project) config.

${formatConfigKeysReference()}
`);
}

function runKeysCommand(rest: readonly string[], runtime: CliRuntime): number {
	const { values } = parseArgs({
		args: [...rest],
		options: {
			json: { type: "boolean", default: false },
		},
		strict: true,
	});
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
): string {
	if (!res.headed) {
		return `Switched shared browser (${res.hostSession}) back to headless mode.\n  Profile: ${res.profileDir}`;
	}
	const profileFlag = profile !== undefined && profile.length > 0 ? ` --profile ${profile}` : "";
	const urlLine = res.url !== undefined && res.url.length > 0 ? `\n  URL:     ${res.url}` : "";
	if (res.cleanAuth) {
		return `Opened clean sign-in browser (no remote debugging / automation flags)\n  Profile: ${res.profileDir}${urlLine}\n\nSign in once (Google, GitHub, WorkOS, etc.)—quit the browser (Cmd+Q) or run \`pi-agent-browser auth${profileFlag} --headless\` when done so every Pi agent reuses these logins.`;
	}
	return `Opened delegated sign-in browser via agent-browser (${res.hostSession}; CDP + mock keychain—not the no-CDP clean sign-in window, so Google Sign-In may reject it)\n  Profile: ${res.profileDir}${urlLine}\n\nUse an unconfined local Brave/Chrome/Chromium with browser.idleTimeoutMs=0 and no proxy auth for clean real-keychain sign-in.\nRun \`pi-agent-browser auth${profileFlag} --headless\` when you want to switch it back to background mode.`;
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

async function runAuthCommand(rest: readonly string[], runtime: CliRuntime): Promise<number> {
	const { values, positionals } = parseArgs({
		args: [...rest],
		options: {
			profile: { type: "string" },
			headless: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
		allowPositionals: true,
		strict: true,
	});
	if (values.help) {
		printHelp(runtime.log);
		return 0;
	}
	const { config, liveCwd } = loadCliConfig(runtime);
	const url = positionals[0];
	const profile = values.profile;
	const res = await openSharedAuthWindow({
		config: config.browser,
		...(profile !== undefined && profile.length > 0 ? { profileOverride: profile } : {}),
		...(url !== undefined && url.length > 0 ? { url } : {}),
		headless: values.headless,
		cwd: resolveWorkingDirectory(liveCwd),
		env: runtime.env,
	});
	runtime.log(formatCliAuthOutput(res, profile));
	return 0;
}

function formatSharedHostStatus(host: Awaited<ReturnType<typeof inspectSharedHostStatus>>): string {
	let auth: string | undefined;
	if (host.authWindowPid !== undefined) {
		auth = `sign-in window open (PID ${host.authWindowPid}; quit or run /browser-auth --headless when done)`;
	} else if (host.unverifiedAuthWindowPid !== undefined) {
		auth = `sign-in marker present (PID ${host.unverifiedAuthWindowPid}; process identity could not be verified)`;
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

async function runStatusCommand(rest: readonly string[], runtime: CliRuntime): Promise<number> {
	const { values } = parseArgs({
		args: [...rest],
		options: {
			profile: { type: "string" },
			json: { type: "boolean", default: false },
		},
		strict: true,
	});
	const { config } = loadCliConfig(runtime);
	const host = await inspectSharedHostStatus(config.browser, values.profile, runtime.env);
	const [exaKey, braveKey] = await Promise.all([
		resolveSecretValueAsync(config.webSearch.exaApiKey, "EXA_API_KEY", runtime.env),
		resolveSecretValueAsync(config.webSearch.braveApiKey, "BRAVE_API_KEY", runtime.env),
	]);
	const exaConfigured = Boolean(exaKey);
	const braveConfigured = Boolean(braveKey);
	const payload = {
		...formatRedactedConfig(config),
		sharedBrowser: host,
		credentials: { exa: exaConfigured, brave: braveConfigured },
	};
	if (values.json) {
		runtime.log(JSON.stringify(payload, null, 2));
		return 0;
	}
	const hostStatus = formatSharedHostStatus(host);
	runtime.log(`Browser mode:      ${config.browser.mode}`);
	runtime.log(`Shared browser:    ${hostStatus}`);
	runtime.log(`Shared profile:    ${host.profileDir} (${host.profileLabel})`);
	runtime.log(`Browser binary:    ${host.executablePath ?? "(agent-browser default)"}`);
	runtime.log(
		`Web search:        ${config.webSearch.enabled ? `enabled (preferred: ${config.webSearch.preferredProvider}; Exa search type: ${config.webSearch.defaultSearchType})` : "disabled"}`,
	);
	runtime.log(`Exa API key:       ${exaConfigured ? "configured" : "not set"}`);
	runtime.log(`Brave API key:     ${braveConfigured ? "configured" : "not set"}`);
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
	const { values, positionals } = parseArgs({
		args: [...rest],
		options: {
			project: { type: "boolean", default: false },
		},
		allowPositionals: true,
		strict: true,
	});
	const key = positionals[0];
	if (key === undefined || key.length === 0) {
		runtime.error(
			`Usage: pi-agent-browser ${subcommand} <key>${subcommand === "set" ? " <value>" : ""} [--project]`,
		);
		return 2;
	}
	let targetPath = getGlobalConfigPath(runtime.env);
	if (values.project) {
		const liveCwd = runtime.cwd;
		if (liveCwd === undefined) {
			runtime.error("Current working directory does not exist; cannot modify --project config.");
			return 1;
		}
		targetPath = getProjectConfigPath(liveCwd);
	}
	if (subcommand === "unset") {
		setConfigKey(targetPath, key, undefined);
		runtime.log(`Unset ${key} in ${targetPath}`);
		return 0;
	}
	const rawValue = positionals[1];
	if (rawValue === undefined) {
		runtime.error(`Usage: pi-agent-browser set <key> <value> [--project]`);
		return 2;
	}
	setConfigKey(targetPath, key, parseConfigCliValue(key, rawValue));
	runtime.log(`Set ${key} in ${targetPath}`);
	return 0;
}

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
			return runAuthCommand(rest, runtime);
		case "status":
			return runStatusCommand(rest, runtime);
		case "keys":
			return runKeysCommand(rest, runtime);
		case "set":
		case "unset":
			return runSetUnsetCommand(subcommand, rest, runtime);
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
