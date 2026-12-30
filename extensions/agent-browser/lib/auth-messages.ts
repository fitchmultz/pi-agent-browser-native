import type { BrowserConfig } from "./config.js";
import type { OpenSharedAuthResult } from "./direct-browser.js";

export type AuthSurface = "cli" | "slash";

const SAFE_SHELL_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/u;

function quoteCliProfile(value: string): string {
	if (SAFE_SHELL_ARG.test(value)) {
		return value;
	}
	return `'${value.replace(/'/gu, "'\\''")}'`;
}

function quoteSlashProfile(profile: string): string {
	if (!/[\s"']/u.test(profile)) {
		return profile;
	}
	return `"${profile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function authFollowUpCommand(surface: AuthSurface, profile?: string): string {
	if (surface === "cli" && process.platform === "win32") {
		// Use the npm PowerShell shim explicitly so the command never goes through cmd.exe.
		const base = "pi-agent-browser.ps1 auth";
		if (profile === undefined || profile.length === 0) {
			return `${base} --headless`;
		}
		const assigned = profile.startsWith("-");
		const prefix = assigned ? "" : "--profile ";
		const literal = assigned ? `--profile=${profile}` : profile;
		return `${base} ${prefix}'${literal.replace(/['\u2018\u2019]/gu, "$&$&")}' --headless`;
	}
	const base = surface === "cli" ? "pi-agent-browser auth" : "/browser-auth";
	if (profile === undefined || profile.length === 0) {
		return `${base} --headless`;
	}
	const quoted = surface === "cli" ? quoteCliProfile(profile) : quoteSlashProfile(profile);
	const option = profile.startsWith("-") ? `--profile=${quoted}` : `--profile ${quoted}`;
	return `${base} ${option} --headless`;
}

export function quitBrowserHint(): string {
	return process.platform === "darwin"
		? "close the sign-in window or quit the browser (Cmd+Q)"
		: "quit the browser";
}

export function formatBrowserAuthMessage(
	result: OpenSharedAuthResult,
	profile: string | undefined,
	mode: BrowserConfig["mode"],
): string {
	if (!result.headed) {
		if (result.alreadyHeadless === true) {
			return `Shared browser (${result.hostSession}) is already in headless mode; logins remain saved in ${result.profileDir}.`;
		}
		return `Switched shared browser (${result.hostSession}) back to headless mode; logins remain saved in ${result.profileDir}.`;
	}
	const followUp = authFollowUpCommand("slash", profile);
	const quit = quitBrowserHint();
	const urlSuffix = result.url !== undefined && result.url.length > 0 ? ` at ${result.url}` : "";
	const reuse =
		mode === "shared"
			? " and all agents will reuse those logins"
			: `; logins stay saved for shared mode only, and browser.mode is "${mode}" so regular calls will not use them unless you switch to shared mode or pass a shared profile`;
	if (result.cleanAuth) {
		return `Opened clean sign-in browser (profile ${result.profileDir}, no remote debugging)${urlSuffix}. Sign in once (Google, GitHub, WorkOS, etc.), then ${quit} or run ${followUp} when done${reuse}.`;
	}
	return `Opened delegated sign-in browser via agent-browser (${result.hostSession}, profile ${result.profileDir}; CDP + mock keychain, so Google Sign-In may reject it)${urlSuffix}. Use an unconfined local Brave/Chrome/Chromium with browser.idleTimeoutMs=0 and no proxy auth for clean sign-in. Run ${followUp} when done to return to headless mode.`;
}
