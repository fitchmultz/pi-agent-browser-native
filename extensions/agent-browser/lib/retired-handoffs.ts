import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { removeFileQuietly } from "./atomic-write.js";
import { getSharedProfilesRoot } from "./config-layers.js";
import { getLocalMachineId, isLocalMachine } from "./machine-id.js";
import { isValidPid } from "./session-identity.js";
import { isRecord } from "../../../src/portable/schemas.js";

const RETIRED_DIR_NAME = ".pi-retired-handoffs";

interface RetiredHandoffRecord {
	readonly instanceId: string;
	readonly markerPath: string;
	readonly sessionId: string;
	readonly ownerPid: number;
	readonly machineId: string;
	readonly createdAt: number;
}

function retiredHandoffsDir(env: NodeJS.ProcessEnv): string {
	return join(getSharedProfilesRoot(env), RETIRED_DIR_NAME);
}

function retiredHandoffKey(instanceId: string, markerPath: string): string {
	return createHash("sha256")
		.update(`${instanceId}\0${resolve(markerPath)}`)
		.digest("hex");
}

function retiredHandoffPath(
	instanceId: string,
	markerPath: string,
	env: NodeJS.ProcessEnv,
): string {
	return join(retiredHandoffsDir(env), `${retiredHandoffKey(instanceId, markerPath)}.json`);
}

function isPidConfirmedDead(pid: number): boolean {
	if (!isValidPid(pid)) {
		return true;
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return isRecord(error) && error["code"] === "ESRCH";
	}
}

function parseRetiredHandoff(raw: string): RetiredHandoffRecord | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (
		!isRecord(parsed) ||
		typeof parsed["instanceId"] !== "string" ||
		parsed["instanceId"].length === 0 ||
		typeof parsed["markerPath"] !== "string" ||
		parsed["markerPath"].length === 0 ||
		typeof parsed["sessionId"] !== "string" ||
		typeof parsed["ownerPid"] !== "number" ||
		typeof parsed["machineId"] !== "string" ||
		typeof parsed["createdAt"] !== "number"
	) {
		return undefined;
	}
	return {
		instanceId: parsed["instanceId"],
		markerPath: parsed["markerPath"],
		sessionId: parsed["sessionId"],
		ownerPid: parsed["ownerPid"],
		machineId: parsed["machineId"],
		createdAt: parsed["createdAt"],
	};
}

function readRetiredRecord(filePath: string): RetiredHandoffRecord | undefined {
	try {
		return parseRetiredHandoff(readFileSync(filePath, "utf8"));
	} catch {
		return undefined;
	}
}

function tryRemoveEmptyDir(dir: string): void {
	try {
		rmdirSync(dir);
	} catch {
		// Non-empty or already removed.
	}
}

function isStaleRetiredRecord(record: RetiredHandoffRecord, env: NodeJS.ProcessEnv): boolean {
	return (
		!isLocalMachine(record, env) ||
		isPidConfirmedDead(record.ownerPid) ||
		!existsSync(record.markerPath)
	);
}

function scanRetiredHandoffs(
	env: NodeJS.ProcessEnv,
	visit?: (record: RetiredHandoffRecord) => void,
): void {
	const dir = retiredHandoffsDir(env);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	let pruned = entries.length === 0;
	for (const entry of entries) {
		if (!entry.endsWith(".json")) {
			continue;
		}
		const filePath = join(dir, entry);
		const record = readRetiredRecord(filePath);
		if (record === undefined || isStaleRetiredRecord(record, env)) {
			removeFileQuietly(filePath);
			pruned = true;
		} else {
			visit?.(record);
		}
	}
	if (pruned) {
		tryRemoveEmptyDir(dir);
	}
}

/**
 * Atomically publish a lock-free retirement marker for a contended reload/handoff so a fresh
 * replacement worker process sharing the live owner PID can adopt or release the session marker.
 */
export function recordRetiredHandoff(options: {
	readonly instanceId: string;
	readonly markerPath: string;
	readonly sessionId: string;
	readonly ownerPid: number;
	readonly env: NodeJS.ProcessEnv;
}): void {
	const dir = retiredHandoffsDir(options.env);
	const resolvedMarker = resolve(options.markerPath);
	const target = retiredHandoffPath(options.instanceId, resolvedMarker, options.env);
	const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
	const record: RetiredHandoffRecord = {
		instanceId: options.instanceId,
		markerPath: resolvedMarker,
		sessionId: options.sessionId,
		ownerPid: options.ownerPid,
		machineId: getLocalMachineId(options.env),
		createdAt: Date.now(),
	};
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
		renameSync(temp, target);
	} catch {
		removeFileQuietly(temp);
	}
	scanRetiredHandoffs(options.env);
}

function findRetiredHandoff(
	instanceId: string,
	markerPath: string,
	env: NodeJS.ProcessEnv,
): RetiredHandoffRecord | undefined {
	const filePath = retiredHandoffPath(instanceId, markerPath, env);
	const record = readRetiredRecord(filePath);
	if (record === undefined) {
		return undefined;
	}
	if (isStaleRetiredRecord(record, env)) {
		removeFileQuietly(filePath);
		tryRemoveEmptyDir(retiredHandoffsDir(env));
		return undefined;
	}
	return record.instanceId === instanceId && record.markerPath === resolve(markerPath)
		? record
		: undefined;
}

export function isRetiredHandoff(
	instanceId: string | undefined,
	markerPath: string | undefined,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
): boolean {
	if (instanceId === undefined || markerPath === undefined) {
		return false;
	}
	const record = findRetiredHandoff(instanceId, markerPath, env);
	return record !== undefined && (sessionId === undefined || record.sessionId === sessionId);
}

export interface RetiredClaimScope {
	readonly env: NodeJS.ProcessEnv;
	readonly lookup?: (instanceId: string) => RetiredHandoffRecord | undefined;
}

export function retiredClaimScope(env: NodeJS.ProcessEnv, location?: string): RetiredClaimScope {
	if (location === undefined) {
		return { env };
	}
	const records = new Map<string, RetiredHandoffRecord | undefined>();
	let hasDirectory: boolean | undefined;
	return {
		env,
		lookup(instanceId) {
			hasDirectory ??= existsSync(retiredHandoffsDir(env));
			if (!hasDirectory) {
				return;
			}
			if (!records.has(instanceId)) {
				records.set(instanceId, findRetiredHandoff(instanceId, location, env));
			}
			return records.get(instanceId);
		},
	};
}

export function isClaimHandoff(
	claim: { readonly handoff?: boolean; readonly instanceId?: string; readonly sessionId: string },
	scope: RetiredClaimScope,
): boolean {
	return (
		claim.handoff === true ||
		(claim.instanceId !== undefined &&
			scope.lookup?.(claim.instanceId)?.sessionId === claim.sessionId)
	);
}

export function isSharedHandoff(
	claim: {
		readonly handoff?: boolean;
		readonly instanceId?: string;
		readonly sessionId: string;
		readonly machineId?: string;
	},
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	location?: string,
): boolean {
	return (
		claim.sessionId === sessionId &&
		isLocalMachine(claim, env) &&
		isClaimHandoff(claim, retiredClaimScope(env, location))
	);
}

export function clearRetiredHandoffsForIds(
	instanceIds: Iterable<string | undefined>,
	markerPath: string,
	env: NodeJS.ProcessEnv,
): void {
	let cleared = false;
	for (const id of instanceIds) {
		if (id !== undefined) {
			removeFileQuietly(retiredHandoffPath(id, markerPath, env));
			cleared = true;
		}
	}
	if (cleared) {
		tryRemoveEmptyDir(retiredHandoffsDir(env));
	}
}

/**
 * Return resolved marker paths that have a live local retirement marker for `sessionId`,
 * pruning stale entries for dead PIDs or vanished markers along the way.
 */
export function retiredMarkerPathsForSession(
	sessionId: string,
	env: NodeJS.ProcessEnv,
): ReadonlySet<string> {
	const matched = new Set<string>();
	scanRetiredHandoffs(env, (record) => {
		if (record.sessionId === sessionId) {
			matched.add(record.markerPath);
		}
	});
	return matched;
}
