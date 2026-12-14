import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { type BrowserEndpoint, CDP_PROBE_TIMEOUT_MS } from "./browser-cdp.js";
import { getSharedProfilesRoot } from "./config.js";
import { authMarkerPath, headedHoldMarkerPath, hostMarkerPath } from "./direct-browser.js";
import { probeProcess } from "./process-identity.js";
import { withSessionLock } from "./profile-lock.js";
import { isSameHost } from "./shared-session.js";
import {
	type AttachedSessionRecord,
	getOwnedTargets,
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

function holdsHost(record: SharedSessionRecord, endpoint: BrowserEndpoint | undefined): boolean {
	if (record.port === undefined) {
		return true;
	}
	return endpoint === undefined || isSameHost(record, endpoint);
}

function recordLiveSessionTargets(
	record: SharedSessionRecord,
	endpoint: BrowserEndpoint | undefined,
	liveTargets: Set<string>,
): boolean {
	if (!holdsHost(record, endpoint)) {
		return false;
	}
	if (record.port !== undefined) {
		for (const id of getOwnedTargets(record)) {
			liveTargets.add(id);
		}
		if (hasText(record.targetId)) {
			liveTargets.add(record.targetId);
		}
	}
	return true;
}

export interface ReapCallbacks {
	readonly closeRecordedTarget: (
		record: AttachedSessionRecord,
	) => Promise<{ readonly closed: boolean }>;
	readonly closeTargetViaCdp: (port: number, targetId: string) => Promise<unknown>;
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

async function reapSingleDeadMarker(options: {
	readonly filePath: string;
	readonly sessionName: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly callbacks: ReapCallbacks;
}): Promise<{
	readonly status: "reaped" | "live" | "kept";
	readonly record?: SharedSessionRecord;
}> {
	const { filePath, sessionName, cwd, env, callbacks } = options;
	return withSessionLock(`${filePath}.lock`, async () => {
		const current = readSessionMarker(filePath);
		if (current === undefined) {
			return { status: "reaped" };
		}
		if (hasLiveSessionOwner(current)) {
			return { status: "live", record: current };
		}
		if (current.port !== undefined && !(await callbacks.closeRecordedTarget(current)).closed) {
			return { status: "kept", record: current };
		}
		const alive = (await callbacks.readActiveDaemonPid(sessionName, cwd, env)) !== undefined;
		if (alive && !(await callbacks.disconnectDaemon(sessionName, cwd, env)).closed) {
			return { status: "kept", record: current };
		}
		rmSync(filePath, { force: true });
		return { status: "reaped" };
	});
}

async function pruneExtraBlankTabs(
	endpoint: BrowserEndpoint,
	liveOwnedTargets: ReadonlySet<string>,
	closeTargetViaCdp: ReapCallbacks["closeTargetViaCdp"],
): Promise<void> {
	try {
		const pages = await listPageTargets(endpoint.port);
		const unownedBlanks = pages.filter(
			(page) => page.url === "about:blank" && !liveOwnedTargets.has(page.id),
		);
		// Keep 1 sentinel about:blank tab so headless Chrome stays alive while reaping.
		for (const extra of unownedBlanks.slice(1)) {
			await closeTargetViaCdp(endpoint.port, extra.id);
		}
	} catch {
		// Best-effort cleanup; ignore non-fatal CDP listing failures.
	}
}

export interface ReapSummary {
	readonly liveOwnersForHost: number;
	readonly reapedCount: number;
	readonly unreapedCount: number;
}

async function processDeadMarker(options: {
	readonly filePath: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly endpoint: BrowserEndpoint | undefined;
	readonly callbacks: ReapCallbacks;
	readonly liveOwnedTargets: Set<string>;
}): Promise<"reaped" | "live" | "kept"> {
	const sessionName = basename(options.filePath, ".json");
	try {
		const outcome = await reapSingleDeadMarker({
			filePath: options.filePath,
			sessionName,
			cwd: options.cwd,
			env: options.env,
			callbacks: options.callbacks,
		});
		if (outcome.status === "live" && outcome.record !== undefined) {
			return recordLiveSessionTargets(outcome.record, options.endpoint, options.liveOwnedTargets)
				? "live"
				: "reaped";
		}
		return outcome.status;
	} catch {
		return "kept";
	}
}

export async function reapDeadTabsAndPruneBlanks(options: {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly endpoint?: BrowserEndpoint;
	readonly callbacks: ReapCallbacks;
}): Promise<ReapSummary> {
	let liveOwnersForHost = 0;
	let reapedCount = 0;
	let unreapedCount = 0;
	const liveOwnedTargets = new Set<string>();

	for (const filePath of listTabMarkerFiles(options.env)) {
		const record = readSessionMarker(filePath);
		if (record === undefined) {
			continue;
		}
		if (hasLiveSessionOwner(record)) {
			if (recordLiveSessionTargets(record, options.endpoint, liveOwnedTargets)) {
				liveOwnersForHost += 1;
			}
			continue;
		}
		const status = await processDeadMarker({
			filePath,
			cwd: options.cwd,
			env: options.env,
			endpoint: options.endpoint,
			callbacks: options.callbacks,
			liveOwnedTargets,
		});
		if (status === "reaped") {
			reapedCount += 1;
		} else if (status === "live") {
			liveOwnersForHost += 1;
		} else {
			unreapedCount += 1;
		}
	}

	if (options.endpoint !== undefined) {
		await pruneExtraBlankTabs(
			options.endpoint,
			liveOwnedTargets,
			options.callbacks.closeTargetViaCdp,
		);
	}
	return { liveOwnersForHost, reapedCount, unreapedCount };
}

export function countLiveOwnersReadOnly(
	env: NodeJS.ProcessEnv,
	endpoint: BrowserEndpoint | undefined,
): number {
	let count = 0;
	for (const filePath of listTabMarkerFiles(env)) {
		const record = readSessionMarker(filePath);
		if (record !== undefined && hasLiveSessionOwner(record) && holdsHost(record, endpoint)) {
			count += 1;
		}
	}
	return count;
}

export function hasHostArtifacts(profileDir: string): boolean {
	return (
		existsSync(hostMarkerPath(profileDir)) || existsSync(join(profileDir, "DevToolsActivePort"))
	);
}

export async function hasHeadedOrDebugHold(
	profileDir: string,
	env: NodeJS.ProcessEnv,
	readLiveAuth: (path: string) => Promise<unknown>,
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
