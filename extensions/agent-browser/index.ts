import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createBrowserTool, type BrowserToolRuntime } from "./lib/browser-tool.js";
import { loadConfig } from "./lib/config.js";
import { runAgentBrowser } from "./lib/process.js";
import { openSharedAuthWindow } from "./lib/shared-browser.js";
import {
	createWebSearchTool,
	hasConfiguredSearchProvider,
	type WebSearchToolOptions,
} from "./lib/web-search-tool.js";

function parseAuthCommandArgs(raw: string): {
	readonly url?: string;
	readonly profile?: string;
	readonly headless: boolean;
} {
	const tokens = raw
		.trim()
		.split(/\s+/u)
		.filter((t) => t.length > 0);
	let url: string | undefined;
	let profile: string | undefined;
	let headless = false;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token === "--headless") {
			headless = true;
		} else if (token === "--profile" && i + 1 < tokens.length) {
			profile = tokens[i + 1];
			i += 1;
		} else if (token.startsWith("--profile=")) {
			profile = token.slice("--profile=".length);
		} else if (!token.startsWith("-") && url === undefined) {
			url = token;
		}
	}
	return {
		...(url ? { url } : {}),
		...(profile ? { profile } : {}),
		headless,
	};
}

export interface AgentBrowserExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly webSearch?: WebSearchToolOptions;
}

export default function agentBrowserExtension(
	pi: ExtensionAPI,
	options: AgentBrowserExtensionOptions = {},
): void {
	const env = options.env ?? process.env;
	const runtime: BrowserToolRuntime = {
		freshSessions: new Set<string>(),
	};

	pi.registerTool(createBrowserTool(pi, runtime));

	let webSearchRegistered = false;
	const maybeRegisterWebSearch = (cwd: string, isProjectTrusted: boolean): void => {
		if (webSearchRegistered) {
			return;
		}
		const config = loadConfig({ cwd, isProjectTrusted, env });
		if (hasConfiguredSearchProvider(config.webSearch, env)) {
			pi.registerTool(createWebSearchTool({ env, ...options.webSearch }));
			webSearchRegistered = true;
		}
	};

	maybeRegisterWebSearch(process.cwd(), false);

	pi.on("session_start", (_event, ctx) => {
		maybeRegisterWebSearch(
			ctx.cwd,
			typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
		);
	});

	pi.registerCommand("browser-auth", {
		description:
			"Open the shared persistent browser in headed mode to sign in once for all agents (`/browser-auth [url] [--profile <name>] [--headless]`).",
		async handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
			const parsed = parseAuthCommandArgs(args);
			const config = loadConfig({
				cwd: ctx.cwd,
				isProjectTrusted:
					typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
			});
			try {
				const result = await openSharedAuthWindow({
					config: config.browser,
					...(parsed.profile ? { profileOverride: parsed.profile } : {}),
					...(parsed.url ? { url: parsed.url } : {}),
					headless: parsed.headless,
					cwd: ctx.cwd,
				});
				const profileFlag = parsed.profile ? ` --profile ${parsed.profile}` : "";
				const message = result.headed
					? `Opened headed shared browser (${result.hostSession}, profile ${result.profileDir}) at ${result.url}. Sign in once and all agents will reuse it. Run /browser-auth${profileFlag} --headless when done to return to headless mode.`
					: `Switched shared browser (${result.hostSession}) back to headless mode; logins remain saved in ${result.profileDir}.`;
				ctx.ui.notify(message, "info");
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`browser-auth failed: ${msg}`, "error");
			}
		},
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// Only close ephemeral `sessionMode: "fresh"` sessions spawned by this process.
		// Persistent shared host & root sessions remain alive across restarts/subagents.
		const sessions = [...runtime.freshSessions];
		runtime.freshSessions.clear();
		await Promise.all(
			sessions.map((sessionName) =>
				runAgentBrowser({
					args: ["--session", sessionName, "close"],
					cwd: ctx.cwd,
					timeoutMs: 5_000,
				}).catch(() => undefined),
			),
		);
	});
}
