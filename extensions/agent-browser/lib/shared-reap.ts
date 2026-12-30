import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
	type BrowserEndpoint,
	closeTargetViaCdp,
	parseBrowserEndpoint,
	readBrowserEndpoint,
	readBrowserEndpointCandidate,
	sameBrowserEndpoint,
	verifyBrowserEndpoint,
} from "./browser-cdp.js";
import { DAEMON_CLOSE_TIMEOUT_MS, type DaemonCloseTiming } from "./browser-timing.js";
import { getSharedProfilesRoot } from "./config.js";
import {
	authMarkerPath,
	hostMarkerPath,
	headedHoldMarkerPath,
	readLiveProcessMarker,
	readProcessMarker,
	readRecordedHostEndpoint,
	stopSharedHostLocked,
} from "./direct-browser.js";
import { stopHostWatch, watcherPid } from "./host-watch.js";
import { runAgentBrowser } from "./process.js";
import {
	closeSucceeded,
	collectSharedRecordPids,
	inspectActiveDaemonPid,
	inventoryDirectory,
	inventoryEnv,
	isLiveOwnerPid,
	isSharedHandoff,
	matchesLegacyInventory,
} from "./shared-session.js";
import { matchesRootSessionName } from "./session-identity.js";
import {
	isLocalMachine,
	probeProcess,
	runWithProcessIdentityPass,
	runWithProcessIdentityPassAsync,
} from "./process-identity.js";
import { withProfileLock, withSessionLock, withTabProfileLock } from "./profile-lock.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import {
	type ApprovalAttachment,
	type AttachedSessionRecord,
	getOwnedTargets,
	markerPath,
	readLocalSessionMarker,
	readSessionMarker,
	type SharedSessionRecord,
} from "./tab-sync.js";
import { parseJsonSafe } from "../../../src/portable/tab-sync.js";

export { hasTarget, listPageTargets, type PageTargetInfo } from "./browser-cdp.js";

type ProfileProbe =
	| { readonly kind: "match"; readonly endpoint: BrowserEndpoint }
	| { readonly kind: "absent" | "mismatch" }
	| { readonly kind: "inconclusive"; readonly error?: string };

export async function probeProfileEndpoint(
	profileDir: string,
	options: { readonly signal?: AbortSignal; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<ProfileProbe> {
	options.signal?.throwIfAborted();
	const endpoint = readBrowserEndpointCandidate(profileDir);
	if (endpoint === "unreadable") {
		return { kind: "inconclusive" };
	}
	try {
		if (endpoint === undefined) {
			const host = await readUnprunedProcessMarker(hostMarkerPath(profileDir), options.env);
			options.signal?.throwIfAborted();
			return { kind: host === undefined ? "absent" : "inconclusive" };
		}
		const recorded = readRecordedHostEndpoint(profileDir);
		if (recorded === null || (recorded !== undefined && !sameBrowserEndpoint(recorded, endpoint))) {
			return { kind: "mismatch" };
		}
	} catch (error) {
		options.signal?.throwIfAborted();
		return { kind: "inconclusive", error: error instanceof Error ? error.message : String(error) };
	}
	const kind = await verifyBrowserEndpoint(endpoint, options.signal);
	options.signal?.throwIfAborted();
	return kind === "match" ? { kind, endpoint } : { kind };
}

export async function verifiedProfileEndpoint(
	profileDir: string,
	signal?: AbortSignal,
	env?: NodeJS.ProcessEnv,
): Promise<BrowserEndpoint | undefined> {
	const result = await probeProfileEndpoint(profileDir, {
		...(signal !== undefined ? { signal } : {}),
		...(env !== undefined ? { env } : {}),
	});
	return result.kind === "match" ? result.endpoint : undefined;
}

export type CloseResult = {
	readonly closed: boolean;
	readonly stdout: string;
	readonly stderr: string;
	readonly hostStopped?: boolean;
};
export const CLOSED: CloseResult = { closed: true, stdout: "", stderr: "" };

export async function disconnectDaemon(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	{ signal, shutdown }: DaemonCloseTiming = {},
): Promise<CloseResult> {
	const result = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "close"],
		cwd,
		env,
		timeoutMs: shutdown === true ? 0 : DAEMON_CLOSE_TIMEOUT_MS,
		...(signal !== undefined ? { signal } : {}),
	});
	const closed = closeSucceeded(result);
	let stderr = result.spawnError ?? result.stderr;
	if (!closed && stderr.trim().length === 0) {
		if (result.timedOut) {
			stderr = `Timed out closing browser daemon "${sessionName}".`;
		} else if (result.aborted) {
			stderr = `Closing browser daemon "${sessionName}" was aborted.`;
		} else if (result.stdout.trim().length === 0) {
			stderr = `Failed to close browser daemon "${sessionName}" (exit ${result.exitCode}).`;
		}
	}
	return {
		closed,
		stdout: result.stdout,
		stderr,
	};
}

/** A different root can pin a tab it did not create. Take a fresh snapshot
 * under the closing root's lock before dispatching any CDP closes. */
async function unsharedTargets(
	record: AttachedSessionRecord,
	path: string,
	env: NodeJS.ProcessEnv,
): Promise<AttachedSessionRecord> {
	const owned = getOwnedTargets(record);
	if (owned.length === 0) {
		return record;
	}
	const peers = listTabMarkerFiles(env)
		.filter((file) => file !== path)
		.map(readSessionMarker)
		.filter(
			(peer): peer is SharedSessionRecord =>
				peer !== undefined &&
				(sameBrowserEndpoint(peer, record) ||
					sameBrowserEndpoint(peer.pendingApproval?.attachment, record)),
		);
	return runWithProcessIdentityPassAsync(
		peers.flatMap((peer) => collectSharedRecordPids(peer)),
		() => {
			const held = new Set<string>();
			for (const peer of peers) {
				if (!hasLiveSessionOwner(peer)) {
					continue;
				}
				if (peer.port !== undefined && sameBrowserEndpoint(peer, record)) {
					if (peer.targetId !== undefined) {
						held.add(peer.targetId);
					}
					for (const id of getOwnedTargets(peer)) {
						held.add(id);
					}
				}
				const pending = peer.pendingApproval?.attachment;
				if (pending?.existingTarget !== undefined && sameBrowserEndpoint(pending, record)) {
					held.add(pending.existingTarget);
				}
			}
			return { ...record, ownedTargetIds: owned.filter((id) => !held.has(id)) };
		},
		env,
	);
}

export function closeUnsharedTargets<T>(
	record: AttachedSessionRecord,
	path: string,
	env: NodeJS.ProcessEnv,
	close: (targets: AttachedSessionRecord, signal?: AbortSignal) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted();
	if (getOwnedTargets(record).length === 0) {
		return close(record, signal);
	}
	return withTabProfileLock(
		record.profileDir,
		async () => {
			const targets = await unsharedTargets(record, path, env);
			signal?.throwIfAborted();
			return close(targets, signal);
		},
		signal,
	);
}

export async function closeRecordedTarget(
	record: AttachedSessionRecord,
	signal?: AbortSignal,
): Promise<CloseResult> {
	signal?.throwIfAborted();
	const ownedTargets = getOwnedTargets(record);
	if (ownedTargets.length === 0) {
		return CLOSED;
	}
	const endpoint = parseBrowserEndpoint(record.port, record.browserId);
	if (endpoint === undefined) {
		return CLOSED;
	}
	const verification = await verifyBrowserEndpoint(endpoint, signal);
	if (verification === "mismatch") {
		return CLOSED;
	}
	if (verification === "inconclusive") {
		return {
			closed: false,
			stdout: "",
			stderr: `Could not verify the shared browser on CDP port ${record.port}; retry cleanup.`,
		};
	}
	const failed: string[] = [];
	for (const targetId of ownedTargets) {
		const status = await closeTargetViaCdp(record.port, targetId, signal);
		if (status === "host-down") {
			return CLOSED;
		}
		if (status === "failed") {
			failed.push(targetId);
		}
	}
	if (failed.length > 0) {
		return {
			closed: false,
			stdout: "",
			stderr: `Failed to close tab ${failed.join(", ")} on shared CDP port ${record.port}.`,
		};
	}
	return CLOSED;
}

const REAP_CALLBACKS = {
	closeRecordedTarget,
	inspectActiveDaemonPid,
	disconnectDaemon,
};

export function hasLiveSessionOwner(record: SharedSessionRecord): boolean {
	return runWithProcessIdentityPass(() => record.owners.some((pid) => isLiveOwnerPid(record, pid)));
}

export function listTabMarkerFiles(env: NodeJS.ProcessEnv): readonly string[] {
	const tabsDir = join(getSharedProfilesRoot(env), ".pi-tabs");
	try {
		return readdirSync(tabsDir)
			.filter((entry) => entry.endsWith(".json"))
			.map((entry) => join(tabsDir, entry))
			.filter(isTabMarkerFile);
	} catch {
		return [];
	}
}

function isTabMarkerFile(path: string): boolean {
	try {
		return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
	} catch {
		return false;
	}
}

export function readClosingRecord(
	location: string,
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): SharedSessionRecord | undefined {
	if (statSync(location, { throwIfNoEntry: false })?.isFile() !== true) {
		return undefined;
	}
	const record = readLocalSessionMarker(location);
	if (record === undefined || location !== markerPath(getSharedProfilesRoot(env), sessionName)) {
		return record;
	}
	return matchesLegacyInventory(record, cwd, env) ? record : undefined;
}

interface PendingRootOwnerCheck {
	readonly location: string;
	readonly session: string;
	readonly record: SharedSessionRecord;
}

function classifyOwnedRootMarker(options: {
	readonly location: string;
	readonly rootDir: string;
	readonly sessionName: string;
	readonly cwd: string;
	readonly ownerPid: number;
	readonly env: NodeJS.ProcessEnv;
	readonly sessionId: string | undefined;
}):
	| { readonly kind: "match"; readonly session: string }
	| { readonly kind: "verify"; readonly check: PendingRootOwnerCheck }
	| undefined {
	const record = readLocalSessionMarker(options.location);
	const recordSession = record?.sessionName;
	if (
		record === undefined ||
		recordSession === undefined ||
		!matchesRootSessionName(options.sessionName, recordSession) ||
		(options.location === markerPath(options.rootDir, recordSession) &&
			!matchesLegacyInventory(record, options.cwd, options.env))
	) {
		return undefined;
	}
	if (
		record.owners.length === 0 ||
		record.sharedClaims?.some((entry) =>
			isSharedHandoff(entry, options.sessionId, options.env, options.location),
		) === true
	) {
		return { kind: "match", session: recordSession };
	}
	if ((record.sharedOwners ?? record.owners).includes(options.ownerPid)) {
		return {
			kind: "verify",
			check: { location: options.location, session: recordSession, record },
		};
	}
	return undefined;
}

export async function resolveReleaseTargets(options: {
	readonly cwd: string;
	readonly path: string;
	readonly sessionName: string;
	readonly ownerPid: number | undefined;
	readonly env: NodeJS.ProcessEnv;
	readonly sessionId: string | undefined;
	readonly markerFiles?: readonly string[];
}): Promise<Map<string, string>> {
	const { cwd, path, sessionName, ownerPid, env, sessionId } = options;
	const targets = new Map<string, string>();
	const rootDir = getSharedProfilesRoot(env);
	const legacy = markerPath(rootDir, sessionName);
	if (readClosingRecord(legacy, sessionName, cwd, env) !== undefined) {
		targets.set(legacy, sessionName);
	}
	if (existsSync(path) || existsSync(`${path}.lock`)) {
		targets.set(path, sessionName);
	}
	if (ownerPid === undefined) {
		return targets;
	}
	const pending: PendingRootOwnerCheck[] = [];
	for (const location of options.markerFiles ?? listTabMarkerFiles(env)) {
		if (targets.has(location)) {
			continue;
		}
		const classified = classifyOwnedRootMarker({
			location,
			rootDir,
			sessionName,
			cwd,
			ownerPid,
			env,
			sessionId,
		});
		if (classified?.kind === "match") {
			targets.set(location, classified.session);
		} else if (classified?.kind === "verify") {
			pending.push(classified.check);
		}
	}
	if (pending.length > 0) {
		await runWithProcessIdentityPassAsync(
			[ownerPid],
			() => {
				for (const item of pending) {
					if (isLiveOwnerPid(item.record, ownerPid)) {
						targets.set(item.location, item.session);
					}
				}
			},
			env,
		);
	}
	return targets;
}

function matchesHostIdentity(
	target: { readonly port: number; readonly browserId?: string; readonly profileDir?: string },
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): boolean {
	if (endpoint !== undefined) {
		return sameBrowserEndpoint(target, endpoint);
	}
	return target.profileDir === profileDir;
}

/**
 * Determine whether a live session marker pins a specific shared browser host.
 * Daemon-only URL readers (`read <url>`) do not pin any host unless actively reserving
 * `attachingProfileDir` or holding a pending attachment approval for that host.
 */
export function holdsHost(
	record: SharedSessionRecord,
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): boolean {
	if (record.attachingProfileDir === profileDir) {
		return true;
	}
	if (
		record.pendingApproval?.attachment !== undefined &&
		matchesHostIdentity(record.pendingApproval.attachment, profileDir, endpoint)
	) {
		return true;
	}
	return record.port !== undefined && matchesHostIdentity(record, profileDir, endpoint);
}

export interface ReapCallbacks {
	readonly closeRecordedTarget: (
		record: AttachedSessionRecord,
		signal?: AbortSignal,
	) => Promise<{ readonly closed: boolean }>;
	readonly inspectActiveDaemonPid: typeof inspectActiveDaemonPid;
	readonly disconnectDaemon: (
		sessionName: string,
		cwd: string,
		env: NodeJS.ProcessEnv,
		timing?: DaemonCloseTiming,
	) => Promise<{ readonly closed: boolean }>;
}

type DeadMarkerOutcome =
	| { readonly status: "reaped"; readonly record?: SharedSessionRecord }
	| { readonly status: "kept"; readonly record?: SharedSessionRecord }
	| { readonly status: "live" };

function removeFreshFiles(base: string): void {
	try {
		const present = (suffix: string) =>
			lstatSync(base + suffix, { throwIfNoEntry: false }) !== undefined;
		if ([".pid", ".sock", ".port", ".restart"].some(present)) {
			return;
		}
		// agent-browser locks the .lock inode. Unlinking it lets a second command lock a new inode.
		for (const suffix of [".target", ".config"]) {
			rmSync(base + suffix, { force: true });
		}
	} catch {
		// A later retry by name could delete a new caller's binding.
	}
}

/** Called under the session lock after the last owner releases a closed or dead daemon. */
export function removeClosedSession(path: string, record: SharedSessionRecord | undefined): void {
	const { sessionName, socketDir, namespace, fresh } = record ?? {};
	if (
		fresh === "active" &&
		sessionName !== undefined &&
		/^pi-fresh-[a-f0-9]{8}-[a-f0-9]{8}$/u.test(sessionName) &&
		socketDir !== undefined &&
		namespace !== undefined
	) {
		removeFreshFiles(join(inventoryDirectory({ socketDir, namespace }), sessionName));
	}
	rmSync(path, { force: true });
}

type DeadMarkerFile = {
	readonly filePath: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly callbacks: ReapCallbacks;
};
type DeadMarkerOptions = DaemonCloseTiming & DeadMarkerFile & { readonly sessionName: string };

async function closeDeadOwnerSession(
	current: SharedSessionRecord,
	{ filePath, sessionName, cwd, env, callbacks, ...timing }: DeadMarkerOptions,
): Promise<boolean> {
	// Legacy pending markers no longer own the name. Retire only the Pi marker.
	if (current.fresh === "pendingCleanup") {
		return true;
	}
	if (current.port !== undefined) {
		const closed = await closeUnsharedTargets(
			current,
			filePath,
			env,
			callbacks.closeRecordedTarget,
			timing.signal,
		);
		if (!closed.closed) {
			return false;
		}
	}
	const daemonEnv = inventoryEnv(current, env);
	const name = current.sessionName ?? sessionName;
	timing.signal?.throwIfAborted();
	const daemon = await callbacks.inspectActiveDaemonPid(name, cwd, daemonEnv);
	timing.signal?.throwIfAborted();
	return (
		daemon.status === "dead" ||
		(daemon.status === "live" &&
			(await callbacks.disconnectDaemon(name, cwd, daemonEnv, timing)).closed)
	);
}

async function reapSingleDeadMarker(options: DeadMarkerOptions): Promise<DeadMarkerOutcome> {
	const { filePath } = options;
	return withSessionLock(
		`${filePath}.lock`,
		async () => {
			const current = readSessionMarker(filePath);
			if (current === undefined) {
				return { status: "reaped" };
			}
			if (!isLocalMachine(current)) {
				rmSync(filePath, { force: true });
				return { status: "reaped" };
			}
			const live = await runWithProcessIdentityPassAsync(
				collectSharedRecordPids(current),
				() => hasLiveSessionOwner(current),
				options.env,
				process.platform,
			);
			if (live) {
				return { status: "live" };
			}
			if (!(await closeDeadOwnerSession(current, options))) {
				return { status: "kept", record: current };
			}
			removeClosedSession(filePath, current);
			return { status: "reaped", record: current };
		},
		options.signal,
	);
}

export type HostReference = Pick<
	AttachedSessionRecord,
	"port" | "browserId" | "profileDir" | "hostSession"
>;

export function hostReferences(record: SharedSessionRecord | undefined): HostReference[] {
	const refs: HostReference[] = [];
	if (record?.port !== undefined) {
		refs.push(record);
	}
	const pending: ApprovalAttachment | undefined = record?.pendingApproval?.attachment;
	if (pending !== undefined) {
		refs.push(pending);
	}
	return refs;
}

export interface ReapSummary {
	readonly reapedRecords: readonly HostReference[];
	readonly unreapedRecords: readonly SharedSessionRecord[];
	readonly hasUnknownUnreaped: boolean;
}

async function processDeadMarker(
	options: DaemonCloseTiming & DeadMarkerFile,
): Promise<DeadMarkerOutcome> {
	const sessionName = basename(options.filePath, ".json");
	try {
		return await reapSingleDeadMarker({ ...options, sessionName });
	} catch {
		return { status: "kept" };
	}
}

export async function reapDeadTabMarkers(
	options: DaemonCloseTiming & {
		readonly lockedPath?: string;
		readonly profileDir?: string;
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly callbacks: ReapCallbacks;
	},
): Promise<ReapSummary> {
	if (options.signal?.aborted === true) {
		return { reapedRecords: [], unreapedRecords: [], hasUnknownUnreaped: true };
	}
	const reapedRecords: HostReference[] = [];
	const unreapedRecords: SharedSessionRecord[] = [];
	let hasUnknownUnreaped = false;

	const markerRecords = listTabMarkerFiles(options.env)
		.filter((filePath) => filePath !== options.lockedPath)
		.map((filePath) => ({ filePath, record: readSessionMarker(filePath) }));
	const pids = markerRecords.flatMap(({ record }) => collectSharedRecordPids(record));
	const candidates = await runWithProcessIdentityPassAsync(
		pids,
		() =>
			markerRecords.flatMap(({ filePath, record }) => {
				return record !== undefined &&
					!hasLiveSessionOwner(record) &&
					(options.profileDir === undefined || holdsHost(record, options.profileDir, undefined))
					? [filePath]
					: [];
			}),
		options.env,
		process.platform,
	);
	const outcomes = await Promise.all(
		candidates.map((filePath) => processDeadMarker({ ...options, filePath })),
	);
	for (const outcome of outcomes) {
		if (outcome.status === "reaped") {
			reapedRecords.push(...hostReferences(outcome.record));
		} else if (outcome.status === "kept") {
			if (outcome.record !== undefined) {
				unreapedRecords.push(outcome.record);
			} else {
				hasUnknownUnreaped = true;
			}
		}
	}

	return { reapedRecords, unreapedRecords, hasUnknownUnreaped };
}

function countLiveOwnersInRecords(
	records: readonly (SharedSessionRecord | undefined)[],
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): number {
	let count = 0;
	for (const record of records) {
		if (
			record !== undefined &&
			hasLiveSessionOwner(record) &&
			holdsHost(record, profileDir, endpoint)
		) {
			count += 1;
		}
	}
	return count;
}

export async function countLiveOwnersReadOnlyAsync(
	env: NodeJS.ProcessEnv,
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): Promise<number> {
	return countLiveOwnersInSnapshot(
		listTabMarkerFiles(env).map(readSessionMarker),
		env,
		profileDir,
		endpoint,
	);
}

function countLiveOwnersInSnapshot(
	records: readonly (SharedSessionRecord | undefined)[],
	env: NodeJS.ProcessEnv,
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): Promise<number> {
	const pids = records.flatMap((record) => collectSharedRecordPids(record));
	return runWithProcessIdentityPassAsync(
		pids,
		() => countLiveOwnersInRecords(records, profileDir, endpoint),
		env,
		process.platform,
	);
}

export interface StopHostCandidate {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly expectedEndpoints: readonly BrowserEndpoint[];
}

function resolveRecordHostTarget(
	record: HostReference,
): { readonly profileDir: string; readonly hostSession: string } | undefined {
	if (hasText(record.profileDir) && hasText(record.hostSession)) {
		return { profileDir: record.profileDir, hostSession: record.hostSession };
	}
	return undefined;
}

/** Resolve unique candidate hosts owned by the released or reaped attached session records. */
export function collectStopHostCandidates(
	releasedRecords: readonly HostReference[],
): StopHostCandidate[] {
	const byProfile = new Map<
		string,
		{ readonly hostSession: string; readonly expectedEndpoints: BrowserEndpoint[] }
	>();
	for (const record of releasedRecords) {
		const expected = parseBrowserEndpoint(record.port, record.browserId);
		const target = expected === undefined ? undefined : resolveRecordHostTarget(record);
		if (expected === undefined || target === undefined) {
			continue;
		}
		const existing = byProfile.get(target.profileDir);
		if (existing !== undefined) {
			existing.expectedEndpoints.push(expected);
		} else {
			byProfile.set(target.profileDir, {
				hostSession: target.hostSession,
				expectedEndpoints: [expected],
			});
		}
	}
	return [...byProfile.entries()].map(([profileDir, value]) => ({
		profileDir,
		hostSession: value.hostSession,
		expectedEndpoints: value.expectedEndpoints,
	}));
}

export function hasUnreapedHostOwner(
	reap: ReapSummary,
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): boolean {
	return (
		reap.hasUnknownUnreaped ||
		reap.unreapedRecords.some((record) => holdsHost(record, profileDir, endpoint))
	);
}

/** Verify the profile's live or recorded host endpoint actually matches a released tab's host. */
export function matchesExpectedHost(
	profileDir: string,
	liveEndpoint: BrowserEndpoint | undefined,
	expectedEndpoints: readonly BrowserEndpoint[],
): boolean {
	if (liveEndpoint !== undefined) {
		return expectedEndpoints.some((expected) => sameBrowserEndpoint(expected, liveEndpoint));
	}
	const recorded = readRecordedHostEndpoint(profileDir);
	if (recorded === null) {
		return false;
	}
	const endpoint = recorded ?? readBrowserEndpoint(profileDir);
	return (
		endpoint !== undefined &&
		expectedEndpoints.some((expected) => sameBrowserEndpoint(expected, endpoint))
	);
}

function matchesHeldPid(profileDir: string, pid: number): boolean {
	const direct = readProcessMarker(hostMarkerPath(profileDir));
	return (direct === undefined || direct.pid === pid) && probeProcess(pid) !== "dead";
}

/** A null hold means its generation could not be verified, so reaping must leave it alone. */
export function readGenerationHold(
	profileDir: string,
	readEndpoint: () => BrowserEndpoint | undefined,
): { readonly markerPath: string; readonly pid?: number } | null | undefined {
	const path = headedHoldMarkerPath(profileDir);
	try {
		const raw = readFileSync(path, "utf8").trim();
		if (raw.length === 0) {
			return { markerPath: path };
		}
		const data = parseJsonSafe(raw);
		if (!isRecord(data)) {
			return null;
		}
		const endpoint = parseBrowserEndpoint(data.port, data.browserId);
		const { pid } = data;
		if (
			endpoint === undefined ||
			(pid !== undefined && (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0))
		) {
			return null;
		}
		if (typeof pid === "number" && !matchesHeldPid(profileDir, pid)) {
			return undefined;
		}
		const current = readEndpoint();
		return current !== undefined && sameBrowserEndpoint(endpoint, current)
			? { markerPath: path, ...(typeof pid === "number" ? { pid } : {}) }
			: undefined;
	} catch (error) {
		return isMissingFile(error) ? undefined : null;
	}
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function hasGenerationHold(profileDir: string): boolean {
	return readGenerationHold(profileDir, () => readBrowserEndpoint(profileDir)) !== undefined;
}

const readUnprunedProcessMarker = (path: string, env: NodeJS.ProcessEnv = process.env) =>
	readLiveProcessMarker(path, { pruneStale: false, env });

export async function hasHeadedOrDebugHold(
	profileDir: string,
	env: NodeJS.ProcessEnv,
	readLiveAuth: (
		path: string,
		env: NodeJS.ProcessEnv,
	) => Promise<unknown> = readUnprunedProcessMarker,
): Promise<boolean> {
	if (env.PI_AGENT_BROWSER_KEEP_HOST === "1" || hasGenerationHold(profileDir)) {
		return true;
	}
	try {
		return (await readLiveAuth(authMarkerPath(profileDir), env)) !== undefined;
	} catch (error) {
		return !isMissingFile(error);
	}
}

async function stopUnusedHostLocked(
	options: DaemonCloseTiming & {
		readonly candidate: StopHostCandidate;
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
	},
): Promise<StopCandidateOutcome> {
	const { candidate, cwd, env, ...timing } = options;
	const { signal } = timing;
	signal?.throwIfAborted();
	const { profileDir, hostSession, expectedEndpoints } = candidate;
	if (await hasHeadedOrDebugHold(profileDir, env)) {
		return "kept";
	}
	const probe = await probeProfileEndpoint(profileDir, {
		env,
		...(signal !== undefined ? { signal } : {}),
	});
	if (probe.kind === "inconclusive") {
		return "failed";
	}
	const liveEndpoint = probe.kind === "match" ? probe.endpoint : undefined;
	if (!matchesExpectedHost(profileDir, liveEndpoint, expectedEndpoints)) {
		return "kept";
	}
	if ((await countLiveOwnersReadOnlyAsync(env, profileDir, liveEndpoint)) > 0) {
		return "kept";
	}
	await stopSharedHostLocked({
		profileDir,
		hostSession,
		cwd,
		env,
		...timing,
	});
	return "stopped";
}

type StopCandidateOutcome = "stopped" | "kept" | "failed";

async function tryStopCandidateHost(
	options: DaemonCloseTiming & {
		readonly candidate: StopHostCandidate;
		readonly reap: ReapSummary;
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
	},
): Promise<StopCandidateOutcome> {
	const { candidate, reap, cwd, env, ...timing } = options;
	const { signal } = timing;
	if (signal?.aborted === true) {
		return "failed";
	}
	const { profileDir, expectedEndpoints } = candidate;
	try {
		const probe = await probeProfileEndpoint(profileDir, {
			env,
			...(signal !== undefined ? { signal } : {}),
		});
		if (probe.kind === "inconclusive") {
			return "failed";
		}
		const endpoint = probe.kind === "match" ? probe.endpoint : undefined;
		if (
			!matchesExpectedHost(profileDir, endpoint, expectedEndpoints) ||
			hasUnreapedHostOwner(reap, profileDir, endpoint) ||
			(await countLiveOwnersReadOnlyAsync(env, profileDir, endpoint)) > 0 ||
			(await hasHeadedOrDebugHold(profileDir, env))
		) {
			return "kept";
		}
		return await withProfileLock(
			`${profileDir}.lock`,
			() =>
				stopUnusedHostLocked({
					candidate,
					cwd,
					env,
					...timing,
				}),
			signal,
		);
	} catch {
		return "failed";
	}
}

async function hasWatchedHostOwner(
	env: NodeJS.ProcessEnv,
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): Promise<boolean> {
	const records = listTabMarkerFiles(env).map(readSessionMarker);
	// A current-generation marker may have arrived since the reap, which runs outside the profile lock.
	// Retry before stopping so the next reap can retire it under its own session lock.
	return (
		records.some(
			(record) =>
				record !== undefined &&
				holdsHost(record, profileDir, undefined) &&
				holdsHost(record, profileDir, endpoint),
		) || (await countLiveOwnersInSnapshot(records, env, profileDir, endpoint)) > 0
	);
}

/** Return true when the watcher can retire, false when cleanup needs another pass. */
export async function reapWatchedHost(
	watch: { readonly profileDir: string; readonly hostSession: string },
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	const { profileDir } = watch;
	const reap = await reapDeadTabMarkers({ profileDir, cwd, env, callbacks: REAP_CALLBACKS });
	return withProfileLock(`${profileDir}.lock`, async () => {
		if (watcherPid(profileDir) !== Number(env.PI_AGENT_BROWSER_WATCH_PID)) {
			return true;
		}
		const hostPid = Number(env.PI_AGENT_BROWSER_WATCH_HOST_PID);
		let marker: Awaited<ReturnType<typeof readLiveProcessMarker>>;
		try {
			marker = await readUnprunedProcessMarker(hostMarkerPath(profileDir), env);
		} catch {
			return false;
		}
		if (
			marker === undefined ||
			marker.pid !== hostPid ||
			(await hasHeadedOrDebugHold(profileDir, env))
		) {
			await stopHostWatch(profileDir, hostPid);
			return true;
		}
		if (
			marker.identity === "unknown" ||
			(await probeProfileEndpoint(profileDir, { env })).kind === "inconclusive" ||
			hasUnreapedHostOwner(reap, profileDir, marker.endpoint) ||
			(await hasWatchedHostOwner(env, profileDir, marker.endpoint))
		) {
			return false;
		}
		await stopSharedHostLocked({ ...watch, cwd, env });
		return true;
	});
}

type UnusedHostReapOptions = DaemonCloseTiming & {
	readonly released?: readonly HostReference[];
	readonly excludeProfileDir?: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly lockedPath?: string;
};

async function reapUnusedSharedHosts(
	options: UnusedHostReapOptions,
): Promise<{ readonly stoppedAny: boolean; readonly clean: boolean }> {
	const { excludeProfileDir, released, lockedPath, cwd, env, ...timing } = options;
	const reap = await reapDeadTabMarkers({
		cwd,
		env,
		callbacks: REAP_CALLBACKS,
		...(lockedPath !== undefined ? { lockedPath } : {}),
		...timing,
	});
	const releasedRecords = [...(released ?? []), ...reap.reapedRecords];
	const candidates = collectStopHostCandidates(releasedRecords).filter(
		(candidate) => candidate.profileDir !== excludeProfileDir,
	);
	let stoppedAny = false;
	let clean = !reap.hasUnknownUnreaped && reap.unreapedRecords.length === 0;
	for (const candidate of candidates) {
		const outcome = await tryStopCandidateHost({ candidate, reap, cwd, env, ...timing });
		stoppedAny ||= outcome === "stopped";
		clean &&= outcome !== "failed";
	}
	return { stoppedAny, clean };
}

export async function maybeStopUnusedSharedHost(options: UnusedHostReapOptions): Promise<boolean> {
	return (await reapUnusedSharedHosts(options)).stoppedAny;
}

const WARM_ENSURE_REAP_TTL_MS = 20_000;
const lastEnsureReapAt = new Map<string, number>();

function isWithinReapTtl(last: number | undefined, now: number): boolean {
	return last !== undefined && now >= last && now - last < WARM_ENSURE_REAP_TTL_MS;
}

function pruneExpiredEnsureReaps(now: number): void {
	if (lastEnsureReapAt.size <= 64) {
		return;
	}
	for (const [key, timestamp] of lastEnsureReapAt) {
		if (!isWithinReapTtl(timestamp, now)) {
			lastEnsureReapAt.delete(key);
		}
	}
}

export async function reapDeadSessionsForEnsure(options: {
	readonly profileDir: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly force: boolean;
	readonly lockedPath?: string;
	readonly signal?: AbortSignal;
	readonly runReap?: () => Promise<unknown>;
}): Promise<boolean> {
	options.signal?.throwIfAborted();
	const root = getSharedProfilesRoot(options.env);
	const now = Date.now();
	const last = lastEnsureReapAt.get(root);
	if (!options.force && isWithinReapTtl(last, now)) {
		return false;
	}
	pruneExpiredEnsureReaps(now);
	let clean = true;
	if (options.runReap !== undefined) {
		await options.runReap();
	} else {
		const { cwd, env, profileDir, lockedPath, signal } = options;
		clean = (
			await reapUnusedSharedHosts({
				cwd,
				env,
				excludeProfileDir: profileDir,
				...(lockedPath !== undefined ? { lockedPath } : {}),
				...(signal !== undefined ? { signal } : {}),
			})
		).clean;
	}
	options.signal?.throwIfAborted();
	if (clean) {
		// Only a clean pass should suppress retries.
		const completedAt = Date.now();
		lastEnsureReapAt.set(root, Math.max(lastEnsureReapAt.get(root) ?? 0, completedAt));
	}
	return true;
}
