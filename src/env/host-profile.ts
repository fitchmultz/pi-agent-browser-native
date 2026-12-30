import {
	assertIsolatedProfileDirPath,
	canonicalProfileDirectoryName,
	type BrowserConfig,
} from "../portable/config-shared.js";
import { nonEmptyString } from "../portable/config-sources.js";
import type { BrowserFetcher } from "../portable/env-types.js";
import { isRecord } from "../portable/schemas.js";
import { redactText } from "../portable/redact.js";
import { readResponseData } from "../portable/tab-sync.js";
import { sanitizeDisplayText, sliceUtf8Head } from "../portable/text.js";
import { combineSignals, type Machine } from "./browser-process.js";
import { join, resolveTargetPath, targetHome, unwrap } from "./files.js";
import { isNotFoundError } from "./locks.js";
import { hash } from "./markers.js";

const DEVTOOLS_PORT = "DevToolsActivePort";
const CDP_CLOSE_STATUSES = new Set([404, 410]);
export interface Host {
	readonly profileDir: string;
	readonly session: string;
	readonly config: BrowserConfig;
}
function parentPath(path: string): { readonly parent: string; readonly name: string } | undefined {
	const trimmed = path.replace(/[\\/]+$/u, "");
	if (trimmed.length === 0) {
		return undefined;
	}
	const match = /^(.*?)([\\/])([^\\/]+)$/u.exec(trimmed);
	if (!match) {
		return undefined;
	}
	const [, prefix = "", separator = "/", name = ""] = match;
	if (name.length === 0) {
		return undefined;
	}
	let parent = prefix;
	if (prefix.length === 0) {
		parent = separator;
	} else if (/^[A-Za-z]:$/u.test(prefix)) {
		parent = prefix + separator;
	}
	return { parent, name };
}
async function canonicalMachinePath(machine: Machine, absolute: string): Promise<string> {
	const { env, context } = machine;
	if (!env.canonicalPath) {
		return absolute;
	}
	const suffix: string[] = [];
	let candidate = absolute;
	while (true) {
		const canonical = await env.canonicalPath(candidate, context);
		context.abortSignal?.throwIfAborted();
		if (canonical.ok) {
			if (canonical.value.length === 0) {
				throw new Error("Browser profile canonical path is empty.");
			}
			if (suffix.length === 0) {
				return canonical.value;
			}
			return await join(env, context, canonical.value, ...suffix);
		}
		if (!isNotFoundError(canonical.error.code)) {
			throw new Error(canonical.error.message);
		}
		const next = parentPath(candidate);
		if (next === undefined) {
			break;
		}
		suffix.unshift(next.name);
		candidate = next.parent;
	}
	return absolute;
}
export async function assertIsolatedProfilePath(machine: Machine, absolute: string): Promise<void> {
	const canonical = await canonicalMachinePath(machine, absolute);
	assertIsolatedProfileDirPath(absolute, canonical);
}
export async function hostFor(
	machine: Machine,
	root: string,
	config: BrowserConfig,
	profile?: string,
): Promise<Host> {
	const { env, context, cwd } = machine;
	const sharedProfileDir =
		profile === undefined ? nonEmptyString(config.sharedProfileDir) : undefined;
	const home =
		sharedProfileDir?.startsWith("~") === true
			? await targetHome(env, context, machine.homeDir, machine.envVars)
			: undefined;
	const rawProfileDir =
		profile === undefined
			? (sharedProfileDir ?? (await join(env, context, root, "profile")))
			: await join(env, context, root, "profiles", canonicalProfileDirectoryName(profile));
	const absolute = await resolveTargetPath(env, context, cwd, rawProfileDir, home);
	const canonical = await canonicalMachinePath(machine, absolute);
	assertIsolatedProfileDirPath(absolute, canonical);
	return {
		profileDir: absolute,
		session: "pi-shared-browser-" + hash(canonical + ":" + env.id),
		config,
	};
}
function endpointUrl(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const url = URL.parse(value);
	if (!url || url.port === "" || !/^\/devtools\/browser\/[\w-]+$/u.test(url.pathname)) {
		return undefined;
	}
	const port = Number(url.port);
	if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
		return undefined;
	}
	const normalized = "ws://127.0.0.1:" + url.port + url.pathname;
	return value === normalized ? normalized : undefined;
}
export async function readEndpoint(
	machine: Machine,
	profileDir: string,
): Promise<string | undefined> {
	const { env, context } = machine;
	const file = await env.readTextFile(await join(env, context, profileDir, DEVTOOLS_PORT), context);
	if (!file.ok) {
		if (isNotFoundError(file.error.code)) {
			return undefined;
		}
		throw new Error(file.error.message);
	}
	const lines = file.value.trim().split(/\r?\n/u);
	const [port, id] = lines;
	if (lines.length < 2 || port === undefined || id === undefined || !/^\d+$/u.test(port)) {
		return undefined;
	}
	return endpointUrl("ws://127.0.0.1:" + port + id);
}
export async function removeActivePort(machine: Machine, profileDir: string): Promise<void> {
	const { env, context } = machine;
	const path = await join(env, context, profileDir, DEVTOOLS_PORT);
	unwrap(await env.remove(path, { force: true }, context));
}
export async function request(
	fetcher: BrowserFetcher,
	endpoint: string,
	path: string,
	abortSignal?: AbortSignal,
): Promise<Response> {
	if (endpointUrl(endpoint) === undefined) {
		throw new Error("Invalid local CDP endpoint.");
	}
	abortSignal?.throwIfAborted();
	const base = "http://127.0.0.1:" + new URL(endpoint).port;
	const signal = combineSignals(AbortSignal.timeout(1500), abortSignal);
	const result = await fetcher(base + "/json/" + path, {
		redirect: "error",
		...(signal ? { signal } : {}),
	});
	if (!result.ok) {
		await result.body?.cancel();
		throw new Error("CDP probe failed.");
	}
	return result;
}
export async function closeTarget(
	fetcher: BrowserFetcher,
	endpoint: string,
	id: string,
	abortSignal?: AbortSignal,
): Promise<void> {
	if (endpointUrl(endpoint) === undefined) {
		throw new Error("Invalid local CDP endpoint.");
	}
	abortSignal?.throwIfAborted();
	const base = "http://127.0.0.1:" + new URL(endpoint).port;
	const signal = combineSignals(AbortSignal.timeout(1500), abortSignal);
	const result = await fetcher(base + "/json/close/" + encodeURIComponent(id), {
		redirect: "error",
		...(signal ? { signal } : {}),
	});
	await result.body?.cancel();
	if (!result.ok && !CDP_CLOSE_STATUSES.has(result.status)) {
		throw new Error("CDP close failed.");
	}
}
export async function verify(
	machine: Machine,
	endpoint: string,
): Promise<"match" | "mismatch" | "dead" | "inconclusive"> {
	try {
		machine.context.abortSignal?.throwIfAborted();
		if (!machine.fetcher) {
			return "inconclusive";
		}
		const info: unknown = await (
			await request(machine.fetcher, endpoint, "version", machine.context.abortSignal)
		).json();
		machine.context.abortSignal?.throwIfAborted();
		const url = isRecord(info) ? endpointUrl(info["webSocketDebuggerUrl"]) : undefined;
		if (url === undefined) {
			return "inconclusive";
		}
		return url === endpoint ? "match" : "mismatch";
	} catch (error) {
		machine.context.abortSignal?.throwIfAborted();
		const cause = error instanceof Error ? error.cause : undefined;
		const refused =
			(isRecord(cause) && cause["code"] === "ECONNREFUSED") ||
			(isRecord(error) && error["code"] === "ECONNREFUSED");
		return refused ? "dead" : "inconclusive";
	}
}

const CLI_DIAGNOSTIC_LIMIT = 240;
export function boundedDiagnostic(text: string): string {
	const safe = redactText(sanitizeDisplayText(text, true).toWellFormed());
	return Buffer.byteLength(safe) > CLI_DIAGNOSTIC_LIMIT
		? sliceUtf8Head(safe, CLI_DIAGNOSTIC_LIMIT - Buffer.byteLength("…")) + "…"
		: safe;
}
export function cliFailureDetail(
	proc: {
		readonly spawnError?: string;
		readonly stderr: string;
		readonly stdout: string;
	},
	envelope: unknown,
): string | undefined {
	const parts: string[] = [];
	const pushText = (value: unknown): void => {
		if (typeof value === "string" && value.trim().length > 0) {
			parts.push(value.trim());
		}
	};
	if (proc.spawnError !== undefined) {
		parts.push(proc.spawnError);
	}
	if (isRecord(envelope)) {
		pushText(envelope["error"]);
		pushText(envelope["message"]);
		pushText(envelope["code"]);
	}
	const data = readResponseData(envelope);
	if (isRecord(data)) {
		pushText(data["error"]);
		pushText(data["message"]);
		pushText(data["code"]);
	}
	if (parts.length === 0) {
		const stderr = proc.stderr.trim();
		const tail = stderr.length > 0 ? stderr : proc.stdout.trim();
		if (tail.length > 0) {
			parts.push(tail);
		}
	}
	return parts.length > 0 ? boundedDiagnostic(parts.join(" · ")) : undefined;
}
export function configFlags(configPath: string | undefined): string[] {
	return configPath === undefined ? [] : ["--config", configPath];
}
export function launchFailed(
	proc: {
		readonly aborted: boolean;
		readonly timedOut: boolean;
		readonly spawnError?: string;
		readonly exitCode: number | null;
	},
	envelope: unknown,
): boolean {
	return (
		proc.aborted ||
		proc.timedOut ||
		proc.spawnError !== undefined ||
		proc.exitCode !== 0 ||
		(isRecord(envelope) &&
			(envelope["success"] === false || envelope["confirmation_required"] === true)) ||
		readResponseData(envelope)?.["confirmation_required"] === true
	);
}
