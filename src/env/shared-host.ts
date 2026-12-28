import type { BrowserFetcher } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import { parseJsonSafe, readResponseData } from "../portable/tab-sync.js";
import type { BrowserConfig } from "./config-loader.js";
import { join, unwrap } from "./files.js";
import { cleanupMachine, combineSignals, run, type Machine } from "./browser-process.js";
import {
	hash,
	type InventoryLease,
	type Pending,
	type Marker,
	type Peer,
	type MarkerAddress,
	type SessionLease,
	acquire,
	current,
	deleteMarker,
	peerAddress,
	profilePeers,
	saveMarker,
	throwIfLockLost,
	withInventory,
	withLockAddress,
	withSessionLock,
} from "./markers.js";

interface Host {
	readonly profileDir: string;
	readonly session: string;
	readonly config: BrowserConfig;
}
export function isProfileName(name: string): boolean {
	return /^[\w-][\w.-]*$/u.test(name);
}
export async function hostFor(
	machine: Machine,
	root: string,
	config: BrowserConfig,
	profile?: string,
): Promise<Host> {
	const { env, context } = machine;
	let profileDir: string;
	if (profile !== undefined) {
		if (!isProfileName(profile)) {
			throw new Error("Use a profile name, not a path.");
		}
		profileDir = await join(env, context, root, "profiles", profile);
	} else {
		profileDir = config.sharedProfileDir ?? (await join(env, context, root, "profile"));
	}
	const absolute = unwrap(await env.absolutePath(profileDir, context));
	return {
		profileDir: absolute,
		session: "pi-shared-browser-" + hash(absolute + ":" + env.id),
		config,
	};
}
function endpointUrl(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const url = URL.parse(value);
	if (!url || url.port === "" || !/^\/devtools\/browser\/[\w-]+$/u.test(url.pathname)) {
		return undefined;
	}
	const normalized = "ws://127.0.0.1:" + url.port + url.pathname;
	return value === normalized ? normalized : undefined;
}
async function readEndpoint(machine: Machine, profileDir: string): Promise<string | undefined> {
	const { env, context } = machine;
	const file = await env.readTextFile(
		await join(env, context, profileDir, "DevToolsActivePort"),
		context,
	);
	if (!file.ok) {
		if (file.error.code === "not_found" || file.error.code === "ENOENT") {
			return undefined;
		}
		throw new Error(file.error.message);
	}
	const [port, id] = file.value.trim().split(/\r?\n/u);
	const endpoint =
		port !== undefined && id !== undefined ? endpointUrl("ws://127.0.0.1:" + port + id) : undefined;
	if (endpoint === undefined) {
		throw new Error(
			"The shared browser's DevToolsActivePort file is incomplete. Retry the command.",
		);
	}
	return endpoint;
}
async function request(
	fetcher: BrowserFetcher,
	endpoint: string,
	path: string,
	abortSignal?: AbortSignal,
): Promise<Response> {
	if (endpointUrl(endpoint) === undefined) {
		throw new Error("Invalid local CDP endpoint.");
	}
	abortSignal?.throwIfAborted();
	const base = "http://127.0.0.1:" + new URL(endpoint).port;
	const signal = combineSignals(AbortSignal.timeout(1500), abortSignal);
	const result = await fetcher(base + "/json/" + path, {
		redirect: "error",
		...(signal ? { signal } : {}),
	});
	if (!result.ok) {
		await result.body?.cancel();
		throw new Error("CDP probe failed.");
	}
	return result;
}
export async function verify(
	machine: Machine,
	endpoint: string,
): Promise<"match" | "mismatch" | "dead" | "inconclusive"> {
	try {
		if (!machine.fetcher) {
			return "inconclusive";
		}
		const info: unknown = await (
			await request(machine.fetcher, endpoint, "version", machine.context.abortSignal)
		).json();
		const url = isRecord(info) ? endpointUrl(info.webSocketDebuggerUrl) : undefined;
		if (url === undefined) {
			return "inconclusive";
		}
		return url === endpoint ? "match" : "mismatch";
	} catch (error) {
		machine.context.abortSignal?.throwIfAborted();
		const cause = error instanceof Error ? error.cause : undefined;
		const refused =
			(isRecord(cause) && cause.code === "ECONNREFUSED") ||
			(isRecord(error) && error.code === "ECONNREFUSED");
		return refused ? "dead" : "inconclusive";
	}
}
export interface LaunchedHost {
	readonly session: string;
	readonly endpoint?: string;
}
export interface HostLaunchTracker {
	readonly onLaunched: (host: LaunchedHost) => void;
	readonly onCleaned: () => void;
}
function ownsLaunchedHost(marker: Marker, session: string, endpoint: string | undefined): boolean {
	if (endpoint !== undefined) {
		return marker.endpoint === endpoint;
	}
	return (marker.profileKey ?? marker.hostSession) === session;
}
async function closeUnusedHost(
	address: MarkerAddress,
	session: string,
	lockSignal?: AbortSignal,
	launchedEndpoint?: string,
	checkSelf = false,
): Promise<void> {
	const machine = cleanupMachine(address.machine, lockSignal);
	const scoped = { ...address, machine };
	if (checkSelf) {
		const self = await current(scoped);
		if (self && self.leases.length > 0 && ownsLaunchedHost(self, session, launchedEndpoint)) {
			return;
		}
	}
	const { live } = await profilePeers(scoped, session, launchedEndpoint);
	if (!live.some(({ marker }) => ownsLaunchedHost(marker, session, launchedEndpoint))) {
		await closeDaemon(machine, session);
	}
}
export async function cleanupOrphanedHost(
	address: MarkerAddress,
	launched: LaunchedHost,
): Promise<void> {
	const { endpoint } = launched;
	if (endpoint === undefined) {
		return;
	}
	const machine = cleanupMachine(address.machine);
	const scoped = { ...address, machine };
	await withInventory(scoped, async (inventory) => {
		const invMachine = cleanupMachine(address.machine, inventory.signal);
		if (!(await ownsEndpoint(invMachine, launched.session, endpoint))) {
			return;
		}
		await closeUnusedHost(scoped, launched.session, inventory.signal, endpoint, true);
	});
}
function launchFailed(
	proc: {
		readonly aborted: boolean;
		readonly timedOut: boolean;
		readonly spawnError?: string;
		readonly exitCode: number | null;
	},
	envelope: unknown,
): boolean {
	return (
		proc.aborted ||
		proc.timedOut ||
		proc.spawnError !== undefined ||
		proc.exitCode !== 0 ||
		(isRecord(envelope) &&
			(envelope.success === false || envelope.confirmation_required === true)) ||
		readResponseData(envelope)?.confirmation_required === true
	);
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
	tracker?.onLaunched({ session });
	try {
		const proc = await run(
			machine,
			[
				"--session",
				session,
				"--profile",
				profileDir,
				...(config.executablePath !== undefined
					? ["--executable-path", config.executablePath]
					: []),
				"--idle-timeout",
				String(config.idleTimeoutMs),
				"--json",
				"open",
				"about:blank",
			],
			60_000,
			undefined,
			{ AGENT_BROWSER_BACKGROUND: "1" },
		);
		throwIfLockLost(sessionLock, inventory);
		const envelope = parseJsonSafe(proc.stdout);
		if (launchFailed(proc, envelope)) {
			throw new Error(proc.spawnError ?? "Failed to start the persistent shared browser.");
		}
		const endpoint = await readEndpoint(machine, profileDir);
		if (endpoint === undefined || (await verify(machine, endpoint)) !== "match") {
			throw new Error("Could not verify the shared browser's CDP endpoint. Retry the call.");
		}
		tracker?.onLaunched({ session, endpoint });
		return endpoint;
	} catch (error) {
		if (!inventory.signal.aborted && !sessionLock.signal.aborted) {
			try {
				await closeUnusedHost(address, session, inventory.signal);
				tracker?.onCleaned();
			} catch {
				marker.hostSession = session;
			}
		}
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
	if ((await closeLast(address, marker, false, inventory, sessionLock)) !== "closed") {
		throw new Error("Could not verify the previous shared browser. Retry the profile change.");
	}
	delete marker.endpoint;
	delete marker.hostSession;
	delete marker.profileKey;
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
	let endpoint = await readEndpoint(machine, host.profileDir);
	const previous = marker.profileKey ?? marker.hostSession;
	if (previous !== undefined && previous !== host.session) {
		await detachPrevious(address, marker, inventory, sessionLock);
	}
	if (endpoint !== undefined) {
		const status = await verify(machine, endpoint);
		if (status === "inconclusive") {
			throw new Error("Shared browser probe was inconclusive. Retry the call.");
		}
		if (status === "dead") {
			await closeUnusedHost(
				address,
				host.session,
				combineSignals(sessionLock.signal, inventory.signal),
			).catch(() => undefined);
			clearTargets(marker);
		}
		if (status !== "match") {
			endpoint = undefined;
		}
	}
	if (endpoint === undefined) {
		endpoint = await launch(address, host, marker, inventory, sessionLock, tracker);
		marker.hostSession = host.session;
	} else if (endpoint !== marker.endpoint) {
		if (await managedEndpoint(address, host.session, endpoint)) {
			marker.hostSession = host.session;
		} else {
			delete marker.hostSession;
		}
	}
	if (endpoint !== marker.endpoint) {
		clearTargets(marker);
	}
	marker.endpoint = endpoint;
	marker.profileKey = host.session;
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
	const data = await sessionInfo(machine, sessionName, marker.namespace);
	if (data?.active === false) {
		return undefined;
	}
	if (data?.active !== true || typeof data.pid !== "number" || typeof data.socketDir !== "string") {
		throw new Error("Browser daemon check inconclusive. Retry the command.");
	}
	const daemonStamp = await pidStamp(machine, sessionName, data.socketDir, data.pid);
	if (daemonStamp === undefined) {
		return undefined;
	}
	const url = endpoint !== undefined ? new URL(endpoint) : undefined;
	return {
		daemonPid: data.pid,
		daemonStamp,
		...(url ? { port: Number(url.port), browserId: url.pathname } : {}),
	};
}
async function pidStamp(
	machine: Machine,
	sessionName: string,
	directory: string,
	pid: number,
): Promise<string | undefined> {
	const { env, context } = machine;
	const path = await join(env, context, directory, sessionName + ".pid");
	const file = await env.readTextFile(path, context);
	if (!file.ok && file.error.code !== "not_found") {
		throw new Error("Browser PID check inconclusive. Retry the command.");
	}
	if (!file.ok || Number(file.value.trim()) !== pid) {
		return undefined;
	}
	const stamp = await env.fileInfo(path, context);
	if (!stamp.ok && stamp.error.code !== "not_found") {
		throw new Error("Browser daemon timestamp check inconclusive. Retry the command.");
	}
	if (!stamp.ok || stamp.value.mtimeMs === undefined) {
		return undefined;
	}
	return String(stamp.value.mtimeMs) + ":" + String(stamp.value.size);
}
async function sessionInfo(
	machine: Machine,
	session: string,
	namespace?: string,
): Promise<Record<string, unknown> | undefined> {
	const flags = namespace === undefined ? [] : ["--namespace", namespace];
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
export async function sessionActive(
	machine: Machine,
	session: string,
	namespace?: string,
): Promise<boolean | undefined> {
	const info = await sessionInfo(machine, session, namespace);
	return typeof info?.active === "boolean" ? info.active : undefined;
}
export async function closeDaemon(
	machine: Machine,
	session: string,
	namespace?: string,
): Promise<void> {
	const flags = namespace === undefined ? [] : ["--namespace", namespace];
	const proc = await run(machine, [...flags, "--session", session, "--json", "close"], 5000);
	const envelope = parseJsonSafe(proc.stdout);
	const data = readResponseData(envelope);
	if (
		proc.aborted ||
		proc.timedOut ||
		proc.spawnError !== undefined ||
		data?.confirmation_required === true
	) {
		throw new Error("Browser daemon did not close.");
	}
	const failed = proc.exitCode !== 0 || (isRecord(envelope) && envelope.success === false);
	if (failed && (await sessionActive(machine, session, namespace)) !== false) {
		throw new Error("Browser daemon did not close.");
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
			const response = await request(
				machine.fetcher,
				endpoint,
				"close/" + encodeURIComponent(id),
				machine.context.abortSignal,
			);
			await response.body?.cancel();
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
	await closeDaemon(machine, sessionName, marker.namespace ?? address.namespace);
	if (marker.hostSession !== undefined) {
		await closeUnusedHost(
			address,
			marker.hostSession,
			combineSignals(sessionLock.signal, inventory.signal),
		);
	}
	return "closed";
}
function rootToClose(marker: Marker): string | undefined {
	return marker.rootTargetClosed === true ? undefined : (marker.rootTargetId ?? marker.targetId);
}
async function closeLast(
	address: MarkerAddress,
	marker: Marker,
	explicitClose: boolean,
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
	const { live: others } = await profilePeers(address, marker.profileKey ?? hostSession, endpoint);
	const root = rootToClose(marker);
	const ids = explicitClose
		? [root].filter((id): id is string => id !== undefined)
		: marker.ownedTargetIds;
	if (status === "match" && ids.length > 0) {
		const sameEndpointPeers = others.filter(({ marker: peer }) => peer.endpoint === endpoint);
		await closeTabs(address, endpoint, ids, sameEndpointPeers, inventory, sessionLock);
	}
	if (explicitClose) {
		marker.ownedTargetIds = marker.ownedTargetIds.filter((id) => id !== root);
		delete marker.rootTargetId;
		delete marker.targetId;
		delete marker.pendingApproval;
		marker.rootTargetClosed = true;
		marker.pendingCleanup = true;
		await saveMarker(address, marker, inventory, sessionLock);
	}
	await closeDaemon(machine, sessionName, marker.namespace);
	if (explicitClose && marker.ownedTargetIds.length > 0) {
		return "closed";
	}
	if (others.length === 0 && hostSession !== undefined) {
		return closeHost(machine, endpoint, hostSession, status);
	}
	return "closed";
}
async function managedEndpoint(
	address: MarkerAddress,
	session: string,
	endpoint: string,
): Promise<boolean> {
	const { live: others } = await profilePeers(address, session);
	if (others.some(({ marker }) => marker.hostSession === session && marker.endpoint === endpoint)) {
		return true;
	}
	const { machine } = address;
	const info = await sessionInfo(machine, session);
	if (info?.active === false) {
		return false;
	}
	if (info?.active !== true) {
		throw new Error("Shared browser ownership check was inconclusive. Retry the call.");
	}
	return ownsEndpoint(machine, session, endpoint);
}
async function ownsEndpoint(machine: Machine, session: string, endpoint: string): Promise<boolean> {
	const proc = await run(machine, ["--session", session, "--json", "get", "cdp-url"], 5000);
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
async function closeHost(
	machine: Machine,
	endpoint: string,
	hostSession: string,
	status: "dead" | "match" | "mismatch",
): Promise<CloseStatus> {
	if (/^pi-shared-browser-[a-f0-9]{20}$/u.test(hostSession)) {
		if (status !== "match") {
			await closeDaemon(machine, hostSession);
			return "closed";
		}
		if ((await verify(machine, endpoint)) !== "match") {
			return "inconclusive";
		}
		const active = await sessionActive(machine, hostSession);
		if (active === false) {
			return "closed";
		}
		if (active !== true || !(await ownsEndpoint(machine, hostSession, endpoint))) {
			return "inconclusive";
		}
		await closeDaemon(machine, hostSession);
	}
	return "closed";
}
export interface ReleaseResult {
	readonly status: CloseStatus;
	readonly retain?: boolean;
	readonly marker?: Marker;
	readonly removed?: boolean;
}
export async function release(
	address: MarkerAddress,
	intent: "dispose" | "close" | "retry-close" = "dispose",
): Promise<ReleaseResult> {
	return withSessionLock(address, (sessionLock) => {
		const sessionAddress = withLockAddress(address, sessionLock.signal);
		return withInventory(sessionAddress, async (inventoryLock) => {
			const scoped = withLockAddress(sessionAddress, inventoryLock.signal);
			const result = await releaseLocked(scoped, intent !== "dispose", inventoryLock, sessionLock);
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
	const { machine } = address;
	const { live, expired } = await profilePeers(address, key, marker.endpoint);
	for (const expiredPeer of expired) {
		const { marker: peer } = expiredPeer;
		const { endpoint, ownedTargetIds } = peer;
		const survivors = live.filter((owner) => owner.marker.endpoint === endpoint);
		if (endpoint !== undefined && ownedTargetIds.length > 0) {
			const status = await verify(machine, endpoint);
			if (status === "inconclusive") {
				throw new Error("Could not verify the expired browser session. Retry cleanup.");
			}
			if (status === "match") {
				await closeTabs(address, endpoint, ownedTargetIds, survivors, inventory, sessionLock);
			}
		}
		await closeDaemon(machine, peer.sessionName, peer.namespace);
		const { hostSession } = peer;
		if (hostSession !== undefined && hostSession !== marker.hostSession && survivors.length === 0) {
			const sameSession = live.some(({ marker: owner }) => owner.hostSession === hostSession);
			// A restarted browser can reuse the session name with a different endpoint.
			if (
				!sameSession ||
				(endpoint !== undefined && (await managedEndpoint(address, hostSession, endpoint)))
			) {
				await closeDaemon(machine, hostSession);
			}
		}
		await deleteMarker(peerAddress(address, expiredPeer), inventory, sessionLock);
	}
}
async function releaseLocked(
	address: MarkerAddress,
	explicitClose: boolean,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<ReleaseResult> {
	const marker = await current(address);
	const { ownerInstanceId } = address;
	if (!marker) {
		return { status: "closed", removed: true };
	}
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
	if (!explicitClose) {
		await reapExpiredPeers(address, marker, inventory, sessionLock);
	}
	if (
		explicitClose &&
		marker.rootTargetClosed === true &&
		marker.pendingCleanup !== true &&
		marker.ownedTargetIds.length > 0
	) {
		return { status: "closed", retain: true, marker };
	}
	return finishRelease(address, marker, explicitClose, mine, inventory, sessionLock);
}
async function finishRelease(
	address: MarkerAddress,
	marker: Marker,
	explicitClose: boolean,
	mine: boolean,
	inventory: InventoryLease,
	sessionLock: SessionLease,
): Promise<ReleaseResult> {
	const { ownerInstanceId } = address;
	if (mine) {
		marker.ownerInstanceId = ownerInstanceId;
	}
	const status = await closeLast(address, marker, explicitClose, inventory, sessionLock).catch(
		(error: unknown): CloseStatus => {
			if (
				inventory.signal.aborted ||
				sessionLock.signal.aborted ||
				address.machine.context.abortSignal?.aborted === true
			) {
				throw error;
			}
			return "failed";
		},
	);
	const retain = explicitClose && marker.ownedTargetIds.length > 0;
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
