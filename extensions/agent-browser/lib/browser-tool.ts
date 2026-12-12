import { rmSync } from "node:fs";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { parseArgv, type ParsedArgv } from "./argv.js";
import {
	applyOutputPathOrTruncate,
	baseDetails,
	buildAbortedOrTimedOutResult,
	buildJsonEnvelopeResult,
	buildPlainTextResult,
	buildSpillResult,
	collectScreenshotPaths,
	hasText,
	MAX_BATCH_IMAGES,
	pickNonEmpty,
	type AgentBrowserDetails,
	type BrowserOutputContext,
} from "./browser-output.js";
import { loadConfig, type BrowserConfig } from "./config.js";
import {
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	BROWSER_TOOL_DESCRIPTION,
} from "./guidance.js";
import {
	resolveWatchdogTimeoutMs,
	runAgentBrowser,
	withBackgroundEnv,
	type RunProcessResult,
} from "./process.js";
import { redactArgv, redactText } from "./redact.js";
import {
	buildFreshSessionName,
	isDirectoryAvailable,
	planSessionRoute,
	resolveExecutionCwd,
	resolveOwnerPid,
	resolveRootSessionId,
	type SessionRoute,
} from "./session.js";
import {
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSessionAttachedToSharedHost,
	ensureSharedHost,
	isStaleCdpError,
	syncAttachedSessionTabs,
	withSharedSessionOwner,
} from "./shared-browser.js";
import { replayAttachmentApproval, runSharedAttachmentConfirmation } from "./shared-session.js";
import { renderOverflow } from "./spill.js";

export type { AgentBrowserDetails } from "./browser-output.js";

export const AgentBrowserParamsSchema = Type.Object(
	{
		args: Type.Array(Type.String(), {
			minItems: 1,
			description:
				'Raw `agent-browser` CLI arguments without the binary name, e.g. `["open", "https://example.com"]` or `["snapshot", "-i"]`.',
		}),
		stdin: Type.Optional(
			Type.String({
				description:
					"Optional stdin payload (for `eval --stdin`, `batch`, `auth save --password-stdin`, etc.).",
			}),
		),
		sessionMode: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("fresh")], {
				description:
					'Session routing mode: `"auto"` (default, persistent shared browser in an isolated tab) or `"fresh"` (isolated unauthenticated browser reused until closed).',
			}),
		),
		profile: Type.Optional(
			Type.String({
				description:
					'Optional named persistent shared profile (e.g. `"work"` or `"personal"`) when using shared browser mode.',
			}),
		),
		outputPath: Type.Optional(
			Type.String({
				description:
					"Write the full command output to this file path (relative to cwd or absolute) and return a concise summary.",
			}),
		),
		timeoutMs: Type.Optional(
			Type.Number({
				minimum: 1_000,
				maximum: 600_000,
				description: "Command timeout in milliseconds (default: 60000).",
			}),
		),
	},
	{ additionalProperties: false },
);

export const AgentBrowserOutputSchema = Type.Object({
	ok: Type.Boolean(),
	command: Type.Optional(Type.String()),
	session: Type.Optional(Type.String()),
	exitCode: Type.Number(),
	data: Type.Optional(Type.Unknown()),
	text: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	outputPath: Type.Optional(Type.String()),
	screenshotPath: Type.Optional(Type.String()),
});

export type AgentBrowserParams = Static<typeof AgentBrowserParamsSchema>;

export interface BrowserToolRuntime {
	readonly freshSessions: Set<string>;
	activeFreshSessions?: Map<string, string>;
	readonly bypassSessions?: Set<string>;
}

export interface BrowserToolOptions {
	readonly env?: NodeJS.ProcessEnv;
}

interface CallContext extends BrowserOutputContext {
	readonly params: AgentBrowserParams;
	readonly config: BrowserConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly ownerPid: number;
	readonly rootSessionId: string;
	readonly managedFreshSession: string | undefined;
	readonly signal?: AbortSignal;
}

function buildSharedCloseStructured(
	ctx: CallContext,
	sessionName: string,
	rawText: string,
	savedPath: string | undefined,
): NonNullable<AgentToolResult<AgentBrowserDetails>["structuredContent"]> {
	return {
		ok: true,
		command: ctx.parsed.command ?? "close",
		session: sessionName,
		exitCode: 0,
		text: rawText,
		...(hasText(savedPath) ? { outputPath: savedPath } : {}),
	};
}

async function executeSharedClose(ctx: CallContext): Promise<AgentToolResult<AgentBrowserDetails>> {
	const sessionName = ctx.route.sessionName ?? "";
	const closed = await closeSharedAttachedSession({
		sessionName,
		config: ctx.config,
		...(hasText(ctx.params.profile) ? { profileOverride: ctx.params.profile } : {}),
		cwd: ctx.cwd,
		env: ctx.env,
	});
	const failureRaw = pickNonEmpty(closed.stderr, closed.stdout);
	const rawText = closed.closed
		? `Closed session tab and disconnected ${sessionName} (shared persistent browser kept running).`
		: redactText((failureRaw.length > 0 ? failureRaw : "Failed to close session.").trim());
	const { visibleText, savedPath } = applyOutputPathOrTruncate(rawText, ctx.outputPath, ctx.cwd);
	const text = pickNonEmpty(visibleText, closed.closed ? "OK" : "Failed to close session.");
	const exitCode = closed.closed ? 0 : 1;
	return {
		isError: !closed.closed,
		content: [{ type: "text", text }],
		...(closed.closed
			? { structuredContent: buildSharedCloseStructured(ctx, sessionName, rawText, savedPath) }
			: {}),
		details: {
			...baseDetails(ctx, exitCode),
			...(hasText(savedPath) ? { outputPath: savedPath } : {}),
		},
	};
}

function createOverflowRenderer(
	ctx: CallContext,
	useJsonEnvelope: boolean,
): NonNullable<Parameters<typeof runAgentBrowser>[0]["renderOverflow"]> {
	const isImageCommand = ctx.parsed.command === "batch" || ctx.parsed.command === "screenshot";
	return (out, err, code) =>
		renderOverflow(out, err, code, {
			json: useJsonEnvelope,
			explicitJson: ctx.parsed.explicitJson === true,
			cwd: ctx.cwd,
			...(hasText(ctx.parsed.command) ? { command: ctx.parsed.command } : {}),
			...(hasText(ctx.parsed.subcommand) ? { subcommand: ctx.parsed.subcommand } : {}),
			maxScreenshots: MAX_BATCH_IMAGES,
			...(isImageCommand
				? {
						screenshot: (path: string | undefined, batch: boolean) =>
							collectScreenshotPaths(
								"screenshot",
								path ?? (batch ? undefined : ctx.parsed.screenshotPath),
								undefined,
								ctx.cwd,
							)[0],
					}
				: {}),
			...(hasText(ctx.params.outputPath) ? { outputPath: ctx.params.outputPath } : {}),
		});
}

function shouldReattachSharedCall(proc: RunProcessResult): boolean {
	if (proc.aborted || proc.timedOut) {
		return false;
	}
	if (proc.exitCode !== 0 && isStaleCdpError(`${proc.stderr}\n${proc.stdout}`)) {
		return true;
	}
	return (
		proc.spill?.unexpectedLocalBrowser === true || didUnexpectedlyLaunchLocalBrowser(proc.stdout)
	);
}

async function syncSharedTabsAfterRun(
	ctx: CallContext,
	sessionName: string,
	proc: RunProcessResult,
	useJsonEnvelope: boolean,
): Promise<string | undefined> {
	if (!useJsonEnvelope || proc.aborted || proc.timedOut || hasText(proc.spawnError)) {
		return undefined;
	}
	try {
		await syncAttachedSessionTabs({
			sessionName,
			parsed: ctx.parsed,
			stdout: proc.stdout,
			...(proc.spill?.tabUpdates !== undefined ? { spillUpdates: proc.spill.tabUpdates } : {}),
			env: ctx.env,
		});
		return undefined;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `Tab state sync skipped: ${redactText(message)}`;
	}
}

interface RoutedRunResult {
	readonly proc: RunProcessResult;
	readonly useJsonEnvelope: boolean;
	readonly tabSyncWarning?: string;
}

interface SharedRunRequest {
	readonly ctx: CallContext;
	readonly sessionName: string;
	readonly runArgs: readonly string[];
	readonly childEnv: NodeJS.ProcessEnv;
	readonly background: boolean;
	readonly useJsonEnvelope: boolean;
}

function needsSharedTab(parsed: ParsedArgv): boolean {
	// Confirm and deny may complete a URL read parked in the root daemon before any tab exists.
	return !parsed.readsExplicitUrl && parsed.command !== "confirm" && parsed.command !== "deny";
}

async function runSharedWithoutTab(
	req: SharedRunRequest,
	run: (forceJson?: boolean) => Promise<RoutedRunResult>,
): Promise<RoutedRunResult> {
	const { ctx, sessionName } = req;
	return withSharedSessionOwner(
		{
			sessionName,
			ownerPid: ctx.ownerPid,
			config: ctx.config,
			...(hasText(ctx.params.profile) ? { profileOverride: ctx.params.profile } : {}),
			cwd: ctx.cwd,
			env: ctx.env,
		},
		async (state) => {
			if (ctx.parsed.readsExplicitUrl) {
				// The daemon has one approval slot; a parked read would replace the attachment.
				const pending = state.record.pendingAttachment;
				return pending === undefined
					? run()
					: { proc: replayAttachmentApproval(pending), useJsonEnvelope: true };
			}
			return runSharedAttachmentConfirmation({
				...state,
				sessionName,
				confirmationId: ctx.parsed.subcommand,
				cwd: ctx.cwd,
				env: ctx.env,
				run,
			});
		},
	);
}

async function attachAndRunShared(req: SharedRunRequest): Promise<RoutedRunResult> {
	const { ctx, sessionName, runArgs, childEnv, useJsonEnvelope } = req;
	const attach = async (forceReattach: boolean) => {
		const host = await ensureSharedHost({
			config: ctx.config,
			...(hasText(ctx.params.profile) ? { profileOverride: ctx.params.profile } : {}),
			cwd: ctx.cwd,
			env: ctx.env,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		return ensureSessionAttachedToSharedHost({
			ownerPid: ctx.ownerPid,
			sessionName,
			host,
			cwd: ctx.cwd,
			env: childEnv,
			background: req.background,
			...(forceReattach ? { forceReattach: true } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
	};
	const runOnce = async (forceJson = false): Promise<RoutedRunResult> => {
		const captureJson = useJsonEnvelope || forceJson;
		const proc = await runAgentBrowser({
			args: forceJson && !useJsonEnvelope ? [...runArgs, "--json"] : runArgs,
			renderOverflow: createOverflowRenderer(ctx, captureJson),
			cwd: ctx.cwd,
			env: childEnv,
			...(ctx.params.stdin !== undefined ? { stdin: ctx.params.stdin } : {}),
			timeoutMs: ctx.timeoutMs,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		return { proc, useJsonEnvelope: captureJson };
	};
	if (!needsSharedTab(ctx.parsed)) {
		return runSharedWithoutTab(req, runOnce);
	}
	const parked = await attach(false);
	if (parked !== undefined) {
		return { proc: parked, useJsonEnvelope: true };
	}
	const result = await runOnce();
	const { proc } = result;
	if (!shouldReattachSharedCall(proc)) {
		const tabSyncWarning = await syncSharedTabsAfterRun(ctx, sessionName, proc, useJsonEnvelope);
		return { ...result, ...(hasText(tabSyncWarning) ? { tabSyncWarning } : {}) };
	}
	if (hasText(proc.spill?.path) && !hasText(ctx.params.outputPath)) {
		rmSync(proc.spill.path, { force: true });
	}
	const reattachApproval = await attach(true);
	if (reattachApproval !== undefined) {
		return { proc: reattachApproval, useJsonEnvelope: true };
	}
	const retried = await runOnce();
	const tabSyncWarning = await syncSharedTabsAfterRun(
		ctx,
		sessionName,
		retried.proc,
		useJsonEnvelope,
	);
	return { ...retried, ...(hasText(tabSyncWarning) ? { tabSyncWarning } : {}) };
}

function resolveManagedFreshSession(
	sessionMode: AgentBrowserParams["sessionMode"],
	parsed: ParsedArgv,
	rootSessionId: string,
	activeFreshSessions: ReadonlyMap<string, string>,
): string | undefined {
	if (
		sessionMode !== "fresh" ||
		hasText(parsed.explicitSession) ||
		parsed.isInspection ||
		parsed.isStatelessLocal
	) {
		return undefined;
	}
	const active = activeFreshSessions.get(rootSessionId);
	return parsed.isCloseAll ? active : (active ?? buildFreshSessionName(rootSessionId));
}

function buildCallContext(options: {
	readonly cwd: string;
	readonly params: AgentBrowserParams;
	readonly ctx: ExtensionToolContext;
	readonly activeFreshSessions: ReadonlyMap<string, string>;
	readonly env: NodeJS.ProcessEnv;
	readonly signal: AbortSignal | undefined;
}): CallContext {
	const { cwd, params, ctx, activeFreshSessions, env, signal } = options;
	const config = loadConfig({
		cwd,
		isProjectTrusted: ctx.isProjectTrusted(),
		env,
	});
	const parsed: ParsedArgv = parseArgv(params.args);
	const ownerPid = resolveOwnerPid(ctx);
	const rootSessionId = resolveRootSessionId(ctx.sessionManager.getSessionId(), env, ownerPid);
	const managedFreshSession = resolveManagedFreshSession(
		params.sessionMode,
		parsed,
		rootSessionId,
		activeFreshSessions,
	);
	const route: SessionRoute = planSessionRoute({
		parsed,
		config: config.browser,
		rootSessionId,
		...(managedFreshSession !== undefined ? { freshSessionName: managedFreshSession } : {}),
		...(hasText(params.profile) ? { profileOverride: params.profile } : {}),
	});
	return {
		parsed,
		route,
		params,
		config: config.browser,
		env,
		cwd,
		ownerPid,
		rootSessionId,
		managedFreshSession,
		redactedArgs: redactArgv(params.args),
		timeoutMs: resolveWatchdogTimeoutMs(params.timeoutMs, parsed.evalTimeoutMs),
		...(hasText(params.outputPath) ? { outputPath: params.outputPath } : {}),
		...(signal ? { signal } : {}),
	};
}

async function runRoutedBrowserProcess(
	callCtx: CallContext,
	useJsonEnvelope: boolean,
): Promise<RoutedRunResult> {
	const enableBackground =
		!callCtx.parsed.isInspection &&
		!callCtx.parsed.isStatelessLocal &&
		!callCtx.parsed.explicitHeaded &&
		callCtx.parsed.explicitBackground !== false;
	const childEnv = withBackgroundEnv(callCtx.env, enableBackground);
	const effectiveArgs = [
		...callCtx.route.injectedFlags,
		...(useJsonEnvelope && callCtx.parsed.explicitJson !== true ? ["--json"] : []),
		...callCtx.params.args,
	];
	if (callCtx.route.kind === "shared" && hasText(callCtx.route.sessionName)) {
		return attachAndRunShared({
			ctx: callCtx,
			sessionName: callCtx.route.sessionName,
			runArgs: effectiveArgs,
			childEnv,
			background: enableBackground,
			useJsonEnvelope,
		});
	}
	const proc = await runAgentBrowser({
		args: effectiveArgs,
		renderOverflow: createOverflowRenderer(callCtx, useJsonEnvelope),
		cwd: callCtx.cwd,
		env: childEnv,
		...(callCtx.params.stdin !== undefined ? { stdin: callCtx.params.stdin } : {}),
		timeoutMs: callCtx.timeoutMs,
		...(callCtx.signal ? { signal: callCtx.signal } : {}),
	});
	return { proc, useJsonEnvelope };
}

function finalizeProcessResult(
	proc: RunProcessResult,
	callCtx: CallContext,
	useJsonEnvelope: boolean,
	tabSyncWarning?: string,
): AgentToolResult<AgentBrowserDetails> {
	const attachWarning = (
		res: AgentToolResult<AgentBrowserDetails>,
	): AgentToolResult<AgentBrowserDetails> =>
		hasText(tabSyncWarning) ? { ...res, details: { ...res.details, tabSyncWarning } } : res;
	if (hasText(proc.spawnError)) {
		return {
			isError: true,
			content: [{ type: "text", text: proc.spawnError }],
			details: baseDetails(callCtx, proc.exitCode),
		};
	}
	if (proc.aborted || proc.timedOut) {
		return buildAbortedOrTimedOutResult(proc, callCtx);
	}
	if (proc.spill) {
		return attachWarning(buildSpillResult(proc, proc.spill, callCtx));
	}
	return attachWarning(
		useJsonEnvelope ? buildJsonEnvelopeResult(proc, callCtx) : buildPlainTextResult(proc, callCtx),
	);
}

function isSharedCloseRoute(callCtx: CallContext): boolean {
	return (
		callCtx.route.kind === "shared" && callCtx.parsed.isClose && hasText(callCtx.route.sessionName)
	);
}

function trackFreshSession(
	runtime: BrowserToolRuntime,
	callCtx: CallContext,
	sessionName: string,
	add: boolean,
): void {
	const { route, rootSessionId } = callCtx;
	if (add) {
		if (route.isFresh) {
			runtime.freshSessions.add(sessionName);
			runtime.activeFreshSessions?.set(rootSessionId, sessionName);
		}
		return;
	}
	runtime.freshSessions.delete(sessionName);
	if (runtime.activeFreshSessions?.get(rootSessionId) === sessionName) {
		runtime.activeFreshSessions.delete(rootSessionId);
	}
}

function trackManagedSession(
	runtime: BrowserToolRuntime,
	callCtx: CallContext,
	add: boolean,
): void {
	const { parsed, route, managedFreshSession } = callCtx;
	if (!add && !parsed.isClose) {
		return;
	}
	if (managedFreshSession !== undefined) {
		trackFreshSession(runtime, callCtx, managedFreshSession, add);
		return;
	}

	if (
		route.effectiveMode === "bypass" &&
		parsed.explicitSession === undefined &&
		route.kind === "direct" &&
		hasText(route.sessionName)
	) {
		runtime.bypassSessions?.[add ? "add" : "delete"](route.sessionName);
	}
}

/** Create the lean, native `agent_browser` tool definition. */
export function createBrowserTool(
	pi: Pick<ExtensionAPI, "events">,
	runtime: BrowserToolRuntime,
	options?: BrowserToolOptions,
): ToolDefinition<typeof AgentBrowserParamsSchema, AgentBrowserDetails> {
	const env = options?.env ?? process.env;
	const { activeFreshSessions } = Object.assign(runtime, {
		activeFreshSessions: runtime.activeFreshSessions ?? new Map<string, string>(),
	});
	return {
		name: "agent_browser",
		label: "Browser",
		description: BROWSER_TOOL_DESCRIPTION,
		promptSnippet: BROWSER_PROMPT_SNIPPET,
		promptGuidelines: [...BROWSER_PROMPT_GUIDELINES],
		parameters: AgentBrowserParamsSchema,
		outputSchema: AgentBrowserOutputSchema,

		async execute(
			_toolCallId: string,
			params: AgentBrowserParams,
			signal: AbortSignal | undefined,
			_onUpdate,
			ctx: ExtensionToolContext,
		): Promise<AgentToolResult<AgentBrowserDetails>> {
			const cwd = resolveExecutionCwd(pi, ctx);
			if (!isDirectoryAvailable(cwd)) {
				return {
					isError: true,
					content: [{ type: "text", text: `Execution directory does not exist: ${cwd}` }],
					details: { mode: "error", exitCode: 1, args: redactArgv(params.args) },
				};
			}

			const callCtx = buildCallContext({ cwd, params, ctx, activeFreshSessions, env, signal });
			trackManagedSession(runtime, callCtx, true);
			if (isSharedCloseRoute(callCtx)) {
				return executeSharedClose(callCtx);
			}

			const useJsonEnvelope =
				!callCtx.parsed.isInspection &&
				!callCtx.parsed.isStatelessLocal &&
				callCtx.parsed.explicitJson !== false;
			let routed: RoutedRunResult;
			try {
				routed = await runRoutedBrowserProcess(callCtx, useJsonEnvelope);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					isError: true,
					content: [{ type: "text", text: redactText(message) }],
					details: baseDetails(callCtx, 1),
				};
			}

			trackManagedSession(runtime, callCtx, false);
			return finalizeProcessResult(
				routed.proc,
				callCtx,
				routed.useJsonEnvelope,
				routed.tabSyncWarning,
			);
		},
	};
}
