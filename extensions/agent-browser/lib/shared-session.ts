import { rmSync } from "node:fs";
import { type BrowserEndpoint, verifyBrowserEndpoint } from "./browser-cdp.js";
import { type RunProcessResult, runAgentBrowser } from "./process.js";
import {
	type AttachedSessionRecord,
	type Approval,
	type ApprovalAttachment,
	getOwnedTargets,
	parseJsonSafe,
	type PendingApproval,
	readApproval,
	readResponseData,
	readSessionMarker,
	type SharedSessionRecord,
	writeSessionMarker,
} from "./tab-sync.js";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface DaemonInfo {
	readonly active: boolean;
	readonly pid?: number;
	readonly cdpConnected: boolean;
}

const INACTIVE_DAEMON_INFO: DaemonInfo = { active: false, cdpConnected: false };

function isCdpConnectedRuntime(runtime: unknown): boolean {
	if (!isRecord(runtime)) {
		return false;
	}
	const effectiveLaunch = isRecord(runtime.effectiveLaunch) ? runtime.effectiveLaunch : undefined;
	// When attached via `--cdp`, effectiveLaunch.browserLaunched is false (or runtime.cdpUrl/cdpPort is set).
	return (
		typeof runtime.cdpUrl === "string" ||
		typeof runtime.cdpPort === "number" ||
		effectiveLaunch?.browserLaunched === false ||
		runtime.browserLaunched === true
	);
}

function parseDaemonInfoPayload(stdout: string): DaemonInfo {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return INACTIVE_DAEMON_INFO;
	}
	if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
		return INACTIVE_DAEMON_INFO;
	}
	const active = parsed.data.active === true;
	const pid =
		typeof parsed.data.pid === "number" && Number.isInteger(parsed.data.pid)
			? parsed.data.pid
			: undefined;
	return {
		active,
		...(pid !== undefined ? { pid } : {}),
		cdpConnected: isCdpConnectedRuntime(parsed.data.runtime),
	};
}

export async function queryAttachedDaemonInfo(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<DaemonInfo> {
	const info = await runAgentBrowser({
		args: ["--session", sessionName, "--json", "session", "info"],
		cwd,
		env,
		timeoutMs: 5_000,
	});
	if (info.exitCode !== 0) {
		return INACTIVE_DAEMON_INFO;
	}
	return parseDaemonInfoPayload(info.stdout);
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
	readonly legacy: string;
	readonly host: BrowserEndpoint;
	readonly owners: number[];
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
	const record: AttachedSessionRecord = {
		port: options.host.port,
		browserId: options.host.browserId,
		owners: options.owners,
		targetId: options.targetId,
		ownedTargetIds: options.ownedTargetIds,
	};
	writeSessionMarker(options.path, record);
	const { pid } = await queryAttachedDaemonInfo(options.sessionName, options.cwd, options.env);
	if (pid !== undefined) {
		writeSessionMarker(options.path, { ...record, pid });
	}
	if (options.legacy !== options.path) {
		rmSync(options.legacy, { force: true });
	}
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
export async function readLiveAttachmentRecord(
	options: RootCommandContext & {
		readonly legacy?: string;
	},
): Promise<{ readonly record: SharedSessionRecord | undefined; readonly expired: boolean }> {
	const { path, legacy, sessionName, cwd, env } = options;
	const stored =
		readSessionMarker(path) ?? (legacy !== undefined ? readSessionMarker(legacy) : undefined);
	const pending = stored?.pendingApproval;
	if (stored === undefined || pending === undefined) {
		return { record: stored, expired: false };
	}
	const info = await queryAttachedDaemonInfo(sessionName, cwd, env);
	if (info.active && pending.daemonPid !== undefined && pending.daemonPid === info.pid) {
		return { record: stored, expired: false };
	}
	const record = clearPendingApproval(stored);
	writeSessionMarker(path, record);
	return { record, expired: true };
}

export async function recordAttachmentAttempt(
	options: AttachmentMarkerOptions & {
		readonly prev: AttachedSessionRecord | undefined;
		readonly existingTarget: string | undefined;
		readonly attempt: AttachmentAttempt;
	},
): Promise<RunProcessResult | undefined> {
	const { path, legacy, prev, owners, host, existingTarget, attempt } = options;
	if ("approval" in attempt) {
		const attachment: ApprovalAttachment = {
			port: host.port,
			browserId: host.browserId,
			...(existingTarget !== undefined ? { existingTarget } : {}),
		};
		const record: SharedSessionRecord = prev ?? { daemonOnly: true, owners };
		await recordPendingApproval({
			...options,
			record: { ...record, owners },
			approval: attempt.approval,
			attachment,
		});
		if (legacy !== path) {
			rmSync(legacy, { force: true });
		}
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
	const { pid } = await queryAttachedDaemonInfo(sessionName, cwd, env);
	writeSessionMarker(path, {
		...record,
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
	const approval = proc.spill?.approval ?? approvalFromResult(parseJsonSafe(proc.stdout));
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
	const response = parseJsonSafe(proc.stdout);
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
	await persistAttachedMarker({
		path,
		legacy: path,
		host: attachment,
		owners: record.owners,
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
