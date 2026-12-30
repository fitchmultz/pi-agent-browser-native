import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import {
	assertIsolatedProfileDir,
	expandHome,
	resolveNativePath,
	resolveSelectedWorkingDirectory,
	resolveWorkingDirectory,
	type BrowserConfig,
	type BrowserMode,
} from "./config.js";
import {
	buildRootSessionName,
	managedHostReady,
	matchesRootSessionName,
	resolveOwnerPid,
	resolveRootSessionId,
} from "./session-identity.js";
import { resolveUpstreamNamespace } from "./upstream-launch-flags.js";

export {
	buildRootSessionName,
	managedHostReady,
	matchesRootSessionName,
	resolveOwnerPid,
	resolveRootSessionId,
};

function daemonHome(env: NodeJS.ProcessEnv): string {
	if (process.platform === "win32") {
		return env["USERPROFILE"] ?? os.homedir();
	}
	const home = env["HOME"] ?? "";
	if (home.length > 0) {
		return home;
	}
	try {
		return os.userInfo().homedir;
	} catch {
		return "";
	}
}

// Mirrors the local inventory in agent-browser 0.45.0 (connection.rs:get_socket_dir).
export interface DaemonInventory {
	readonly socketDir: string;
	readonly namespace: string;
}

export function daemonInventory(
	cwd: string,
	env: NodeJS.ProcessEnv,
	namespace?: string,
): DaemonInventory {
	const home = daemonHome(env);
	const override = env["AGENT_BROWSER_SOCKET_DIR"] ?? "";
	const runtime = env["XDG_RUNTIME_DIR"] ?? "";
	let base = override;
	if (base.length === 0) {
		base = runtime.length > 0 ? `${runtime}${sep}agent-browser` : `${home}${sep}.agent-browser`;
		if (runtime.length === 0 && home.length === 0) {
			base = `${os.tmpdir()}${sep}agent-browser`;
		}
	}
	return {
		socketDir: resolveNativePath(base, cwd),
		namespace: namespace ?? resolveUpstreamNamespace(env, cwd, home),
	};
}

export function inventoryEnv(
	inventory: Partial<DaemonInventory>,
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	return {
		...env,
		...(inventory.socketDir !== undefined ? { AGENT_BROWSER_SOCKET_DIR: inventory.socketDir } : {}),
		...(inventory.namespace !== undefined ? { AGENT_BROWSER_NAMESPACE: inventory.namespace } : {}),
	};
}

export function inventoryDirectory(inventory: DaemonInventory): string {
	const component = inventory.namespace
		.replace(/([^\p{Alphabetic}\p{Number}])[^\p{Alphabetic}\p{Number}]*/gu, (_run, first: string) =>
			first === "_" ? "_" : "-",
		)
		.replace(/^[-_]|[-_]$/gu, "");
	const namespace = Array.from(component, (char) => char.toLowerCase()).join("");
	return namespace.length > 0
		? [inventory.socketDir, "namespaces", namespace, "run"].join(sep)
		: inventory.socketDir;
}

export interface SessionRoute {
	readonly kind: "inspection" | "stateless" | "shared" | "direct";
	readonly sessionName: string | undefined;
	readonly isFresh: boolean;
	readonly effectiveMode: BrowserMode | "bypass";
	readonly injectedFlags: readonly string[];
	readonly defaultIdleTimeoutMs?: string;
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
	return value !== undefined && value.length > 0 ? value : undefined;
}

function freshPrefix(rootId: string): string {
	return `pi-fresh-${createHash("sha256").update(rootId).digest("hex").slice(0, 8)}-`;
}

export function isRootFreshSession(rootId: string, name: string): boolean {
	const prefix = freshPrefix(rootId);
	return name.startsWith(prefix) && /^[a-f0-9]{8}$/u.test(name.slice(prefix.length));
}

export function buildFreshSessionName(rootId: string): string {
	return freshPrefix(rootId) + randomBytes(4).toString("hex");
}

export function buildBypassSessionName(rootId: string, bypassSignature?: string): string {
	const prefix = createHash("sha256").update(rootId).digest("hex").slice(0, 8);
	const sig = nonEmpty(bypassSignature) ?? "bypass";
	const sigHash = createHash("sha256").update(sig).digest("hex").slice(0, 12);
	return `pi-bypass-${prefix}-${sigHash}`;
}

function extractEventExecutionCwd(
	reply: unknown,
): { readonly cwd?: string; readonly error?: string } | undefined {
	if (typeof reply !== "object" || reply === null || Array.isArray(reply)) {
		return undefined;
	}
	if ("error" in reply && typeof reply.error === "string" && reply.error.trim().length > 0) {
		return { error: reply.error };
	}
	if ("cwd" in reply) {
		const candidate = reply.cwd;
		if (typeof candidate === "string" && candidate.length > 0 && isAbsolute(candidate)) {
			return { cwd: candidate };
		}
	}
	return undefined;
}

/**
 * Resolve the active execution working directory, honoring `pi-change-working-dir` if installed
 * Return a selected directory path even when it has vanished so the caller fails explicitly
 * instead of silently writing artifacts to the launch working directory.
 */
export function resolveExecutionCwd(
	pi: Pick<ExtensionAPI, "events">,
	ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & { readonly executionCwd?: string },
): string {
	if (ctx.executionCwd !== undefined && isAbsolute(ctx.executionCwd)) {
		return ctx.executionCwd;
	}
	const request: { sessionManager: ExtensionContext["sessionManager"]; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
	const fromEvent = extractEventExecutionCwd(request.result);
	if (fromEvent?.error !== undefined) {
		throw new Error(fromEvent.error);
	}
	if (fromEvent?.cwd !== undefined) {
		return fromEvent.cwd;
	}
	if (ctx.cwd.length > 0) {
		return resolveSelectedWorkingDirectory(ctx.cwd);
	}
	return resolveWorkingDirectory();
}

function buildProfileOrEphemeralRoute(
	mode: "profile" | "ephemeral",
	rootName: string,
	config: BrowserConfig,
	cwd?: string,
): SessionRoute {
	const flags = ["--session", rootName];
	const executablePath = nonEmpty(config.executablePath);
	if (mode === "profile" && config.defaultProfile?.policy === "always") {
		let profileTarget = nonEmptyTrimmed(config.defaultProfile.name);
		const path = nonEmptyTrimmed(config.defaultProfile.path);
		if (profileTarget === undefined && path !== undefined) {
			profileTarget = resolve(cwd ?? "", expandHome(path));
			assertIsolatedProfileDir(profileTarget);
		}
		if (profileTarget !== undefined) {
			flags.push("--profile", profileTarget, "--restore", rootName);
		}
	}
	if (executablePath !== undefined) {
		flags.push("--executable-path", executablePath);
	}
	return {
		kind: "direct",
		sessionName: rootName,
		isFresh: false,
		effectiveMode: mode,
		injectedFlags: flags,
	};
}

function planConfiguredModeRoute(
	mode: BrowserMode,
	rootName: string,
	config: BrowserConfig,
	cwd?: string,
): SessionRoute {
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
	return buildProfileOrEphemeralRoute(mode, rootName, config, cwd);
}

const EPHEMERAL_IDLE_TIMEOUT_MS = "300000";

function buildDirectSessionRoute(
	explicitSession: string | undefined,
	fallbackName: string,
	isFresh: boolean,
	effectiveMode: BrowserMode | "bypass",
	parsed: ParsedArgv,
): SessionRoute {
	const sessionName = explicitSession ?? fallbackName;
	const injectedFlags: string[] = [];
	let defaultIdleTimeoutMs: string | undefined;
	if (explicitSession === undefined) {
		injectedFlags.push("--session", sessionName);
		if (!parsed.explicitIdleTimeout && !parsed.explicitHeaded && !parsed.isClose) {
			defaultIdleTimeoutMs = EPHEMERAL_IDLE_TIMEOUT_MS;
		}
	}
	return {
		kind: "direct",
		sessionName,
		isFresh,
		effectiveMode,
		injectedFlags,
		...(defaultIdleTimeoutMs !== undefined ? { defaultIdleTimeoutMs } : {}),
	};
}

/**
 * Decide how a single `agent_browser` call routes to upstream `agent-browser`:
 * - Inspection (`--help`, `--version`) & stateless local commands: pass through untouched.
 * - Wrapper-managed fresh session: isolated ephemeral session (bypasses shared host & profile defaults).
 * - Explicit `--session` or conflicting launch flags (`--state`, `--allowed-domains`, `--cdp`,
 *   `--profile`, `--engine firefox`, `--headed`, etc.): pass straight through with zero interference.
 * - Default root session: routes per `config.mode` (`shared` | `auto-connect` | `profile` | `ephemeral`).
 */
export function planSessionRoute(options: {
	readonly parsed: ParsedArgv;
	readonly config: BrowserConfig;
	readonly rootSessionId: string;
	readonly cwd?: string;
	readonly freshSessionName?: string;
	readonly profileOverride?: string;
}): SessionRoute {
	const { parsed, config, rootSessionId, freshSessionName } = options;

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

	const explicitSession = nonEmpty(parsed.explicitSession);
	if (freshSessionName !== undefined && explicitSession === undefined) {
		return buildDirectSessionRoute(undefined, freshSessionName, true, "ephemeral", parsed);
	}

	// Explicit --session or any custom launch/attach flag bypasses wrapper defaults completely.
	// When --session is omitted, isolate into a dedicated pi-bypass-<root>-<flags> daemon so
	// security/routing flags never silently reuse or taint the default shared pi-root-<hash> daemon.
	if (explicitSession !== undefined || parsed.bypassesSharedHost) {
		return buildDirectSessionRoute(
			explicitSession,
			buildBypassSessionName(rootSessionId, parsed.bypassSignature),
			false,
			"bypass",
			parsed,
		);
	}

	const profileOverride = nonEmptyTrimmed(options.profileOverride);
	const mode = profileOverride !== undefined ? "shared" : config.mode;
	const sharedProfile =
		mode === "shared" ? (profileOverride ?? nonEmptyTrimmed(config.sharedProfile)) : undefined;
	return planConfiguredModeRoute(
		mode,
		buildRootSessionName(rootSessionId, sharedProfile),
		config,
		options.cwd,
	);
}
