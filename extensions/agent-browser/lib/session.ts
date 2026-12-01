import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ParsedArgv } from "./argv.js";
import type { BrowserConfig, BrowserMode } from "./config.js";

export function resolveOwnerPid(
	ctx: ExtensionContext & { managedHost?: { owner?: { pid?: number } } },
): number {
	return ctx.managedHost?.owner?.pid ?? process.pid;
}

export type SessionMode = "auto" | "fresh";

export interface SessionRoute {
	readonly kind: "inspection" | "stateless" | "shared" | "direct";
	readonly sessionName: string | undefined;
	readonly isFresh: boolean;
	readonly effectiveMode: BrowserMode | "bypass";
	readonly injectedFlags: readonly string[];
}

/**
 * Derive a stable root Pi session identifier shared by a parent session and all of its subagents,
 * while isolating unrelated root Pi sessions.
 */
export function resolveRootSessionId(
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	ownerPid = process.pid,
): string {
	const intercomRoot = env.PI_INTERCOM_ROOT_SESSION_ID?.trim();
	const intercomParent = env.PI_INTERCOM_PARENT_SESSION_ID?.trim();
	if (intercomRoot && intercomParent && intercomRoot === intercomParent) {
		return intercomRoot;
	}
	if (env.PI_SUBAGENT_CHILD === "1" && env.PI_SUBAGENT_ROOT_SESSION_ID?.trim()) {
		return env.PI_SUBAGENT_ROOT_SESSION_ID.trim();
	}
	if (sessionId && sessionId.trim().length > 0) {
		return sessionId.trim();
	}
	const envSession = env.PI_SESSION_ID?.trim();
	if (envSession && envSession.length > 0) {
		return envSession;
	}
	return `pid-${ownerPid}`;
}

export function buildRootSessionName(rootId: string): string {
	const hash = createHash("sha256").update(rootId).digest("hex").slice(0, 20);
	return `pi-root-${hash}`;
}

export function buildFreshSessionName(rootId: string): string {
	const prefix = createHash("sha256").update(rootId).digest("hex").slice(0, 8);
	const nonce = randomBytes(4).toString("hex");
	return `pi-fresh-${prefix}-${nonce}`;
}

/**
 * Resolve the active execution working directory, honoring `pi-change-working-dir` if installed.
 */
export function resolveExecutionCwd(
	pi: Pick<ExtensionAPI, "events">,
	ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
): string {
	const request: { sessionManager: ExtensionContext["sessionManager"]; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
	const reply = request.result;
	if (reply && typeof reply === "object" && !Array.isArray(reply) && "cwd" in reply) {
		const candidate = reply.cwd;
		if (typeof candidate === "string" && isAbsolute(candidate) && !candidate.includes("\0")) {
			return candidate;
		}
	}
	return ctx.cwd;
}

export function isDirectoryAvailable(dirPath: string): boolean {
	try {
		return statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Decide how a single `agent_browser` call routes to upstream `agent-browser`:
 * - Inspection (`--help`, `--version`) & stateless local commands: pass through untouched.
 * - `sessionMode: "fresh"`: isolated ephemeral session (bypasses shared host & profile defaults).
 * - Explicit `--session` or conflicting launch flags (`--state`, `--allowed-domains`, `--cdp`,
 *   `--profile`, `--engine firefox`, `--headed`, etc.): pass straight through with zero interference.
 * - Default root session: routes per `config.mode` (`shared` | `auto-connect` | `profile` | `ephemeral`).
 */
export function planSessionRoute(options: {
	readonly parsed: ParsedArgv;
	readonly config: BrowserConfig;
	readonly rootSessionId: string;
	readonly sessionMode: SessionMode;
	readonly profileOverride?: string;
}): SessionRoute {
	const { parsed, config, rootSessionId, sessionMode } = options;

	if (parsed.isInspection) {
		return {
			kind: "inspection",
			sessionName: undefined,
			isFresh: false,
			effectiveMode: "bypass",
			injectedFlags: [],
		};
	}

	if (parsed.isStatelessLocal || parsed.isCloseAll) {
		return {
			kind: "stateless",
			sessionName: parsed.explicitSession,
			isFresh: false,
			effectiveMode: "bypass",
			injectedFlags: [],
		};
	}

	// Explicit sessionMode: "fresh" always launches an isolated ephemeral browser.
	if (sessionMode === "fresh") {
		const sessionName = parsed.explicitSession ?? buildFreshSessionName(rootSessionId);
		const injectedFlags = parsed.explicitSession ? [] : ["--session", sessionName];
		return {
			kind: "direct",
			sessionName,
			isFresh: true,
			effectiveMode: "ephemeral",
			injectedFlags,
		};
	}

	// Explicit --session or any custom launch/attach flag bypasses wrapper defaults completely.
	if (parsed.explicitSession || parsed.bypassesSharedHost) {
		const sessionName = parsed.explicitSession ?? buildRootSessionName(rootSessionId);
		const injectedFlags = parsed.explicitSession ? [] : ["--session", sessionName];
		return {
			kind: "direct",
			sessionName,
			isFresh: false,
			effectiveMode: "bypass",
			injectedFlags,
		};
	}

	const rootName = buildRootSessionName(rootSessionId);
	const mode = options.profileOverride ? "shared" : config.mode;

	if (mode === "shared") {
		return {
			kind: "shared",
			sessionName: rootName,
			isFresh: false,
			effectiveMode: "shared",
			injectedFlags: ["--session", rootName],
		};
	}

	if (mode === "auto-connect") {
		return {
			kind: "direct",
			sessionName: rootName,
			isFresh: false,
			effectiveMode: "auto-connect",
			injectedFlags: ["--session", rootName, "--auto-connect", "--pin-tab"],
		};
	}

	if (mode === "profile" && !parsed.bypassesProfileDefault) {
		const profileName = config.defaultProfile?.name;
		const profilePolicy = config.defaultProfile?.policy ?? "always";
		const flags = ["--session", rootName];
		if (profileName && profilePolicy === "always") {
			flags.push("--profile", profileName, "--restore", rootName);
		}
		if (config.executablePath) {
			flags.push("--executable-path", config.executablePath);
		}
		return {
			kind: "direct",
			sessionName: rootName,
			isFresh: false,
			effectiveMode: "profile",
			injectedFlags: flags,
		};
	}

	// Ephemeral mode: plain native agent-browser with a stable root session name.
	const flags = ["--session", rootName];
	if (config.executablePath) {
		flags.push("--executable-path", config.executablePath);
	}
	return {
		kind: "direct",
		sessionName: rootName,
		isFresh: false,
		effectiveMode: "ephemeral",
		injectedFlags: flags,
	};
}
