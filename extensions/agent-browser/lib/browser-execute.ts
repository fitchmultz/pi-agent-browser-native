import { rmSync } from "node:fs";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "../../../src/portable/schemas.js";
import { withTabProfileLock } from "./profile-lock.js";
import { publishBrowserState, restoredSharedProfile } from "./browser-state.js";
import { isTrustedDirectory } from "./config-layers.js";
import type { AgentBrowserParams } from "./browser-tool.js";
import { parseArgv, type ParsedArgv } from "../../../src/portable/argv.js";
import {
	baseDetails,
	buildAbortedOrTimedOutResult,
	buildJsonEnvelopeResult,
	buildPlainTextResult,
	buildSpillResult,
	collectScreenshotPaths,
	type AgentBrowserDetails,
	type BrowserOutputContext,
} from "./browser-output.js";
import {
	isExistingDirectory,
	loadConfig,
	resolveWorkingDirectory,
	type BrowserConfig,
} from "./config.js";
import {
	resolveWatchdogTimeoutMs,
	runAgentBrowser,
	withBackgroundEnv,
	withDefaultIdleTimeoutEnv,
	type RunProcessResult,
} from "./process.js";
import { redactArgv, redactText } from "../../../src/portable/redact.js";
import {
	buildRootSessionName,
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
	invalidateTabBinding,
	inventoryEnv,
	readLiveAttachmentRecord,
	recordCommandApproval,
	runSharedConfirmation,
	scopedMarkerPath,
} from "./shared-session.js";
import {
	clearRootProfileSelectionIfMatches,
	readPersistedRootProfile,
	resolveRootProfileSelection,
	syncRootProfileSelection,
} from "./root-profile.js";
import {
	coalesceFreshVerification,
	isApprovalResolutionCommand,
	resolveFreshCallState,
} from "./fresh-session.js";
import { compactCommandSummary, replayApproval } from "../../../src/portable/approval.js";
import { renderOverflow } from "./spill.js";
import {
	readLocalSessionMarker,
	type PendingApproval,
	type SharedSessionRecord,
} from "./tab-sync.js";
import { MAX_BATCH_IMAGES, hasText, pickNonEmpty } from "../../../src/portable/browser-output.js";
import {
	canReattach,
	classifyTabAction,
	extractParsedTabSyncEvents,
	parseProcessJson,
	readResponseData,
	reportsTabGone,
} from "../../../src/portable/tab-sync.js";

interface CallContext extends BrowserOutputContext {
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
		const selectionCleared = await clearRootProfileSelectionIfMatches({
			baseRootSession: buildRootSessionName(ctx.rootSessionId),
			inventory: ctx.inventory,
			cwd: ctx.cwd,
			env: ctx.env,
			closedProfile: ctx.profileOverride,
			...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
		});
		const clearProfileOverride =
			selectionCleared ||
			(hasText(ctx.profileOverride) &&
				restoredSharedProfile(ctx.runtime, ctx.sessionId, ctx.rootSessionId) ===
					ctx.profileOverride.trim());
		publishBrowserState(ctx, { closed: true, clearProfileOverride });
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
			...(ctx.parsed.batchCommands !== undefined
				? { batchCommands: ctx.parsed.batchCommands }
				: {}),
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
			proc.spill?.tabUpdates ?? extractParsedTabSyncEvents(ctx.parsed, parseProcessJson(proc));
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
	readonly approvalReplayed?: boolean;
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

function replayPendingApproval(ctx: CallContext, pending: PendingApproval): RoutedRunResult {
	const proc = replayApproval(
		pending,
		pending.commandSummary,
		compactCommandSummary(ctx.redactedArgs),
	);
	return { ...approvalResult(proc), approvalReplayed: true };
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
		const summary = compactCommandSummary(ctx.redactedArgs);
		return ensureSessionAttachedLocked({
			ownerPid: ctx.ownerPid,
			sessionName,
			host,
			cwd: ctx.cwd,
			env: childEnv,
			background: req.background,
			forceReattach,
			...(summary === undefined ? {} : { commandSummary: summary }),
			...(precheckedDaemonPid !== undefined ? { precheckedDaemonPid } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
	};
	const parked = await attach(false);
	if (parked !== undefined) {
		return approvalResult(parked);
	}
	const result = await run();
	if (
		result.parked ||
		ctx.signal?.aborted === true ||
		!canReattach(ctx.parsed, result.proc, "pre-dispatch")
	) {
		return result;
	}
	if (hasText(result.proc.spill?.path) && !hasText(ctx.params.outputPath)) {
		rmSync(result.proc.spill.path, { force: true });
	}
	const reattachApproval = await attach(true);
	return reattachApproval === undefined ? run() : approvalResult(reattachApproval);
}

interface SharedOwnerRoot {
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}

interface AttachedSharedState {
	readonly path: string;
	readonly record: SharedSessionRecord;
	readonly expired: boolean;
	readonly precheckDaemonPid?: () => Promise<number | null>;
}

async function confirmOrDenyShared(
	ctx: CallContext,
	root: SharedOwnerRoot,
	state: AttachedSharedState,
	command: "confirm" | "deny",
	run: () => Promise<RoutedRunResult>,
): Promise<RoutedRunResult> {
	const id = ctx.parsed.subcommand;
	const expiredId = ctx.runtime.ledger?.current?.expiredApprovalId;
	const pending = state.record.pendingApproval;
	// A colliding local action must never be approved, but the verified
	// local slot may be cancelled so the session can continue.
	const blocked =
		expiredId !== undefined && id === expiredId && (command === "confirm" || pending?.id !== id);
	let approvalDenied = false;
	try {
		return await runSharedConfirmation({
			...state,
			...root,
			confirmationId: id,
			command,
			expired: state.expired || blocked,
			onDenied: () => {
				approvalDenied = true;
			},
			run,
		});
	} finally {
		publishBrowserState(ctx, { path: state.path, approvalDenied });
	}
}

async function runAttachedShared(
	req: SharedRunRequest,
	ctx: CallContext,
	root: SharedOwnerRoot,
	state: AttachedSharedState,
	run: () => Promise<RoutedRunResult>,
): Promise<RoutedRunResult> {
	const { path } = state;
	const command = ctx.parsed.command;
	const pending = state.record.pendingApproval;
	ctx.runtime.ledger?.checkApprovalAction(pending);
	if (isApprovalResolutionCommand(command)) {
		return confirmOrDenyShared(ctx, root, state, command, run);
	}
	if (pending !== undefined) {
		publishBrowserState(ctx, { path });
		return replayPendingApproval(ctx, pending);
	}
	const dispatchLocked = async () => {
		const result = await run();
		const warning = syncSharedTabsAfterRun(ctx, path, result.proc);
		const summary = compactCommandSummary(ctx.redactedArgs);
		const parked = await recordCommandApproval({
			...root,
			path,
			proc: result.proc,
			parsed: ctx.parsed,
			...(summary === undefined ? {} : { commandSummary: summary }),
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
		freshApprovalRecorded: result.parked === true && result.approvalReplayed !== true,
		...(action === undefined ? {} : { tabAction: action }),
	});
	return result;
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
		(state) => runAttachedShared(req, ctx, root, state, run),
	);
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
	const baseRootSession = buildRootSessionName(rootSessionId);
	const readMarker = (profile?: string) =>
		inventory.socketDir === ""
			? undefined
			: readLocalSessionMarker(
					scopedMarkerPath(buildRootSessionName(rootSessionId, profile), inventory, env),
				);
	const baseRootMarker = readMarker();
	const { profileOverride, profileExplicit, profileCleared } = resolveRootProfileSelection({
		profileParam: params.profile,
		restoredProfile: restoredSharedProfile(runtime, sessionId, rootSessionId),
		persistedProfile: readPersistedRootProfile(
			baseRootSession,
			inventory,
			env,
			baseRootMarker?.sharedProfile,
		),
	});
	const effectiveSharedProfile = (profileOverride ?? config.browser.sharedProfile)?.trim();
	const rootMarker = hasText(effectiveSharedProfile)
		? readMarker(effectiveSharedProfile)
		: baseRootMarker;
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

async function recordFreshApprovalAfterRun(
	ctx: CallContext,
	markerPath: string,
	sessionName: string,
	result: RoutedRunResult,
): Promise<RoutedRunResult> {
	const summary = compactCommandSummary(ctx.redactedArgs);
	const parked = await recordCommandApproval({
		path: markerPath,
		sessionName,
		cwd: ctx.cwd,
		env: inventoryEnv(ctx.inventory, ctx.env),
		proc: result.proc,
		parsed: ctx.parsed,
		...(summary === undefined ? {} : { commandSummary: summary }),
	});
	return parked ? { ...result, parked: true } : result;
}

async function runManagedFresh(
	ctx: CallContext,
	baseRun: () => Promise<RoutedRunResult>,
	managedFreshSession: string,
): Promise<RoutedRunResult> {
	const markerPath = scopedMarkerPath(managedFreshSession, ctx.inventory, ctx.env);
	const invEnv = inventoryEnv(ctx.inventory, ctx.env);
	const { record, expired } = await readLiveAttachmentRecord({
		path: markerPath,
		sessionName: managedFreshSession,
		cwd: ctx.cwd,
		env: invEnv,
	});
	const pending = record?.pendingApproval;
	ctx.runtime.ledger?.checkApprovalAction(pending);
	const command = ctx.parsed.command;
	if (isApprovalResolutionCommand(command)) {
		if (expired) {
			throw new Error("The shared browser approval expired. Retry the browser command.");
		}
		if (record !== undefined && pending !== undefined) {
			return runSharedConfirmation({
				path: markerPath,
				sessionName: managedFreshSession,
				cwd: ctx.cwd,
				env: invEnv,
				record,
				expired: ctx.runtime.ledger?.current?.expiredApprovalId === pending.id,
				confirmationId: ctx.parsed.subcommand,
				command,
				run: baseRun,
			});
		}
	}
	if (record === undefined || pending === undefined || ctx.parsed.isClose) {
		const result = await baseRun();
		if (result.parked === true || isApprovalResolutionCommand(command)) {
			return result;
		}
		return recordFreshApprovalAfterRun(ctx, markerPath, managedFreshSession, result);
	}
	return replayPendingApproval(ctx, pending);
}

function dispatchManaged(
	runtime: BrowserToolRuntime,
	ctx: CallContext,
	useJsonEnvelope: boolean,
): Promise<RoutedRunResult> {
	const { parsed, route, managedFreshSession, inventory, ownerPid, env } = ctx;
	const sessionName = managedFreshSession ?? route.sessionName;
	const baseRun = () => runRoutedBrowserProcess(ctx, useJsonEnvelope);
	const run = () =>
		route.isFresh && managedFreshSession !== undefined
			? runManagedFresh(ctx, baseRun, managedFreshSession)
			: baseRun();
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

async function resumeFreshSession(ctx: CallContext): Promise<CallContext | undefined> {
	const { runtime, rootSessionId, freshKey, managedFreshSession } = ctx;
	if (managedFreshSession === undefined) {
		return ctx;
	}
	const name =
		runtime.activeFreshSessions?.get(freshKey) ??
		(ctx.freshNeedsLivenessCheck
			? await coalesceFreshVerification(ctx, managedFreshSession)
			: managedFreshSession);
	if (name === undefined) {
		return undefined;
	}
	if (name === managedFreshSession) {
		return ctx;
	}
	return {
		...ctx,
		managedFreshSession: name,
		freshNeedsLivenessCheck: false,
		route: planSessionRoute({
			parsed: ctx.parsed,
			config: ctx.config,
			cwd: ctx.cwd,
			rootSessionId,
			freshSessionName: name,
		}),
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

function freshApprovalOutcome(
	callCtx: CallContext,
	routed: RoutedRunResult,
): { readonly recorded: boolean; readonly denied: boolean } {
	const command = callCtx.parsed.command;
	const recorded =
		callCtx.route.isFresh &&
		routed.parked === true &&
		routed.approvalReplayed !== true &&
		!isApprovalResolutionCommand(command);
	if (!callCtx.route.isFresh || !isApprovalResolutionCommand(command)) {
		return { recorded, denied: false };
	}
	const data = readResponseData(parseProcessJson(routed.proc));
	return { recorded, denied: isRecord(data) && data.denied === true };
}

function publishDirectRoutedState(
	callCtx: CallContext,
	activeRuntime: BrowserToolRuntime,
	routed: RoutedRunResult,
): void {
	if (callCtx.route.kind !== "direct") {
		return;
	}
	const approval = freshApprovalOutcome(callCtx, routed);
	const activeFresh = activeRuntime.activeFreshSessions?.get(callCtx.freshKey);
	let path: string | undefined;
	if (callCtx.route.isFresh && callCtx.managedFreshSession !== undefined) {
		path = scopedMarkerPath(callCtx.managedFreshSession, callCtx.inventory, callCtx.env);
	}
	publishBrowserState(callCtx, {
		closed: callCtx.parsed.isClose && closeSucceeded(routed.proc),
		...(activeFresh === undefined ? {} : { activeFresh }),
		...(path === undefined ? {} : { path }),
		...(approval.recorded ? { freshApprovalRecorded: true } : {}),
		...(approval.denied ? { approvalDenied: true } : {}),
	});
}

async function executePreparedBrowserCall(
	callCtx: CallContext,
	activeRuntime: BrowserToolRuntime,
	useJsonEnvelope: boolean,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext,
): Promise<AgentToolResult<AgentBrowserDetails>> {
	let routed: RoutedRunResult;
	let current = callCtx;
	try {
		if (!(await managedHostReady(ctx))) {
			return errorToolResult("Browser ownership was not transferred to this worker.", callCtx);
		}
		await syncRootProfileSelection({
			baseRootSession: buildRootSessionName(current.rootSessionId),
			inventory: current.inventory,
			cwd: current.cwd,
			env: current.env,
			profileOverride: current.profileOverride,
			profileExplicit: current.profileExplicit,
			profileCleared: current.profileCleared,
			isSharedRoute: current.route.kind === "shared",
			isClose: current.parsed.isClose,
			explicitSession: current.parsed.explicitSession !== undefined,
			...(current.signal !== undefined ? { signal: current.signal } : {}),
		});
		if (isSharedCloseRoute(current)) {
			return await executeSharedClose(current);
		}
		if (current.route.isFresh) {
			const resumed = await resumeFreshSession(current);
			if (resumed === undefined) {
				publishBrowserState(current, { closed: true });
				const message = "Fresh browser session was already closed.";
				const stdout = useJsonEnvelope ? JSON.stringify({ success: true, data: message }) : message;
				return finalizeProcessResult(
					{ stdout, stderr: "", exitCode: 0, aborted: false, timedOut: false },
					current,
					useJsonEnvelope,
				);
			}
			current = resumed;
		}
		routed = await dispatchManaged(activeRuntime, current, useJsonEnvelope);
		publishDirectRoutedState(current, activeRuntime, routed);
		if (
			current.parsed.isCloseAll &&
			current.parsed.explicitSession === undefined &&
			closeSucceeded(routed.proc)
		) {
			publishBrowserState(current, { cleared: true });
		}
	} catch (error) {
		return dispatchFailureResult(error, signal, current);
	}
	return finalizeRoutedResult(routed, current);
}

export async function executeBrowser(
	options: ExecuteBrowserOptions,
): Promise<AgentToolResult<AgentBrowserDetails>> {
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
	const unsupported = unsupportedWaitResult(callCtx);
	if (unsupported !== undefined) {
		return unsupported;
	}
	const useJsonEnvelope =
		!callCtx.parsed.isInspection &&
		!callCtx.parsed.isStatelessLocal &&
		callCtx.parsed.explicitJson !== false;
	return executePreparedBrowserCall(callCtx, activeRuntime, useJsonEnvelope, signal, ctx);
}
