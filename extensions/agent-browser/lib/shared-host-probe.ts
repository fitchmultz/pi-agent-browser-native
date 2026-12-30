import { readFileSync } from "node:fs";
import { isRecord } from "../../../src/portable/schemas.js";
import { parseJsonSafe } from "../../../src/portable/tab-sync.js";
import {
	type BrowserEndpoint,
	parseBrowserEndpoint,
	readBrowserEndpoint,
	readBrowserEndpointCandidate,
	sameBrowserEndpoint,
	verifyBrowserEndpoint,
} from "./browser-cdp.js";
import {
	authMarkerPath,
	headedHoldMarkerPath,
	hostMarkerPath,
	readLiveProcessMarker,
	readProcessMarker,
	readRecordedHostEndpoint,
} from "./browser-profile-markers.js";
import { probeProcess } from "./process-observation.js";

type ProfileProbe =
	| { readonly kind: "match"; readonly endpoint: BrowserEndpoint }
	| { readonly kind: "absent" | "mismatch" }
	| { readonly kind: "inconclusive"; readonly error?: string };

export async function probeProfileEndpoint(
	profileDir: string,
	options: { readonly signal?: AbortSignal; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<ProfileProbe> {
	options.signal?.throwIfAborted();
	const endpoint = readBrowserEndpointCandidate(profileDir);
	if (endpoint === "unreadable") {
		return { kind: "inconclusive" };
	}
	try {
		if (endpoint === undefined) {
			const host = await readUnprunedProcessMarker(hostMarkerPath(profileDir), options.env);
			options.signal?.throwIfAborted();
			return { kind: host === undefined ? "absent" : "inconclusive" };
		}
		const recorded = readRecordedHostEndpoint(profileDir);
		if (recorded === null || (recorded !== undefined && !sameBrowserEndpoint(recorded, endpoint))) {
			return { kind: "mismatch" };
		}
	} catch (error) {
		options.signal?.throwIfAborted();
		return { kind: "inconclusive", error: error instanceof Error ? error.message : String(error) };
	}
	const kind = await verifyBrowserEndpoint(endpoint, options.signal);
	options.signal?.throwIfAborted();
	return kind === "match" ? { kind, endpoint } : { kind };
}

export async function verifiedProfileEndpoint(
	profileDir: string,
	signal?: AbortSignal,
	env?: NodeJS.ProcessEnv,
): Promise<BrowserEndpoint | undefined> {
	const result = await probeProfileEndpoint(profileDir, {
		...(signal !== undefined ? { signal } : {}),
		...(env !== undefined ? { env } : {}),
	});
	return result.kind === "match" ? result.endpoint : undefined;
}

/** Verify the profile's live or recorded host endpoint actually matches a released tab's host. */
export function matchesExpectedHost(
	profileDir: string,
	liveEndpoint: BrowserEndpoint | undefined,
	expectedEndpoints: readonly BrowserEndpoint[],
): boolean {
	if (liveEndpoint !== undefined) {
		return expectedEndpoints.some((expected) => sameBrowserEndpoint(expected, liveEndpoint));
	}
	const recorded = readRecordedHostEndpoint(profileDir);
	if (recorded === null) {
		return false;
	}
	const endpoint = recorded ?? readBrowserEndpoint(profileDir);
	return (
		endpoint !== undefined &&
		expectedEndpoints.some((expected) => sameBrowserEndpoint(expected, endpoint))
	);
}

function matchesHeldPid(profileDir: string, pid: number): boolean {
	const direct = readProcessMarker(hostMarkerPath(profileDir));
	return (direct === undefined || direct.pid === pid) && probeProcess(pid) !== "dead";
}

/** A null hold means its generation could not be verified, so reaping must leave it alone. */
export function readGenerationHold(
	profileDir: string,
	readEndpoint: () => BrowserEndpoint | undefined,
): { readonly markerPath: string; readonly pid?: number } | null | undefined {
	const path = headedHoldMarkerPath(profileDir);
	try {
		const raw = readFileSync(path, "utf8").trim();
		if (raw.length === 0) {
			return { markerPath: path };
		}
		const data = parseJsonSafe(raw);
		if (!isRecord(data)) {
			return null;
		}
		const endpoint = parseBrowserEndpoint(data["port"], data["browserId"]);
		const { pid } = data;
		if (
			endpoint === undefined ||
			(pid !== undefined && (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0))
		) {
			return null;
		}
		if (typeof pid === "number" && !matchesHeldPid(profileDir, pid)) {
			return undefined;
		}
		const current = readEndpoint();
		return current !== undefined && sameBrowserEndpoint(endpoint, current)
			? { markerPath: path, ...(typeof pid === "number" ? { pid } : {}) }
			: undefined;
	} catch (error) {
		return isMissingFile(error) ? undefined : null;
	}
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function hasGenerationHold(profileDir: string): boolean {
	return readGenerationHold(profileDir, () => readBrowserEndpoint(profileDir)) !== undefined;
}

const readUnprunedProcessMarker = (path: string, env: NodeJS.ProcessEnv = process.env) =>
	readLiveProcessMarker(path, { pruneStale: false, env });

export async function hasHeadedOrDebugHold(
	profileDir: string,
	env: NodeJS.ProcessEnv,
	readLiveAuth: (
		path: string,
		env: NodeJS.ProcessEnv,
	) => Promise<unknown> = readUnprunedProcessMarker,
): Promise<boolean> {
	if (env["PI_AGENT_BROWSER_KEEP_HOST"] === "1" || hasGenerationHold(profileDir)) {
		return true;
	}
	try {
		return (await readLiveAuth(authMarkerPath(profileDir), env)) !== undefined;
	} catch (error) {
		return !isMissingFile(error);
	}
}
