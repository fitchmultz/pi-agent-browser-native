import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { parseArgv, type ParsedArgv } from "../../../src/portable/argv.js";
import { hasText } from "../../../src/portable/browser-output.js";
import { redactArgv, redactText } from "../../../src/portable/redact.js";
import {
	baseDetails,
	type AgentBrowserDetails,
	type BrowserOutputContext,
} from "./browser-output.js";
import { resolveCallSharedProfile } from "./browser-state.js";
import type { AgentBrowserParams } from "./browser-tool.js";
import { isTrustedDirectory } from "./config-layers.js";
import {
	isExistingDirectory,
	loadConfig,
	resolveWorkingDirectory,
	type BrowserConfig,
} from "./config.js";
import { resolveFreshCallState } from "./fresh-session.js";
import { initRuntime, sessionKey, type BrowserToolRuntime } from "./managed-sessions.js";
import { resolveWatchdogTimeoutMs } from "./process.js";
import {
	daemonInventory,
	planSessionRoute,
	resolveExecutionCwd,
	resolveOwnerPid,
	resolveRootSessionId,
	type DaemonInventory,
	type SessionRoute,
} from "./session.js";

export interface CallContext extends BrowserOutputContext {
	readonly profileOverride: string | undefined;
	readonly profileExplicit: boolean;
	readonly profileCleared: boolean;
	readonly runtime: BrowserToolRuntime;
	readonly projectTrusted: boolean;
	readonly params: AgentBrowserParams;
	readonly config: BrowserConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly ownerPid: number;
	readonly sessionId: string;
	readonly rootSessionId: string;
	readonly managedFreshSession: string | undefined;
	readonly freshNeedsLivenessCheck: boolean;
	readonly inventory: DaemonInventory;
	readonly freshKey: string;
	readonly readOnlyInvocation: boolean;
	readonly unsupportedWaitTimeout?: string;
	readonly signal?: AbortSignal;
}

export interface ExecuteBrowserOptions {
	readonly pi: Pick<ExtensionAPI, "events">;
	readonly runtime: BrowserToolRuntime;
	readonly env: NodeJS.ProcessEnv;
	readonly params: AgentBrowserParams;
	readonly signal: AbortSignal | undefined;
	readonly ctx: ExtensionToolContext;
}

function buildCallContext(options: {
	readonly cwd: string;
	readonly params: AgentBrowserParams;
	readonly parsed: ParsedArgv;
	readonly ctx: ExtensionToolContext;
	readonly runtime: BrowserToolRuntime;
	readonly env: NodeJS.ProcessEnv;
	readonly signal: AbortSignal | undefined;
}): CallContext {
	const { cwd, params, parsed, ctx, runtime, env, signal } = options;
	const projectTrusted = isTrustedDirectory(ctx, cwd);
	const config = loadConfig({
		cwd,
		isProjectTrusted: projectTrusted,
		env,
	});
	const ownerPid = resolveOwnerPid(ctx);
	const sessionId = ctx.sessionManager.getSessionId();
	const rootSessionId = resolveRootSessionId(sessionId, env, ownerPid);
	const inventory =
		parsed.isInspection || parsed.isStatelessLocal
			? { socketDir: "", namespace: "" }
			: daemonInventory(
					cwd,
					parsed.configPath === undefined
						? env
						: { ...env, AGENT_BROWSER_CONFIG: parsed.configPath },
					parsed.namespace,
				);
	const freshKey = sessionKey(rootSessionId, inventory);
	const { profileOverride, profileExplicit, profileCleared, effectiveSharedProfile, rootMarker } =
		resolveCallSharedProfile({
			profile: params.profile,
			defaultProfile: config.browser.sharedProfile,
			inventory,
			runtime,
			sessionId,
			rootSessionId,
			env,
		});
	const fresh = resolveFreshCallState({
		params,
		parsed,
		rootSessionId,
		sessionId,
		runtime,
		freshKey,
		inventory,
		env,
		rootMarker,
	});
	const route: SessionRoute = planSessionRoute({
		cwd,
		parsed,
		config: config.browser,
		rootSessionId,
		...(fresh.managedFreshSession !== undefined
			? { freshSessionName: fresh.managedFreshSession }
			: {}),
		...(hasText(profileOverride) ? { profileOverride } : {}),
	});
	const outputPath = params.outputPath?.trim();
	return {
		runtime,
		projectTrusted,
		profileOverride,
		profileExplicit,
		profileCleared,
		...(route.kind === "shared" && hasText(effectiveSharedProfile)
			? { sharedProfile: effectiveSharedProfile }
			: {}),
		parsed,
		route,
		params,
		config: config.browser,
		env,
		cwd,
		ownerPid,
		sessionId,
		rootSessionId,
		managedFreshSession: fresh.managedFreshSession,
		freshNeedsLivenessCheck: fresh.freshNeedsLivenessCheck,
		inventory,
		freshKey,
		readOnlyInvocation: parsed.isReadOnly,
		...(parsed.unsupportedWaitTimeout !== undefined
			? { unsupportedWaitTimeout: parsed.unsupportedWaitTimeout }
			: {}),
		redactedArgs: redactArgv(params.args),
		timeoutMs: resolveWatchdogTimeoutMs(params.timeoutMs, parsed.evalTimeoutMs),
		...(hasText(outputPath) ? { outputPath } : {}),
		...(signal ? { signal } : {}),
	};
}

function unsupportedWaitResult(
	callCtx: CallContext,
): AgentToolResult<AgentBrowserDetails> | undefined {
	const option = callCtx.unsupportedWaitTimeout;
	return option === undefined
		? undefined
		: {
				isError: true,
				content: [
					{
						type: "text",
						text: `Unsupported wait option ${option}. Use "--timeout <ms>" instead.`,
					},
				],
				details: baseDetails(callCtx, 1),
			};
}

function preparationErrorResult(
	message: string,
	args: readonly string[],
): AgentToolResult<AgentBrowserDetails> {
	return {
		isError: true,
		content: [{ type: "text", text: message }],
		details: { mode: "error", exitCode: 1, args: redactArgv(args) },
	};
}

function allowsCwdFallback(parsed: ParsedArgv): boolean {
	return parsed.isInspection || parsed.isStatelessLocal;
}

function resolveCallCwd(
	pi: Pick<ExtensionAPI, "events">,
	ctx: ExtensionToolContext,
	params: AgentBrowserParams,
	parsed: ParsedArgv,
): string | AgentToolResult<AgentBrowserDetails> {
	let cwd: string;
	try {
		cwd = resolveExecutionCwd(pi, ctx);
	} catch (error) {
		if (!allowsCwdFallback(parsed)) {
			return preparationErrorResult(
				redactText(error instanceof Error ? error.message : String(error)),
				params.args,
			);
		}
		cwd = resolveWorkingDirectory();
	}
	if (!isExistingDirectory(cwd)) {
		if (!allowsCwdFallback(parsed)) {
			return preparationErrorResult(`Execution directory does not exist: ${cwd}`, params.args);
		}
		cwd = resolveWorkingDirectory();
	}
	return cwd;
}

export function prepareBrowserCall(
	options: ExecuteBrowserOptions,
): CallContext | AgentToolResult<AgentBrowserDetails> {
	const { pi, runtime, env, params, signal, ctx } = options;
	const earlyParsed = parseArgv(
		params.args,
		params.stdin === undefined ? {} : { batchStdin: params.stdin },
	);
	const cwd = resolveCallCwd(pi, ctx, params, earlyParsed);
	if (typeof cwd !== "string") {
		return cwd;
	}
	const activeRuntime = initRuntime(runtime);
	let callCtx: CallContext;
	try {
		callCtx = buildCallContext({
			cwd,
			params,
			parsed: earlyParsed,
			ctx,
			runtime: activeRuntime,
			env,
			signal,
		});
	} catch (error) {
		return preparationErrorResult(
			redactText(error instanceof Error ? error.message : String(error)),
			params.args,
		);
	}
	return unsupportedWaitResult(callCtx) ?? callCtx;
}
