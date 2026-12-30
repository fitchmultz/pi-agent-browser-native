import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isRecord } from "../../../src/portable/schemas.js";
import { parseBrowserEndpoint, type BrowserEndpoint } from "./browser-cdp.js";
import { inspectProfileBrowserProcess } from "./process-identity.js";
import { daemonInventory, inventoryEnv } from "./session.js";

interface ProcessMarkerRecord {
	readonly pid: number;
	readonly creationTime?: string;
	readonly executablePath?: string;
	readonly endpoint?: BrowserEndpoint;
	readonly launchedAt?: number;
}

export type VerifiedMarker = ProcessMarkerRecord & {
	readonly identity: "match";
	readonly creationTime: string;
};
type LiveMarker = VerifiedMarker | (ProcessMarkerRecord & { readonly identity: "unknown" });

export const authMarkerPath = (profileDir: string): string => join(profileDir, ".pi-auth.json");
export const hostMarkerPath = (profileDir: string): string => join(profileDir, ".pi-host.json");
export const headedHoldMarkerPath = (profileDir: string): string =>
	join(profileDir, ".pi-headed-hold.json");

function parseProcessMarkerRecord(raw: unknown): ProcessMarkerRecord | undefined {
	if (
		!isRecord(raw) ||
		typeof raw["pid"] !== "number" ||
		!Number.isSafeInteger(raw["pid"]) ||
		raw["pid"] <= 0
	) {
		return undefined;
	}
	const endpoint = parseBrowserEndpoint(raw["port"], raw["browserId"]);
	const { creationTime, executablePath, launchedAt } = raw;
	return {
		pid: raw["pid"],
		...(typeof creationTime === "string" && creationTime.length > 0 ? { creationTime } : {}),
		...(endpoint !== undefined ? { endpoint } : {}),
		...(typeof executablePath === "string" ? { executablePath } : {}),
		...(typeof launchedAt === "number" && Number.isFinite(launchedAt) && launchedAt > 0
			? { launchedAt }
			: {}),
	};
}

const isEnoent = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

export function readProcessMarker(path: string): ProcessMarkerRecord | undefined {
	try {
		const record = parseProcessMarkerRecord(JSON.parse(readFileSync(path, "utf8")));
		if (record !== undefined) {
			return record;
		}
		throw new Error("Invalid process marker");
	} catch (error) {
		if (isEnoent(error)) {
			return undefined;
		}
		throw new Error(`Cannot verify shared browser process marker ${path}.`, { cause: error });
	}
}

export function readRecordedHostEndpoint(profileDir: string): BrowserEndpoint | null | undefined {
	const marker = readProcessMarker(hostMarkerPath(profileDir));
	return marker === undefined ? undefined : (marker.endpoint ?? null);
}

export async function readLiveProcessMarker(
	path: string,
	options?: { readonly pruneStale?: boolean; readonly env?: NodeJS.ProcessEnv },
): Promise<LiveMarker | undefined> {
	const record = readProcessMarker(path);
	if (record === undefined) {
		return undefined;
	}
	const ownership = await inspectProfileBrowserProcess(record, dirname(path), options?.env);
	switch (ownership.kind) {
		case "match":
			return { ...record, identity: "match", creationTime: ownership.creationTime };
		case "unknown":
			return { ...record, identity: "unknown" };
		case "dead":
		case "mismatch":
			if (options?.pruneStale !== false) {
				rmSync(path, { force: true });
			}
			return undefined;
	}
}

export function unverifiedMarkerError(path: string, pid: number): Error {
	return new Error(
		`Cannot use shared browser profile ${dirname(path)}: ${basename(path)} points to PID ${pid}, but its process identity could not be verified. Quit the browser using this profile, then retry.`,
	);
}

export async function readVerifiedProcessMarker(
	path: string,
	env?: NodeJS.ProcessEnv,
): Promise<VerifiedMarker | undefined> {
	const marker = await readLiveProcessMarker(path, env !== undefined ? { env } : undefined);
	if (marker?.identity === "unknown") {
		throw unverifiedMarkerError(path, marker.pid);
	}
	return marker;
}

function writeJsonFileAtomic(path: string, data: unknown): void {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

export function writeProcessMarker(path: string, record: ProcessMarkerRecord): void {
	const { pid, creationTime, executablePath, launchedAt, endpoint } = record;
	writeJsonFileAtomic(path, {
		pid,
		creationTime,
		executablePath,
		...(launchedAt !== undefined ? { launchedAt } : {}),
		...endpoint,
	});
}

export function writeHeadedHold(
	profileDir: string,
	endpoint: BrowserEndpoint,
	pid: number | undefined,
): void {
	writeJsonFileAtomic(headedHoldMarkerPath(profileDir), { ...endpoint, pid });
}

const delegatedPath = (profileDir: string): string => join(profileDir, ".pi-delegated.json");

export function recordDelegatedHost(profileDir: string, cwd: string, env: NodeJS.ProcessEnv): void {
	writeJsonFileAtomic(delegatedPath(profileDir), { ...daemonInventory(cwd, env), profileDir });
}

export function readDelegatedEnv(
	profileDir: string,
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | undefined {
	const path = delegatedPath(profileDir);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (isEnoent(error)) {
			// A legacy delegated sign-in window only recorded the headed hold.
			return existsSync(join(profileDir, "DevToolsActivePort")) ||
				existsSync(headedHoldMarkerPath(profileDir))
				? env
				: undefined;
		}
		throw new Error(`Cannot read delegated browser metadata ${path}.`, { cause: error });
	}
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch (error) {
		throw new Error(`Malformed delegated browser metadata ${path}.`, { cause: error });
	}
	if (!isRecord(data) || (data["profileDir"] !== undefined && data["profileDir"] !== profileDir)) {
		return undefined;
	}
	return typeof data["socketDir"] === "string" && typeof data["namespace"] === "string"
		? inventoryEnv({ socketDir: data["socketDir"], namespace: data["namespace"] }, env)
		: undefined;
}

export function clearDelegatedHost(profileDir: string): void {
	rmSync(delegatedPath(profileDir), { force: true });
}

export function readMarkerMtimeMs(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}
