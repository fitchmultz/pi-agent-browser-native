import { rmSync } from "node:fs";
import { type BrowserEndpoint, verifyBrowserEndpoint } from "./browser-cdp.js";
import { getSharedProfilesRoot } from "./config.js";
import { type RunProcessResult, runAgentBrowser } from "./process.js";
import { withProfileLock } from "./profile-lock.js";
import {
	type AttachedSessionRecord,
	type AttachmentApproval,
	getOwnedTargets,
	markerPath,
	parseJsonSafe,
	type PendingAttachment,
	readAttachmentApproval,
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
	| { readonly approval: AttachmentApproval; readonly proc: RunProcessResult };

export function replayAttachmentApproval(approval: AttachmentApproval): RunProcessResult {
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

function clearPendingAttachment(record: SharedSessionRecord): SharedSessionRecord {
	const { pendingAttachment: _pending, ...base } = record;
	return base;
}

/** Called under the root lock; approvals cannot survive replacement of their daemon. */
export async function readLiveAttachmentRecord(options: {
	readonly path: string;
	readonly legacy?: string;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<{ readonly record: SharedSessionRecord | undefined; readonly expired: boolean }> {
	const { path, legacy, sessionName, cwd, env } = options;
	const stored =
		readSessionMarker(path) ?? (legacy !== undefined ? readSessionMarker(legacy) : undefined);
	const pending = stored?.pendingAttachment;
	if (stored === undefined || pending === undefined) {
		return { record: stored, expired: false };
	}
	const info = await queryAttachedDaemonInfo(sessionName, cwd, env);
	if (info.active && pending.daemonPid !== undefined && pending.daemonPid === info.pid) {
		return { record: stored, expired: false };
	}
	const record = clearPendingAttachment(stored);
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
		const { pid } = await queryAttachedDaemonInfo(options.sessionName, options.cwd, options.env);
		const pendingAttachment: PendingAttachment = {
			...attempt.approval,
			port: host.port,
			browserId: host.browserId,
			...(pid !== undefined ? { daemonPid: pid } : {}),
			...(existingTarget !== undefined ? { existingTarget } : {}),
		};
		const base: SharedSessionRecord = prev ?? { daemonOnly: true, owners };
		writeSessionMarker(path, { ...base, owners, pendingAttachment });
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

function readConfirmationData(
	proc: RunProcessResult,
	response: unknown,
): Record<string, unknown> | undefined {
	if (proc.spill?.hasStructuredData === true && isRecord(proc.spill.structuredData)) {
		return proc.spill.structuredData;
	}
	return readResponseData(response);
}

function isNoPendingConfirmation(response: unknown): boolean {
	return (
		isRecord(response) && response.success === false && response.error === "No pending confirmation"
	);
}

async function settleSharedAttachmentApproval(options: {
	readonly path: string;
	readonly record: SharedSessionRecord;
	readonly pending: PendingAttachment;
	readonly proc: RunProcessResult;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const { path, record, pending, proc, sessionName, cwd, env } = options;
	const response = parseJsonSafe(proc.stdout);
	const base = clearPendingAttachment(record);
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
	const replay = data.result;
	// Native confirm replays the original command ID, independent of the ID in its argv.
	if (data.confirmed !== true || !isRecord(replay) || replay.id !== pending.id) {
		return;
	}
	await applyApprovedAttachment({
		path,
		record: base,
		pending,
		tabData: readResponseData(replay),
		sessionName,
		cwd,
		env,
	});
}

async function applyApprovedAttachment(options: {
	readonly path: string;
	readonly record: SharedSessionRecord;
	readonly pending: PendingAttachment;
	readonly tabData: Record<string, unknown> | undefined;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
	const { path, record, pending, tabData, sessionName, cwd, env } = options;
	const nextApproval = readAttachmentApproval(tabData);
	if (nextApproval !== undefined) {
		writeSessionMarker(path, { ...record, pendingAttachment: { ...pending, ...nextApproval } });
		return;
	}
	const targetId = tabData?.targetId;
	if (typeof targetId !== "string" || targetId.length === 0) {
		writeSessionMarker(path, record);
		return;
	}
	if ((await verifyBrowserEndpoint(pending)) !== "match") {
		throw new Error("Shared browser endpoint changed while tab attachment was awaiting approval.");
	}
	const prev = record.port !== undefined ? record : undefined;
	await persistAttachedMarker({
		path,
		legacy: path,
		host: pending,
		owners: record.owners,
		targetId,
		ownedTargetIds: resolveNextOwnedTargets(
			isSameHost(prev, pending) ? prev : undefined,
			pending.existingTarget,
			targetId,
		),
		sessionName,
		cwd,
		env,
	});
}

/** Correlate a native approval with an internal tab attachment, not an arbitrary approved command. */
export async function runSharedAttachmentConfirmation<
	T extends { readonly proc: RunProcessResult },
>(options: {
	readonly sessionName: string;
	readonly confirmationId: string | undefined;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly run: (forceJson?: boolean) => Promise<T>;
}): Promise<T> {
	const { sessionName, confirmationId, cwd, env, run } = options;
	const path = markerPath(getSharedProfilesRoot(env), sessionName);
	return withProfileLock(`${path}.lock`, async () => {
		const { record, expired } = await readLiveAttachmentRecord({ path, sessionName, cwd, env });
		const pending = record?.pendingAttachment;
		if (expired) {
			throw new Error("The shared-tab approval expired. Retry the browser command.");
		}
		if (record === undefined || pending === undefined) {
			return run();
		}
		if (pending.id !== confirmationId) {
			throw new Error(`Resolve the outstanding shared-tab approval using ID "${pending.id}".`);
		}
		const result = await run(true);
		await settleSharedAttachmentApproval({
			path,
			record,
			pending,
			proc: result.proc,
			sessionName,
			cwd,
			env,
		});
		return result;
	});
}
