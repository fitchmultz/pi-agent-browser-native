import { rmSync } from "node:fs";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentBrowserParams } from "./browser-tool.js";
import { parseArgv, type ParsedArgv } from "./argv.js";
import { batchPositionalCommands, splitBatchCommand } from "./argv-tables.js";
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
import { isExistingDirectory, loadConfig, resolvePathSafe, type BrowserConfig } from "./config.js";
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

interface CallContext extends BrowserOutputContext {
	readonly params: AgentBrowserParams;
	readonly config: BrowserConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly ownerPid: number;
	readonly sessionId: string;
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

const READ_ONLY_COMMANDS = new Set(["get", "is", "snapshot", "wait", "read"]);
const READ_ONLY_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["tab", new Set(["list"])],
	["cookies", new Set(["get"])],
	["state", new Set(["list", "show"])],
	["auth", new Set(["list", "show"])],
	["session", new Set(["list", "info", "id"])],
]);
const PRE_DISPATCH_CDP_ERROR =
	/^(?:Error:\s*)?(?:CDP connection failed:|Failed to connect to CDP:)/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasReadOnlyCommandFlags(parsed: ParsedArgv): boolean {
	if (parsed.command === "wait" && (parsed.waitHasFn || parsed.waitHasDownload)) {
		return false;
	}
	return !(parsed.command === "snapshot" && parsed.snapshotUpdatesDelta);
}

function isReadOnlySubcommand(command: string, subcommand: string | undefined): boolean {
	const allowed = READ_ONLY_SUBCOMMANDS.get(command);
	return allowed !== undefined && subcommand !== undefined && allowed.has(subcommand);
}

function isReadOnlyParsed(parsed: ParsedArgv): boolean {
	const command = parsed.command;
	if (parsed.isInspection || command === undefined || !hasReadOnlyCommandFlags(parsed)) {
		return false;
	}
	if (READ_ONLY_COMMANDS.has(command)) {
		return true;
	}
	if (command === "cookies" && parsed.subcommand === undefined) {
		return true;
	}
	return isReadOnlySubcommand(command, parsed.subcommand);
}

function batchStdinSteps(stdin: string | undefined): readonly (readonly string[])[] | undefined {
	const trimmed = stdin?.trim();
	if (trimmed === undefined || trimmed.length === 0) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!Array.isArray(parsed)) {
			return undefined;
		}
		const steps: (readonly string[])[] = [];
		for (const step of parsed) {
			if (!Array.isArray(step) || !step.every((item): item is string => typeof item === "string")) {
				return undefined;
			}
			steps.push(step);
		}
		return steps;
	} catch {
		return undefined;
	}
}

interface BatchStdinAnalysis {
	readonly timeoutMs?: number;
	readonly unsupportedWaitTimeout?: string;
}

function analyzeBatchStdin(stdin: string | undefined): BatchStdinAnalysis {
	const steps = batchStdinSteps(stdin);
	if (steps === undefined) {
		return {};
	}
	let total = 0;
	let foundTimeout = false;
	let unsupportedWaitTimeout: string | undefined;
	for (const step of steps) {
		const parsed = parseArgv(step, { batchItem: true });
		unsupportedWaitTimeout ??= parsed.unsupportedWaitTimeout;
		if (parsed.evalTimeoutMs !== undefined) {
			total += parsed.evalTimeoutMs;
			foundTimeout = true;
		}
	}
	return {
		...(foundTimeout ? { timeoutMs: Math.min(total, Number.MAX_SAFE_INTEGER) } : {}),
		...(unsupportedWaitTimeout !== undefined ? { unsupportedWaitTimeout } : {}),
	};
}

function unsupportedWaitTimeoutFor(
	parsed: ParsedArgv,
	params: AgentBrowserParams,
): string | undefined {
	if (parsed.unsupportedWaitTimeout !== undefined) {
		return parsed.unsupportedWaitTimeout;
	}
	return parsed.command === "batch"
		? analyzeBatchStdin(params.stdin).unsupportedWaitTimeout
		: undefined;
}

function isReadOnlyArgv(args: readonly string[]): boolean {
	return isReadOnlyParsed(parseArgv(args, { batchItem: true }));
}

function isReadOnlyBatch(parsed: ParsedArgv, params: AgentBrowserParams): boolean {
	let sawCommands = false;
	if (params.stdin !== undefined && params.stdin.trim().length > 0) {
		const steps = batchStdinSteps(params.stdin);
		if (steps === undefined) {
			return false;
		}
		sawCommands = true;
		for (const command of steps) {
			if (!isReadOnlyArgv(command)) {
				return false;
			}
		}
	}
	const positional = batchPositionalCommands(params.args, parsed.commandIndex);
	if (positional.length > 0) {
		sawCommands = true;
		for (const command of positional) {
			const tokens = splitBatchCommand(command);
			if (!isReadOnlyArgv(tokens)) {
				return false;
			}
		}
	}
	return sawCommands;
}

function isReadOnlyInvocation(ctx: CallContext): boolean {
	return ctx.parsed.command === "batch"
		? isReadOnlyBatch(ctx.parsed, ctx.params)
		: isReadOnlyParsed(ctx.parsed);
}

function matchesPreDispatchError(text: string): boolean {
	return PRE_DISPATCH_CDP_ERROR.test(text.trimStart());
}

function hasOutcomeUnknown(proc: RunProcessResult): boolean {
	if (proc.spill?.errorCode === "outcome_unknown") {
		return true;
	}
	const parsed = parseProcessJson(proc);
	if (Array.isArray(parsed)) {
		return parsed.some((step) => isRecord(step) && step.code === "outcome_unknown");
	}
	if (isRecord(parsed) && parsed.code === "outcome_unknown") {
		return true;
	}
	return proc.exitCode !== 0 && /\boutcome_unknown\b/u.test(`${proc.stderr}\n${proc.stdout}`);
}

function isPreDispatchFailure(proc: RunProcessResult): boolean {
	if (proc.exitCode === 0 || proc.spill !== undefined) {
		return false;
	}
	const parsed = parseProcessJson(proc);
	if (Array.isArray(parsed)) {
		const first: unknown = parsed[0];
		if (!isRecord(first) || first.success === true) {
			return false;
		}
		const error = typeof first.error === "string" ? first.error : "";
		return matchesPreDispatchError(error);
	}
	if (isRecord(parsed)) {
		const error = typeof parsed.error === "string" ? parsed.error : "";
		return matchesPreDispatchError(error);
	}
	return matchesPreDispatchError(`${proc.stderr}\n${proc.stdout}`);
}

function failureAllowsReplay(ctx: CallContext, proc: RunProcessResult): boolean {
	if (isPreDispatchFailure(proc)) {
		return ctx.parsed.command !== "batch" || isReadOnlyInvocation(ctx);
	}
	return isStaleCdpError(`${proc.stderr}\n${proc.stdout}`) && isReadOnlyInvocation(ctx);
}

function shouldReattachSharedCall(ctx: CallContext, proc: RunProcessResult): boolean {
	if (proc.aborted || proc.timedOut || hasOutcomeUnknown(proc)) {
		return false;
	}
	const unexpectedLaunch =
		proc.spill?.unexpectedLocalBrowser === true || reportsUnexpectedLaunch(parseProcessJson(proc));
	if (unexpectedLaunch) {
		return isReadOnlyInvocation(ctx);
	}
	if (proc.exitCode === 0) {
		return false;
	}
	return failureAllowsReplay(ctx, proc);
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
	if (result.parked || !shouldReattachSharedCall(ctx, result.proc)) {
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
			sessionId: ctx.sessionId,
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
	const sessionId = ctx.sessionManager.getSessionId();
	const rootSessionId = resolveRootSessionId(sessionId, env, ownerPid);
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
	const stdinTimeoutMs =
		parsed.command === "batch" ? analyzeBatchStdin(params.stdin).timeoutMs : undefined;
	const derivedTimeoutMs = Math.max(parsed.evalTimeoutMs ?? 0, stdinTimeoutMs ?? 0);
	return {
		parsed,
		route,
		params,
		config: config.browser,
		env,
		cwd,
		ownerPid,
		sessionId,
		rootSessionId,
		managedFreshSession,
		inventory,
		freshKey,
		redactedArgs: redactArgv(params.args),
		timeoutMs: resolveWatchdogTimeoutMs(
			params.timeoutMs,
			derivedTimeoutMs > 0 ? derivedTimeoutMs : undefined,
		),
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
	runtime: BrowserToolRuntime,
	ctx: CallContext,
	useJsonEnvelope: boolean,
): Promise<RoutedRunResult> {
	const { parsed, route, managedFreshSession, inventory, ownerPid, env } = ctx;
	const run = () => runRoutedBrowserProcess(ctx, useJsonEnvelope);
	const sessionName = managedFreshSession ?? route.sessionName;
	if (parsed.explicitSession !== undefined || sessionName === undefined) {
		return run();
	}
	const managed = initRuntime(runtime);
	if (route.kind !== "direct" && managedFreshSession === undefined) {
		return run();
	}
	return runManaged(
		{
			runtime: managed,
			inventory,
			sessionName,
			ownerPid,
			env,
			root: ctx.rootSessionId,
			sessionId: ctx.sessionId,
			isClose: parsed.isClose,
			bypass: route.kind === "direct" && route.effectiveMode === "bypass",
			...(managedFreshSession !== undefined ? { freshKey: ctx.freshKey } : {}),
			...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
		},
		run,
	);
}

interface ExecuteBrowserOptions {
	readonly pi: Pick<ExtensionAPI, "events">;
	readonly runtime: BrowserToolRuntime;
	readonly env: NodeJS.ProcessEnv;
	readonly params: AgentBrowserParams;
	readonly signal: AbortSignal | undefined;
	readonly ctx: ExtensionToolContext;
}

export function executeBrowser(
	options: ExecuteBrowserOptions,
): Promise<AgentToolResult<AgentBrowserDetails>> {
	return executeBrowserInPass(options);
}

function errorToolResult(
	message: string,
	callCtx: CallContext,
): AgentToolResult<AgentBrowserDetails> {
	return {
		isError: true,
		content: [{ type: "text", text: redactText(message) }],
		details: baseDetails(callCtx, 1),
	};
}

function unsupportedWaitResult(
	callCtx: CallContext,
	params: AgentBrowserParams,
): AgentToolResult<AgentBrowserDetails> | undefined {
	const option = unsupportedWaitTimeoutFor(callCtx.parsed, params);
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

function dispatchFailureResult(
	error: unknown,
	signal: AbortSignal | undefined,
	callCtx: CallContext,
): AgentToolResult<AgentBrowserDetails> {
	if (signal?.aborted === true) {
		return buildAbortedOrTimedOutResult(
			{ stdout: "", stderr: "", exitCode: 130, aborted: true, timedOut: false },
			callCtx,
		);
	}
	return errorToolResult(error instanceof Error ? error.message : String(error), callCtx);
}

function finalizeRoutedResult(
	routed: RoutedRunResult,
	callCtx: CallContext,
): AgentToolResult<AgentBrowserDetails> {
	try {
		return finalizeProcessResult(
			routed.proc,
			callCtx,
			routed.useJsonEnvelope,
			routed.tabSyncWarning,
		);
	} catch (error) {
		return errorToolResult(error instanceof Error ? error.message : String(error), callCtx);
	}
}

async function executeBrowserInPass(
	options: ExecuteBrowserOptions,
): Promise<AgentToolResult<AgentBrowserDetails>> {
	const { pi, runtime, env, params, signal, ctx } = options;
	const cwd = resolveExecutionCwd(pi, ctx);
	if (!isExistingDirectory(cwd)) {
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
		activeFreshSessions: runtime.activeFreshSessions ?? new Map<string, string>(),
		env,
		signal,
	});
	const unsupported = unsupportedWaitResult(callCtx, params);
	if (unsupported !== undefined) {
		return unsupported;
	}

	const useJsonEnvelope =
		!callCtx.parsed.isInspection &&
		!callCtx.parsed.isStatelessLocal &&
		callCtx.parsed.explicitJson !== false;
	let routed: RoutedRunResult;
	try {
		if (isSharedCloseRoute(callCtx)) {
			return await executeSharedClose(callCtx);
		}
		routed = await dispatchManaged(runtime, callCtx, useJsonEnvelope);
	} catch (error) {
		return dispatchFailureResult(error, signal, callCtx);
	}
	return finalizeRoutedResult(routed, callCtx);
}
