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
	resolveSecretValue,
	resolveWorkingDirectory,
	safeProcessCwd,
	setConfigKey,
} from "./lib/config.js";
import { inspectSharedHostStatus, openSharedAuthWindow } from "./lib/shared-browser.js";

function printHelp(): void {
	console.log(`pi-agent-browser (config & shared-auth CLI)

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

function runKeysCommand(rest: readonly string[]): number {
	const { values } = parseArgs({
		args: [...rest],
		options: {
			json: { type: "boolean", default: false },
		},
		strict: true,
	});
	if (values.json) {
		console.log(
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
	console.log(formatConfigKeysReference());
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

function loadCliConfig(): {
	readonly config: ReturnType<typeof loadConfig>;
	readonly liveCwd: string | undefined;
} {
	const liveCwd = safeProcessCwd();
	const config =
		liveCwd !== undefined ? loadConfig({ cwd: liveCwd, isProjectTrusted: true }) : loadConfig();
	return { config, liveCwd };
}

async function runAuthCommand(rest: readonly string[]): Promise<number> {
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
		printHelp();
		return 0;
	}
	const { config, liveCwd } = loadCliConfig();
	const url = positionals[0];
	const profile = values.profile;
	const res = await openSharedAuthWindow({
		config: config.browser,
		...(profile !== undefined && profile.length > 0 ? { profileOverride: profile } : {}),
		...(url !== undefined && url.length > 0 ? { url } : {}),
		headless: values.headless,
		cwd: resolveWorkingDirectory(liveCwd),
	});
	console.log(formatCliAuthOutput(res, profile));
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

async function runStatusCommand(rest: readonly string[]): Promise<number> {
	const { values } = parseArgs({
		args: [...rest],
		options: {
			profile: { type: "string" },
			json: { type: "boolean", default: false },
		},
		strict: true,
	});
	const { config } = loadCliConfig();
	const host = await inspectSharedHostStatus(config.browser, values.profile);
	const exaConfigured = Boolean(resolveSecretValue(config.webSearch.exaApiKey, "EXA_API_KEY"));
	const braveConfigured = Boolean(
		resolveSecretValue(config.webSearch.braveApiKey, "BRAVE_API_KEY"),
	);
	const payload = {
		...formatRedactedConfig(config),
		sharedBrowser: host,
		credentials: { exa: exaConfigured, brave: braveConfigured },
	};
	if (values.json) {
		console.log(JSON.stringify(payload, null, 2));
		return 0;
	}
	const hostStatus = formatSharedHostStatus(host);
	console.log(`Browser mode:      ${config.browser.mode}`);
	console.log(`Shared browser:    ${hostStatus}`);
	console.log(`Shared profile:    ${host.profileDir} (${host.profileLabel})`);
	console.log(`Browser binary:    ${host.executablePath ?? "(agent-browser default)"}`);
	console.log(
		`Web search:        ${config.webSearch.enabled ? `enabled (default: ${config.webSearch.preferredProvider}/${config.webSearch.defaultSearchType})` : "disabled"}`,
	);
	console.log(`Exa API key:       ${exaConfigured ? "configured" : "not set"}`);
	console.log(`Brave API key:     ${braveConfigured ? "configured" : "not set"}`);
	console.log(
		`Config sources:    ${config.sources.length > 0 ? config.sources.join(", ") : "(defaults)"}`,
	);
	return 0;
}

function runSetUnsetCommand(subcommand: "set" | "unset", rest: readonly string[]): number {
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
		console.error(
			`Usage: pi-agent-browser ${subcommand} <key>${subcommand === "set" ? " <value>" : ""} [--project]`,
		);
		return 2;
	}
	let targetPath = getGlobalConfigPath();
	if (values.project) {
		const liveCwd = safeProcessCwd();
		if (liveCwd === undefined) {
			console.error("Current working directory does not exist; cannot modify --project config.");
			return 1;
		}
		targetPath = getProjectConfigPath(liveCwd);
	}
	if (subcommand === "unset") {
		setConfigKey(targetPath, key, undefined);
		console.log(`Unset ${key} in ${targetPath}`);
		return 0;
	}
	const rawValue = positionals[1];
	if (rawValue === undefined) {
		console.error(`Usage: pi-agent-browser set <key> <value> [--project]`);
		return 2;
	}
	setConfigKey(targetPath, key, parseConfigCliValue(key, rawValue));
	console.log(`Set ${key} in ${targetPath}`);
	return 0;
}

const HELP_SUBCOMMANDS = new Set(["--help", "-h", "help"]);

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (subcommand === undefined || subcommand.length === 0 || HELP_SUBCOMMANDS.has(subcommand)) {
		printHelp();
		return 0;
	}

	if (subcommand === "auth") {
		return runAuthCommand(rest);
	}
	if (subcommand === "status") {
		return runStatusCommand(rest);
	}
	if (subcommand === "keys") {
		return runKeysCommand(rest);
	}
	if (subcommand === "set" || subcommand === "unset") {
		return runSetUnsetCommand(subcommand, rest);
	}

	console.error(`Unknown subcommand "${subcommand}". Run with --help for usage.`);
	return 2;
}
