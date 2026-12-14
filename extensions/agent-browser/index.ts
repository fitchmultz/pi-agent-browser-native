import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionHandler,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { createBrowserTool } from "./lib/browser-tool.js";
import { loadConfig, resolveWorkingDirectory, type WebSearchConfig } from "./lib/config.js";
import { runAgentBrowser } from "./lib/process.js";
import { buildRootSessionName, resolveOwnerPid, resolveRootSessionId } from "./lib/session.js";
import type { OpenSharedAuthResult } from "./lib/direct-browser.js";
import {
	createWebSearchTool,
	hasConfiguredSearchProvider,
	type WebSearchToolOptions,
} from "./lib/web-search-tool.js";

function nonEmpty(value: string | undefined): string | undefined {
	return value !== undefined && value.length > 0 ? value : undefined;
}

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
	return buildAuthCommandResult(nonEmpty(url), nonEmpty(profile), headless);
}

function buildAuthCommandResult(
	url: string | undefined,
	profile: string | undefined,
	headless: boolean,
): { readonly url?: string; readonly profile?: string; readonly headless: boolean } {
	return {
		...(url !== undefined ? { url } : {}),
		...(profile !== undefined ? { profile } : {}),
		headless,
	};
}
function keepsBypassSessions(
	event: SessionShutdownEvent & { disposition?: "handoff" | "provisional" | "release" },
): boolean {
	return (
		event.reason === "quit" &&
		(event.disposition === "handoff" || event.disposition === "provisional")
	);
}

function keepsRootAttachment(
	event: SessionShutdownEvent & { disposition?: "handoff" | "provisional" | "release" },
): boolean {
	return event.reason === "reload" || keepsBypassSessions(event);
}

export interface AgentBrowserExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly webSearch?: WebSearchToolOptions;
}

export interface AgentBrowserExtensionAPI {
	readonly registerTool: ExtensionAPI["registerTool"];
	readonly registerCommand: ExtensionAPI["registerCommand"];
	readonly events: ExtensionAPI["events"];
	readonly on: {
		(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
		(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): () => void;
	};
}

function formatBrowserAuthMessage(
	result: OpenSharedAuthResult,
	profile: string | undefined,
): string {
	if (!result.headed) {
		return `Switched shared browser (${result.hostSession}) back to headless mode; logins remain saved in ${result.profileDir}.`;
	}
	const profileFlag = profile !== undefined ? ` --profile ${profile}` : "";
	const urlSuffix = result.url !== undefined && result.url.length > 0 ? ` at ${result.url}` : "";
	if (result.cleanAuth) {
		return `Opened clean sign-in browser (profile ${result.profileDir}, no remote debugging)${urlSuffix}. Sign in once (Google, GitHub, WorkOS, etc.)—quit the browser (Cmd+Q) or run /browser-auth${profileFlag} --headless when done and all agents will reuse those logins.`;
	}
	return `Opened delegated sign-in browser via agent-browser (${result.hostSession}, profile ${result.profileDir}; CDP + mock keychain—not the no-CDP clean sign-in window, so Google Sign-In may reject it)${urlSuffix}. Use an unconfined local Brave/Chrome/Chromium with browser.idleTimeoutMs=0 and no proxy auth for clean sign-in. Run /browser-auth${profileFlag} --headless when done to return to headless mode.`;
}

export default function agentBrowserExtension(
	pi: AgentBrowserExtensionAPI,
	options: AgentBrowserExtensionOptions = {},
): void {
	const env = options.env ?? process.env;
	const runtime = {
		freshSessions: new Set<string>(),
		activeFreshSessions: new Map<string, string>(),
		bypassSessions: new Set<string>(),
	};

	pi.registerTool(createBrowserTool(pi, runtime, { env }));

	const searchOptions = { env, ...options.webSearch };
	let searchVisible = false;
	const syncWebSearch = (config: WebSearchConfig): void => {
		const visible = hasConfiguredSearchProvider(config, searchOptions.env);
		if (visible === searchVisible) {
			return;
		}
		// Pi withdraws a registered tool from both model and nested calls via hidden exposure.
		pi.registerTool({
			...createWebSearchTool(searchOptions),
			exposure: visible ? "direct" : "hidden",
		});
		searchVisible = visible;
	};

	// Pi applies explicit and restored tool selections before session_start.
	syncWebSearch(loadConfig({ env: searchOptions.env }).webSearch);
	pi.on("session_start", (_event, ctx) => {
		const config = loadConfig({
			cwd: ctx.cwd,
			isProjectTrusted: ctx.isProjectTrusted(),
			env: searchOptions.env,
		});
		syncWebSearch(config.webSearch);
	});

	pi.registerCommand("browser-auth", {
		description:
			"Open the shared persistent browser in headed mode to sign in once for all agents (`/browser-auth [url] [--profile <name>] [--headless]`).",
		async handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
			const parsed = parseAuthCommandArgs(args);
			const safeCwd = resolveWorkingDirectory(ctx.cwd);
			const config = loadConfig({
				cwd: safeCwd,
				isProjectTrusted: ctx.isProjectTrusted(),
				env,
			});
			try {
				const { openSharedAuthWindow } = await import("./lib/shared-browser.js");
				const result = await openSharedAuthWindow({
					config: config.browser,
					...(parsed.profile !== undefined ? { profileOverride: parsed.profile } : {}),
					...(parsed.url !== undefined ? { url: parsed.url } : {}),
					headless: parsed.headless,
					cwd: safeCwd,
					env,
				});
				ctx.ui.notify(formatBrowserAuthMessage(result, parsed.profile), "info");
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`browser-auth failed: ${msg}`, "error");
			}
		},
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const safeCwd = resolveWorkingDirectory(ctx.cwd);
		const keepAttachments = keepsRootAttachment(event);
		const keepBypassSessions = keepsBypassSessions(event);
		const bypassSessions = keepBypassSessions ? [] : [...runtime.bypassSessions];
		if (!keepBypassSessions) {
			runtime.bypassSessions.clear();
		}
		const sessions = [...runtime.freshSessions, ...bypassSessions];
		runtime.freshSessions.clear();
		runtime.activeFreshSessions.clear();
		await Promise.all(
			sessions.map((sessionName) =>
				runAgentBrowser({
					args: ["--session", sessionName, "close"],
					cwd: safeCwd,
					env,
					timeoutMs: 5_000,
				}).catch(() => undefined),
			),
		);
		if (keepAttachments) {
			return;
		}
		const ownerPid = resolveOwnerPid(ctx);
		const config = loadConfig({
			cwd: safeCwd,
			isProjectTrusted: ctx.isProjectTrusted(),
			env,
		});
		const { closeSharedAttachedSession } = await import("./lib/shared-browser.js");
		const result = await closeSharedAttachedSession({
			sessionName: buildRootSessionName(
				resolveRootSessionId(ctx.sessionManager.getSessionId(), env, ownerPid),
			),
			config: config.browser,
			cwd: safeCwd,
			ownerPid,
			env,
		});
		if (!result.closed) {
			ctx.ui.notify(result.stderr.length > 0 ? result.stderr : result.stdout, "warning");
		}
	});
}
