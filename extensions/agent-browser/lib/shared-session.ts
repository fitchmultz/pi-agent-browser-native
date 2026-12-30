import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { sep } from "node:path";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { writeStringAtomically } from "./atomic-write.js";
import { type BrowserEndpoint, verifyBrowserEndpoint } from "./browser-cdp.js";
import { getSharedProfilesRoot } from "./config.js";
import { withSessionLock, withTabProfileLock } from "./profile-lock.js";
import type { RunProcessResult } from "./process.js";
import { getLocalMachineId } from "./machine-id.js";
import { inspectDaemonProcess } from "./process-identity.js";
import {
	probeProcess,
	readProcessCreationTime,
	runWithProcessIdentityPassAsync,
} from "./process-observation.js";
import {
	collectSharedRecordPids,
	liveLeases,
	liveSharedOwners,
	ownership,
	type Ownership,
} from "./shared-ownership.js";
import { daemonInventory, inventoryDirectory, type DaemonInventory } from "./session.js";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import { isValidPid } from "./session-identity.js";
import {
	applyTabUpdates,
	type AttachedSessionRecord,
	type ApprovalAttachment,
	getOwnedTargets,
	markerPath,
	omitOwnerCreationTimesRecord,
	type PendingApproval,
	readLocalSessionMarker as readSessionMarker,
	type SharedSessionRecord,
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
	expectedProfile?: string,
): Promise<void> {
	const path = sessionPath(sessionName, cwd, env);
	await withSessionLock(
		`${path}.lock`,
		async () => {
			const record = readSessionMarker(path, env);
			if (record === undefined) {
				return;
			}
			if (
				record.sharedProfile === sharedProfile ||
				(sharedProfile === undefined &&
					expectedProfile !== undefined &&
					record.sharedProfile !== expectedProfile)
			) {
				return;
			}
			const { sharedProfile: _previous, ...base } = record;
			writeSessionMarker(path, sharedProfile === undefined ? base : { ...base, sharedProfile });
		},
		signal,
		env,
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
		if (isRecord(error) && error["code"] === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	if (!/^\d+$/u.test(value)) {
		return undefined;
	}
	const pid = Number(value);
	return isValidPid(pid) ? pid : undefined;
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
		writeStringAtomically(targetPath, JSON.stringify({ targetId, url: "", pinned: true }));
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
		if (
			isRecord(saved) &&
			typeof saved["targetId"] === "string" &&
			targets.includes(saved["targetId"])
		) {
			rmSync(binding, { force: true });
		}
	} catch (error) {
		if (!isRecord(error) || error["code"] !== "ENOENT") {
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
	const response = parseProcessJson(proc);
	return (
		!(isRecord(response) && response["success"] === false) &&
		!hasPendingConfirmation(proc, response)
	);
}

function hasPendingConfirmation(proc: RunProcessResult, response: unknown): boolean {
	if (response === undefined) {
		return (
			proc.stdout.trimStart().startsWith("Confirmation required:") ||
			proc.stdout.includes("confirmation_required")
		);
	}
	return (
		isRecord(response) &&
		(response["confirmation_required"] === true ||
			(isRecord(response["data"]) && response["data"]["confirmation_required"] === true))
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
		machineId: getLocalMachineId(options.env),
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
	// An incomplete persisted identity can never establish that this is the
	// same daemon. Expire the record rather than waiting for an impossible match.
	if (pending.daemonPid === undefined || pending.daemonCreationTime === undefined) {
		return false;
	}
	const daemon = await inspectActiveDaemonPid(sessionName, cwd, env);
	if (daemon.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	if (daemon.status !== "live") {
		return false;
	}
	if (pending.daemonPid !== daemon.pid) {
		return false;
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
	const stored = readSessionMarker(path, options.env);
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
	const record = approval === undefined ? undefined : readSessionMarker(path, options.env);
	if (approval === undefined || record === undefined) {
		return false;
	}
	await recordPendingApproval({ ...options, record, approval });
	return true;
}

function isNoPendingConfirmation(response: unknown): boolean {
	return (
		isRecord(response) &&
		response["success"] === false &&
		response["error"] === "No pending confirmation"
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
	if (proc.exitCode !== 0 || proc.aborted || proc.timedOut || data?.["action"] !== pending.action) {
		return;
	}
	if (data["denied"] === true) {
		writeSessionMarker(path, base);
		options.onDenied?.();
		return;
	}
	// Native confirm replays the original command ID, independent of the ID in its argv.
	const replay = data["result"];
	if (data["confirmed"] === true && isRecord(replay) && replay["id"] === pending.id) {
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
			return readSessionMarker(path, env) ?? record;
		}
		return record;
	}
	if ((await verifyBrowserEndpoint(attachment)) !== "match") {
		throw new Error("Shared browser endpoint changed while tab attachment was awaiting approval.");
	}
	const prev = record.port !== undefined ? record : undefined;
	const ownerState = await runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [], env),
		() =>
			ownership(
				liveSharedOwners(record, env),
				liveLeases(record, env),
				record.managedRoot,
				record.sharedClaims,
				record.ownerCreationTimes,
				env,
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
	return readSessionMarker(path, env) ?? record;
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
	const targetId = replayData?.["targetId"];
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
		readonly signal?: AbortSignal;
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
	return withTabProfileLock(
		profile,
		async () => {
			// A replacement may have started while we waited for the profile lock.
			await verify();
			const result = await run();
			// A successful replay may itself have shut down the verified daemon.
			await settleSharedApproval({ ...options, pending, proc: result.proc });
			return result;
		},
		options.signal,
		options.env,
	);
}
