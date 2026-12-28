import type { BrowserFetcher } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import { parseJsonSafe, readResponseData } from "../portable/tab-sync.js";
import type { BrowserConfig } from "./config-loader.js";
import { join, unwrap } from "./files.js";
import { cleanupMachine, run, type Machine } from "./browser-process.js";
import {
	hash,
	type Pending,
	type Marker,
	type Peer,
	type MarkerAddress,
	acquire,
	current,
	profilePeers,
	saveMarker,
	withInventory,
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
async function readEndpoint(machine: Machine, host: Host): Promise<string | undefined> {
	const { env, context } = machine;
	const file = await env.readTextFile(
		await join(env, context, host.profileDir, "DevToolsActivePort"),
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
async function request(fetcher: BrowserFetcher, endpoint: string, path: string): Promise<Response> {
	if (endpointUrl(endpoint) === undefined) {
		throw new Error("Invalid local CDP endpoint.");
	}
	const base = "http://127.0.0.1:" + new URL(endpoint).port;
	const result = await fetcher(base + "/json/" + path, {
		redirect: "error",
		signal: AbortSignal.timeout(1500),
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
		const info: unknown = await (await request(machine.fetcher, endpoint, "version")).json();
		const url = isRecord(info) ? endpointUrl(info.webSocketDebuggerUrl) : undefined;
		if (url === undefined) {
			return "inconclusive";
		}
		return url === endpoint ? "match" : "mismatch";
	} catch (error) {
		const cause = error instanceof Error ? error.cause : undefined;
		const refused =
			(isRecord(cause) && cause.code === "ECONNREFUSED") ||
			(isRecord(error) && error.code === "ECONNREFUSED");
		return refused ? "dead" : "inconclusive";
	}
}
async function closeUnusedHost(address: MarkerAddress, session: string): Promise<void> {
	const machine = cleanupMachine(address.machine);
	if ((await profilePeers({ ...address, machine }, session)).live.length === 0) {
		await closeDaemon(machine, session);
	}
}
async function launch(address: MarkerAddress, host: Host, marker: Marker): Promise<string> {
	const { machine } = address;
	const { config, profileDir, session } = host;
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
		const envelope = parseJsonSafe(proc.stdout);
		if (
			proc.aborted ||
			proc.timedOut ||
			proc.spawnError !== undefined ||
			proc.exitCode !== 0 ||
			(isRecord(envelope) &&
				(envelope.success === false || envelope.confirmation_required === true)) ||
			readResponseData(envelope)?.confirmation_required === true
		) {
			throw new Error(proc.spawnError ?? "Failed to start the persistent shared browser.");
		}
		const endpoint = await readEndpoint(machine, host);
		if (endpoint === undefined || (await verify(machine, endpoint)) !== "match") {
			throw new Error("Could not verify the shared browser's CDP endpoint. Retry the call.");
		}
		return endpoint;
	} catch (error) {
		await closeUnusedHost(address, session).catch(() => {
			marker.hostSession = session;
		});
		throw error;
	}
}
async function detachPrevious(address: MarkerAddress, marker: Marker): Promise<void> {
	if (marker.leases.some(({ id }) => id !== address.ownerInstanceId)) {
		throw new Error(
			"Another runtime is using this browser session. Release it before switching profiles.",
		);
	}
	if ((await closeLast(address, marker, false)) !== "closed") {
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
): Promise<string> {
	const { machine } = address;
	if (!machine.fetcher) {
		throw new Error(
			"Shared mode requires a BrowserFetcher on this machine to verify CDP. Supply fetcher or use sessionMode: fresh.",
		);
	}
	let endpoint = await readEndpoint(machine, host);
	const previous = marker.profileKey ?? marker.hostSession;
	if (previous !== undefined && previous !== host.session) {
		await detachPrevious(address, marker);
	}
	if (endpoint !== undefined) {
		const status = await verify(machine, endpoint);
		if (status === "inconclusive") {
			throw new Error("Shared browser probe was inconclusive. Retry the call.");
		}
		if (status === "dead") {
			await closeUnusedHost(address, host.session).catch(() => undefined);
			clearTargets(marker);
		}
		if (status !== "match") {
			endpoint = undefined;
		}
	}
	if (endpoint === undefined) {
		endpoint = await launch(address, host, marker);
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
	const raw: unknown = await (await request(machine.fetcher, endpoint, "list")).json();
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
): Promise<void> {
	for (const { path, marker } of others) {
		const { targetId, ownedTargetIds } = marker;
		if (
			targetId !== undefined &&
			live.has(targetId) &&
			ids.includes(targetId) &&
			!ownedTargetIds.includes(targetId)
		) {
			ownedTargetIds.push(targetId);
			await saveMarker({ ...address, path }, marker);
		}
	}
}
async function closeTabs(
	address: MarkerAddress,
	endpoint: string,
	ids: string[],
	others: Peer[],
): Promise<void> {
	const { machine } = address;
	const live = await targets(machine, endpoint);
	await inheritPinnedTabs(address, others, ids, live);
	const protectedIds = new Set(
		others.flatMap(({ marker }) => [...marker.ownedTargetIds, marker.rootTargetId]),
	);
	if (machine.fetcher) {
		for (const id of ids) {
			if (protectedIds.has(id) || !live.has(id) || id === "." || id === "..") {
				continue;
			}
			const response = await request(machine.fetcher, endpoint, "close/" + encodeURIComponent(id));
			await response.body?.cancel();
		}
	}
}
export type CloseStatus = "closed" | "inconclusive" | "failed";
async function closeWithoutEndpoint(address: MarkerAddress, marker: Marker): Promise<CloseStatus> {
	const { machine, sessionName } = address;
	await closeDaemon(machine, sessionName, marker.namespace ?? address.namespace);
	if (marker.hostSession !== undefined) {
		await closeUnusedHost(address, marker.hostSession);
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
): Promise<CloseStatus> {
	const { machine, sessionName } = address;
	const { endpoint, hostSession } = marker;
	if (endpoint === undefined) {
		return closeWithoutEndpoint(address, marker);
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
		await closeTabs(address, endpoint, ids, sameEndpointPeers);
	}
	if (explicitClose) {
		marker.ownedTargetIds = marker.ownedTargetIds.filter((id) => id !== root);
		delete marker.rootTargetId;
		delete marker.targetId;
		delete marker.pendingApproval;
		marker.rootTargetClosed = true;
		marker.pendingCleanup = true;
		await saveMarker(address, marker);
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
	return withSessionLock(address, () =>
		withInventory(address, async () => {
			const result = await releaseLocked(address, intent !== "dispose");
			if (
				intent === "close" &&
				result.status === "closed" &&
				result.retain === true &&
				result.marker?.leases.length === 0
			) {
				return { ...result, marker: await acquire(address) };
			}
			return result;
		}),
	);
}
async function reapExpiredPeers(address: MarkerAddress, marker: Marker): Promise<void> {
	const key = marker.profileKey ?? marker.hostSession;
	if (key === undefined) {
		return;
	}
	const { machine } = address;
	const { live, expired } = await profilePeers(address, key, marker.endpoint);
	for (const { path, marker: peer } of expired) {
		const { endpoint, ownedTargetIds } = peer;
		const survivors = live.filter((owner) => owner.marker.endpoint === endpoint);
		if (endpoint !== undefined && ownedTargetIds.length > 0) {
			const status = await verify(machine, endpoint);
			if (status === "inconclusive") {
				throw new Error("Could not verify the expired browser session. Retry cleanup.");
			}
			if (status === "match") {
				await closeTabs(address, endpoint, ownedTargetIds, survivors);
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
		unwrap(await machine.env.remove(path, { force: true }, machine.context));
	}
}
async function releaseLocked(
	address: MarkerAddress,
	explicitClose: boolean,
): Promise<ReleaseResult> {
	const marker = await current(address);
	const { ownerInstanceId } = address;
	if (!marker) {
		return { status: "closed", removed: true };
	}
	const mine = marker.leases.some((lease) => lease.id === ownerInstanceId);
	if (!explicitClose && !mine && marker.leases.length > 0) {
		return { status: "closed" };
	}
	const next = marker.leases.find((lease) => lease.id !== ownerInstanceId)?.id;
	if (next !== undefined) {
		marker.leases = marker.leases.filter((lease) => lease.id !== ownerInstanceId);
		marker.ownerInstanceId = next;
		await saveMarker(address, marker);
		return { status: "closed", retain: false };
	}
	if (!explicitClose) {
		await reapExpiredPeers(address, marker);
	}
	if (
		explicitClose &&
		marker.rootTargetClosed === true &&
		marker.pendingCleanup !== true &&
		marker.ownedTargetIds.length > 0
	) {
		return { status: "closed", retain: true, marker };
	}
	return finishRelease(address, marker, explicitClose, mine);
}
async function finishRelease(
	address: MarkerAddress,
	marker: Marker,
	explicitClose: boolean,
	mine: boolean,
): Promise<ReleaseResult> {
	const {
		machine: { env, context },
		ownerInstanceId,
	} = address;
	if (mine) {
		marker.ownerInstanceId = ownerInstanceId;
	}
	const status = await closeLast(address, marker, explicitClose).catch((): CloseStatus => "failed");
	const retain = explicitClose && marker.ownedTargetIds.length > 0;
	if (!explicitClose || (status === "closed" && !retain)) {
		marker.leases = [];
	}
	if (status === "closed" && !retain) {
		unwrap(await env.remove(address.path, { force: true }, context));
		return { status, removed: true };
	}
	marker.pendingCleanup = status !== "closed";
	await saveMarker(address, marker);
	return { status, retain, marker };
}
