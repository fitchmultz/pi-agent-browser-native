import { parseArgs } from "node:util";
import {
	formatRedactedConfig,
	getGlobalConfigPath,
	getProjectConfigPath,
	loadConfig,
	resolveSecretValue,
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

  pi-agent-browser set <key> <value> [--project]
      Set a config key (e.g. browser.mode, browser.sharedProfile, browser.executablePath,
      webSearch.defaultSearchType, webSearch.exaApiKey, webSearch.enabled).

  pi-agent-browser unset <key> [--project]
      Remove a config key from global (or --project) config.
`);
}

function parseTypedValue(key: string, raw: string): unknown {
	if (key === "webSearch.enabled") {
		if (raw === "true") {
			return true;
		}
		if (raw === "false") {
			return false;
		}
		throw new Error(`${key} must be "true" or "false".`);
	}
	if (key === "browser.idleTimeoutMs") {
		const n = Number(raw);
		if (!Number.isFinite(n) || n < 0) {
			throw new Error(`${key} must be a non-negative number of milliseconds.`);
		}
		return Math.floor(n);
	}
	return raw;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		printHelp();
		return 0;
	}

	if (subcommand === "auth") {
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
		const config = loadConfig({ cwd: process.cwd(), isProjectTrusted: true });
		const url = positionals[0];
		const res = await openSharedAuthWindow({
			config: config.browser,
			...(values.profile ? { profileOverride: values.profile } : {}),
			...(url ? { url } : {}),
			headless: values.headless,
			cwd: process.cwd(),
		});
		if (res.headed) {
			const profileFlag = values.profile ? ` --profile ${values.profile}` : "";
			const urlLine = res.url ? `\n  URL:     ${res.url}` : "";
			if (res.cleanAuth) {
				console.log(
					`Opened clean sign-in browser (no remote debugging / automation flags)\n  Profile: ${res.profileDir}${urlLine}\n\nSign in once (Google, GitHub, WorkOS, etc.)—quit the browser (Cmd+Q) or run \`pi-agent-browser auth${profileFlag} --headless\` when done so every Pi agent reuses these logins.`,
				);
			} else {
				console.log(
					`Opened headed shared browser (${res.hostSession})\n  Profile: ${res.profileDir}${urlLine}\n\nSign in once here—every Pi agent and subagent shares this persistent profile.\nRun \`pi-agent-browser auth${profileFlag} --headless\` when you want to switch it back to background mode.`,
				);
			}
		} else {
			console.log(
				`Switched shared browser (${res.hostSession}) back to headless mode.\n  Profile: ${res.profileDir}`,
			);
		}
		return 0;
	}

	if (subcommand === "status") {
		const { values } = parseArgs({
			args: [...rest],
			options: {
				profile: { type: "string" },
				json: { type: "boolean", default: false },
			},
			strict: true,
		});
		const config = loadConfig({ cwd: process.cwd(), isProjectTrusted: true });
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
		} else {
			const sharedStatus = host.authWindowPid
				? `sign-in window open (PID ${host.authWindowPid}; quit or run /browser-auth --headless when done)`
				: host.running
					? `running (CDP port ${host.port})`
					: "stopped (starts on first call)";
			console.log(`Browser mode:      ${config.browser.mode}`);
			console.log(`Shared browser:    ${sharedStatus}`);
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
		}
		return 0;
	}

	if (subcommand === "set" || subcommand === "unset") {
		const { values, positionals } = parseArgs({
			args: [...rest],
			options: {
				project: { type: "boolean", default: false },
			},
			allowPositionals: true,
			strict: true,
		});
		const key = positionals[0];
		if (!key) {
			console.error(
				`Usage: pi-agent-browser ${subcommand} <key>${subcommand === "set" ? " <value>" : ""} [--project]`,
			);
			return 2;
		}
		const targetPath = values.project ? getProjectConfigPath(process.cwd()) : getGlobalConfigPath();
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
		setConfigKey(targetPath, key, parseTypedValue(key, rawValue));
		console.log(`Set ${key} in ${targetPath}`);
		return 0;
	}

	console.error(`Unknown subcommand "${subcommand}". Run with --help for usage.`);
	return 2;
}
