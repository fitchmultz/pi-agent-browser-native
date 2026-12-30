import type { BrowserProcessResult } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import { parseJsonSafe, readResponseData } from "../portable/tab-sync.js";
import { cleanupMachine, combineSignals, run, type Machine } from "./browser-process.js";
import { join } from "./files.js";
import { isNotFoundError } from "./locks.js";
import {
	type Host,
	boundedDiagnostic,
	cliFailureDetail,
	closeTarget,
	configFlags,
	launchFailed,
	readEndpoint,
	removeActivePort,
	request,
	verify,
} from "./host-profile.js";
import {
	type InventoryLease,
	type Marker,
	type MarkerAddress,
	type Peer,
	type Pending,
	type SessionLease,
	acquire,
	current,
	deleteMarker,
	hash,
	peerAddress,
	profilePeers,
	saveMarker,
	throwIfLockLost,
	withInventory,
	withLockAddress,
	withSessionLock,
} from "./markers.js";

export interface HostLaunchTracker {
	readonly onLaunched: (host: LaunchedHost) => void;
	readonly onCleaned: () => void;
}
interface HostToClose {
	readonly session: string;
	readonly profileDir?: string | undefined;
	readonly endpoint?: string | undefined;
	readonly configPath?: string | undefined;
}
export interface LaunchedHost extends HostToClose {
	readonly profileDir: string;
}
const MANAGED_HOST_SESSION = /^pi-shared-browser-[a-f0-9]{20}$/u;
const ORPHAN_CLEANUP_PREFIX = "pi-orphan-host-";
async function removeActivePortIfMatching(
	machine: Machine,
	profileDir: string,
	endpoint: string | undefined,
): Promise<void> {
	if ((await readEndpoint(machine, profileDir).catch(() => undefined)) === endpoint) {
		await removeActivePort(machine, profileDir).catch(() => undefined);
	}
}
async function closeUnusedHost(
	address: MarkerAddress,
	host: HostToClose,
	lockSignal?: AbortSignal,
	checkSelf = false,
): Promise<CloseStatus> {
	const machine = cleanupMachine(address.machine, lockSignal);
	const scoped = { ...address, machine };
	const { session, profileDir, configPath, endpoint } = host;
	const ownsHost = (marker: Marker): boolean => {
		if (checkSelf && endpoint !== undefined) {
			return marker.endpoint === endpoint;
		}
		return (
			(endpoint === undefined
				? (marker.profileKey ?? marker.hostSession) === session
				: marker.endpoint === endpoint) ||
			marker.hostSession === session ||
			(profileDir !== undefined && marker.profileDir === profileDir)
		);
	};
	if (checkSelf) {
		const self = await current(scoped, { preserveOwner: false });
		if (self && self.leases.length > 0 && ownsHost(self)) {
			return "closed";
		}
	}
	const { live, ownershipUnknown } = await profilePeers(scoped, session, endpoint);
	if (live.some(({ marker }) => ownsHost(marker))) {
		return "closed";
	}
	if (ownershipUnknown) {
		return "inconclusive";
	}
	await closeDaemon(machine, session, undefined, configPath);
	if (profileDir !== undefined && endpoint !== undefined) {
		await removeActivePortIfMatching(machine, profileDir, endpoint);
	}
	return "closed";
}
async function queueOrphanCleanup(address: MarkerAddress, launched: LaunchedHost): Promise<void> {
	const { machine, directory, machineId, rootId } = address;
	const { session, profileDir, endpoint, configPath } = launched;
	// Separate the launch record from the original session, whose lock may still be
	// held or whose marker may have been taken over by another worker.
	const sessionName =
		ORPHAN_CLEANUP_PREFIX +
		hash(JSON.stringify([rootId, session, profileDir, endpoint, configPath]));
	const { env, context } = machine;
	const path = await join(env, context, directory, `${sessionName}.${hash(machineId)}.json`);
	const orphan = { ...address, path, sessionName, ownerInstanceId: sessionName };
	const marker: Marker = {
		machineId,
		rootId,
		sessionName,
		ownerInstanceId: orphan.ownerInstanceId,
		hostSession: session,
		profileKey: session,
		profileDir,
		pendingCleanup: true,
		ownedTargetIds: [],
		leases: [],
		...(endpoint !== undefined ? { endpoint } : {}),
		...(configPath !== undefined ? { configPath } : {}),
	};
	await withSessionLock(orphan, (sessionLock) => {
		const scoped = withLockAddress(orphan, sessionLock.signal);
		return withInventory(scoped, (inventory) => saveMarker(scoped, marker, inventory, sessionLock));
	});
}
export async function cleanupOrphanedHost(
	address: MarkerAddress,
	launched: LaunchedHost,
): Promise<void> {
	const machine = cleanupMachine(address.machine);
	const scoped = { ...address, machine };
	const deferred = await withInventory(scoped, async (inventory) => {
		const invMachine = cleanupMachine(address.machine, inventory.signal);
		const invScoped = { ...scoped, machine: invMachine };
		let endpoint = launched.endpoint;
		if (endpoint === undefined) {
			endpoint = await readEndpoint(invMachine, launched.profileDir).catch(() => undefined);
		}
		if (endpoint !== undefined) {
			if (!(await ownsEndpoint(invMachine, launched.session, endpoint, launched.configPath))) {
				return;
			}
		}
		const orphan = { ...launched, ...(endpoint !== undefined ? { endpoint } : {}) };
		const status = await closeUnusedHost(invScoped, orphan, inventory.signal, true);
		return status === "inconclusive" ? orphan : undefined;
	});
	if (deferred !== undefined) {
		await queueOrphanCleanup(scoped, deferred);
	}
}
function launchFailureMessage(proc: BrowserProcessResult, envelope: unknown): string {
	if (proc.aborted) {
		return "Failed to start the persistent shared browser: aborted.";
	}
	if (proc.timedOut) {
		return "Failed to start the persistent shared browser: timed out after 60000ms.";
	}
	const detail = cliFailureDetail(proc, envelope);
	return detail === undefined
		? "Failed to start the persistent shared browser."
		: `Failed to start the persistent shared browser: ${detail}`;
}
function launchArgs(
	configPath: string | undefined,
	session: string,
	profileDir: string,
	config: Host["config"],
): string[] {
	return [
		...configFlags(configPath),
		"--session",
		session,
		"--profile",
		profileDir,
		...(config.executablePath !== undefined ? ["--executable-path", config.executablePath] : []),
		"--idle-timeout",
		String(config.idleTimeoutMs),
		"--json",
		"open",
		"about:blank",
	];
}
interface FailedLaunch extends HostToClose {
	readonly address: MarkerAddress;
	readonly marker: Marker;
	readonly profileDir: string;
	readonly inventory: InventoryLease;
	readonly sessionLock: SessionLease;
	readonly tracker?: HostLaunchTracker;
}
async function cleanupFailedLaunch(failed: FailedLaunch): Promise<void> {
	const { address, marker, session, profileDir, inventory, sessionLock, tracker } = failed;
	const signal = combineSignals(inventory.signal, sessionLock.signal);
	const lostLock = () => signal?.aborted === true;
	if (lostLock()) {
		return;
	}
	const status = await closeUnusedHost(address, failed, signal).catch((): CloseStatus => "failed");
	if (lostLock()) {
		return;
	}
	if (status !== "closed") {
		marker.hostSession = session;
		marker.profileDir = profileDir;
		marker.profileKey = session;
	}
	tracker?.onCleaned();
}
async function launch(
	address: MarkerAddress,
	host: Host,
	marker: Marker,
	inventory: InventoryLease,
	sessionLock: SessionLease,
	tracker?: HostLaunchTracker,
): Promise<string> {
	const { machine } = address;
	const { config, profileDir, session } = host;
	const configPath = marker.configPath;
	const launched = { session, profileDir, configPath };
	tracker?.onLaunched(launched);
	let endpoint: string | undefined;
	try {
		await removeActivePort(machine, profileDir);
		const proc = await run(
			machine,
			launchArgs(configPath, session, profileDir, config),
			60_000,
			undefined,
			{ AGENT_BROWSER_BACKGROUND: "1" },
		);
		throwIfLockLost(sessionLock, inventory);
		const envelope = parseJsonSafe(proc.stdout);
		if (launchFailed(proc, envelope)) {
			throw new Error(launchFailureMessage(proc, envelope));
		}
		endpoint = await readEndpoint(machine, profileDir);
		if (endpoint !== undefined) {
			tracker?.onLaunched({ ...launched, endpoint });
		}
		if (endpoint === undefined || (await verify(machine, endpoint)) !== "match") {
			throw new Error("Could not verify the shared browser's CDP endpoint. Retry the call.");
		}
		return endpoint;
	} catch (error) {
		await cleanupFailedLaunch({
			...launched,
			address,
			marker,
			endpoint,
			inventory,
			sessionLock,
			...(tracker !== undefined ? { tracker } : {}),
		});
		throw error;
	}
}
async function detachPrevious(
	address: MarkerAddress,
	marker: Marker,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<void> {
	if (marker.leases.some(({ id }) => id !== address.ownerInstanceId)) {
		throw new Error(
			"Another runtime is using this browser session. Release it before switching profiles.",
		);
	}
	if ((await closeLast(address, marker, false, true, inventory, sessionLock)) !== "closed") {
		throw new Error("Could not verify the previous shared browser. Retry the profile change.");
	}
	delete marker.endpoint;
	delete marker.hostSession;
	delete marker.profileKey;
	delete marker.profileDir;
	clearTargets(marker);
}
function clearTargets(marker: Marker): void {
	delete marker.attachedBy;
	delete marker.daemonStamp;
	delete marker.rootTargetId;
	delete marker.rootTargetClosed;
	delete marker.targetId;
	delete marker.pendingApproval;
	marker.ownedTargetIds = [];
}
async function resolveExistingEndpoint(
	address: MarkerAddress,
	host: Host,
	marker: Marker,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<string | undefined> {
	const { machine } = address;
	const endpoint = await readEndpoint(machine, host.profileDir);
	if (endpoint === undefined) {
		return undefined;
	}
	const status = await verify(machine, endpoint);
	if (status === "inconclusive") {
		throw new Error("Shared browser probe was inconclusive. Retry the call.");
	}
	if (status !== "dead" && status !== "mismatch") {
		return endpoint;
	}
	if (status === "dead") {
		await closeUnusedHost(
			address,
			{ ...host, endpoint, configPath: marker.configPath },
			combineSignals(sessionLock.signal, inventory.signal),
		).catch(() => undefined);
	}
	delete marker.endpoint;
	clearTargets(marker);
	return undefined;
}
export async function ensureHost(
	address: MarkerAddress,
	host: Host,
	marker: Marker,
	inventory: InventoryLease,
	sessionLock: SessionLease,
	tracker?: HostLaunchTracker,
): Promise<string> {
	const { machine } = address;
	if (!machine.fetcher) {
		throw new Error(
			"Shared mode requires a BrowserFetcher on this machine to verify CDP. Supply fetcher or use sessionMode: fresh.",
		);
	}
	const previous = marker.profileKey ?? marker.hostSession;
	if (previous !== undefined && previous !== host.session) {
		await detachPrevious(address, marker, inventory, sessionLock);
	}
	let endpoint = await resolveExistingEndpoint(address, host, marker, inventory, sessionLock);
	if (endpoint === undefined) {
		endpoint = await launch(address, host, marker, inventory, sessionLock, tracker);
		marker.hostSession = host.session;
		if (endpoint !== marker.endpoint) {
			clearTargets(marker);
		}
	} else if (endpoint !== marker.endpoint || marker.hostSession !== host.session) {
		if (await managedEndpoint(address, host.session, endpoint, marker.configPath)) {
			marker.hostSession = host.session;
		} else {
			delete marker.hostSession;
		}
		if (endpoint !== marker.endpoint) {
			clearTargets(marker);
		}
	}
	marker.endpoint = endpoint;
	marker.profileKey = host.session;
	marker.profileDir = host.profileDir;
	return endpoint;
}
export async function targets(machine: Machine, endpoint: string): Promise<Set<string>> {
	if (!machine.fetcher) {
		throw new Error("CDP requires a BrowserFetcher.");
	}
	const raw: unknown = await (
		await request(machine.fetcher, endpoint, "list", machine.context.abortSignal)
	).json();
	if (!Array.isArray(raw)) {
		throw new Error("Could not verify the shared browser tabs.");
	}
	const ids = new Set<string>();
	for (const target of raw) {
		if (isRecord(target) && typeof target.id === "string") {
			ids.add(target.id);
		}
	}
	return ids;
}
async function sessionInfo(
	machine: Machine,
	session: string,
	namespace?: string,
	configPath?: string,
): Promise<Record<string, unknown> | undefined> {
	const flags = configFlags(configPath);
	if (namespace !== undefined) {
		flags.push("--namespace", namespace);
	}
	const info = await run(
		machine,
		[...flags, "--session", session, "--json", "session", "info"],
		5000,
	);
	if (info.aborted || info.timedOut || info.spawnError !== undefined || info.exitCode === null) {
		throw new Error("Browser daemon check inconclusive. Retry the command.");
	}
	const envelope = parseJsonSafe(info.stdout);
	const data = readResponseData(envelope);
	if (info.exitCode === 0 && typeof data?.active === "boolean") {
		return data;
	}
	const diagnostic = isRecord(envelope)
		? [envelope.code, envelope.error, envelope.message]
		: [info.stdout];
	const message = [...diagnostic, info.stderr]
		.filter((value) => typeof value === "string")
		.join("\n");
	return /\b(?:session|daemon)[ _-](?:is[ _-])?(?:not[ _-](?:running|found|active)|absent|inactive|missing|gone)\b|\bno (?:active |running )?(?:daemon|session)\b/iu.test(
		message,
	)
		? { active: false }
		: undefined;
}
async function sessionActive(
	machine: Machine,
	session: string,
	namespace?: string,
	configPath?: string,
): Promise<boolean | undefined> {
	const info = await sessionInfo(machine, session, namespace, configPath);
	return typeof info?.active === "boolean" ? info.active : undefined;
}
interface DaemonPidEntry {
	readonly pid: number;
	readonly path: string;
}
async function readDaemonPidEntry(
	machine: Machine,
	session: string,
	namespace: string | undefined,
	configPath: string | undefined,
): Promise<DaemonPidEntry | undefined> {
	const { env, context } = machine;
	const data = await sessionInfo(machine, session, namespace, configPath);
	if (data?.active === false) {
		return undefined;
	}
	if (data?.active !== true || typeof data.pid !== "number" || typeof data.socketDir !== "string") {
		throw new Error("Browser daemon check inconclusive. Retry the command.");
	}
	const path = await join(env, context, data.socketDir, session + ".pid");
	const file = await env.readTextFile(path, context);
	if (!file.ok) {
		if (isNotFoundError(file.error.code)) {
			return undefined;
		}
		throw new Error("Browser PID check inconclusive. Retry the command.");
	}
	const raw = file.value.trim();
	if (!/^\d+$/u.test(raw)) {
		return undefined;
	}
	const pid = Number(raw);
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid !== data.pid) {
		return undefined;
	}
	return { pid, path };
}
async function daemonPidStamp(
	machine: Machine,
	entry: DaemonPidEntry,
): Promise<string | undefined> {
	const { env, context } = machine;
	const stamp = await env.fileInfo(entry.path, context);
	if (!stamp.ok) {
		if (isNotFoundError(stamp.error.code)) {
			return undefined;
		}
		throw new Error("Browser daemon timestamp check inconclusive. Retry the command.");
	}
	if (stamp.value.mtimeMs === undefined) {
		return undefined;
	}
	return String(stamp.value.mtimeMs) + ":" + String(stamp.value.size);
}
export async function daemonIdentity(
	machine: Machine,
	marker: Marker,
): Promise<Pick<Pending, "daemonPid" | "daemonStamp" | "port" | "browserId"> | undefined> {
	const { sessionName, endpoint } = marker;
	if (endpoint !== undefined) {
		const status = await verify(machine, endpoint);
		if (status === "inconclusive") {
			throw new Error("Browser confirmation check inconclusive. Retry the command.");
		}
		if (status !== "match") {
			return undefined;
		}
	}
	const entry = await readDaemonPidEntry(machine, sessionName, marker.namespace, marker.configPath);
	if (entry === undefined) {
		return undefined;
	}
	const stamp = await daemonPidStamp(machine, entry);
	if (stamp === undefined) {
		return undefined;
	}
	const url = endpoint !== undefined ? new URL(endpoint) : undefined;
	return {
		daemonPid: entry.pid,
		daemonStamp: stamp,
		...(url ? { port: Number(url.port), browserId: url.pathname } : {}),
	};
}
export async function daemonLiveStamp(
	machine: Machine,
	sessionName: string,
	namespace?: string,
	configPath?: string,
): Promise<string | undefined> {
	const entry = await readDaemonPidEntry(machine, sessionName, namespace, configPath);
	if (entry === undefined) {
		return undefined;
	}
	const stamp = await daemonPidStamp(machine, entry);
	return stamp === undefined ? undefined : String(entry.pid) + ":" + stamp;
}
export async function closeDaemon(
	machine: Machine,
	session: string,
	namespace?: string,
	configPath?: string,
): Promise<void> {
	const flags: string[] = [];
	if (namespace !== undefined) {
		flags.push("--namespace", namespace);
	}
	if (configPath !== undefined) {
		flags.push("--config", configPath);
	}
	flags.push("--session", session);
	const proc = await run(machine, [...flags, "--json", "close"], 5000);
	const envelope = parseJsonSafe(proc.stdout);
	const data = readResponseData(envelope);
	if (proc.aborted) {
		throw new Error("Browser daemon did not close: aborted.");
	}
	if (proc.timedOut) {
		throw new Error("Browser daemon did not close: timed out after 5000ms.");
	}
	if (proc.spawnError !== undefined) {
		throw new Error(`Browser daemon did not close: ${boundedDiagnostic(proc.spawnError)}`);
	}
	if (data?.confirmation_required === true) {
		throw new Error("Browser daemon did not close: confirmation required.");
	}
	const failed = proc.exitCode !== 0 || (isRecord(envelope) && envelope.success === false);
	if (failed && (await sessionActive(machine, session, namespace, configPath)) !== false) {
		const detail = cliFailureDetail(proc, envelope);
		throw new Error(
			detail === undefined
				? "Browser daemon did not close."
				: `Browser daemon did not close: ${detail}`,
		);
	}
}
async function inheritPinnedTabs(
	address: MarkerAddress,
	others: Peer[],
	ids: string[],
	live: Set<string>,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<void> {
	for (const peer of others) {
		const { marker } = peer;
		const { targetId, ownedTargetIds } = marker;
		if (
			targetId !== undefined &&
			live.has(targetId) &&
			ids.includes(targetId) &&
			!ownedTargetIds.includes(targetId)
		) {
			ownedTargetIds.push(targetId);
			await saveMarker(peerAddress(address, peer), marker, inventory, sessionLock);
		}
	}
}
async function closeTabs(
	address: MarkerAddress,
	endpoint: string,
	ids: string[],
	others: Peer[],
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<void> {
	const { machine } = address;
	const live = await targets(machine, endpoint);
	await inheritPinnedTabs(address, others, ids, live, inventory, sessionLock);
	const protectedIds = new Set(
		others.flatMap(({ marker }) => [...marker.ownedTargetIds, marker.rootTargetId]),
	);
	if (machine.fetcher) {
		for (const id of ids) {
			if (protectedIds.has(id) || !live.has(id) || id === "." || id === "..") {
				continue;
			}
			await closeTarget(machine.fetcher, endpoint, id, machine.context.abortSignal);
		}
	}
}
export type CloseStatus = "closed" | "inconclusive" | "failed";
async function closeWithoutEndpoint(
	address: MarkerAddress,
	marker: Marker,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<CloseStatus> {
	const { machine, sessionName } = address;
	const { hostSession: session, profileDir, configPath } = marker;
	await closeDaemon(machine, sessionName, marker.namespace ?? address.namespace, configPath);
	if (session !== undefined) {
		return closeUnusedHost(
			address,
			{ session, profileDir, configPath },
			combineSignals(sessionLock.signal, inventory.signal),
		);
	}
	return "closed";
}
function rootToClose(marker: Marker): string | undefined {
	return marker.rootTargetClosed === true ? undefined : (marker.rootTargetId ?? marker.targetId);
}
function targetIdsToClose(marker: Marker, root: string | undefined, rootOnly: boolean): string[] {
	if (rootOnly) {
		return root === undefined ? [] : [root];
	}
	return [...new Set([...marker.ownedTargetIds, ...(root === undefined ? [] : [root])])];
}
async function closeLast(
	address: MarkerAddress,
	marker: Marker,
	explicitClose: boolean,
	retainExplicit: boolean,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<CloseStatus> {
	const { machine, sessionName } = address;
	const { endpoint, hostSession } = marker;
	if (endpoint === undefined) {
		return closeWithoutEndpoint(address, marker, inventory, sessionLock);
	}
	const status = await verify(machine, endpoint);
	if (status === "inconclusive") {
		return "inconclusive";
	}
	const { live: others, ownershipUnknown } = await profilePeers(
		address,
		marker.profileKey ?? hostSession,
		endpoint,
	);
	if (ownershipUnknown) {
		return "inconclusive";
	}
	const root = rootToClose(marker);
	const closeOnlyRoot = explicitClose && retainExplicit;
	const ids = targetIdsToClose(marker, root, closeOnlyRoot);
	if (status === "match" && ids.length > 0) {
		const sameEndpointPeers = others.filter(({ marker: peer }) => peer.endpoint === endpoint);
		await closeTabs(address, endpoint, ids, sameEndpointPeers, inventory, sessionLock);
	}
	if (explicitClose) {
		marker.ownedTargetIds = retainExplicit ? marker.ownedTargetIds.filter((id) => id !== root) : [];
		delete marker.rootTargetId;
		delete marker.targetId;
		delete marker.pendingApproval;
		marker.rootTargetClosed = true;
		marker.pendingCleanup = true;
		await saveMarker(address, marker, inventory, sessionLock);
	}
	await closeDaemon(machine, sessionName, marker.namespace, marker.configPath);
	if (closeOnlyRoot && marker.ownedTargetIds.length > 0) {
		return "closed";
	}
	if (others.length === 0 && hostSession !== undefined) {
		return closeHost(machine, marker, endpoint, hostSession, status);
	}
	return "closed";
}
async function managedEndpoint(
	address: MarkerAddress,
	session: string,
	endpoint: string,
	configPath?: string,
): Promise<boolean> {
	const { live: others } = await profilePeers(address, session);
	if (others.some(({ marker }) => marker.hostSession === session && marker.endpoint === endpoint)) {
		return true;
	}
	const { machine } = address;
	const owns = await runningHostOwnsEndpoint(machine, { session, endpoint, configPath });
	if (owns === undefined) {
		throw new Error("Shared browser ownership check was inconclusive. Retry the call.");
	}
	return owns;
}
async function ownsEndpoint(
	machine: Machine,
	session: string,
	endpoint: string,
	configPath?: string,
): Promise<boolean> {
	const proc = await run(
		machine,
		[...configFlags(configPath), "--session", session, "--json", "get", "cdp-url"],
		5000,
	);
	const data = readResponseData(parseJsonSafe(proc.stdout));
	const url = data?.cdpUrl ?? data?.url;
	if (
		proc.aborted ||
		proc.timedOut ||
		proc.spawnError !== undefined ||
		proc.exitCode !== 0 ||
		typeof url !== "string" ||
		url.length === 0
	) {
		throw new Error("Shared browser ownership check was inconclusive. Retry the call.");
	}
	return url === endpoint;
}
async function runningHostOwnsEndpoint(
	machine: Machine,
	{ session, endpoint, configPath }: HostToClose,
): Promise<boolean | undefined> {
	const active = await sessionActive(machine, session, undefined, configPath);
	if (active !== true || endpoint === undefined) {
		return active === false ? false : undefined;
	}
	return ownsEndpoint(machine, session, endpoint, configPath);
}
async function closeHost(
	machine: Machine,
	marker: Marker,
	endpoint: string,
	hostSession: string,
	status: "dead" | "match" | "mismatch",
): Promise<CloseStatus> {
	const { profileDir, configPath } = marker;
	if (MANAGED_HOST_SESSION.test(hostSession)) {
		if (status !== "match") {
			await closeDaemon(machine, hostSession, undefined, configPath);
			return "closed";
		}
		const owns = await runningHostOwnsEndpoint(machine, {
			session: hostSession,
			endpoint,
			configPath,
		});
		if (owns !== true) {
			return owns === false ? "closed" : "inconclusive";
		}
		await closeDaemon(machine, hostSession, undefined, configPath);
		if (profileDir !== undefined) {
			await removeActivePortIfMatching(machine, profileDir, endpoint);
		}
	}
	return "closed";
}
export interface ReleaseResult {
	readonly status: CloseStatus;
	readonly retain?: boolean;
	readonly marker?: Marker;
	readonly removed?: boolean;
}
async function closeQueuedOrphan(
	address: MarkerAddress,
	marker: Marker,
	signal: AbortSignal | undefined,
): Promise<CloseStatus> {
	const { hostSession: session, endpoint, profileDir, configPath } = marker;
	if (session === undefined || !MANAGED_HOST_SESSION.test(session)) {
		return "inconclusive";
	}
	const host = { session, endpoint, profileDir, configPath };
	// A daemon name alone cannot distinguish the launch from its replacement.
	const owns = await runningHostOwnsEndpoint(address.machine, host);
	if (owns !== true) {
		return owns === false ? "closed" : "inconclusive";
	}
	return closeUnusedHost({ ...address, ownerInstanceId: marker.sessionName }, host, signal, true);
}
export async function release(
	address: MarkerAddress,
	intent: "dispose" | "close" | "retry-close" = "dispose",
	options?: { readonly retainExplicit?: boolean },
): Promise<ReleaseResult> {
	const retainExplicit = options?.retainExplicit !== false;
	return withSessionLock(address, (sessionLock) => {
		const sessionAddress = withLockAddress(address, sessionLock.signal);
		return withInventory(sessionAddress, async (inventoryLock) => {
			const scoped = withLockAddress(sessionAddress, inventoryLock.signal);
			const result = await releaseLocked(
				scoped,
				intent !== "dispose",
				retainExplicit,
				inventoryLock,
				sessionLock,
			);
			throwIfLockLost(sessionLock, inventoryLock);
			if (
				intent === "close" &&
				result.status === "closed" &&
				result.retain === true &&
				result.marker?.leases.length === 0
			) {
				return { ...result, marker: await acquire(scoped, inventoryLock, sessionLock) };
			}
			return result;
		});
	});
}
async function closeExpiredPeerHost(
	address: MarkerAddress,
	marker: Marker,
	peer: Marker,
	live: readonly Peer[],
	endpoint: string | undefined,
	survivors: readonly Peer[],
): Promise<void> {
	const { machine } = address;
	await closeDaemon(machine, peer.sessionName, peer.namespace, peer.configPath);
	const { hostSession } = peer;
	if (hostSession === undefined || hostSession === marker.hostSession || survivors.length > 0) {
		return;
	}
	const liveOwnsProfile = live.some(
		({ marker: owner }) =>
			owner.hostSession === hostSession ||
			(peer.profileDir !== undefined && owner.profileDir === peer.profileDir),
	);
	if (liveOwnsProfile || !MANAGED_HOST_SESSION.test(hostSession)) {
		return;
	}
	const active =
		endpoint === undefined ||
		(await sessionActive(machine, hostSession, undefined, peer.configPath));
	if (active === undefined) {
		throw new Error("Shared browser ownership check was inconclusive. Retry the call.");
	}
	if (active) {
		if (
			endpoint !== undefined &&
			!(await ownsEndpoint(machine, hostSession, endpoint, peer.configPath))
		) {
			return;
		}
		await closeDaemon(machine, hostSession, undefined, peer.configPath);
	}
	if (peer.profileDir !== undefined) {
		await removeActivePortIfMatching(machine, peer.profileDir, endpoint);
	}
}
async function reapExpiredPeer(
	address: MarkerAddress,
	marker: Marker,
	expiredPeer: Peer,
	live: readonly Peer[],
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<void> {
	const { machine } = address;
	const { marker: peer } = expiredPeer;
	const { endpoint, ownedTargetIds } = peer;
	const survivors = live.filter((owner) => owner.marker.endpoint === endpoint);
	if (endpoint !== undefined && ownedTargetIds.length > 0) {
		const status = await verify(machine, endpoint);
		if (status === "inconclusive") {
			return;
		}
		if (status === "match") {
			await closeTabs(address, endpoint, ownedTargetIds, survivors, inventory, sessionLock);
		}
	}
	await closeExpiredPeerHost(address, marker, peer, live, endpoint, survivors);
	await deleteMarker(peerAddress(address, expiredPeer), inventory, sessionLock);
}
async function reapExpiredPeers(
	address: MarkerAddress,
	marker: Marker,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<void> {
	const key = marker.profileKey ?? marker.hostSession;
	if (key === undefined) {
		return;
	}
	const { live, expired, ownershipUnknown } = await profilePeers(address, key, marker.endpoint);
	if (ownershipUnknown) {
		return;
	}
	for (const expiredPeer of expired) {
		if (expiredPeer.marker.sessionName.startsWith(ORPHAN_CLEANUP_PREFIX)) {
			continue;
		}
		try {
			await reapExpiredPeer(address, marker, expiredPeer, live, inventory, sessionLock);
		} catch (error) {
			if (
				inventory.signal.aborted ||
				sessionLock.signal.aborted ||
				address.machine.context.abortSignal?.aborted === true
			) {
				throw error instanceof Error
					? error
					: new Error("Browser cleanup failed.", { cause: error });
			}
		}
	}
}
async function releaseLocked(
	address: MarkerAddress,
	explicitClose: boolean,
	retainExplicit: boolean,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<ReleaseResult> {
	const marker = await current(address);
	const { ownerInstanceId } = address;
	if (!marker) {
		return { status: "closed", removed: true };
	}
	const orphan = marker.sessionName.startsWith(ORPHAN_CLEANUP_PREFIX);
	const mine = marker.leases.some((item) => item.id === ownerInstanceId);
	if (!explicitClose && !mine && marker.leases.length > 0) {
		return { status: "closed" };
	}
	const next = marker.leases.find((item) => item.id !== ownerInstanceId)?.id;
	if (next !== undefined) {
		marker.leases = marker.leases.filter((item) => item.id !== ownerInstanceId);
		marker.ownerInstanceId = next;
		await saveMarker(address, marker, inventory, sessionLock);
		return { status: "closed", retain: false };
	}
	if (!explicitClose && !orphan) {
		await reapExpiredPeers(address, marker, inventory, sessionLock);
	}
	if (
		explicitClose &&
		retainExplicit &&
		marker.rootTargetClosed === true &&
		marker.pendingCleanup !== true &&
		marker.ownedTargetIds.length > 0
	) {
		return { status: "closed", retain: true, marker };
	}
	return finishRelease(
		address,
		marker,
		explicitClose,
		retainExplicit,
		mine,
		inventory,
		sessionLock,
	);
}
async function finishRelease(
	address: MarkerAddress,
	marker: Marker,
	explicitClose: boolean,
	retainExplicit: boolean,
	mine: boolean,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<ReleaseResult> {
	const { ownerInstanceId } = address;
	if (mine) {
		marker.ownerInstanceId = ownerInstanceId;
	}
	const orphan = marker.sessionName.startsWith(ORPHAN_CLEANUP_PREFIX);
	const closing = orphan
		? closeQueuedOrphan(address, marker, combineSignals(sessionLock.signal, inventory.signal))
		: closeLast(address, marker, explicitClose, retainExplicit, inventory, sessionLock);
	const status = await closing.catch((error: unknown): CloseStatus => {
		if (
			inventory.signal.aborted ||
			sessionLock.signal.aborted ||
			address.machine.context.abortSignal?.aborted === true
		) {
			throw error;
		}
		return "failed";
	});
	if (orphan && status !== "closed") {
		return { status };
	}
	const retain = explicitClose && retainExplicit && marker.ownedTargetIds.length > 0;
	if (!explicitClose || (status === "closed" && !retain)) {
		marker.leases = [];
	}
	if (status === "closed" && !retain) {
		await deleteMarker(address, inventory, sessionLock);
		return { status, removed: true };
	}
	marker.pendingCleanup = status !== "closed";
	await saveMarker(address, marker, inventory, sessionLock);
	return { status, retain, marker };
}
