import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { sep } from "node:path";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { type BrowserEndpoint, verifyBrowserEndpoint } from "./browser-cdp.js";
import { getSharedProfilesRoot, resolveNativePath } from "./config.js";
import { withSessionLock, withTabProfileLock } from "./profile-lock.js";
import {
	clearRetiredHandoffsForIds,
	isClaimHandoff,
	isSharedHandoff,
	retiredClaimScope,
	type RetiredClaimScope,
} from "./retired-handoffs.js";
export { isSharedHandoff };
import type { RunProcessResult } from "./process.js";
import {
	getLocalMachineId,
	isLocalMachine,
	inspectDaemonProcess,
	probeProcess,
	readProcessCreationTime,
	readProcessCreationTimeSync,
	runWithProcessIdentityPass,
	runWithProcessIdentityPassAsync,
} from "./process-identity.js";
import { resolveUpstreamNamespace } from "./upstream-launch-flags.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import {
	applyTabUpdates,
	type AttachedSessionRecord,
	type ApprovalAttachment,
	collectCreationTimes,
	filterClaimsByOwnerCreationTimes,
	getOwnedTargets,
	markerPath,
	type ManagedLease,
	omitOwnerCreationTimesRecord,
	ownerCreationStamps,
	ownerHasUnstampedEntry,
	type SharedClaim,
	type PendingApproval,
	readLocalSessionMarker as readSessionMarker,
	type SharedSessionRecord,
	withOwnerPidCreationTime,
	withoutOwnerPidCreationTimesWhenUnreadable,
	writeSessionMarker,
} from "./tab-sync.js";
import { approvalFromResult } from "../../../src/portable/approval.js";
import {
	parseJsonSafe,
	type Approval,
	parseProcessJson,
	readApproval,
	readResponseData,
} from "../../../src/portable/tab-sync.js";

function daemonHome(env: NodeJS.ProcessEnv): string {
	if (process.platform === "win32") {
		return env.USERPROFILE ?? os.homedir();
	}
	const home = env.HOME ?? "";
	if (home.length > 0) {
		return home;
	}
	try {
		return os.userInfo().homedir;
	} catch {
		return "";
	}
}

// Mirrors the local inventory in agent-browser 0.45.0 (connection.rs:get_socket_dir).
export interface DaemonInventory {
	readonly socketDir: string;
	readonly namespace: string;
}

export function daemonInventory(
	cwd: string,
	env: NodeJS.ProcessEnv,
	namespace?: string,
): DaemonInventory {
	const home = daemonHome(env);
	const override = env.AGENT_BROWSER_SOCKET_DIR ?? "";
	const runtime = env.XDG_RUNTIME_DIR ?? "";
	let base = override;
	if (base.length === 0) {
		base = runtime.length > 0 ? `${runtime}${sep}agent-browser` : `${home}${sep}.agent-browser`;
		if (runtime.length === 0 && home.length === 0) {
			base = `${os.tmpdir()}${sep}agent-browser`;
		}
	}
	return {
		socketDir: resolveNativePath(base, cwd),
		namespace: namespace ?? resolveUpstreamNamespace(env, cwd, home),
	};
}

export function inventoryEnv(
	inventory: Partial<DaemonInventory>,
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	return {
		...env,
		...(inventory.socketDir !== undefined ? { AGENT_BROWSER_SOCKET_DIR: inventory.socketDir } : {}),
		...(inventory.namespace !== undefined ? { AGENT_BROWSER_NAMESPACE: inventory.namespace } : {}),
	};
}

export function inventoryDirectory(inventory: DaemonInventory): string {
	const component = inventory.namespace
		.replace(/([^\p{Alphabetic}\p{Number}])[^\p{Alphabetic}\p{Number}]*/gu, (_run, first: string) =>
			first === "_" ? "_" : "-",
		)
		.replace(/^[-_]|[-_]$/gu, "");
	const namespace = Array.from(component, (char) => char.toLowerCase()).join("");
	return namespace.length > 0
		? [inventory.socketDir, "namespaces", namespace, "run"].join(sep)
		: inventory.socketDir;
}

export function scopedMarkerPath(
	sessionName: string,
	inventory: DaemonInventory,
	env: NodeJS.ProcessEnv,
): string {
	const suffix = createHash("sha256")
		.update(inventoryDirectory(inventory))
		.digest("hex")
		.slice(0, 16);
	return markerPath(getSharedProfilesRoot(env), `${sessionName}.${suffix}`);
}

/** The lock and marker must be selected before observing any concurrently written state. */
export function sessionPath(sessionName: string, cwd: string, env: NodeJS.ProcessEnv): string {
	return scopedMarkerPath(sessionName, daemonInventory(cwd, env), env);
}

export async function setSharedProfileSelection(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	sharedProfile: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	const path = sessionPath(sessionName, cwd, env);
	await withSessionLock(
		`${path}.lock`,
		async () => {
			const record = readSessionMarker(path);
			if (record === undefined) {
				return;
			}
			if (sharedProfile === undefined && record.sharedProfile === undefined) {
				return;
			}
			if (sharedProfile !== undefined && record.sharedProfile === sharedProfile) {
				return;
			}
			const { sharedProfile: _previous, ...base } = record;
			writeSessionMarker(path, sharedProfile === undefined ? base : { ...base, sharedProfile });
		},
		signal,
	);
}

export function matchesLegacyInventory(
	record: SharedSessionRecord,
	cwd: string,
	env: NodeJS.ProcessEnv,
): boolean {
	const inventory = daemonInventory(cwd, env);
	const defaults = daemonInventory(cwd, { ...env, AGENT_BROWSER_SOCKET_DIR: undefined }, "");
	return (
		inventory.socketDir === (record.socketDir ?? defaults.socketDir) &&
		inventory.namespace === (record.namespace ?? "")
	);
}

type Ownership = Pick<
	SharedSessionRecord,
	| "machineId"
	| "owners"
	| "leases"
	| "sharedOwners"
	| "managedRoot"
	| "sharedClaims"
	| "ownerCreationTimes"
>;

function localOwner(record: SharedSessionRecord | undefined, pid: number): boolean {
	if (!isLocalMachine(record)) {
		return false;
	}
	const entries = [...(record?.sharedClaims ?? []), ...(record?.leases ?? [])].filter(
		(entry) => entry.pid === pid,
	);
	return entries.length === 0 || entries.some(isLocalMachine);
}

export function collectSharedRecordPids(
	record: SharedSessionRecord | undefined,
	extra: Iterable<number> = [],
): number[] {
	const pids = new Set(extra);
	if (record !== undefined && isLocalMachine(record)) {
		const candidates = new Set([
			...record.owners,
			...(record.sharedOwners ?? []),
			...(record.leases ?? []).map((entry) => entry.pid),
			...(record.sharedClaims ?? []).map((entry) => entry.pid),
			...Object.keys(record.ownerCreationTimes ?? {}).map(Number),
		]);
		for (const pid of candidates) {
			if (localOwner(record, pid)) {
				pids.add(pid);
			}
		}
	}
	return [...pids];
}

function isLiveProcessIdentity(pid: number, creationTime: string | undefined): boolean {
	const status = probeProcess(pid);
	if (status === "dead") {
		return false;
	}
	if (status === "unknown" || creationTime === undefined) {
		return true;
	}
	const actual = readProcessCreationTimeSync(pid);
	return actual === undefined || actual === creationTime;
}

export function liveLeases(record: SharedSessionRecord | undefined): ManagedLease[] {
	return runWithProcessIdentityPass(() =>
		(record?.leases ?? []).filter(
			(lease) =>
				isLocalMachine(record) &&
				isLocalMachine(lease) &&
				isLiveProcessIdentity(
					lease.pid,
					lease.creationTime ?? record?.ownerCreationTimes?.[String(lease.pid)],
				),
		),
	);
}

export function liveSharedOwners(record: SharedSessionRecord | undefined): number[] {
	const owners = record?.sharedOwners ?? record?.owners ?? [];
	return runWithProcessIdentityPass(() => owners.filter((pid) => isLiveOwnerPid(record, pid)));
}

export function isLiveOwnerPid(record: SharedSessionRecord | undefined, pid: number): boolean {
	if (!localOwner(record, pid)) {
		return false;
	}
	return runWithProcessIdentityPass(() => {
		const status = probeProcess(pid);
		if (status === "dead") {
			return false;
		}
		const stamps = ownerCreationStamps(record, pid);
		if (status === "unknown" || stamps.length === 0) {
			return true;
		}
		const actual = readProcessCreationTimeSync(pid);
		if (actual === undefined || stamps.includes(actual)) {
			return true;
		}
		return (
			record?.ownerCreationTimes?.[String(pid)] === undefined && ownerHasUnstampedEntry(record, pid)
		);
	});
}

/** Keep the union available to the shell watcher and older readers. */
export function ownership(
	sharedOwners: readonly number[],
	leases: readonly ManagedLease[],
	managedRoot: string | undefined,
	sharedClaims?: readonly SharedClaim[],
	ownerCreationTimes?: Readonly<Record<string, string>>,
): Ownership {
	const owners = [...new Set([...sharedOwners, ...leases.map((lease) => lease.pid)])];
	const filteredClaims = filterClaimsByOwnerCreationTimes(
		sharedClaims,
		ownerCreationTimes,
		readProcessCreationTimeSync,
	)?.filter((entry) => sharedOwners.includes(entry.pid));
	const creationTimes = collectCreationTimes(owners, leases, filteredClaims, ownerCreationTimes);
	return {
		owners,
		sharedOwners,
		...(filteredClaims !== undefined ? { sharedClaims: filteredClaims } : {}),
		...(creationTimes !== undefined ? { ownerCreationTimes: creationTimes } : {}),
		...(managedRoot !== undefined ? { leases, managedRoot } : {}),
	};
}

/** Drop a retiring PID only once its last claim has transferred. Unstamped
 * legacy owners still release through the ordinary PID-based path. */
function remainingSharedOwners(
	record: SharedSessionRecord | undefined,
	claims: readonly SharedClaim[] | undefined,
	releasing?: number,
	scope: RetiredClaimScope = { env: process.env },
): number[] {
	const retiring = new Set(
		record?.sharedClaims
			?.filter((c) => isClaimHandoff(c, scope) && isLocalMachine(c))
			.map((c) => c.pid),
	);
	if (releasing !== undefined) {
		retiring.add(releasing);
	}
	return liveSharedOwners(record).filter(
		(pid) => !retiring.has(pid) || claims?.some((c) => c.pid === pid) === true,
	);
}

export function claimSharedOwner(
	record: SharedSessionRecord | undefined,
	pid: number,
	sessionId?: string,
	instanceId?: string,
	env: NodeJS.ProcessEnv = process.env,
	location?: string,
): Ownership {
	return runWithProcessIdentityPass(() => {
		const scope = retiredClaimScope(env, location);
		const creationTime = readProcessCreationTimeSync(pid);
		const sourceRecord = withoutOwnerPidCreationTimesWhenUnreadable(
			isLocalMachine(record) ? record : undefined,
			pid,
			creationTime,
		);
		const verifiedRecord =
			creationTime === undefined || sourceRecord === undefined
				? sourceRecord
				: withOwnerPidCreationTime(sourceRecord, pid, creationTime);
		const active = updatedClaims(
			verifiedRecord?.sharedClaims ?? [],
			pid,
			sessionId,
			creationTime,
			verifiedRecord?.ownerCreationTimes,
			instanceId,
			scope,
		);
		const creationTimes =
			creationTime === undefined
				? verifiedRecord?.ownerCreationTimes
				: { ...verifiedRecord?.ownerCreationTimes, [String(pid)]: creationTime };
		const sharedOwners = [
			...new Set([...remainingSharedOwners(verifiedRecord, active, undefined, scope), pid]),
		];
		const result = ownership(
			sharedOwners,
			liveLeases(verifiedRecord),
			verifiedRecord?.managedRoot,
			active,
			creationTimes,
		);
		return { ...result, machineId: getLocalMachineId() };
	});
}

export async function claimSharedOwnerWithPrefetch(
	record: SharedSessionRecord | undefined,
	pid: number,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
	instanceId?: string,
	location?: string,
): Promise<Ownership> {
	return runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [pid]),
		() => claimSharedOwner(record, pid, sessionId, instanceId, env, location),
		env,
	);
}

function selectedClaim(
	claims: readonly SharedClaim[],
	pid: number,
	sessionId: string | undefined,
	instanceId: string | undefined,
	scope: RetiredClaimScope,
) {
	const matches = (claim: SharedClaim) =>
		claim.pid === pid && (sessionId === undefined || claim.sessionId === sessionId);
	const active = (c: SharedClaim) =>
		matches(c) && c.instanceId !== undefined && !isClaimHandoff(c, scope);
	const own = claims.some((c) => active(c) && c.instanceId === instanceId);
	const sibling = claims.some((c) => active(c) && c.instanceId !== instanceId);
	return (claim: SharedClaim) =>
		(!own && isSharedHandoff(claim, sessionId, scope.env, scope.location)) ||
		(matches(claim) &&
			(instanceId === undefined ||
				claim.instanceId === instanceId ||
				(!sibling && claim.instanceId === undefined)));
}

function updatedClaims(
	claims: readonly SharedClaim[],
	pid: number,
	sessionId: string | undefined,
	creationTime: string | undefined,
	ownerCreationTimes: Readonly<Record<string, string>> | undefined,
	instanceId: string | undefined,
	scope: RetiredClaimScope,
): readonly SharedClaim[] {
	const valid =
		filterClaimsByOwnerCreationTimes(claims, ownerCreationTimes, readProcessCreationTimeSync) ?? [];
	const compatible = valid.filter(
		(entry) =>
			entry.pid !== pid ||
			creationTime === undefined ||
			entry.creationTime === undefined ||
			entry.creationTime === creationTime,
	);
	if (sessionId === undefined) {
		return compatible;
	}
	if (
		instanceId === undefined &&
		compatible.some((c) => c.pid === pid && c.sessionId === sessionId)
	) {
		return compatible;
	}
	const own = selectedClaim(compatible, pid, sessionId, instanceId, scope);
	return [
		...compatible.filter((c) => !own(c)),
		{
			pid,
			sessionId,
			machineId: getLocalMachineId(),
			...(instanceId !== undefined ? { instanceId } : {}),
			...(creationTime !== undefined ? { creationTime } : {}),
		},
	];
}

export function handoffSharedOwner(
	path: string,
	record: SharedSessionRecord,
	pid: number,
	sessionId: string | undefined,
	instanceId: string | undefined,
): void {
	const claims = record.sharedClaims;
	if (claims === undefined || instanceId === undefined) {
		return;
	}
	const next = claims.map((claim) =>
		claim.pid === pid &&
		claim.sessionId === sessionId &&
		claim.instanceId === instanceId &&
		isLocalMachine(claim)
			? { ...claim, handoff: true }
			: claim,
	);
	if (next.some((claim, i) => claim !== claims[i])) {
		writeSessionMarker(path, { ...record, sharedClaims: next });
	}
}

/** A PID may serve several logical Pi sessions. Only the last claim releases that PID.
 * Records predating structured claims fall back to their existing PID ownership. */
export function releaseSharedOwner(
	location: string,
	record: SharedSessionRecord,
	ownerPid: number,
	sessionId: string | undefined,
	instanceId?: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	// A managed-only daemon can share the root name but has no shared claim to release.
	if (
		!isLocalMachine(record) ||
		(record.managedRoot !== undefined && record.sharedOwners?.length === 0)
	) {
		return false;
	}
	return runWithProcessIdentityPass(() => {
		const sourceRecord =
			withoutOwnerPidCreationTimesWhenUnreadable(
				record,
				ownerPid,
				readProcessCreationTimeSync(ownerPid),
			) ?? record;
		const valid = filterClaimsByOwnerCreationTimes(
			sourceRecord.sharedClaims,
			sourceRecord.ownerCreationTimes,
			readProcessCreationTimeSync,
		);
		const scope = retiredClaimScope(env, location);
		const own = selectedClaim(valid ?? [], ownerPid, sessionId, instanceId, scope);
		const claims = valid?.filter(
			(entry) =>
				!own(entry) ||
				(isClaimHandoff(entry, scope) &&
					instanceId !== undefined &&
					entry.instanceId === instanceId),
		);
		const sharedOwners = remainingSharedOwners(sourceRecord, claims, ownerPid, scope);
		const next = ownership(
			sharedOwners,
			liveLeases(sourceRecord),
			sourceRecord.managedRoot,
			claims,
			sourceRecord.ownerCreationTimes,
		);
		writeSessionMarker(location, { ...omitOwnerCreationTimesRecord(sourceRecord), ...next });
		clearRetiredHandoffsForIds(
			(valid ?? []).flatMap((e) => (own(e) && e.instanceId !== instanceId ? [e.instanceId] : [])),
			location,
			env,
		);
		return next.owners.length === 0;
	});
}

export async function releaseSharedOwnerWithPrefetch(
	location: string,
	record: SharedSessionRecord,
	ownerPid: number,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
	instanceId?: string,
): Promise<boolean> {
	return runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [ownerPid]),
		() => releaseSharedOwner(location, record, ownerPid, sessionId, instanceId, env),
		env,
	);
}

function daemonInventoryDir(cwd: string, env: NodeJS.ProcessEnv): string {
	return inventoryDirectory(daemonInventory(cwd, env));
}

export function readDaemonPidFile(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): number | undefined {
	let value: string;
	try {
		value = readFileSync(`${daemonInventoryDir(cwd, env)}${sep}${sessionName}.pid`, "utf8").trim();
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	if (!/^\d+$/u.test(value)) {
		return undefined;
	}
	const pid = Number(value);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Seed a missing pinned `.target` binding before reattaching so `--pin-tab` restores `targetId` without opening an extra blank tab. */
export function ensurePinnedTargetBinding(
	sessionName: string,
	targetId: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): void {
	const dir = daemonInventoryDir(cwd, env);
	const targetPath = `${dir}${sep}${sessionName}.target`;
	if (existsSync(targetPath)) {
		return;
	}
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const temp = `${targetPath}.tmp.${process.pid}`;
		writeFileSync(temp, JSON.stringify({ targetId, url: "", pinned: true }), { mode: 0o600 });
		renameSync(temp, targetPath);
	} catch {
		// Best-effort hint; upstream attachment still enforces `--pin-tab`.
	}
}

/** Drop only the failed binding, retaining ownership of other session tabs. */
export function invalidateTabBinding(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	targets: readonly string[],
): void {
	const binding = `${daemonInventoryDir(cwd, env)}${sep}${sessionName}.target`;
	try {
		const saved = parseJsonSafe(readFileSync(binding, "utf8"));
		if (isRecord(saved) && typeof saved.targetId === "string" && targets.includes(saved.targetId)) {
			rmSync(binding, { force: true });
		}
	} catch (error) {
		if (!isRecord(error) || error.code !== "ENOENT") {
			throw error;
		}
	}
}

export type DaemonStatus =
	| { readonly status: "live" | "unknown"; readonly pid: number }
	| { readonly status: "dead" };

/** Check identity without dispatching anything to a potentially unrelated process. */
export async function inspectActiveDaemonPid(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<DaemonStatus> {
	const pid = readDaemonPidFile(sessionName, cwd, env);
	if (pid === undefined) {
		return { status: "dead" };
	}
	const status = await inspectDaemonProcess(pid, env);
	return status === "dead" ? { status } : { status, pid };
}

export function closeSucceeded(proc: RunProcessResult): boolean {
	if (
		proc.aborted ||
		proc.timedOut ||
		(proc.spawnError ?? "").length > 0 ||
		proc.exitCode !== 0 ||
		proc.spill?.approval !== undefined
	) {
		return false;
	}
	return !hasPendingConfirmation(proc);
}

function hasPendingConfirmation(proc: RunProcessResult): boolean {
	const response = parseProcessJson(proc);
	if (response === undefined) {
		return (
			proc.stdout.trimStart().startsWith("Confirmation required:") ||
			proc.stdout.includes("confirmation_required")
		);
	}
	return (
		isRecord(response) &&
		(response.confirmation_required === true ||
			(isRecord(response.data) && response.data.confirmation_required === true))
	);
}

export async function readActiveDaemonPid(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
	const daemon = await inspectActiveDaemonPid(sessionName, cwd, env);
	return daemon.status === "live" ? daemon.pid : undefined;
}

export function isSameHost(
	prev: AttachedSessionRecord | undefined,
	host: BrowserEndpoint,
): boolean {
	if (!prev || prev.port !== host.port) {
		return false;
	}
	return prev.browserId === host.browserId;
}

interface AttachmentMarkerOptions {
	readonly path: string;
	readonly host: BrowserEndpoint & {
		readonly profileDir?: string;
		readonly hostSession?: string;
	};
	readonly ownership: Ownership;
	readonly sessionName: string;
	readonly sharedProfile?: string;
	readonly commandSummary?: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}

async function persistAttachedMarker(
	options: AttachmentMarkerOptions & {
		readonly targetId: string;
		readonly ownedTargetIds: string[];
	},
): Promise<void> {
	const pid = await readActiveDaemonPid(options.sessionName, options.cwd, options.env);
	const record: AttachedSessionRecord = {
		...daemonInventory(options.cwd, options.env),
		sessionName: options.sessionName,
		...(pid !== undefined ? { pid } : {}),
		port: options.host.port,
		browserId: options.host.browserId,
		...(options.host.profileDir !== undefined ? { profileDir: options.host.profileDir } : {}),
		...(options.host.hostSession !== undefined ? { hostSession: options.host.hostSession } : {}),
		...options.ownership,
		machineId: getLocalMachineId(),
		...(hasText(options.sharedProfile) ? { sharedProfile: options.sharedProfile } : {}),
		targetId: options.targetId,
		ownedTargetIds: options.ownedTargetIds,
	};
	writeSessionMarker(options.path, record);
}

function resolveNextOwnedTargets(
	prev: AttachedSessionRecord | undefined,
	existingTarget: string | undefined,
	targetId: string,
): string[] {
	const owned = new Set<string>(prev !== undefined ? getOwnedTargets(prev) : []);
	if (existingTarget === undefined) {
		owned.add(targetId);
	}
	return [...owned];
}

export type AttachmentAttempt =
	| { readonly targetId: string }
	| { readonly approval: Approval; readonly proc: RunProcessResult };

function clearPendingApproval(record: SharedSessionRecord): SharedSessionRecord {
	const { pendingApproval: _pending, ...base } = record;
	return base;
}

interface RootCommandContext {
	readonly path: string;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}

async function matchesApprovalDaemon(
	{ sessionName, cwd, env }: RootCommandContext,
	pending: PendingApproval,
): Promise<boolean> {
	const daemon = await inspectActiveDaemonPid(sessionName, cwd, env);
	if (daemon.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	if (daemon.status !== "live") {
		return false;
	}
	if (pending.daemonPid === undefined) {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	if (pending.daemonPid !== daemon.pid) {
		return false;
	}
	if (pending.daemonCreationTime === undefined) {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	let currentPid: number | undefined;
	try {
		currentPid = readDaemonPidFile(sessionName, cwd, env);
	} catch {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	if (currentPid !== daemon.pid || probeProcess(daemon.pid) === "dead") {
		return false;
	}
	const created = await readProcessCreationTime(daemon.pid, env);
	if (created === undefined) {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	try {
		if (
			readDaemonPidFile(sessionName, cwd, env) !== daemon.pid ||
			probeProcess(daemon.pid) === "dead"
		) {
			return false;
		}
	} catch {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	return created === pending.daemonCreationTime;
}

/** Called under the root lock; approvals cannot survive replacement of their daemon. */
export async function readLiveAttachmentRecord(options: RootCommandContext): Promise<{
	readonly record: SharedSessionRecord | undefined;
	readonly expired: boolean;
	readonly expiredAttachment?: ApprovalAttachment;
}> {
	const { path } = options;
	const stored = readSessionMarker(path);
	const pending = stored?.pendingApproval;
	if (stored === undefined || pending === undefined) {
		return { record: stored, expired: false };
	}
	if (await matchesApprovalDaemon(options, pending)) {
		return { record: stored, expired: false };
	}
	const record = clearPendingApproval(stored);
	writeSessionMarker(path, record);
	return {
		record,
		expired: true,
		...(pending.attachment !== undefined ? { expiredAttachment: pending.attachment } : {}),
	};
}

export async function recordAttachmentAttempt(
	options: AttachmentMarkerOptions & {
		readonly prev: AttachedSessionRecord | undefined;
		readonly existingTarget: string | undefined;
		readonly attempt: AttachmentAttempt;
	},
): Promise<RunProcessResult | undefined> {
	const { prev, ownership: ownerState, host, existingTarget, attempt } = options;
	if ("approval" in attempt) {
		const attachment: ApprovalAttachment = {
			port: host.port,
			browserId: host.browserId,
			...(host.profileDir !== undefined ? { profileDir: host.profileDir } : {}),
			...(host.hostSession !== undefined ? { hostSession: host.hostSession } : {}),
			...(existingTarget !== undefined ? { existingTarget } : {}),
		};
		const record: SharedSessionRecord = prev ?? {
			daemonOnly: true,
			...(hasText(options.sharedProfile) ? { sharedProfile: options.sharedProfile } : {}),
			...ownerState,
		};
		await recordPendingApproval({
			...options,
			record: { ...omitOwnerCreationTimesRecord(record), ...ownerState },
			approval: attempt.approval,
			attachment,
			...(hasText(options.commandSummary) ? { commandSummary: options.commandSummary } : {}),
		});
		return attempt.proc;
	}
	await persistAttachedMarker({
		...options,
		targetId: attempt.targetId,
		ownedTargetIds: resolveNextOwnedTargets(prev, existingTarget, attempt.targetId),
	});
	return;
}

async function recordPendingApproval(
	options: RootCommandContext & {
		readonly record: SharedSessionRecord;
		readonly approval: Approval;
		readonly attachment?: ApprovalAttachment;
		readonly commandSummary?: string;
	},
): Promise<void> {
	const { path, record, approval, attachment, commandSummary, sessionName, cwd, env } = options;
	const daemon = await inspectActiveDaemonPid(sessionName, cwd, env);
	const pid = daemon.status === "dead" ? undefined : daemon.pid;
	const daemonCreationTime =
		pid === undefined ? undefined : await readProcessCreationTime(pid, env);
	writeSessionMarker(path, {
		...daemonInventory(cwd, env),
		...record,
		sessionName,
		pendingApproval: {
			...approval,
			...(pid !== undefined ? { daemonPid: pid } : {}),
			...(daemonCreationTime !== undefined ? { daemonCreationTime } : {}),
			...(hasText(commandSummary) ? { commandSummary } : {}),
			...(attachment !== undefined ? { attachment } : {}),
		},
	});
}

/** Record the daemon's single pending command before allowing another dispatch. */
export async function recordCommandApproval(
	options: RootCommandContext & {
		readonly parsed?: ParsedArgv;
		readonly proc: RunProcessResult;
		readonly commandSummary?: string;
	},
): Promise<boolean> {
	const { path, proc } = options;
	const approval =
		proc.spill?.approval ?? approvalFromResult(parseProcessJson(proc), options.parsed);
	const record = approval === undefined ? undefined : readSessionMarker(path);
	if (approval === undefined || record === undefined) {
		return false;
	}
	await recordPendingApproval({ ...options, record, approval });
	return true;
}

function isNoPendingConfirmation(response: unknown): boolean {
	return (
		isRecord(response) && response.success === false && response.error === "No pending confirmation"
	);
}

async function settleSharedApproval(
	options: RootCommandContext & {
		readonly onDenied?: () => void;
		readonly record: SharedSessionRecord;
		readonly pending: PendingApproval;
		readonly proc: RunProcessResult;
	},
): Promise<void> {
	const { path, record, pending, proc } = options;
	const response = parseProcessJson(proc);
	const base = clearPendingApproval(record);
	if (isNoPendingConfirmation(response)) {
		writeSessionMarker(path, base);
		return;
	}
	const data = proc.spill?.confirmation ?? readResponseData(response);
	if (proc.exitCode !== 0 || proc.aborted || proc.timedOut || data?.action !== pending.action) {
		return;
	}
	if (data.denied === true) {
		writeSessionMarker(path, base);
		options.onDenied?.();
		return;
	}
	// Native confirm replays the original command ID, independent of the ID in its argv.
	const replay = data.result;
	if (data.confirmed === true && isRecord(replay) && replay.id === pending.id) {
		await settleApprovedReplay({ ...options, record: base, replayData: readResponseData(replay) });
	}
}

async function persistReplayTarget(
	options: RootCommandContext & {
		readonly record: SharedSessionRecord;
		readonly pending: PendingApproval;
	},
	targetId: string,
): Promise<SharedSessionRecord> {
	const { path, record, pending, sessionName, cwd, env } = options;
	const { attachment } = pending;
	if (attachment === undefined) {
		if (record.port !== undefined && pending.tabAction !== undefined) {
			applyTabUpdates(path, record, [{ action: pending.tabAction, targetId }]);
			return readSessionMarker(path) ?? record;
		}
		return record;
	}
	if ((await verifyBrowserEndpoint(attachment)) !== "match") {
		throw new Error("Shared browser endpoint changed while tab attachment was awaiting approval.");
	}
	const prev = record.port !== undefined ? record : undefined;
	const ownerState = await runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record),
		() =>
			ownership(
				liveSharedOwners(record),
				liveLeases(record),
				record.managedRoot,
				record.sharedClaims,
				record.ownerCreationTimes,
			),
		env,
	);
	await persistAttachedMarker({
		path,
		host: attachment,
		ownership: ownerState,
		targetId,
		ownedTargetIds: resolveNextOwnedTargets(
			isSameHost(prev, attachment) ? prev : undefined,
			attachment.existingTarget,
			targetId,
		),
		sessionName,
		cwd,
		env,
		...(hasText(record.sharedProfile) ? { sharedProfile: record.sharedProfile } : {}),
	});
	return readSessionMarker(path) ?? record;
}

async function settleApprovedReplay(
	options: RootCommandContext & {
		readonly record: SharedSessionRecord;
		readonly pending: PendingApproval;
		readonly replayData: Record<string, unknown> | undefined;
	},
): Promise<void> {
	const { path, record, pending, replayData } = options;
	const next = readApproval(replayData);
	writeSessionMarker(path, record);
	const targetId = replayData?.targetId;
	const appliedTarget = typeof targetId === "string" && targetId.length > 0;
	const settledRecord = appliedTarget ? await persistReplayTarget(options, targetId) : record;
	if (next === undefined) {
		return;
	}
	// A single tab command can require both tab_new and navigate before it returns a target.
	const {
		tabAction: _action,
		attachment: _attachment,
		commandSummary: _summary,
		...daemon
	} = pending;
	const carried = appliedTarget ? daemon : pending;
	writeSessionMarker(path, { ...settledRecord, pendingApproval: { ...carried, ...next } });
}

async function assertExpiredApprovalResolution(
	options: RootCommandContext & { readonly command?: string },
	pending: PendingApproval | undefined,
	confirmationId: string | undefined,
): Promise<void> {
	let liveSlot = false;
	if (pending !== undefined && pending.id === confirmationId) {
		liveSlot = await matchesApprovalDaemon(options, pending);
	}
	if (liveSlot && options.command !== "deny") {
		const denyId = pending?.id ?? confirmationId ?? "";
		throw new Error(
			`The browser approval expired in session state, but its browser slot is still live. Run "deny ${denyId}" before retrying the original command.`,
		);
	}
	if (!(liveSlot && options.command === "deny")) {
		throw new Error("The shared browser approval expired. Retry the browser command.");
	}
}

/** Resolve a native approval under the root lock, applying attachment ownership only when present. */
export async function runSharedConfirmation<T extends { readonly proc: RunProcessResult }>(
	options: RootCommandContext & {
		readonly record: SharedSessionRecord;
		readonly expired: boolean;
		readonly confirmationId: string | undefined;
		readonly command?: string;
		readonly onDenied?: () => void;
		readonly run: () => Promise<T>;
	},
): Promise<T> {
	const { record, expired, confirmationId, run } = options;
	const pending = record.pendingApproval;
	if (expired) {
		await assertExpiredApprovalResolution(options, pending, confirmationId);
	}
	if (pending === undefined) {
		throw new Error("No pending confirmation");
	}
	if (pending.id !== confirmationId) {
		throw new Error(`Resolve the outstanding browser approval using ID "${pending.id}".`);
	}
	const profile =
		pending.attachment?.profileDir ?? (record.port !== undefined ? record.profileDir : undefined);
	const verify = async () => {
		if (!(await matchesApprovalDaemon(options, pending))) {
			writeSessionMarker(options.path, clearPendingApproval(record));
			throw new Error("The shared browser approval expired. Retry the browser command.");
		}
	};
	return withTabProfileLock(profile, async () => {
		// A replacement may have started while we waited for the profile lock.
		await verify();
		const result = await run();
		// A successful replay may itself have shut down the verified daemon.
		await settleSharedApproval({ ...options, pending, proc: result.proc });
		return result;
	});
}
