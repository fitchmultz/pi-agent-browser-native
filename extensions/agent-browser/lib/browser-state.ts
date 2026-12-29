import {
	createInitialLogicalState,
	reduceLogicalState,
	type AgentBrowserLogicalState,
	type LogicalStateUpdate,
} from "../../../src/portable/logical-state.js";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { sanitizeProfileName, type BrowserConfig } from "./config.js";
import type { BrowserToolRuntime } from "./managed-sessions.js";
import { getLocalMachineId } from "./machine-id.js";
import type { SessionRoute } from "./session.js";
import { getOwnedTargets, readLocalSessionMarker, type SharedSessionRecord } from "./tab-sync.js";
import type { TabSyncAction } from "../../../src/portable/tab-sync.js";

interface BrowserStateContext {
	readonly sessionId: string;
	readonly rootSessionId: string;
	readonly runtime: BrowserToolRuntime;
	readonly config: BrowserConfig;
	readonly parsed: ParsedArgv;
	readonly route: SessionRoute;
	readonly profileOverride: string | undefined;
	readonly profileCleared: boolean;
	readonly projectTrusted: boolean;
}

export function restoredSharedProfile(
	runtime: BrowserToolRuntime,
	sessionId: string,
	rootSessionId: string,
): string | undefined {
	const state = runtime.ledger?.current;
	return state?.mode === "shared" &&
		state.sessionNamespace === sessionId &&
		state.rootId === rootSessionId
		? state.profileOverride
		: undefined;
}

function logicalProfile(ctx: BrowserStateContext): string | null {
	const mode = ctx.route.effectiveMode;
	let selected: string | undefined;
	if (mode === "shared") {
		selected = ctx.profileOverride ?? ctx.config.sharedProfile;
	} else if (mode === "profile" && ctx.config.defaultProfile?.policy === "always") {
		selected = ctx.config.defaultProfile.name;
	}
	return selected === undefined || selected.trim().length === 0
		? null
		: sanitizeProfileName(selected);
}

function sharedSummary(
	record: SharedSessionRecord | undefined,
	sessionName: string,
	action: TabSyncAction | undefined,
): LogicalStateUpdate {
	const pending = record?.pendingApproval;
	const attached = record?.port === undefined ? undefined : record;
	return {
		tabMarker:
			record === undefined
				? null
				: {
						sessionName,
						hasAttachedTab: attached?.targetId !== undefined,
						tabCount: attached === undefined ? 0 : getOwnedTargets(attached).length,
						...(action === undefined ? {} : { tabAction: action }),
					},
		approval:
			pending === undefined
				? null
				: {
						id: pending.id,
						action: pending.action,
						machineId: getLocalMachineId(),
						...(pending.tabAction === undefined ? {} : { tabAction: pending.tabAction }),
					},
	};
}

function nextRoute(
	ctx: BrowserStateContext,
	current: AgentBrowserLogicalState,
	clearProfileOverride: boolean | undefined,
): LogicalStateUpdate {
	const temporary = ctx.route.isFresh || ctx.route.effectiveMode === "bypass";
	const mode = temporary ? current.mode : ctx.route.effectiveMode;
	const effectiveCtx = clearProfileOverride === true ? { ...ctx, profileOverride: undefined } : ctx;
	const profile = temporary ? (current.profile ?? null) : logicalProfile(effectiveCtx);
	let profileOverride: Pick<LogicalStateUpdate, "profileOverride"> = {
		profileOverride: effectiveCtx.profileOverride ?? null,
	};
	if (temporary) {
		profileOverride = ctx.profileCleared ? { profileOverride: null } : {};
	}
	const machine = getLocalMachineId();
	return {
		mode,
		profile,
		...profileOverride,
		lastMachineId: machine,
		incrementGeneration:
			current.mode !== mode ||
			current.profile !== (profile ?? undefined) ||
			current.lastMachineId !== machine,
		surfaceGating: {
			projectTrusted: ctx.projectTrusted,
			searchVisible: ctx.runtime.ledger?.surface.searchVisible ?? false,
		},
	};
}

function forSession(ctx: BrowserStateContext): AgentBrowserLogicalState {
	const prev = ctx.runtime.ledger?.current;
	return prev?.rootId === ctx.rootSessionId && prev.sessionNamespace === ctx.sessionId
		? prev
		: createInitialLogicalState({
				sessionNamespace: ctx.sessionId,
				rootId: ctx.rootSessionId,
				mode: ctx.config.mode,
			});
}

function reconcileApproval(
	current: AgentBrowserLogicalState,
	record: SharedSessionRecord | undefined,
	freshApprovalRecorded: boolean | undefined,
	approvalDenied: boolean | undefined,
): LogicalStateUpdate {
	const pending = record?.pendingApproval;
	if (
		freshApprovalRecorded === true ||
		approvalDenied === true ||
		(pending !== undefined && pending.id !== current.expiredApprovalId)
	) {
		return { expiredApprovalId: null };
	}
	return current.expiredApprovalId === undefined ? {} : { approval: null };
}

function freshState(
	current: AgentBrowserLogicalState,
	route: SessionRoute,
	active: string | undefined,
	closed: boolean | undefined,
): LogicalStateUpdate {
	const fresh =
		route.isFresh && closed === true ? null : (active ?? current.activeFreshSession ?? null);
	return {
		activeFreshSession: fresh,
		pendingCleanup: closed !== true || current.tabMarker !== undefined || fresh !== null,
	};
}

type BrowserStateOptions = {
	readonly path?: string;
	readonly freshApprovalRecorded?: boolean;
	readonly approvalDenied?: boolean;
	readonly activeFresh?: string;
	readonly closed?: boolean;
	readonly cleared?: boolean;
	readonly clearProfileOverride?: boolean;
	readonly tabAction?: TabSyncAction;
};

function freshApprovalUpdate(
	current: AgentBrowserLogicalState,
	record: SharedSessionRecord | undefined,
	route: SessionRoute,
	options: BrowserStateOptions,
): LogicalStateUpdate {
	if (!route.isFresh || route.sessionName === undefined) {
		return {};
	}
	const pending = record?.pendingApproval;
	if (pending !== undefined) {
		return {
			approval: {
				id: pending.id,
				action: pending.action,
				machineId: getLocalMachineId(),
				...(pending.tabAction === undefined ? {} : { tabAction: pending.tabAction }),
				sessionName: route.sessionName,
			},
			...(options.freshApprovalRecorded === true || pending.id !== current.expiredApprovalId
				? { expiredApprovalId: null }
				: {}),
		};
	}
	const clearApproval =
		current.approval?.sessionName === route.sessionName || options.approvalDenied === true;
	return {
		...(clearApproval ? { approval: null } : {}),
		...reconcileApproval(current, record, options.freshApprovalRecorded, options.approvalDenied),
	};
}

function publishClearedState(
	ledger: NonNullable<BrowserToolRuntime["ledger"]>,
	current: AgentBrowserLogicalState,
	update: LogicalStateUpdate,
): void {
	ledger.publish(
		reduceLogicalState(current, {
			...update,
			tabMarker: null,
			approval: null,
			activeFreshSession: null,
			expiredApprovalId: null,
			pendingCleanup: false,
		}),
	);
}

function publishSharedState(
	ctx: BrowserStateContext,
	ledger: NonNullable<BrowserToolRuntime["ledger"]>,
	current: AgentBrowserLogicalState,
	update: LogicalStateUpdate,
	options: BrowserStateOptions,
): void {
	const route = ctx.route;
	if (route.sessionName === undefined) {
		return;
	}
	const record = options.path === undefined ? undefined : readLocalSessionMarker(options.path);
	const action = options.tabAction ?? current.tabMarker?.tabAction;
	ledger.publish(
		reduceLogicalState(current, {
			...update,
			...sharedSummary(record, route.sessionName, action),
			...reconcileApproval(current, record, options.freshApprovalRecorded, options.approvalDenied),
			pendingCleanup: record !== undefined || current.activeFreshSession !== undefined,
		}),
	);
}

function publishNonSharedState(
	ctx: BrowserStateContext,
	ledger: NonNullable<BrowserToolRuntime["ledger"]>,
	current: AgentBrowserLogicalState,
	update: LogicalStateUpdate,
	options: BrowserStateOptions,
): void {
	const route = ctx.route;
	const record =
		route.isFresh && options.path !== undefined ? readLocalSessionMarker(options.path) : undefined;
	ledger.publish(
		reduceLogicalState(current, {
			...update,
			...freshState(current, route, options.activeFresh, options.closed),
			...freshApprovalUpdate(current, record, route, options),
		}),
	);
}

export function publishBrowserState(ctx: BrowserStateContext, options: BrowserStateOptions): void {
	const { route } = ctx;
	const { ledger } = ctx.runtime;
	if (
		ledger === undefined ||
		(options.cleared !== true &&
			(route.sessionName === undefined || ctx.parsed.explicitSession !== undefined))
	) {
		return;
	}
	const current = forSession(ctx);
	const update = nextRoute(ctx, current, options.clearProfileOverride);
	if (options.cleared === true) {
		publishClearedState(ledger, current, update);
		return;
	}
	if (route.kind === "shared") {
		publishSharedState(ctx, ledger, current, update, options);
		return;
	}
	publishNonSharedState(ctx, ledger, current, update, options);
}
