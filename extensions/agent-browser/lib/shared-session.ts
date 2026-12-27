import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { sep } from "node:path";
import { type BrowserEndpoint, verifyBrowserEndpoint } from "./browser-cdp.js";
import { getSharedProfilesRoot, resolveNativePath } from "./config.js";
import type { RunProcessResult } from "./process.js";
import {
	inspectDaemonProcess,
	probeProcess,
	readProcessCreationTimeSync,
	runWithProcessIdentityPass,
	runWithProcessIdentityPassAsync,
} from "./process-identity.js";
import { resolveUpstreamNamespace } from "./upstream-launch-flags.js";
import {
	type AttachedSessionRecord,
	type Approval,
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
	parseProcessJson,
	type PendingApproval,
	readApproval,
	readResponseData,
	readSessionMarker,
	type SharedSessionRecord,
	withOwnerPidCreationTime,
	withoutOwnerPidCreationTimesWhenUnreadable,
	writeSessionMarker,
} from "./tab-sync.js";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
	"owners" | "leases" | "sharedOwners" | "managedRoot" | "sharedClaims" | "ownerCreationTimes"
>;

export function collectSharedRecordPids(
	record: SharedSessionRecord | undefined,
	extra: Iterable<number> = [],
): number[] {
	const pids = new Set<number>(extra);
	if (record !== undefined) {
		for (const pid of record.owners) {
			pids.add(pid);
		}
		for (const pid of record.sharedOwners ?? []) {
			pids.add(pid);
		}
		addEntryPids(pids, record.leases);
		addEntryPids(pids, record.sharedClaims);
		addCreationTimePids(pids, record.ownerCreationTimes);
	}
	return [...pids];
}

function addEntryPids(
	pids: Set<number>,
	entries: readonly { readonly pid: number }[] | undefined,
): void {
	for (const entry of entries ?? []) {
		pids.add(entry.pid);
	}
}

function addCreationTimePids(
	pids: Set<number>,
	creationTimes: Readonly<Record<string, string>> | undefined,
): void {
	for (const key of Object.keys(creationTimes ?? {})) {
		const pid = Number(key);
		if (Number.isSafeInteger(pid) && pid > 0) {
			pids.add(pid);
		}
	}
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
		(record?.leases ?? []).filter((lease) =>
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

export function claimSharedOwner(
	record: SharedSessionRecord | undefined,
	pid: number,
	sessionId?: string,
): Ownership {
	return runWithProcessIdentityPass(() => {
		const creationTime = readProcessCreationTimeSync(pid);
		const sourceRecord = withoutOwnerPidCreationTimesWhenUnreadable(record, pid, creationTime);
		const verifiedRecord =
			creationTime === undefined || sourceRecord === undefined
				? sourceRecord
				: withOwnerPidCreationTime(sourceRecord, pid, creationTime);
		const sharedOwners = [...new Set([...liveSharedOwners(verifiedRecord), pid])];
		const claims = verifiedRecord?.sharedClaims ?? [];
		const active = updatedClaims(
			claims,
			pid,
			sessionId,
			creationTime,
			verifiedRecord?.ownerCreationTimes,
		);
		const creationTimes =
			creationTime === undefined
				? verifiedRecord?.ownerCreationTimes
				: { ...verifiedRecord?.ownerCreationTimes, [String(pid)]: creationTime };
		const result = ownership(
			sharedOwners,
			liveLeases(verifiedRecord),
			verifiedRecord?.managedRoot,
			active,
			creationTimes,
		);
		return result;
	});
}

export async function claimSharedOwnerWithPrefetch(
	record: SharedSessionRecord | undefined,
	pid: number,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
): Promise<Ownership> {
	return runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [pid]),
		() => claimSharedOwner(record, pid, sessionId),
		env,
	);
}

function updatedClaims(
	claims: readonly SharedClaim[],
	pid: number,
	sessionId: string | undefined,
	creationTime: string | undefined,
	ownerCreationTimes: Readonly<Record<string, string>> | undefined,
): readonly SharedClaim[] {
	const identityClaims =
		filterClaimsByOwnerCreationTimes(claims, ownerCreationTimes, readProcessCreationTimeSync) ?? [];
	const compatible =
		creationTime === undefined
			? identityClaims.map((entry) =>
					entry.pid === pid && entry.creationTime !== undefined
						? { pid: entry.pid, sessionId: entry.sessionId }
						: entry,
				)
			: identityClaims.filter(
					(entry) =>
						entry.pid !== pid ||
						entry.creationTime === undefined ||
						entry.creationTime === creationTime,
				);
	const hasClaim =
		sessionId !== undefined &&
		compatible.some((entry) => entry.pid === pid && entry.sessionId === sessionId);
	if (sessionId !== undefined && !hasClaim) {
		return [
			...compatible,
			{ pid, sessionId, ...(creationTime !== undefined ? { creationTime } : {}) },
		];
	}
	if (creationTime === undefined) {
		return compatible;
	}
	return compatible.map((entry) => {
		if (entry.pid !== pid || entry.creationTime === creationTime) {
			return entry;
		}
		return { pid: entry.pid, sessionId: entry.sessionId, creationTime };
	});
}

/** A PID may serve several logical Pi sessions. Only the last claim releases that PID.
 * Records predating structured claims fall back to their existing PID ownership. */
export function releaseSharedOwner(
	location: string,
	record: SharedSessionRecord,
	ownerPid: number,
	sessionId: string | undefined,
): boolean {
	return runWithProcessIdentityPass(() => {
		const sourceRecord =
			withoutOwnerPidCreationTimesWhenUnreadable(
				record,
				ownerPid,
				readProcessCreationTimeSync(ownerPid),
			) ?? record;
		const claims = filterClaimsByOwnerCreationTimes(
			sourceRecord.sharedClaims,
			sourceRecord.ownerCreationTimes,
			readProcessCreationTimeSync,
		)?.filter(
			(entry) =>
				entry.pid !== ownerPid || (sessionId !== undefined && entry.sessionId !== sessionId),
		);
		const stillShared = claims?.some((entry) => entry.pid === ownerPid) === true;
		const sharedOwners = liveSharedOwners(sourceRecord).filter(
			(pid) => pid !== ownerPid || stillShared,
		);
		const next = ownership(
			sharedOwners,
			liveLeases(sourceRecord),
			sourceRecord.managedRoot,
			claims,
			sourceRecord.ownerCreationTimes,
		);
		writeSessionMarker(location, { ...omitOwnerCreationTimesRecord(sourceRecord), ...next });
		return next.owners.length === 0;
	});
}

export async function releaseSharedOwnerWithPrefetch(
	location: string,
	record: SharedSessionRecord,
	ownerPid: number,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	return runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [ownerPid]),
		() => releaseSharedOwner(location, record, ownerPid, sessionId),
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

export function replayApproval(approval: Approval): RunProcessResult {
	return {
		stdout: JSON.stringify({
			success: true,
			data: { confirmation_required: true, confirmation_id: approval.id, action: approval.action },
			error: null,
		}),
		stderr: "",
		exitCode: 0,
		timedOut: false,
		aborted: false,
	};
}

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

/** Called under the root lock; approvals cannot survive replacement of their daemon. */
export async function readLiveAttachmentRecord(options: RootCommandContext): Promise<{
	readonly record: SharedSessionRecord | undefined;
	readonly expired: boolean;
	readonly expiredAttachment?: ApprovalAttachment;
}> {
	const { path, sessionName, cwd, env } = options;
	const stored = readSessionMarker(path);
	const pending = stored?.pendingApproval;
	if (stored === undefined || pending === undefined) {
		return { record: stored, expired: false };
	}
	const daemon = await inspectActiveDaemonPid(sessionName, cwd, env);
	if (daemon.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	if (daemon.status === "live" && daemon.pid === pending.daemonPid) {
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
		const record: SharedSessionRecord = prev ?? { daemonOnly: true, ...ownerState };
		await recordPendingApproval({
			...options,
			record: { ...omitOwnerCreationTimesRecord(record), ...ownerState },
			approval: attempt.approval,
			attachment,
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
	},
): Promise<void> {
	const { path, record, approval, attachment, sessionName, cwd, env } = options;
	const pid = await readActiveDaemonPid(sessionName, cwd, env);
	writeSessionMarker(path, {
		...record,
		...daemonInventory(cwd, env),
		sessionName,
		pendingApproval: {
			...approval,
			...(pid !== undefined ? { daemonPid: pid } : {}),
			...(attachment !== undefined ? { attachment } : {}),
		},
	});
}

function approvalFromResult(response: unknown): Approval | undefined {
	if (!Array.isArray(response)) {
		return readApproval(readResponseData(response));
	}
	// A native batch returns each step, but only the last parked step remains in the slot.
	for (const step of response.toReversed()) {
		const approval =
			isRecord(step) && step.success === true ? readApproval(step.result) : undefined;
		if (approval !== undefined) {
			return approval;
		}
	}
	return undefined;
}

/** Record the daemon's single pending command before allowing another dispatch. */
export async function recordCommandApproval(
	options: RootCommandContext & {
		readonly proc: RunProcessResult;
	},
): Promise<boolean> {
	const { path, proc } = options;
	const approval = proc.spill?.approval ?? approvalFromResult(parseProcessJson(proc));
	const record = approval === undefined ? undefined : readSessionMarker(path);
	if (approval === undefined || record === undefined) {
		return false;
	}
	await recordPendingApproval({ ...options, record, approval });
	return true;
}

function readConfirmationData(
	proc: RunProcessResult,
	response: unknown,
): Record<string, unknown> | undefined {
	return proc.spill?.confirmation ?? readResponseData(response);
}

function isNoPendingConfirmation(response: unknown): boolean {
	return (
		isRecord(response) && response.success === false && response.error === "No pending confirmation"
	);
}

function readConfirmedReplay(
	data: Record<string, unknown>,
	pending: PendingApproval,
): Record<string, unknown> | undefined {
	const replay = data.result;
	// Native confirm replays the original command ID, independent of the ID in its argv.
	return data.confirmed === true && isRecord(replay) && replay.id === pending.id
		? replay
		: undefined;
}

async function settleSharedApproval(
	options: RootCommandContext & {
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
	const data = readConfirmationData(proc, response);
	if (proc.exitCode !== 0 || data?.action !== pending.action) {
		return;
	}
	if (data.denied === true) {
		writeSessionMarker(path, base);
		return;
	}
	const replay = readConfirmedReplay(data, pending);
	if (replay !== undefined) {
		await settleApprovedReplay({ ...options, record: base, replayData: readResponseData(replay) });
	}
}

async function settleApprovedReplay(
	options: RootCommandContext & {
		readonly record: SharedSessionRecord;
		readonly pending: PendingApproval;
		readonly replayData: Record<string, unknown> | undefined;
	},
): Promise<void> {
	const { path, record, pending, replayData, sessionName, cwd, env } = options;
	const next = readApproval(replayData);
	if (next !== undefined) {
		writeSessionMarker(path, { ...record, pendingApproval: { ...pending, ...next } });
		return;
	}
	writeSessionMarker(path, record);
	const { attachment } = pending;
	const targetId = replayData?.targetId;
	if (attachment === undefined || typeof targetId !== "string" || targetId.length === 0) {
		return;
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
	});
}

/** Resolve a native approval under the root lock, applying attachment ownership only when present. */
export async function runSharedConfirmation<T extends { readonly proc: RunProcessResult }>(
	options: RootCommandContext & {
		readonly record: SharedSessionRecord;
		readonly expired: boolean;
		readonly confirmationId: string | undefined;
		readonly run: () => Promise<T>;
	},
): Promise<T> {
	const { record, expired, confirmationId, run } = options;
	const pending = record.pendingApproval;
	if (expired) {
		throw new Error("The shared browser approval expired. Retry the browser command.");
	}
	if (pending === undefined) {
		throw new Error("No pending confirmation");
	}
	if (pending.id !== confirmationId) {
		throw new Error(`Resolve the outstanding browser approval using ID "${pending.id}".`);
	}
	const result = await run();
	await settleSharedApproval({ ...options, pending, proc: result.proc });
	return result;
}
