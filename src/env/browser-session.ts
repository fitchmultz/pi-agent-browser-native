import { approvalFromResult, compactCommandSummary, replayApproval } from "../portable/approval.js";
import { nonEmptyString } from "../portable/config-sources.js";
import type { BrowserProcessResult } from "../portable/env-types.js";
import {
	type AgentBrowserLogicalState,
	type LogicalStateUpdate,
	isLogicalApprovalEligibleForMachine,
} from "../portable/logical-state.js";
import { isRecord } from "../portable/schemas.js";
import {
	MAX_DERIVED_EVAL_WATCHDOG_MS,
	applyTabSyncUpdates,
	canReattach,
	classifyTabAction,
	extractParsedTabSyncEvents,
	parseProcessJson,
	readApproval,
	readResponseData,
	reportsTabGone,
	type TabSyncEvent,
} from "../portable/tab-sync.js";
import { redactArgv } from "../portable/redact.js";
import { resolveMachinePath } from "./files.js";
import type { BrowserConfig } from "./config-loader.js";
import { invoke, run, synthetic, withLockMachine, type BrowserCall } from "./browser-process.js";
import {
	hash,
	acquire,
	saveMarker,
	current,
	otherMarkers,
	throwIfLockLost,
	withInventory,
	withLockAddress,
	withSessionLock,
	type InventoryLease,
	type MarkerAddress,
	type Marker,
	type Peer,
	type Pending,
	type SessionLease,
} from "./markers.js";
import { assertIsolatedProfilePath, hostFor, type Host } from "./host-profile.js";
import { closeDaemon, daemonIdentity, daemonLiveStamp } from "./browser-daemon.js";
import {
	cleanupOrphanedHost,
	ensureHost,
	targets,
	type HostLaunchTracker,
	type LaunchedHost,
} from "./shared-host.js";
export interface Plan {
	readonly session: string;
	readonly flags: string[];
	readonly fresh: boolean;
	readonly idle: boolean;
	readonly shared: boolean;
	readonly profile?: string;
	readonly configPath?: string;
}
function freshSession(call: BrowserCall): string {
	return "pi-fresh-" + call.rootId.replace(/^pi-root-/u, "");
}
export function plan(call: BrowserCall, config: BrowserConfig, profile?: string): Plan {
	const { parsed, params, rootId } = call;
	const named = nonEmptyString(params.profile) !== undefined;
	const fresh =
		(params.sessionMode === "fresh" || (config.mode === "ephemeral" && !named)) &&
		!parsed.bypassesSharedHost &&
		parsed.namespace === undefined;
	const shared = !fresh && !parsed.bypassesSharedHost && (config.mode === "shared" || named);
	const short = rootId.slice(8, 16);
	let session = rootId;
	if (fresh) {
		session = freshSession(call);
	} else if (parsed.bypassesSharedHost) {
		session = "pi-bypass-" + short + "-" + hash(parsed.bypassSignature ?? "bypass").slice(0, 12);
	}
	const flags = ["--session", session];
	const idle = fresh || parsed.bypassesSharedHost;
	return { session, flags, fresh, idle, shared, ...(profile !== undefined ? { profile } : {}) };
}
export async function addModeFlags(
	{ flags, shared }: Plan,
	{ machine, rootId, parsed, params }: BrowserCall,
	config: BrowserConfig,
): Promise<void> {
	if (shared || parsed.bypassesSharedHost || params.sessionMode === "fresh") {
		return;
	}
	if (config.mode === "auto-connect") {
		flags.push("--auto-connect", "--pin-tab");
	}
	if (config.mode === "profile" && config.defaultProfile?.policy === "always") {
		let profileTarget = config.defaultProfile.name;
		if (profileTarget === undefined && config.defaultProfile.path !== undefined) {
			profileTarget = await resolveMachinePath(machine, config.defaultProfile.path);
			await assertIsolatedProfilePath(machine, profileTarget);
		}
		if (profileTarget !== undefined) {
			flags.push("--profile", profileTarget, "--restore", rootId);
		}
	}
	if (config.mode !== "auto-connect" && config.executablePath !== undefined) {
		flags.push("--executable-path", config.executablePath);
	}
}
export interface Session extends BrowserCall {
	readonly onLeaseAcquired: () => void;
	readonly logicalState: AgentBrowserLogicalState;
	readonly address: MarkerAddress;
	readonly config: BrowserConfig;
	readonly plan: Plan;
	readonly profileRoot: string;
	readonly host?: Host;
}
function sync(marker: Marker, updates: readonly TabSyncEvent[]): void {
	const last = updates.at(-1);
	if (!last) {
		return;
	}
	const next = applyTabSyncUpdates(marker, updates);
	marker.ownedTargetIds = next.ownedTargetIds;
	if (last.action !== "gone") {
		marker.tabAction = last.action;
	} else {
		delete marker.tabAction;
	}
	if (next.targetId === undefined) {
		delete marker.targetId;
	} else {
		marker.targetId = next.targetId;
	}
}
function tabEvents(call: Session, proc: BrowserProcessResult): TabSyncEvent[] {
	const raw = parseProcessJson(proc);
	const events = extractParsedTabSyncEvents(call.parsed, raw);
	if (
		reportsTabGone(proc, call.parsed.command) &&
		!events.some((event) => event.action === "gone")
	) {
		return [{ action: "gone" }, ...events];
	}
	return events;
}
function commandSummary(call: BrowserCall): string | undefined {
	return compactCommandSummary(redactArgv(call.params.args));
}
async function record(
	call: Session,
	marker: Marker,
	proc: BrowserProcessResult,
	attachment?: "new" | "switch",
): Promise<void> {
	if (interrupted(proc)) {
		return;
	}
	const raw = parseProcessJson(proc);
	if (attachment === undefined) {
		sync(marker, tabEvents(call, proc));
	}
	const pending = approvalFromResult(raw, call.parsed, attachment);
	if (pending) {
		const identity = await daemonIdentity(call.machine, marker);
		if (!identity) {
			throw new Error("Browser confirmation expired. Retry the original command.");
		}
		const command = commandSummary(call);
		marker.pendingApproval = {
			...pending,
			...(command !== undefined ? { commandSummary: command } : {}),
			machineId: marker.machineId,
			...identity,
		};
	} else if (attachment === "new") {
		const targetId = readResponseData(raw)?.["targetId"];
		if (typeof targetId !== "string" || targetId.length === 0) {
			throw new Error("Shared tab attachment returned no target ID.");
		}
		marker.rootTargetId ??= targetId;
		delete marker.rootTargetClosed;
		sync(marker, [{ action: "new", targetId }]);
	}
}
async function liveStamp(call: Session, marker: Marker): Promise<string | undefined> {
	return daemonLiveStamp(
		call.machine,
		marker.sessionName,
		marker.namespace,
		marker.configPath,
	).catch(() => undefined);
}
async function stillAttached(call: Session, marker: Marker): Promise<boolean> {
	return (
		marker.attachedBy === call.address.ownerInstanceId &&
		marker.daemonStamp !== undefined &&
		marker.daemonStamp === (await liveStamp(call, marker))
	);
}
function survivingTarget(marker: Marker, live: Set<string>): string | undefined {
	if (marker.rootTargetId !== undefined && !live.has(marker.rootTargetId)) {
		delete marker.rootTargetId;
		marker.rootTargetClosed = true;
	}
	if (marker.targetId !== undefined && live.has(marker.targetId)) {
		return marker.targetId;
	}
	const root = marker.rootTargetClosed === true ? undefined : marker.rootTargetId;
	return root ?? marker.ownedTargetIds[0];
}
function withLockSession(call: Session, ...signals: readonly (AbortSignal | undefined)[]): Session {
	return {
		...call,
		machine: withLockMachine(call.machine, ...signals),
		address: withLockAddress(call.address, ...signals),
	};
}
async function attach(
	call: Session,
	marker: Marker,
	retry: BrowserProcessResult | undefined,
	inventory: InventoryLease,
	sessionLock: SessionLease,
	tracker?: HostLaunchTracker,
): Promise<BrowserProcessResult | undefined> {
	const { machine, profileRoot, config, plan: route } = call;
	const host =
		call.host ??
		(await hostFor(machine, profileRoot, config, route.profile ?? config.sharedProfile));
	const endpoint = await ensureHost(call.address, host, marker, inventory, sessionLock, tracker);
	if (retry) {
		await closeDaemon(machine, route.session, marker.namespace, marker.configPath);
	}
	const live = await targets(machine, endpoint);
	marker.ownedTargetIds = marker.ownedTargetIds.filter((id) => live.has(id));
	const existing = survivingTarget(marker, live);
	if (
		!retry &&
		existing !== undefined &&
		existing === marker.targetId &&
		(await stillAttached(call, marker))
	) {
		return undefined;
	}
	delete marker.attachedBy;
	delete marker.daemonStamp;
	if (existing === undefined) {
		delete marker.targetId;
	}
	const proc = await run(
		machine,
		[
			...route.flags,
			"--cdp",
			endpoint,
			"--pin-tab",
			"--idle-timeout",
			"1800000",
			"--json",
			"tab",
			...(existing === undefined ? ["new", "about:blank"] : [existing]),
		],
		15_000,
		undefined,
		{ AGENT_BROWSER_BACKGROUND: "1" },
	);
	return finishAttachment(call, marker, proc, existing);
}
async function finishAttachment(
	call: Session,
	marker: Marker,
	proc: BrowserProcessResult,
	reuse: string | undefined,
): Promise<BrowserProcessResult | undefined> {
	const envelope = parseProcessJson(proc);
	if (
		interrupted(proc) ||
		proc.exitCode !== 0 ||
		(isRecord(envelope) && envelope["success"] === false)
	) {
		return proc;
	}
	if (reuse === undefined) {
		await record(call, marker, proc, "new");
	} else if (readApproval(readResponseData(envelope))) {
		await record(call, marker, proc, "switch");
	} else {
		marker.targetId = reuse;
	}
	if (marker.pendingApproval) {
		return proc;
	}
	marker.attachedBy = call.address.ownerInstanceId;
	const stamp = await liveStamp(call, marker);
	if (stamp !== undefined) {
		marker.daemonStamp = stamp;
	}
	return undefined;
}
function interrupted(proc: BrowserProcessResult): boolean {
	return proc.aborted || proc.timedOut || proc.spawnError !== undefined;
}
function settle(marker: Marker, pending: Pending, proc: BrowserProcessResult): void {
	if (interrupted(proc)) {
		return;
	}
	const raw = parseProcessJson(proc);
	if (isRecord(raw) && raw["success"] === false && raw["error"] === "No pending confirmation") {
		delete marker.pendingApproval;
		return;
	}
	const data = readResponseData(raw);
	if (proc.exitCode !== 0 || data?.["action"] !== pending.action) {
		return;
	}
	if (data["denied"] === true) {
		delete marker.pendingApproval;
		return;
	}
	const replay = data["result"];
	if (data["confirmed"] !== true || !isRecord(replay) || replay["id"] !== pending.id) {
		return;
	}
	settleReplay(marker, pending, readResponseData(replay));
}
function settleReplay(
	marker: Marker,
	pending: Pending,
	data: Record<string, unknown> | undefined,
): void {
	const next = readApproval(data);
	const targetId = data?.["targetId"];
	const { tabAction, ...slot } = pending;
	const hasTarget = typeof targetId === "string" && targetId.length > 0;
	if (tabAction !== undefined && hasTarget) {
		if (tabAction === "new") {
			bindApprovedRoot(marker, targetId);
		}
		sync(marker, [{ action: tabAction, targetId }]);
	}
	if (next) {
		// A second policy check can park the same tab command before it creates a target.
		marker.pendingApproval = { ...(hasTarget ? slot : pending), ...next };
	} else {
		delete marker.pendingApproval;
	}
}
function bindApprovedRoot(marker: Marker, targetId: string): void {
	if (marker.rootTargetId === undefined && marker.rootTargetClosed !== true) {
		marker.rootTargetId = targetId;
	}
}
async function eligible(call: BrowserCall, marker: Marker, pending: Pending): Promise<boolean> {
	if (!isLogicalApprovalEligibleForMachine(pending, call.machine.env.id)) {
		return false;
	}
	const live = await daemonIdentity(call.machine, marker);
	if (!live || live.daemonPid === undefined || live.daemonStamp === undefined) {
		return false;
	}
	if (marker.endpoint !== undefined && (live.port === undefined || live.browserId === undefined)) {
		return false;
	}
	return (
		pending.daemonPid === live.daemonPid &&
		pending.daemonStamp === live.daemonStamp &&
		pending.port === live.port &&
		pending.browserId === live.browserId
	);
}
function routedApproval(
	call: BrowserCall,
	route: Plan,
	address: MarkerAddress,
	{ marker, path }: Peer,
): { route: Plan; address: MarkerAddress } {
	const { sessionName, namespace, configPath } = marker;
	const flags =
		configPath !== undefined
			? ["--config", configPath, "--session", sessionName]
			: ["--session", sessionName];
	if (namespace !== undefined) {
		flags.push("--namespace", namespace);
	}
	return {
		route: {
			...route,
			session: sessionName,
			flags,
			fresh: sessionName === freshSession(call),
			shared: false,
			idle: true,
			...(configPath !== undefined ? { configPath } : {}),
		},
		address: { ...address, path, sessionName, ...(namespace !== undefined ? { namespace } : {}) },
	};
}
export async function routeApproval(
	call: BrowserCall,
	route: Plan,
	address: MarkerAddress,
): Promise<{ route: Plan; address: MarkerAddress }> {
	const { command, subcommand: id } = call.parsed;
	if (
		call.parsed.bypassesSharedHost ||
		call.params.sessionMode === "fresh" ||
		(command !== "confirm" && command !== "deny") ||
		id === undefined
	) {
		return { route, address };
	}
	let inconclusive: Error | undefined;
	const verified = async (marker: Marker | undefined): Promise<boolean> => {
		const pending = marker?.pendingApproval;
		if (marker?.rootId !== call.rootId || pending?.id !== id) {
			return false;
		}
		try {
			return await eligible(call, marker, pending);
		} catch (error) {
			call.machine.context.abortSignal?.throwIfAborted();
			inconclusive ??=
				error instanceof Error
					? error
					: new Error("Browser confirmation check inconclusive.", { cause: error });
			return false;
		}
	};
	// Probe outside inventory and only scan peers if the local slot cannot be used.
	// Dispatch revalidates the selected slot.
	const self = await withInventory(address, (lease) =>
		current(withLockAddress(address, lease.signal)),
	);
	if (await verified(self)) {
		return { route, address };
	}
	const peers = await withInventory(address, (lease) =>
		otherMarkers(withLockAddress(address, lease.signal)),
	).catch((error: unknown) => {
		call.machine.context.abortSignal?.throwIfAborted();
		throw (
			inconclusive ??
			(error instanceof Error
				? error
				: new Error("Browser confirmation check inconclusive.", { cause: error }))
		);
	});
	for (const peer of peers) {
		// A bare follow-up may target a bypass daemon, never the signed-in root in fresh mode.
		if (route.fresh && peer.marker.sessionName === call.rootId) {
			continue;
		}
		if (await verified(peer.marker)) {
			return routedApproval(call, route, address, peer);
		}
	}
	if (inconclusive) {
		throw inconclusive;
	}
	return { route, address };
}
function expiredApproval(
	{ approval, expiredApprovalId, rootId }: AgentBrowserLogicalState,
	pending: Pending,
	{ machineId, sessionName }: Marker,
): boolean {
	return (
		expiredApprovalId === pending.id ||
		(approval?.id === pending.id &&
			(approval.machineId !== machineId ||
				approval.action !== pending.action ||
				(approval.sessionName ?? rootId) !== sessionName))
	);
}
async function handleApproval(
	call: Session,
	marker: Marker,
): Promise<BrowserProcessResult | undefined> {
	const pending = marker.pendingApproval;
	const confirming = call.parsed.command === "confirm" || call.parsed.command === "deny";
	if (pending && (await eligible(call, marker, pending))) {
		if (!confirming) {
			return replayApproval(
				pending,
				pending.commandSummary ?? pending.command,
				commandSummary(call),
			);
		}
		if (call.parsed.subcommand !== pending.id) {
			throw new Error(`Resolve the outstanding browser approval using ID "${pending.id}".`);
		}
		if (call.parsed.command === "confirm" && expiredApproval(call.logicalState, pending, marker)) {
			throw new Error(
				"Browser confirmation expired. Deny it before retrying the original command.",
			);
		}
		const proc = await invoke(call, call.plan.flags, call.plan.idle);
		settle(marker, pending, proc);
		return proc;
	}
	delete marker.pendingApproval;
	if (confirming) {
		const id = call.parsed.subcommand;
		if (id !== undefined && call.logicalState.expiredApprovalId === id) {
			throw new Error("Browser confirmation expired. Retry the original command.");
		}
		return {
			...synthetic(null),
			exitCode: 1,
			stdout: JSON.stringify({
				success: false,
				error: "No pending confirmation on this machine. Retry the original command.",
			}),
		};
	}
	return undefined;
}
function changesTabs({ command, subcommand, isReadOnly }: Session["parsed"]): boolean {
	return (
		classifyTabAction(command, subcommand) !== undefined || (command === "batch" && !isReadOnly)
	);
}
interface SessionResult {
	readonly proc: BrowserProcessResult;
	readonly marker: Marker;
	readonly previousApproval?: Pending;
}
async function prepare(
	call: Session,
	sessionLock: SessionLease,
	retry?: BrowserProcessResult,
): Promise<SessionResult | { proc: undefined; marker: Marker; previousApproval?: Pending }> {
	let launchedHost: LaunchedHost | undefined;
	const tracker: HostLaunchTracker = {
		onLaunched(host) {
			launchedHost = host;
		},
		onCleaned() {
			launchedHost = undefined;
		},
	};
	try {
		return await withInventory(call.address, async (inventoryLock) => {
			throwIfLockLost(sessionLock, inventoryLock);
			const scoped = withLockSession(call, inventoryLock.signal);
			const marker = await acquire(scoped.address, inventoryLock, sessionLock);
			const snapshot = JSON.stringify(marker);
			scoped.onLeaseAcquired();
			if (scoped.parsed.configPath !== undefined) {
				marker.configPath = await resolveMachinePath(scoped.machine, scoped.parsed.configPath);
			} else if (
				scoped.parsed.command !== "confirm" &&
				scoped.parsed.command !== "deny" &&
				scoped.plan.configPath === undefined &&
				!scoped.plan.flags.includes("--config")
			) {
				delete marker.configPath;
			}
			try {
				const previous = marker.pendingApproval ? { previousApproval: marker.pendingApproval } : {};
				const approval = await handleApproval(scoped, marker);
				throwIfLockLost(sessionLock, inventoryLock);
				if (approval || !scoped.plan.shared || scoped.parsed.readsExplicitUrl) {
					return { proc: approval, marker, ...previous };
				}
				const proc = await attach(scoped, marker, retry, inventoryLock, sessionLock, tracker);
				throwIfLockLost(sessionLock, inventoryLock);
				if (!proc && changesTabs(scoped.parsed)) {
					// Publish the pin in the same inventory transaction as the switch.
					const mutation = await invoke(scoped, scoped.plan.flags, scoped.plan.idle);
					throwIfLockLost(sessionLock, inventoryLock);
					await record(scoped, marker, mutation);
					return { proc: mutation, marker, ...previous };
				}
				return { proc, marker, ...previous };
			} finally {
				if (!inventoryLock.signal.aborted && !sessionLock.signal.aborted) {
					if (JSON.stringify(marker) !== snapshot) {
						await saveMarker(scoped.address, marker, inventoryLock, sessionLock);
					}
					launchedHost = undefined;
				}
			}
		});
	} catch (error) {
		if (launchedHost !== undefined) {
			await cleanupOrphanedHost(call.address, launchedHost).catch(() => undefined);
		}
		throw error;
	}
}
export async function runSession(call: Session): Promise<SessionResult> {
	return withSessionLock(
		call.address,
		(sessionLock) => dispatchSession(withLockSession(call, sessionLock.signal), sessionLock),
		MAX_DERIVED_EVAL_WATCHDOG_MS,
	);
}
function recordChanges(call: Session, proc: BrowserProcessResult): boolean {
	if (interrupted(proc)) {
		return false;
	}
	const raw = parseProcessJson(proc);
	if (
		extractParsedTabSyncEvents(call.parsed, raw).length > 0 ||
		reportsTabGone(proc, call.parsed.command)
	) {
		return true;
	}
	return approvalFromResult(raw, call.parsed) !== undefined;
}
async function dispatchSession(call: Session, sessionLock: SessionLease): Promise<SessionResult> {
	const { address, plan: route } = call;
	const initial = await prepare(call, sessionLock);
	if (initial.proc) {
		return initial;
	}
	let proc = await invoke(call, route.flags, route.idle);
	throwIfLockLost(sessionLock);
	if (
		route.shared &&
		!call.parsed.readsExplicitUrl &&
		canReattach(call.parsed, proc) &&
		call.machine.context.abortSignal?.aborted !== true
	) {
		const retry = await prepare(call, sessionLock, proc);
		if (retry.proc) {
			return retry;
		}
		proc = await invoke(call, route.flags, route.idle);
		throwIfLockLost(sessionLock);
	}
	if (proc.aborted || proc.timedOut || !recordChanges(call, proc)) {
		return { ...initial, proc };
	}
	return withInventory(address, async (inventoryLock) => {
		throwIfLockLost(sessionLock, inventoryLock);
		const scoped = withLockSession(call, inventoryLock.signal);
		const live = await current(scoped.address);
		if (!live || !live.leases.some((lease) => lease.id === scoped.address.ownerInstanceId)) {
			throw new Error("Browser lease was released.");
		}
		const snapshot = JSON.stringify(live);
		await record(scoped, live, proc);
		throwIfLockLost(sessionLock, inventoryLock);
		if (JSON.stringify(live) !== snapshot) {
			await saveMarker(scoped.address, live, inventoryLock, sessionLock);
		}
		return { ...initial, proc, marker: live };
	});
}
function foreignApprovalUpdate(
	update: LogicalStateUpdate,
	state: AgentBrowserLogicalState,
	marker: Marker,
	shared: boolean,
): LogicalStateUpdate | undefined {
	if (update.approval !== null) {
		return undefined;
	}
	if ((state.approval?.sessionName ?? state.rootId) === marker.sessionName) {
		return undefined;
	}
	const { approval: _approval, ...rest } = update;
	if (shared) {
		return rest;
	}
	return update.expiredApprovalId === null ? { expiredApprovalId: null } : {};
}
export function logicalMarker(
	result: SessionResult,
	state: AgentBrowserLogicalState,
	parsed: Session["parsed"],
	shared: boolean,
): LogicalStateUpdate {
	const { marker, previousApproval } = result;
	const update = markerUpdate(result, state, parsed);
	const foreign = foreignApprovalUpdate(update, state, marker, shared);
	if (shared) {
		return foreign ?? update;
	}
	if (foreign !== undefined) {
		return foreign;
	}
	const clearedExpiry = update.expiredApprovalId === null ? { expiredApprovalId: null } : {};
	const { tabMarker: _tab, ...approval } = update;
	if (marker.pendingApproval) {
		if (marker.pendingApproval !== previousApproval) {
			return approval;
		}
		const { expiredApprovalId } = update;
		return expiredApprovalId === undefined ? {} : { expiredApprovalId };
	}
	const approvalBelongsHere = (state.approval?.sessionName ?? state.rootId) === marker.sessionName;
	const previousMatches =
		previousApproval !== undefined && previousApproval.id === state.approval?.id;
	return previousMatches || approvalBelongsHere ? { ...approval, ...clearedExpiry } : clearedExpiry;
}
function clearsExpiry(
	{ marker, previousApproval, proc }: SessionResult,
	expiredId: string | undefined,
	parsed: Session["parsed"],
): boolean {
	if (expiredId === undefined) {
		return false;
	}
	return (
		marker.pendingApproval !== undefined ||
		previousApproval?.id === expiredId ||
		(parsed.command === "deny" &&
			parsed.subcommand === expiredId &&
			!interrupted(proc) &&
			proc.exitCode === 0 &&
			readResponseData(parseProcessJson(proc))?.["denied"] === true)
	);
}
function markerUpdate(
	result: SessionResult,
	state: AgentBrowserLogicalState,
	parsed: Session["parsed"],
): LogicalStateUpdate {
	const { marker, previousApproval } = result;
	const pending = marker.pendingApproval;
	const tabMarker = {
		sessionName: marker.sessionName,
		hasAttachedTab: marker.targetId !== undefined,
		tabCount: marker.ownedTargetIds.length,
		...(marker.tabAction !== undefined ? { tabAction: marker.tabAction } : {}),
	};
	// Only a validated live confirm can replace its own slot with a different action.
	const chained =
		parsed.command === "confirm" && previousApproval !== undefined && previousApproval !== pending;
	if (pending && !chained && expiredApproval(state, pending, marker)) {
		return { tabMarker, expiredApprovalId: pending.id };
	}
	return {
		tabMarker,
		approval: pending
			? {
					id: pending.id,
					action: pending.action,
					machineId: marker.machineId,
					...(marker.sessionName !== state.rootId ? { sessionName: marker.sessionName } : {}),
					...(pending.tabAction !== undefined ? { tabAction: pending.tabAction } : {}),
				}
			: null,
		...(clearsExpiry(result, state.expiredApprovalId, parsed) ? { expiredApprovalId: null } : {}),
	};
}
