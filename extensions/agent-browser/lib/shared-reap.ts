import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import {
	type BrowserEndpoint,
	CDP_PROBE_TIMEOUT_MS,
	parseBrowserEndpoint,
	readBrowserEndpoint,
} from "./browser-cdp.js";
import { getSharedProfilesRoot } from "./config.js";
import {
	authMarkerPath,
	headedHoldMarkerPath,
	readLiveProcessMarker,
	readRecordedHostEndpoint,
	stopSharedHostLocked,
} from "./direct-browser.js";
import { probeProcess } from "./process-identity.js";
import { withProfileLock, withSessionLock } from "./profile-lock.js";
import {
	type AttachedSessionRecord,
	readSessionMarker,
	type SharedSessionRecord,
} from "./tab-sync.js";

export interface PageTargetInfo {
	readonly id: string;
	readonly url?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasText(value: string | undefined): value is string {
	return value !== undefined && value.length > 0;
}

export async function listPageTargets(port: number): Promise<PageTargetInfo[]> {
	const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
		signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new Error(`Cannot list shared browser targets: HTTP ${res.status}`);
	}
	const targets: unknown = await res.json();
	if (!Array.isArray(targets)) {
		throw new Error("Invalid shared browser target list.");
	}
	const pages: PageTargetInfo[] = [];
	for (const target of targets) {
		if (isRecord(target) && target.type === "page" && typeof target.id === "string") {
			pages.push({
				id: target.id,
				...(typeof target.url === "string" ? { url: target.url } : {}),
			});
		}
	}
	return pages;
}

export function hasLiveSessionOwner(record: SharedSessionRecord): boolean {
	return record.owners.some((pid) => probeProcess(pid) !== "dead");
}

function listTabMarkerFiles(env: NodeJS.ProcessEnv): readonly string[] {
	const tabsDir = join(getSharedProfilesRoot(env), ".pi-tabs");
	if (!existsSync(tabsDir)) {
		return [];
	}
	try {
		return readdirSync(tabsDir)
			.filter((entry) => entry.endsWith(".json"))
			.map((entry) => join(tabsDir, entry));
	} catch {
		return [];
	}
}

function matchesHostIdentity(
	target: { readonly port: number; readonly browserId?: string; readonly profileDir?: string },
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): boolean {
	if (endpoint !== undefined) {
		return target.port === endpoint.port && target.browserId === endpoint.browserId;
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
	) => Promise<{ readonly closed: boolean }>;
	readonly readActiveDaemonPid: (
		sessionName: string,
		cwd: string,
		env: NodeJS.ProcessEnv,
	) => Promise<number | undefined>;
	readonly disconnectDaemon: (
		sessionName: string,
		cwd: string,
		env: NodeJS.ProcessEnv,
	) => Promise<{ readonly closed: boolean }>;
}

type DeadMarkerOutcome =
	| { readonly status: "reaped"; readonly record?: SharedSessionRecord }
	| { readonly status: "kept"; readonly record?: SharedSessionRecord }
	| { readonly status: "live" };

async function reapSingleDeadMarker(options: {
	readonly filePath: string;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly callbacks: ReapCallbacks;
}): Promise<DeadMarkerOutcome> {
	const { filePath, sessionName, cwd, env, callbacks } = options;
	return withSessionLock(`${filePath}.lock`, async () => {
		const current = readSessionMarker(filePath);
		if (current === undefined) {
			return { status: "reaped" };
		}
		if (hasLiveSessionOwner(current)) {
			return { status: "live" };
		}
		if (current.port !== undefined && !(await callbacks.closeRecordedTarget(current)).closed) {
			return { status: "kept", record: current };
		}
		const alive = (await callbacks.readActiveDaemonPid(sessionName, cwd, env)) !== undefined;
		if (alive && !(await callbacks.disconnectDaemon(sessionName, cwd, env)).closed) {
			return { status: "kept", record: current };
		}
		rmSync(filePath, { force: true });
		return { status: "reaped", record: current };
	});
}

export interface ReapSummary {
	readonly reapedRecords: readonly AttachedSessionRecord[];
	readonly unreapedRecords: readonly SharedSessionRecord[];
	readonly hasUnknownUnreaped: boolean;
}

async function processDeadMarker(options: {
	readonly filePath: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly callbacks: ReapCallbacks;
}): Promise<DeadMarkerOutcome> {
	const sessionName = basename(options.filePath, ".json");
	try {
		return await reapSingleDeadMarker({
			filePath: options.filePath,
			sessionName,
			cwd: options.cwd,
			env: options.env,
			callbacks: options.callbacks,
		});
	} catch {
		return { status: "kept" };
	}
}

export async function reapDeadTabMarkers(options: {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly callbacks: ReapCallbacks;
}): Promise<ReapSummary> {
	const reapedRecords: AttachedSessionRecord[] = [];
	const unreapedRecords: SharedSessionRecord[] = [];
	let hasUnknownUnreaped = false;

	for (const filePath of listTabMarkerFiles(options.env)) {
		const record = readSessionMarker(filePath);
		if (record === undefined || hasLiveSessionOwner(record)) {
			continue;
		}
		const outcome = await processDeadMarker({
			filePath,
			cwd: options.cwd,
			env: options.env,
			callbacks: options.callbacks,
		});
		if (outcome.status === "reaped") {
			if (outcome.record?.port !== undefined) {
				reapedRecords.push(outcome.record);
			}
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

export function countLiveOwnersReadOnly(
	env: NodeJS.ProcessEnv,
	profileDir: string,
	endpoint: BrowserEndpoint | undefined,
): number {
	let count = 0;
	for (const filePath of listTabMarkerFiles(env)) {
		const record = readSessionMarker(filePath);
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

export interface StopHostCandidate {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly expectedEndpoints: readonly BrowserEndpoint[];
}

function resolveRecordHostTarget(
	record: AttachedSessionRecord,
	fallback: { readonly profileDir: string; readonly hostSession: string } | undefined,
): { readonly profileDir: string; readonly hostSession: string } | undefined {
	if (hasText(record.profileDir) && hasText(record.hostSession)) {
		return { profileDir: record.profileDir, hostSession: record.hostSession };
	}
	return fallback;
}

/** Resolve unique candidate hosts owned by the released or reaped attached session records. */
export function collectStopHostCandidates(
	releasedRecords: readonly AttachedSessionRecord[],
	fallback?: { readonly profileDir: string; readonly hostSession: string },
): StopHostCandidate[] {
	const byProfile = new Map<
		string,
		{ readonly hostSession: string; readonly expectedEndpoints: BrowserEndpoint[] }
	>();
	for (const record of releasedRecords) {
		const expected = parseBrowserEndpoint(record.port, record.browserId);
		const target = expected === undefined ? undefined : resolveRecordHostTarget(record, fallback);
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

function sameEndpoint(a: BrowserEndpoint, b: BrowserEndpoint): boolean {
	return a.port === b.port && a.browserId === b.browserId;
}

/** Verify the profile's live or recorded host endpoint actually matches a released tab's host. */
export function matchesExpectedHost(
	profileDir: string,
	liveEndpoint: BrowserEndpoint | undefined,
	expectedEndpoints: readonly BrowserEndpoint[],
): boolean {
	if (liveEndpoint !== undefined) {
		return expectedEndpoints.some((expected) => sameEndpoint(expected, liveEndpoint));
	}
	const recorded = readRecordedHostEndpoint(profileDir);
	if (recorded === null) {
		return false;
	}
	const endpoint = recorded ?? readBrowserEndpoint(profileDir);
	return (
		endpoint !== undefined && expectedEndpoints.some((expected) => sameEndpoint(expected, endpoint))
	);
}

const readAuthHold = (path: string) => readLiveProcessMarker(path, { pruneStale: false });

export async function hasHeadedOrDebugHold(
	profileDir: string,
	env: NodeJS.ProcessEnv,
	readLiveAuth: (path: string) => Promise<unknown> = readAuthHold,
): Promise<boolean> {
	if (env.PI_AGENT_BROWSER_KEEP_HOST === "1" || existsSync(headedHoldMarkerPath(profileDir))) {
		return true;
	}
	try {
		return (await readLiveAuth(authMarkerPath(profileDir))) !== undefined;
	} catch {
		return true;
	}
}

async function stopUnusedHostLocked(options: {
	readonly candidate: StopHostCandidate;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly verifiedProfileEndpoint: (profileDir: string) => Promise<BrowserEndpoint | undefined>;
}): Promise<boolean> {
	const { candidate, cwd, env, verifiedProfileEndpoint } = options;
	const { profileDir, hostSession, expectedEndpoints } = candidate;
	if (await hasHeadedOrDebugHold(profileDir, env)) {
		return false;
	}
	const liveEndpoint = await verifiedProfileEndpoint(profileDir);
	if (!matchesExpectedHost(profileDir, liveEndpoint, expectedEndpoints)) {
		return false;
	}
	if (countLiveOwnersReadOnly(env, profileDir, liveEndpoint) > 0) {
		return false;
	}
	await stopSharedHostLocked({ profileDir, hostSession, cwd, env });
	return true;
}

async function tryStopCandidateHost(options: {
	readonly candidate: StopHostCandidate;
	readonly reap: ReapSummary;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly verifiedProfileEndpoint: (profileDir: string) => Promise<BrowserEndpoint | undefined>;
}): Promise<boolean> {
	const { candidate, reap, cwd, env, verifiedProfileEndpoint } = options;
	const { profileDir, expectedEndpoints } = candidate;
	const endpoint = await verifiedProfileEndpoint(profileDir);
	if (
		!matchesExpectedHost(profileDir, endpoint, expectedEndpoints) ||
		hasUnreapedHostOwner(reap, profileDir, endpoint) ||
		countLiveOwnersReadOnly(env, profileDir, endpoint) > 0 ||
		(await hasHeadedOrDebugHold(profileDir, env))
	) {
		return false;
	}
	try {
		return await withProfileLock(`${profileDir}.lock`, () =>
			stopUnusedHostLocked({ candidate, cwd, env, verifiedProfileEndpoint }),
		);
	} catch {
		return false;
	}
}

export async function maybeStopUnusedSharedHost(options: {
	readonly releasedRecord: AttachedSessionRecord | undefined;
	readonly fallback?: { readonly profileDir: string; readonly hostSession: string };
	readonly excludeProfileDir?: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly callbacks: ReapCallbacks;
	readonly verifiedProfileEndpoint: (profileDir: string) => Promise<BrowserEndpoint | undefined>;
}): Promise<boolean> {
	const {
		releasedRecord,
		fallback,
		excludeProfileDir,
		cwd,
		env,
		callbacks,
		verifiedProfileEndpoint,
	} = options;
	const reap = await reapDeadTabMarkers({ cwd, env, callbacks });
	const releasedRecords = [
		...(releasedRecord !== undefined ? [releasedRecord] : []),
		...reap.reapedRecords,
	];
	if (releasedRecords.length === 0) {
		return false;
	}
	const candidates = collectStopHostCandidates(releasedRecords, fallback).filter(
		(candidate) => candidate.profileDir !== excludeProfileDir,
	);
	let stoppedAny = false;
	for (const candidate of candidates) {
		if (await tryStopCandidateHost({ candidate, reap, cwd, env, verifiedProfileEndpoint })) {
			stoppedAny = true;
		}
	}
	return stoppedAny;
}
