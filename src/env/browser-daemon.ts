import { isRecord } from "../portable/schemas.js";
import { parseJsonSafe, readResponseData } from "../portable/tab-sync.js";
import { run, type Machine } from "./browser-process.js";
import { join } from "./files.js";
import { boundedDiagnostic, cliFailureDetail, configFlags, verify } from "./host-profile.js";
import { isNotFoundError } from "./locks.js";
import type { Marker, Pending } from "./markers.js";

async function sessionInfo(
	machine: Machine,
	session: string,
	namespace?: string,
	configPath?: string,
): Promise<Record<string, unknown> | undefined> {
	const flags = configFlags(configPath);
	if (namespace !== undefined) {
		flags.push("--namespace", namespace);
	}
	const info = await run(
		machine,
		[...flags, "--session", session, "--json", "session", "info"],
		5000,
	);
	if (info.aborted || info.timedOut || info.spawnError !== undefined || info.exitCode === null) {
		throw new Error("Browser daemon check inconclusive. Retry the command.");
	}
	const envelope = parseJsonSafe(info.stdout);
	const data = readResponseData(envelope);
	if (info.exitCode === 0 && typeof data?.["active"] === "boolean") {
		return data;
	}
	const diagnostic = isRecord(envelope)
		? [envelope["code"], envelope["error"], envelope["message"]]
		: [info.stdout];
	const message = [...diagnostic, info.stderr]
		.filter((value) => typeof value === "string")
		.join("\n");
	return /\b(?:session|daemon)[ _-](?:is[ _-])?(?:not[ _-](?:running|found|active)|absent|inactive|missing|gone)\b|\bno (?:active |running )?(?:daemon|session)\b/iu.test(
		message,
	)
		? { active: false }
		: undefined;
}

export async function sessionActive(
	machine: Machine,
	session: string,
	namespace?: string,
	configPath?: string,
): Promise<boolean | undefined> {
	const info = await sessionInfo(machine, session, namespace, configPath);
	return typeof info?.["active"] === "boolean" ? info["active"] : undefined;
}

interface DaemonPidEntry {
	readonly pid: number;
	readonly path: string;
}

async function readDaemonPidEntry(
	machine: Machine,
	session: string,
	namespace: string | undefined,
	configPath: string | undefined,
): Promise<DaemonPidEntry | undefined> {
	const { env, context } = machine;
	const data = await sessionInfo(machine, session, namespace, configPath);
	if (data?.["active"] === false) {
		return undefined;
	}
	if (
		data?.["active"] !== true ||
		typeof data["pid"] !== "number" ||
		typeof data["socketDir"] !== "string"
	) {
		throw new Error("Browser daemon check inconclusive. Retry the command.");
	}
	const path = await join(env, context, data["socketDir"], session + ".pid");
	const file = await env.readTextFile(path, context);
	if (!file.ok) {
		if (isNotFoundError(file.error.code)) {
			return undefined;
		}
		throw new Error("Browser PID check inconclusive. Retry the command.");
	}
	const raw = file.value.trim();
	if (!/^\d+$/u.test(raw)) {
		return undefined;
	}
	const pid = Number(raw);
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid !== data["pid"]) {
		return undefined;
	}
	return { pid, path };
}

async function daemonPidStamp(
	machine: Machine,
	entry: DaemonPidEntry,
): Promise<string | undefined> {
	const { env, context } = machine;
	const stamp = await env.fileInfo(entry.path, context);
	if (!stamp.ok) {
		if (isNotFoundError(stamp.error.code)) {
			return undefined;
		}
		throw new Error("Browser daemon timestamp check inconclusive. Retry the command.");
	}
	if (stamp.value.mtimeMs === undefined) {
		return undefined;
	}
	return String(stamp.value.mtimeMs) + ":" + String(stamp.value.size);
}

export async function daemonIdentity(
	machine: Machine,
	marker: Marker,
): Promise<Pick<Pending, "daemonPid" | "daemonStamp" | "port" | "browserId"> | undefined> {
	const { sessionName, endpoint } = marker;
	if (endpoint !== undefined) {
		const status = await verify(machine, endpoint);
		if (status === "inconclusive") {
			throw new Error("Browser confirmation check inconclusive. Retry the command.");
		}
		if (status !== "match") {
			return undefined;
		}
	}
	const entry = await readDaemonPidEntry(machine, sessionName, marker.namespace, marker.configPath);
	if (entry === undefined) {
		return undefined;
	}
	const stamp = await daemonPidStamp(machine, entry);
	if (stamp === undefined) {
		return undefined;
	}
	const url = endpoint !== undefined ? new URL(endpoint) : undefined;
	return {
		daemonPid: entry.pid,
		daemonStamp: stamp,
		...(url ? { port: Number(url.port), browserId: url.pathname } : {}),
	};
}

export async function daemonLiveStamp(
	machine: Machine,
	sessionName: string,
	namespace?: string,
	configPath?: string,
): Promise<string | undefined> {
	const entry = await readDaemonPidEntry(machine, sessionName, namespace, configPath);
	if (entry === undefined) {
		return undefined;
	}
	const stamp = await daemonPidStamp(machine, entry);
	return stamp === undefined ? undefined : String(entry.pid) + ":" + stamp;
}

export async function closeDaemon(
	machine: Machine,
	session: string,
	namespace?: string,
	configPath?: string,
): Promise<void> {
	const flags: string[] = [];
	if (namespace !== undefined) {
		flags.push("--namespace", namespace);
	}
	if (configPath !== undefined) {
		flags.push("--config", configPath);
	}
	flags.push("--session", session);
	const proc = await run(machine, [...flags, "--json", "close"], 5000);
	const envelope = parseJsonSafe(proc.stdout);
	const data = readResponseData(envelope);
	if (proc.aborted) {
		throw new Error("Browser daemon did not close: aborted.");
	}
	if (proc.timedOut) {
		throw new Error("Browser daemon did not close: timed out after 5000ms.");
	}
	if (proc.spawnError !== undefined) {
		throw new Error(`Browser daemon did not close: ${boundedDiagnostic(proc.spawnError)}`);
	}
	if (data?.["confirmation_required"] === true) {
		throw new Error("Browser daemon did not close: confirmation required.");
	}
	const failed = proc.exitCode !== 0 || (isRecord(envelope) && envelope["success"] === false);
	if (failed && (await sessionActive(machine, session, namespace, configPath)) !== false) {
		const detail = cliFailureDetail(proc, envelope);
		throw new Error(
			detail === undefined
				? "Browser daemon did not close."
				: `Browser daemon did not close: ${detail}`,
		);
	}
}

export async function ownsEndpoint(
	machine: Machine,
	session: string,
	endpoint: string,
	configPath?: string,
): Promise<boolean> {
	const proc = await run(
		machine,
		[...configFlags(configPath), "--session", session, "--json", "get", "cdp-url"],
		5000,
	);
	const data = readResponseData(parseJsonSafe(proc.stdout));
	const url = data?.["cdpUrl"] ?? data?.["url"];
	if (
		proc.aborted ||
		proc.timedOut ||
		proc.spawnError !== undefined ||
		proc.exitCode !== 0 ||
		typeof url !== "string" ||
		url.length === 0
	) {
		throw new Error("Shared browser ownership check was inconclusive. Retry the call.");
	}
	return url === endpoint;
}
