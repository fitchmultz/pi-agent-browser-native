import { rmSync } from "node:fs";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { isCrossMachineMove } from "../../../src/portable/logical-state.js";
import { getLocalMachineId } from "./machine-id.js";
import { withTabProfileLock } from "./profile-lock.js";
import { publishBrowserState, restoredSharedProfile } from "./browser-state.js";
import { isTrustedDirectory } from "./config-layers.js";
import type { AgentBrowserParams } from "./browser-tool.js";
import { parseArgv, type ParsedArgv } from "./argv.js";
import {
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
	isRootFreshSession,
	managedHostReady,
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
import { applyOutputPathOrTruncate, prependWarning } from "./output-save.js";
import {
	daemonInventory,
	type DaemonInventory,
	closeSucceeded,
	inspectActiveDaemonPid,
	inventoryEnv,
	invalidateTabBinding,
	recordCommandApproval,
	replayApproval,
	runSharedConfirmation,
} from "./shared-session.js";
import { renderOverflow } from "./spill.js";
import {
	batchSteps,
	classifyTabAction,
	extractParsedTabSyncUpdates,
	isStaleCdpError,
	readLocalSessionMarker,
	reportsTabGone,
	isPartialBatch,
	reportsUnexpectedLaunch,
} from "./tab-sync.js";

interface CallContext extends BrowserOutputContext {
	readonly profileOverride: string | undefined;
	readonly runtime: BrowserToolRuntime;
	readonly projectTrusted: boolean;
	readonly params: AgentBrowserParams;
	readonly config: BrowserConfig;
	readonly env: NodeJS.ProcessEnv;
	readonly ownerPid: number;
	readonly sessionId: string;
	readonly rootSessionId: string;
	readonly managedFreshSession: string | undefined;
	readonly inventory: DaemonInventory;
	readonly freshKey: string;
	readonly readOnlyInvocation: boolean;
	readonly unsupportedWaitTimeout?: string;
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
	if (closed.closed) {
		publishBrowserState(ctx, { closed: true });
	}
	const rawText = formatSharedCloseRawText(sessionName, closed);
	const { visibleText, savedPath, saveWarning } = applyOutputPathOrTruncate(
		rawText,
		ctx.outputPath,
		ctx.cwd,
	);
	const text = prependWarning(
		saveWarning,
		pickNonEmpty(visibleText, closed.closed ? "OK" : "Failed to close session."),
	);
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

const PRE_DISPATCH_CDP_ERROR =
	/^(?:Error:\s*)?(?:CDP connection failed:|Failed to connect to CDP:)/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesPreDispatchError(text: string): boolean {
	return PRE_DISPATCH_CDP_ERROR.test(text.trimStart());
}

function hasOutcomeUnknown(proc: RunProcessResult): boolean {
	if (proc.spill?.errorCode === "outcome_unknown") {
		return true;
	}
	const parsed = parseProcessJson(proc);
	const steps = batchSteps(parsed);
	if (steps !== undefined) {
		return steps.some(
			(step) =>
				isRecord(step) &&
				(step.code === "outcome_unknown" ||
					(typeof step.error === "string" && /\boutcome_unknown\b/u.test(step.error))),
		);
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
		return ctx.parsed.command !== "batch" || ctx.readOnlyInvocation;
	}
	return isStaleCdpError(`${proc.stderr}\n${proc.stdout}`) && ctx.readOnlyInvocation;
}

function shouldReattachSharedCall(ctx: CallContext, proc: RunProcessResult): boolean {
	if (ctx.signal?.aborted === true || proc.aborted || proc.timedOut || hasOutcomeUnknown(proc)) {
		return false;
	}
	if (reportsTabGone(proc, ctx.parsed.command)) {
		return ctx.readOnlyInvocation && !isPartialBatch(proc);
	}
	const unexpectedLaunch =
		proc.spill?.unexpectedLocalBrowser === true || reportsUnexpectedLaunch(parseProcessJson(proc));
	if (unexpectedLaunch) {
		return ctx.readOnlyInvocation;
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
	const tabGone = reportsTabGone(proc, ctx.parsed.command);
	if (!tabGone && (proc.aborted || proc.timedOut || hasText(proc.spawnError))) {
		return undefined;
	}
	try {
		const updates =
			proc.spill?.tabUpdates ?? extractParsedTabSyncUpdates(ctx.parsed, parseProcessJson(proc));
		const ordered =
			tabGone && !updates.some((step) => step.action === "gone")
				? [{ action: "gone" as const }, ...updates]
				: updates;
		if (ordered.length > 0) {
			const gone = syncAttachedSessionTabs({
				path,
				parsed: ctx.parsed,
				stdout: proc.stdout,
				spillUpdates: ordered,
			});
			if (gone.length > 0 && ctx.route.sessionName !== undefined) {
				invalidateTabBinding(ctx.route.sessionName, ctx.cwd, ctx.env, gone);
			}
		}
		return undefined;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `Tab state sync skipped: ${redactText(message)}`;
	}
}

interface RoutedRunResult {
	readonly parked?: boolean;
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
	return { proc, useJsonEnvelope: true, parked: true };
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
				...(hasText(ctx.profileOverride) ? { profileOverride: ctx.profileOverride } : {}),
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
			instanceId: initRuntime(ctx.runtime).instance,
			config: ctx.config,
			reserveProfileHost,
			...(hasText(ctx.profileOverride) ? { profileOverride: ctx.profileOverride } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		},
		async (state) => {
			const { path } = state;
			const command = ctx.parsed.command;
			const pending = state.record.pendingApproval;
			ctx.runtime.ledger?.checkApprovalAction(pending);
			if (command === "confirm" || command === "deny") {
				const id = ctx.parsed.subcommand;
				const expiredId = ctx.runtime.ledger?.current?.expiredApprovalId;
				// A colliding local action must never be approved, but the verified
				// local slot may be cancelled so the session can continue.
				const blocked =
					expiredId !== undefined &&
					id === expiredId &&
					(command === "confirm" || pending?.id !== id);
				let approvalDenied = false;
				try {
					return await runSharedConfirmation({
						...state,
						...root,
						confirmationId: id,
						expired: state.expired || blocked,
						onDenied: () => {
							approvalDenied = true;
						},
						run,
					});
				} finally {
					publishBrowserState(ctx, { path, approvalDenied });
				}
			}
			if (pending !== undefined) {
				publishBrowserState(ctx, { path });
				return approvalResult(replayApproval(pending));
			}
			const dispatchLocked = async () => {
				const result = await run();
				const warning = syncSharedTabsAfterRun(ctx, path, result.proc);
				const parked = await recordCommandApproval({
					...root,
					path,
					proc: result.proc,
					parsed: ctx.parsed,
				});
				return { ...result, parked, ...(warning === undefined ? {} : { tabSyncWarning: warning }) };
			};
			const dispatch = async () => {
				if (command !== "tab" && (command !== "batch" || ctx.readOnlyInvocation)) {
					return dispatchLocked();
				}
				const marker = readLocalSessionMarker(path);
				return withTabProfileLock(
					marker?.port === undefined ? undefined : marker.profileDir,
					dispatchLocked,
					ctx.signal,
				);
			};
			const result = await (ctx.parsed.readsExplicitUrl
				? dispatch()
				: runWithSharedTab(req, dispatch, state.precheckDaemonPid));
			const action = classifyTabAction(ctx.parsed.command, ctx.parsed.subcommand);
			publishBrowserState(ctx, {
				path,
				freshApprovalRecorded: result.parked === true,
				...(action === undefined ? {} : { tabAction: action }),
			});
			return result;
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
	readonly runtime: BrowserToolRuntime;
	readonly env: NodeJS.ProcessEnv;
	readonly signal: AbortSignal | undefined;
}): CallContext {
	const { cwd, params, ctx, runtime, env, signal } = options;
	const projectTrusted = isTrustedDirectory(ctx, cwd);
	const config = loadConfig({
		cwd,
		isProjectTrusted: projectTrusted,
		env,
	});
	const parsed: ParsedArgv = parseArgv(
		params.args,
		params.stdin === undefined ? {} : { batchStdin: params.stdin },
	);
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
		runtime.activeFreshSessions ?? new Map(),
		freshKey,
	);
	// Fresh and explicit upstream routes take precedence over any profile override.
	const trimmed = params.profile?.trim();
	const profileOverride = hasText(trimmed)
		? trimmed
		: restoredSharedProfile(runtime, sessionId, rootSessionId);
	const route: SessionRoute = planSessionRoute({
		parsed,
		config: config.browser,
		rootSessionId,
		...(managedFreshSession !== undefined ? { freshSessionName: managedFreshSession } : {}),
		...(hasText(profileOverride) ? { profileOverride } : {}),
	});
	return {
		runtime,
		projectTrusted,
		profileOverride,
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
		readOnlyInvocation: parsed.isReadOnly,
		...(parsed.unsupportedWaitTimeout !== undefined
			? { unsupportedWaitTimeout: parsed.unsupportedWaitTimeout }
			: {}),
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
	if (route.kind !== "direct" && managedFreshSession === undefined) {
		return run();
	}
	return runManaged(
		{
			runtime: initRuntime(runtime),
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

async function resumeFreshSession(ctx: CallContext): Promise<CallContext> {
	const { runtime, route, rootSessionId, freshKey, inventory, cwd, env } = ctx;
	const state = runtime.ledger?.current;
	const name = state?.activeFreshSession;
	if (
		!route.isFresh ||
		runtime.activeFreshSessions?.has(freshKey) === true ||
		state?.rootId !== rootSessionId ||
		state.sessionNamespace !== ctx.sessionId ||
		name === undefined ||
		isCrossMachineMove(state, getLocalMachineId()) ||
		!isRootFreshSession(rootSessionId, name)
	) {
		return ctx;
	}
	const daemon = await inspectActiveDaemonPid(name, cwd, inventoryEnv(inventory, env));
	if (daemon.status !== "live") {
		return ctx;
	}
	// runManaged publishes the verified session into activeFreshSessions before dispatch.
	return {
		...ctx,
		managedFreshSession: name,
		route: planSessionRoute({
			parsed: ctx.parsed,
			config: ctx.config,
			rootSessionId,
			freshSessionName: name,
		}),
	};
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

	let callCtx = buildCallContext({
		cwd,
		params,
		ctx,
		runtime,
		env,
		signal,
	});
	const unsupported = unsupportedWaitResult(callCtx);
	if (unsupported !== undefined) {
		return unsupported;
	}

	const useJsonEnvelope =
		!callCtx.parsed.isInspection &&
		!callCtx.parsed.isStatelessLocal &&
		callCtx.parsed.explicitJson !== false;
	let routed: RoutedRunResult;
	try {
		if (!(await managedHostReady(ctx))) {
			return errorToolResult("Browser ownership was not transferred to this worker.", callCtx);
		}

		if (isSharedCloseRoute(callCtx)) {
			return await executeSharedClose(callCtx);
		}
		if (callCtx.route.isFresh) {
			callCtx = await resumeFreshSession(callCtx);
		}
		routed = await dispatchManaged(runtime, callCtx, useJsonEnvelope);
		if (callCtx.route.kind === "direct") {
			const activeFresh = runtime.activeFreshSessions?.get(callCtx.freshKey);
			publishBrowserState(callCtx, {
				closed: callCtx.parsed.isClose && closeSucceeded(routed.proc),
				...(activeFresh === undefined ? {} : { activeFresh }),
			});
		}
	} catch (error) {
		return dispatchFailureResult(error, signal, callCtx);
	}
	return finalizeRoutedResult(routed, callCtx);
}
