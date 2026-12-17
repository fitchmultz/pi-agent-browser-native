import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { sep } from "node:path";
import { type BrowserEndpoint, verifyBrowserEndpoint } from "./browser-cdp.js";
import { resolveNativePath } from "./config.js";
import type { RunProcessResult } from "./process.js";
import { matchesAgentBrowserDaemonProcess } from "./process-identity.js";
import { resolveUpstreamNamespace } from "./upstream-launch-flags.js";
import {
	type AttachedSessionRecord,
	type Approval,
	type ApprovalAttachment,
	getOwnedTargets,
	parseProcessJson,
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
function daemonInventoryDir(cwd: string, env: NodeJS.ProcessEnv): string {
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
	const component = resolveUpstreamNamespace(env, cwd, home)
		.replace(/([^\p{Alphabetic}\p{Number}])[^\p{Alphabetic}\p{Number}]*/gu, (_run, first: string) =>
			first === "_" ? "_" : "-",
		)
		.replace(/^[-_]|[-_]$/gu, "");
	const namespace = Array.from(component, (char) => char.toLowerCase()).join("");
	const directory = namespace.length > 0 ? [base, "namespaces", namespace, "run"].join(sep) : base;
	return resolveNativePath(directory, cwd);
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

/** Read the local PID sidecar without dispatching anything to the daemon. */
export async function readActiveDaemonPid(
	sessionName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
	const pid = readDaemonPidFile(sessionName, cwd, env);
	return pid !== undefined && (await matchesAgentBrowserDaemonProcess(pid, env)) ? pid : undefined;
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
	const pid = await readActiveDaemonPid(options.sessionName, options.cwd, options.env);
	const record: AttachedSessionRecord = {
		...(pid !== undefined ? { pid } : {}),
		port: options.host.port,
		browserId: options.host.browserId,
		...(options.host.profileDir !== undefined ? { profileDir: options.host.profileDir } : {}),
		...(options.host.hostSession !== undefined ? { hostSession: options.host.hostSession } : {}),
		owners: options.owners,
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
export async function readLiveAttachmentRecord(
	options: RootCommandContext,
): Promise<{ readonly record: SharedSessionRecord | undefined; readonly expired: boolean }> {
	const { path, sessionName, cwd, env } = options;
	const stored = readSessionMarker(path);
	const pending = stored?.pendingApproval;
	if (stored === undefined || pending === undefined) {
		return { record: stored, expired: false };
	}
	const pid = await readActiveDaemonPid(sessionName, cwd, env);
	if (pid !== undefined && pid === pending.daemonPid) {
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
	const { prev, owners, host, existingTarget, attempt } = options;
	if ("approval" in attempt) {
		const attachment: ApprovalAttachment = {
			port: host.port,
			browserId: host.browserId,
			...(host.profileDir !== undefined ? { profileDir: host.profileDir } : {}),
			...(host.hostSession !== undefined ? { hostSession: host.hostSession } : {}),
			...(existingTarget !== undefined ? { existingTarget } : {}),
		};
		const record: SharedSessionRecord = prev ?? { daemonOnly: true, owners };
		await recordPendingApproval({
			...options,
			record: { ...record, owners },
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
	await persistAttachedMarker({
		path,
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
