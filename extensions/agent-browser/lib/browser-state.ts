import { createHash } from "node:crypto";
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
import { readPersistedRootProfile, resolveRootProfileSelection } from "./root-profile.js";
import { buildRootSessionName, type SessionRoute } from "./session.js";
import { scopedMarkerPath, type DaemonInventory } from "./shared-session.js";
import { getOwnedTargets, readLocalSessionMarker, type SharedSessionRecord } from "./tab-sync.js";
import type { TabSyncAction } from "../../../src/portable/tab-sync.js";
import { hasText } from "../../../src/portable/text.js";

interface BrowserStateContext {
	readonly env: NodeJS.ProcessEnv;
	readonly sessionId: string;
	readonly rootSessionId: string;
	readonly runtime: BrowserToolRuntime;
	readonly config: BrowserConfig;
	readonly parsed: ParsedArgv;
	readonly route: SessionRoute;
	readonly inventory?: DaemonInventory;
	readonly profileOverride: string | undefined;
	readonly profileCleared: boolean;
	readonly projectTrusted: boolean;
}

function inventoryScopeHash(inventory: DaemonInventory): string {
	return createHash("sha256")
		.update(`${inventory.socketDir}\0${inventory.namespace}`)
		.digest("hex")
		.slice(0, 16);
}

export function restoredSharedProfile(
	runtime: BrowserToolRuntime,
	sessionId: string,
	rootSessionId: string,
	inventory?: DaemonInventory,
): string | undefined {
	const state = runtime.ledger?.current;
	if (
		state?.mode !== "shared" ||
		state.sessionNamespace !== sessionId ||
		state.rootId !== rootSessionId ||
		state.profileOverride === undefined
	) {
		return undefined;
	}
	if (inventory !== undefined && inventory.socketDir !== "") {
		const storedNamespace = state.profileOverrideNamespace ?? "";
		if (storedNamespace !== inventory.namespace) {
			return undefined;
		}
		if (
			state.profileOverrideInventory !== undefined &&
			state.profileOverrideInventory !== inventoryScopeHash(inventory)
		) {
			return undefined;
		}
	}
	return state.profileOverride;
}

export function resolveCallSharedProfile(options: {
	readonly profile: string | undefined;
	readonly defaultProfile: string | undefined;
	readonly runtime: BrowserToolRuntime;
	readonly sessionId: string;
	readonly rootSessionId: string;
	readonly inventory: DaemonInventory;
	readonly env: NodeJS.ProcessEnv;
}): ReturnType<typeof resolveRootProfileSelection> & {
	readonly effectiveSharedProfile: string | undefined;
	readonly rootMarker: SharedSessionRecord | undefined;
} {
	const { profile, runtime, sessionId, rootSessionId, inventory, env } = options;
	const readMarker = (name?: string): SharedSessionRecord | undefined =>
		inventory.socketDir === ""
			? undefined
			: readLocalSessionMarker(
					scopedMarkerPath(buildRootSessionName(rootSessionId, name), inventory, env),
					env,
				);
	let base: { readonly marker: SharedSessionRecord | undefined } | undefined;
	const readBaseMarker = (): SharedSessionRecord | undefined => {
		base ??= { marker: readMarker() };
		return base.marker;
	};
	const restoredProfile =
		profile === undefined
			? restoredSharedProfile(runtime, sessionId, rootSessionId, inventory)
			: undefined;
	const selection = resolveRootProfileSelection({
		profileParam: profile,
		restoredProfile,
		persistedProfile:
			profile === undefined && restoredProfile === undefined
				? (readPersistedRootProfile(buildRootSessionName(rootSessionId), inventory, env) ??
					readBaseMarker()?.sharedProfile)
				: undefined,
	});
	const effectiveSharedProfile = (selection.profileOverride ?? options.defaultProfile)?.trim();
	return {
		...selection,
		effectiveSharedProfile,
		rootMarker: hasText(effectiveSharedProfile)
			? readMarker(effectiveSharedProfile)
			: readBaseMarker(),
	};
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
	machineId: string,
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
						machineId,
						...(pending.tabAction === undefined ? {} : { tabAction: pending.tabAction }),
					},
	};
}

function profileOverrideUpdate(
	ctx: BrowserStateContext,
	temporary: boolean,
	options: BrowserStateOptions,
): Pick<
	LogicalStateUpdate,
	"profileOverride" | "profileOverrideNamespace" | "profileOverrideInventory"
> {
	if (options.preserveProfileOverride === true) {
		return {};
	}
	if (options.clearProfileOverride === true) {
		return {
			profileOverride: null,
			profileOverrideNamespace: null,
			profileOverrideInventory: null,
		};
	}
	if (temporary) {
		return ctx.profileCleared
			? {
					profileOverride: null,
					profileOverrideNamespace: null,
					profileOverrideInventory: null,
				}
			: {};
	}
	if (ctx.profileOverride === undefined) {
		return {
			profileOverride: null,
			profileOverrideNamespace: null,
			profileOverrideInventory: null,
		};
	}
	const namespace = ctx.inventory?.namespace;
	const inventoryHash =
		ctx.inventory !== undefined && ctx.inventory.socketDir !== ""
			? inventoryScopeHash(ctx.inventory)
			: null;
	return {
		profileOverride: ctx.profileOverride,
		profileOverrideNamespace: namespace !== undefined && namespace.length > 0 ? namespace : null,
		profileOverrideInventory: inventoryHash,
	};
}

function nextRoute(
	ctx: BrowserStateContext,
	current: AgentBrowserLogicalState,
	options: BrowserStateOptions,
	machineId: string,
): LogicalStateUpdate {
	const temporary = ctx.route.isFresh || ctx.route.effectiveMode === "bypass";
	const preserve = options.preserveProfileOverride === true;
	const mode = temporary || preserve ? current.mode : ctx.route.effectiveMode;
	const effectiveCtx =
		options.clearProfileOverride === true ? { ...ctx, profileOverride: undefined } : ctx;
	const profile = temporary || preserve ? (current.profile ?? null) : logicalProfile(effectiveCtx);
	const overrideUpdate = profileOverrideUpdate(effectiveCtx, temporary, options);
	return {
		mode,
		profile,
		...overrideUpdate,
		lastMachineId: machineId,
		incrementGeneration:
			current.mode !== mode ||
			current.profile !== (profile ?? undefined) ||
			current.lastMachineId !== machineId,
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
	readonly preserveProfileOverride?: boolean;
	readonly tabAction?: TabSyncAction;
};

function freshApprovalUpdate(
	current: AgentBrowserLogicalState,
	record: SharedSessionRecord | undefined,
	route: SessionRoute,
	options: BrowserStateOptions,
	machineId: string,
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
				machineId,
				...(pending.tabAction === undefined ? {} : { tabAction: pending.tabAction }),
				sessionName: route.sessionName,
			},
			...(options.freshApprovalRecorded === true || pending.id !== current.expiredApprovalId
				? { expiredApprovalId: null }
				: {}),
		};
	}
	const clearApproval =
		current.approval?.sessionName !== undefined || options.approvalDenied === true;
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
	machineId: string,
): void {
	const route = ctx.route;
	if (route.sessionName === undefined) {
		return;
	}
	if (
		options.closed === true &&
		(options.preserveProfileOverride === true ||
			(current.tabMarker !== undefined && current.tabMarker.sessionName !== route.sessionName))
	) {
		ledger.publish(reduceLogicalState(current, update));
		return;
	}
	const record =
		options.path === undefined ? undefined : readLocalSessionMarker(options.path, ctx.env);
	const action = options.tabAction ?? current.tabMarker?.tabAction;
	ledger.publish(
		reduceLogicalState(current, {
			...update,
			...sharedSummary(record, route.sessionName, action, machineId),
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
	machineId: string,
): void {
	const route = ctx.route;
	const record =
		route.isFresh && options.path !== undefined
			? readLocalSessionMarker(options.path, ctx.env)
			: undefined;
	ledger.publish(
		reduceLogicalState(current, {
			...update,
			...freshState(current, route, options.activeFresh, options.closed),
			...freshApprovalUpdate(current, record, route, options, machineId),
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
	const machineId = getLocalMachineId(ctx.env);
	const update = nextRoute(ctx, current, options, machineId);
	if (options.cleared === true) {
		publishClearedState(ledger, current, update);
		return;
	}
	if (route.kind === "shared") {
		publishSharedState(ctx, ledger, current, update, options, machineId);
		return;
	}
	publishNonSharedState(ctx, ledger, current, update, options, machineId);
}
