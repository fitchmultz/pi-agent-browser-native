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
	parseProcessJson,
	pickNonEmpty,
	type AgentBrowserDetails,
	type BrowserOutputContext,
} from "./browser-output.js";
import { loadConfig, resolvePathSafe, type BrowserConfig } from "./config.js";
import {
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	BROWSER_TOOL_DESCRIPTION,
} from "./guidance.js";
import {
	resolveWatchdogTimeoutMs,
	runAgentBrowser,
	withBackgroundEnv,
	withDefaultIdleTimeoutEnv,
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
	ensureSessionAttachedLocked,
	ensureSharedHost,
	syncAttachedSessionTabs,
	withSharedSessionOwner,
} from "./shared-browser.js";
import {
	initRuntime,
	runManaged,
	sessionKey,
	type BrowserToolRuntime,
} from "./managed-sessions.js";
import {
	daemonInventory,
	type DaemonInventory,
	recordCommandApproval,
	replayApproval,
	runSharedConfirmation,
} from "./shared-session.js";
import { renderOverflow } from "./spill.js";
import {
	extractParsedTabSyncUpdates,
	isStaleCdpError,
	reportsUnexpectedLaunch,
} from "./tab-sync.js";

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

export type { BrowserToolRuntime } from "./managed-sessions.js";

export interface BrowserToolOptions {
	readonly env?: NodeJS.ProcessEnv;
}

interface CallContext extends BrowserOutputContext {
	readonly params: AgentBrowserParams;
	readonly config: BrowserConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly ownerPid: number;
	readonly instance: string;
	readonly rootSessionId: string;
	readonly managedFreshSession: string | undefined;
	readonly inventory: DaemonInventory;
	readonly freshKey: string;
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

function formatSharedCloseRawText(
	sessionName: string,
	closed: Awaited<ReturnType<typeof closeSharedAttachedSession>>,
): string {
	if (!closed.closed) {
		const failureRaw = pickNonEmpty(closed.stderr, closed.stdout);
		return redactText((failureRaw.length > 0 ? failureRaw : "Failed to close session.").trim());
	}
	if (closed.hostStopped === true) {
		return `Closed session tab, disconnected ${sessionName}, and stopped idle shared browser.`;
	}
	return `Closed session tab and disconnected ${sessionName} (shared persistent browser kept running).`;
}

async function executeSharedClose(ctx: CallContext): Promise<AgentToolResult<AgentBrowserDetails>> {
	const sessionName = ctx.route.sessionName ?? "";
	const closed = await closeSharedAttachedSession({
		sessionName,
		cwd: ctx.cwd,
		env: ctx.env,
		...(ctx.signal ? { signal: ctx.signal } : {}),
	});
	const rawText = formatSharedCloseRawText(sessionName, closed);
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
		proc.spill?.unexpectedLocalBrowser === true || reportsUnexpectedLaunch(parseProcessJson(proc))
	);
}

function syncSharedTabsAfterRun(
	ctx: CallContext,
	path: string,
	proc: RunProcessResult,
): string | undefined {
	if (proc.aborted || proc.timedOut || hasText(proc.spawnError)) {
		return undefined;
	}
	try {
		const updates =
			proc.spill?.tabUpdates ?? extractParsedTabSyncUpdates(ctx.parsed, parseProcessJson(proc));
		if (updates.length > 0) {
			syncAttachedSessionTabs({
				path,
				parsed: ctx.parsed,
				stdout: proc.stdout,
				spillUpdates: updates,
			});
		}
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
}

function approvalResult(proc: RunProcessResult): RoutedRunResult {
	return { proc, useJsonEnvelope: true };
}

async function runWithSharedTab(
	req: SharedRunRequest,
	run: () => Promise<RoutedRunResult & { readonly parked: boolean }>,
	precheckDaemonPid?: () => Promise<number | null>,
): Promise<RoutedRunResult> {
	const { ctx, sessionName, childEnv } = req;
	const attach = async (forceReattach: boolean) => {
		const [host, precheckedDaemonPid] = await Promise.all([
			ensureSharedHost({
				config: ctx.config,
				...(hasText(ctx.params.profile) ? { profileOverride: ctx.params.profile } : {}),
				cwd: ctx.cwd,
				env: ctx.env,
				...(ctx.signal ? { signal: ctx.signal } : {}),
			}),
			forceReattach ? undefined : precheckDaemonPid?.(),
		]);
		return ensureSessionAttachedLocked({
			ownerPid: ctx.ownerPid,
			sessionName,
			host,
			cwd: ctx.cwd,
			env: childEnv,
			background: req.background,
			forceReattach,
			...(precheckedDaemonPid !== undefined ? { precheckedDaemonPid } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
	};
	const parked = await attach(false);
	if (parked !== undefined) {
		return approvalResult(parked);
	}
	const result = await run();
	if (result.parked || !shouldReattachSharedCall(result.proc)) {
		return result;
	}
	if (hasText(result.proc.spill?.path) && !hasText(ctx.params.outputPath)) {
		rmSync(result.proc.spill.path, { force: true });
	}
	const reattachApproval = await attach(true);
	return reattachApproval === undefined ? run() : approvalResult(reattachApproval);
}

async function attachAndRunShared(req: SharedRunRequest): Promise<RoutedRunResult> {
	const { ctx, sessionName, runArgs, childEnv } = req;
	if (ctx.parsed.explicitJson === false) {
		throw new Error(
			"Shared browser commands require JSON to track approvals. Remove --json false, or specify --session to use native plain-text output in a separate session.",
		);
	}
	const run = async (): Promise<RoutedRunResult> => {
		const proc = await runAgentBrowser({
			args: runArgs,
			renderOverflow: createOverflowRenderer(ctx, true),
			cwd: ctx.cwd,
			env: childEnv,
			...(ctx.params.stdin !== undefined ? { stdin: ctx.params.stdin } : {}),
			timeoutMs: ctx.timeoutMs,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		return { proc, useJsonEnvelope: true };
	};
	const root = { sessionName, cwd: ctx.cwd, env: ctx.env };
	const reserveProfileHost =
		!ctx.parsed.readsExplicitUrl &&
		ctx.parsed.command !== "confirm" &&
		ctx.parsed.command !== "deny";
	return withSharedSessionOwner(
		{
			...root,
			ownerPid: ctx.ownerPid,
			instance: ctx.instance,
			config: ctx.config,
			reserveProfileHost,
			...(hasText(ctx.params.profile) ? { profileOverride: ctx.params.profile } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		},
		async (state) => {
			if (ctx.parsed.command === "confirm" || ctx.parsed.command === "deny") {
				return runSharedConfirmation({
					...state,
					...root,
					confirmationId: ctx.parsed.subcommand,
					run,
				});
			}
			if (state.record.pendingApproval !== undefined) {
				return approvalResult(replayApproval(state.record.pendingApproval));
			}
			const { path } = state;
			const dispatch = async () => {
				const result = await run();
				const parked = await recordCommandApproval({
					...root,
					path,
					proc: result.proc,
				});
				return { ...result, parked };
			};
			const result = await (ctx.parsed.readsExplicitUrl
				? dispatch()
				: runWithSharedTab(req, dispatch, state.precheckDaemonPid));
			const warning = syncSharedTabsAfterRun(ctx, path, result.proc);
			return { ...result, ...(warning !== undefined ? { tabSyncWarning: warning } : {}) };
		},
	);
}

function resolveManagedFreshSession(
	sessionMode: AgentBrowserParams["sessionMode"],
	parsed: ParsedArgv,
	rootSessionId: string,
	activeFreshSessions: ReadonlyMap<string, string>,
	freshKey: string,
): string | undefined {
	if (
		sessionMode !== "fresh" ||
		hasText(parsed.explicitSession) ||
		parsed.isInspection ||
		parsed.isStatelessLocal
	) {
		return undefined;
	}
	const active = activeFreshSessions.get(freshKey);
	return parsed.isCloseAll ? active : (active ?? buildFreshSessionName(rootSessionId));
}

function buildCallContext(options: {
	readonly instance: string;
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
	const inventory = daemonInventory(
		cwd,
		parsed.configPath === undefined
			? env
			: { ...env, AGENT_BROWSER_CONFIG: resolvePathSafe(parsed.configPath, cwd) },
		parsed.namespace,
	);
	const freshKey = sessionKey(rootSessionId, inventory);
	const managedFreshSession = resolveManagedFreshSession(
		params.sessionMode,
		parsed,
		rootSessionId,
		activeFreshSessions,
		freshKey,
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
		instance: options.instance,
		rootSessionId,
		managedFreshSession,
		inventory,
		freshKey,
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
	const childEnv = withDefaultIdleTimeoutEnv(
		withBackgroundEnv(callCtx.env, enableBackground),
		callCtx.route.defaultIdleTimeoutMs,
	);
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

function dispatchManaged(
	runtime: Required<BrowserToolRuntime>,
	ctx: CallContext,
	useJsonEnvelope: boolean,
): Promise<RoutedRunResult> {
	const { parsed, route, managedFreshSession, inventory, ownerPid, env } = ctx;
	const run = () => runRoutedBrowserProcess(ctx, useJsonEnvelope);
	const sessionName = managedFreshSession ?? route.sessionName;
	if (parsed.explicitSession !== undefined || sessionName === undefined) {
		return run();
	}
	if (route.kind !== "direct" && managedFreshSession === undefined) {
		return run();
	}
	return runManaged(
		{
			runtime,
			inventory,
			sessionName,
			ownerPid,
			env,
			root: ctx.rootSessionId,
			isClose: parsed.isClose,
			bypass: route.kind === "direct" && route.effectiveMode === "bypass",
			...(managedFreshSession !== undefined ? { freshKey: ctx.freshKey } : {}),
			...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
		},
		run,
	);
}

/** Create the lean, native `agent_browser` tool definition. */
export function createBrowserTool(
	pi: Pick<ExtensionAPI, "events">,
	runtime: BrowserToolRuntime,
	options?: BrowserToolOptions,
): ToolDefinition<typeof AgentBrowserParamsSchema, AgentBrowserDetails> {
	const env = options?.env ?? process.env;
	const managed = initRuntime(runtime);
	const { activeFreshSessions } = managed;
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

			const callCtx = buildCallContext({
				cwd,
				params,
				ctx,
				activeFreshSessions,
				env,
				signal,
				instance: managed.instance,
			});

			const useJsonEnvelope =
				!callCtx.parsed.isInspection &&
				!callCtx.parsed.isStatelessLocal &&
				callCtx.parsed.explicitJson !== false;
			let routed: RoutedRunResult;
			try {
				if (isSharedCloseRoute(callCtx)) {
					return await executeSharedClose(callCtx);
				}
				routed = await dispatchManaged(managed, callCtx, useJsonEnvelope);
			} catch (error) {
				if (signal?.aborted === true) {
					return buildAbortedOrTimedOutResult(
						{ stdout: "", stderr: "", exitCode: 130, aborted: true, timedOut: false },
						callCtx,
					);
				}
				const message = error instanceof Error ? error.message : String(error);
				return {
					isError: true,
					content: [{ type: "text", text: redactText(message) }],
					details: baseDetails(callCtx, 1),
				};
			}

			return finalizeProcessResult(
				routed.proc,
				callCtx,
				routed.useJsonEnvelope,
				routed.tabSyncWarning,
			);
		},
	};
}
