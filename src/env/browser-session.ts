import { parseArgv } from "../portable/argv.js";
import { nonEmptyString } from "../portable/config-sources.js";
import type { BrowserProcessResult } from "../portable/env-types.js";
import {
	type AgentBrowserLogicalState,
	type LogicalTabAction,
	type LogicalStateUpdate,
	isLogicalApprovalEligibleForMachine,
} from "../portable/logical-state.js";
import { isRecord } from "../portable/schemas.js";
import {
	applyTabSyncUpdates,
	batchSteps,
	canReattach,
	classifyTabAction,
	extractParsedTabSyncUpdates,
	parseJsonSafe,
	readApproval,
	readResponseData,
	resolveWatchdogTimeoutMs,
	type TabSyncUpdate,
} from "../portable/tab-sync.js";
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
	type Pending,
	type SessionLease,
} from "./markers.js";
import {
	cleanupOrphanedHost,
	ensureHost,
	daemonIdentity,
	targets,
	hostFor,
	closeDaemon,
	sessionActive,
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
}
async function freshSession(call: BrowserCall, saved: string | undefined): Promise<string> {
	if (saved !== undefined) {
		if (call.parsed.isClose) {
			return saved;
		}
		const active = await sessionActive(call.machine, saved);
		if (active === undefined) {
			throw new Error("Fresh browser check was inconclusive. Retry the command.");
		}
		if (active) {
			return saved;
		}
	}
	return "pi-fresh-" + call.rootId.replace(/^pi-root-/u, "");
}
export async function plan(
	call: BrowserCall,
	config: BrowserConfig,
	state: AgentBrowserLogicalState,
	profile?: string,
): Promise<Plan> {
	const { parsed, params, rootId } = call;
	const fresh =
		params.sessionMode === "fresh" && !parsed.bypassesSharedHost && parsed.namespace === undefined;
	const shared =
		!fresh &&
		!parsed.bypassesSharedHost &&
		(config.mode === "shared" || nonEmptyString(params.profile) !== undefined);
	const short = rootId.slice(8, 16);
	let session = rootId;
	if (fresh) {
		session = await freshSession(call, state.activeFreshSession);
	} else if (parsed.bypassesSharedHost) {
		session = "pi-bypass-" + short + "-" + hash(parsed.bypassSignature ?? "bypass").slice(0, 12);
	}
	const flags = ["--session", session];
	const idle = fresh || parsed.bypassesSharedHost;
	if (!idle && !shared) {
		addModeFlags(flags, config, rootId);
	}
	return { session, flags, fresh, idle, shared, ...(profile !== undefined ? { profile } : {}) };
}
function addModeFlags(flags: string[], config: BrowserConfig, rootId: string): void {
	if (config.mode === "auto-connect") {
		flags.push("--auto-connect", "--pin-tab");
	}
	if (config.mode === "profile" && config.defaultProfile?.policy === "always") {
		const profileTarget = config.defaultProfile.name ?? config.defaultProfile.path;
		if (profileTarget !== undefined) {
			flags.push("--profile", profileTarget, "--restore", rootId);
		}
	}
	if (config.executablePath !== undefined) {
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
}
function capture(raw: unknown, action?: LogicalTabAction): Pending | undefined {
	if (!Array.isArray(raw)) {
		const approval = readApproval(readResponseData(raw));
		return approval
			? { ...approval, ...(action !== undefined ? { tabAction: action } : {}) }
			: undefined;
	}
	for (const step of raw.toReversed()) {
		if (!isRecord(step) || step.success !== true || !Array.isArray(step.command)) {
			continue;
		}
		const approval = readApproval(step.result ?? step.data);
		if (!approval) {
			continue;
		}
		const parsed = parseArgv(
			step.command.filter((v: unknown): v is string => typeof v === "string"),
			{ batchItem: true },
		);
		const tabAction = classifyTabAction(parsed.command, parsed.subcommand);
		return { ...approval, ...(tabAction !== undefined ? { tabAction } : {}) };
	}
	return undefined;
}
function sync(marker: Marker, updates: TabSyncUpdate[]): void {
	const last = updates.at(-1);
	if (!last) {
		return;
	}
	const next = applyTabSyncUpdates(marker, updates);
	marker.ownedTargetIds = next.ownedTargetIds;
	marker.tabAction = last.action;
	if (next.targetId === undefined) {
		delete marker.targetId;
	} else {
		marker.targetId = next.targetId;
	}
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
	const raw = parseJsonSafe(proc.stdout);
	if (attachment === undefined) {
		sync(marker, extractParsedTabSyncUpdates(call.parsed, raw));
	}
	const action = attachment ?? classifyTabAction(call.parsed.command, call.parsed.subcommand);
	const steps =
		attachment === undefined && call.parsed.command === "batch" ? batchSteps(raw) : undefined;
	const pending = capture(steps ?? raw, action);
	if (pending) {
		const identity = await daemonIdentity(call.machine, marker);
		if (!identity) {
			throw new Error("Browser confirmation expired. Retry the original command.");
		}
		marker.pendingApproval = { ...pending, machineId: marker.machineId, ...identity };
	} else if (attachment === "new") {
		const targetId = readResponseData(raw)?.targetId;
		if (typeof targetId !== "string" || targetId.length === 0) {
			throw new Error("Shared tab attachment returned no target ID.");
		}
		marker.rootTargetId ??= targetId;
		delete marker.rootTargetClosed;
		sync(marker, [{ action: "new", targetId }]);
	}
}
async function liveStamp(call: Session, marker: Marker): Promise<string | undefined> {
	const identity = await daemonIdentity(call.machine, marker).catch(() => undefined);
	if (identity?.daemonPid === undefined || identity.daemonStamp === undefined) {
		return undefined;
	}
	return String(identity.daemonPid) + ":" + identity.daemonStamp;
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
	const host = await hostFor(machine, profileRoot, config, route.profile ?? config.sharedProfile);
	const endpoint = await ensureHost(call.address, host, marker, inventory, sessionLock, tracker);
	if (retry) {
		await closeDaemon(machine, route.session, marker.namespace);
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
	const envelope = parseJsonSafe(proc.stdout);
	if (
		interrupted(proc) ||
		proc.exitCode !== 0 ||
		(isRecord(envelope) && envelope.success === false)
	) {
		return proc;
	}
	marker.attachedBy = call.address.ownerInstanceId;
	const stamp = await liveStamp(call, marker);
	if (stamp !== undefined) {
		marker.daemonStamp = stamp;
	}
	if (reuse === undefined) {
		await record(call, marker, proc, "new");
	} else if (readApproval(readResponseData(envelope))) {
		await record(call, marker, proc, "switch");
	} else {
		marker.targetId = reuse;
	}
	return marker.pendingApproval ? proc : undefined;
}
function interrupted(proc: BrowserProcessResult): boolean {
	return proc.aborted || proc.timedOut || proc.spawnError !== undefined;
}
function settle(marker: Marker, pending: Pending, proc: BrowserProcessResult): void {
	if (interrupted(proc)) {
		return;
	}
	const raw = parseJsonSafe(proc.stdout);
	if (isRecord(raw) && raw.error === "No pending confirmation") {
		delete marker.pendingApproval;
		return;
	}
	const data = readResponseData(raw);
	if (proc.exitCode !== 0 || data?.action !== pending.action) {
		return;
	}
	if (data.denied === true) {
		delete marker.pendingApproval;
		return;
	}
	const replay = data.result;
	if (data.confirmed !== true || !isRecord(replay) || replay.id !== pending.id) {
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
	const targetId = data?.targetId;
	if (pending.tabAction !== undefined && typeof targetId === "string") {
		if (pending.tabAction === "new") {
			bindApprovedRoot(marker, targetId);
		}
		sync(marker, [{ action: pending.tabAction, targetId }]);
	}
	if (next) {
		const { tabAction: _previousAction, ...slot } = pending;
		marker.pendingApproval = { ...slot, ...next };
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
export async function routeApproval(
	call: BrowserCall,
	route: Plan,
	address: MarkerAddress,
): Promise<{ route: Plan; address: MarkerAddress }> {
	const { command, subcommand: id } = call.parsed;
	if (
		route.session !== call.rootId ||
		(command !== "confirm" && command !== "deny") ||
		id === undefined
	) {
		return { route, address };
	}
	// Discover the session without holding the inventory lock across dispatch.
	// handleApproval revalidates the pending slot under the selected session's lock.
	return withInventory(address, async (lease) => {
		const scopedAddress = withLockAddress(address, lease.signal);
		const scopedCall: BrowserCall = {
			...call,
			machine: withLockMachine(call.machine, lease.signal),
		};
		let inconclusive: Error | undefined;
		async function verified(marker: Marker | undefined): Promise<boolean> {
			const pending = marker?.pendingApproval;
			if (!marker || marker.rootId !== call.rootId || !pending || pending.id !== id) {
				return false;
			}
			try {
				return await eligible(scopedCall, marker, pending);
			} catch (error) {
				throwIfLockLost(lease);
				inconclusive ??=
					error instanceof Error
						? error
						: new Error("Browser confirmation check inconclusive.", { cause: error });
				return false;
			}
		}
		if (await verified(await current(scopedAddress))) {
			return { route, address };
		}
		for (const { path, marker } of await otherMarkers(scopedAddress)) {
			if (!(await verified(marker))) {
				continue;
			}
			const { sessionName, namespace } = marker;
			const flags = ["--session", sessionName];
			if (namespace !== undefined) {
				flags.push("--namespace", namespace);
			}
			return {
				route: { ...route, session: sessionName, flags, shared: false, idle: true },
				address: {
					...address,
					path,
					sessionName,
					...(namespace !== undefined ? { namespace } : {}),
				},
			};
		}
		if (inconclusive) {
			throw inconclusive;
		}
		return { route, address };
	});
}
function expiredApproval(
	{ approval, expiredApprovalId }: AgentBrowserLogicalState,
	pending: Pending,
	machineId: string,
): boolean {
	return (
		expiredApprovalId === pending.id ||
		(approval?.id === pending.id &&
			(approval.machineId !== machineId || approval.action !== pending.action))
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
			return synthetic({
				confirmation_required: true,
				confirmation_id: pending.id,
				action: pending.action,
			});
		}
		if (call.parsed.subcommand !== pending.id) {
			throw new Error("Confirmation ID does not match this browser session.");
		}
		if (
			call.parsed.command === "confirm" &&
			expiredApproval(call.logicalState, pending, marker.machineId)
		) {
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
			scoped.onLeaseAcquired();
			try {
				const previousApproval = marker.pendingApproval;
				const approval = await handleApproval(scoped, marker);
				throwIfLockLost(sessionLock, inventoryLock);
				if (approval || !scoped.plan.shared || scoped.parsed.readsExplicitUrl) {
					return { proc: approval, marker, ...(previousApproval ? { previousApproval } : {}) };
				}
				const proc = await attach(scoped, marker, retry, inventoryLock, sessionLock, tracker);
				throwIfLockLost(sessionLock, inventoryLock);
				if (!proc && changesTabs(scoped.parsed)) {
					// Publish the pin in the same inventory transaction as the switch.
					const mutation = await invoke(scoped, scoped.plan.flags, scoped.plan.idle);
					throwIfLockLost(sessionLock, inventoryLock);
					await record(scoped, marker, mutation);
					return { proc: mutation, marker };
				}
				return { proc, marker };
			} finally {
				if (!inventoryLock.signal.aborted && !sessionLock.signal.aborted) {
					await saveMarker(scoped.address, marker, inventoryLock, sessionLock);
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
	const timeout = resolveWatchdogTimeoutMs(call.params.timeoutMs, call.parsed.evalTimeoutMs);
	return withSessionLock(
		call.address,
		(sessionLock) => dispatchSession(withLockSession(call, sessionLock.signal), sessionLock),
		timeout,
	);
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
	if (proc.aborted || proc.timedOut) {
		return { ...initial, proc };
	}
	return withInventory(address, async (inventoryLock) => {
		throwIfLockLost(sessionLock, inventoryLock);
		const scoped = withLockSession(call, inventoryLock.signal);
		const live = await current(scoped.address);
		if (!live || !live.leases.some((lease) => lease.id === scoped.address.ownerInstanceId)) {
			throw new Error("Browser lease was released.");
		}
		await record(scoped, live, proc);
		throwIfLockLost(sessionLock, inventoryLock);
		await saveMarker(scoped.address, live, inventoryLock, sessionLock);
		return { ...initial, proc, marker: live };
	});
}
export function logicalMarker(
	{ marker, proc, previousApproval }: SessionResult,
	state: AgentBrowserLogicalState,
	parsed: Session["parsed"],
	shared: boolean,
): LogicalStateUpdate {
	const update = markerUpdate(marker, state, parsed, proc);
	const clearedExpiry = update.expiredApprovalId === null ? { expiredApprovalId: null } : {};
	if (
		update.approval === null &&
		(state.approval?.sessionName ?? state.rootId) !== marker.sessionName
	) {
		const { approval: _approval, ...rest } = update;
		return shared ? rest : clearedExpiry;
	}
	if (shared) {
		return update;
	}
	const { tabMarker: _tab, ...approval } = update;
	if (marker.pendingApproval) {
		return marker.pendingApproval === previousApproval ? {} : approval;
	}
	return previousApproval && previousApproval.id === state.approval?.id ? approval : clearedExpiry;
}
function markerUpdate(
	marker: Marker,
	state: AgentBrowserLogicalState,
	parsed: Session["parsed"],
	proc: BrowserProcessResult,
): LogicalStateUpdate {
	const pending = marker.pendingApproval;
	const tabMarker = {
		sessionName: marker.sessionName,
		hasAttachedTab: marker.targetId !== undefined,
		tabCount: marker.ownedTargetIds.length,
		...(marker.tabAction !== undefined ? { tabAction: marker.tabAction } : {}),
	};
	if (pending && expiredApproval(state, pending, marker.machineId)) {
		return { tabMarker, expiredApprovalId: pending.id };
	}
	if (
		!pending &&
		parsed.command === "deny" &&
		parsed.subcommand === state.expiredApprovalId &&
		!interrupted(proc) &&
		proc.exitCode === 0 &&
		readResponseData(parseJsonSafe(proc.stdout))?.denied === true
	) {
		return { tabMarker, approval: null, expiredApprovalId: null };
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
	};
}
