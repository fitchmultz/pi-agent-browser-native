import { addAbortListener } from "node:events";
import { nonEmptyString, parseCommand } from "../../../src/portable/config-sources.js";

interface PendingSecretLookup {
	readonly controller: AbortController;
	readonly subscribers: Set<() => void>;
	readonly result: Promise<string | undefined>;
}

let commandSecretCache = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();
let pendingSecretLookups = new WeakMap<NodeJS.ProcessEnv, Map<string, PendingSecretLookup>>();

function getEnvSecretCache<T>(
	caches: WeakMap<NodeJS.ProcessEnv, Map<string, T>>,
	env: NodeJS.ProcessEnv,
): Map<string, T> {
	let cache = caches.get(env);
	if (cache === undefined) {
		cache = new Map<string, T>();
		caches.set(env, cache);
	}
	return cache;
}

export function isUncachedCommandSecret(
	configured: string | undefined,
	env: NodeJS.ProcessEnv,
): boolean {
	const command = parseCommand(configured?.trim() ?? "");
	return (
		command !== undefined && command !== "" && commandSecretCache.get(env)?.has(command) !== true
	);
}

function cacheSecret(
	cache: Map<string, string>,
	command: string,
	stdout: string,
): string | undefined {
	const value = nonEmptyString(stdout);
	if (value !== undefined) {
		cache.set(command, value);
	}
	return value;
}

export function resolveCommandSecret(
	command: string,
	env: NodeJS.ProcessEnv,
	run: () => string,
): string | undefined {
	const cache = getEnvSecretCache(commandSecretCache, env);
	try {
		return cache.get(command) ?? cacheSecret(cache, command, run());
	} catch {
		return undefined;
	}
}

type RunSecretCommand = (signal: AbortSignal) => Promise<string>;

function startSecretLookup(
	command: string,
	cache: Map<string, string>,
	pending: Map<string, PendingSecretLookup>,
	run: RunSecretCommand,
): PendingSecretLookup {
	const controller = new AbortController();
	const result = run(controller.signal)
		.then((stdout) => (controller.signal.aborted ? undefined : cacheSecret(cache, command, stdout)))
		.catch(() => undefined)
		.finally(() => {
			// An immediate retry may already own the slot after the last subscriber aborted.
			if (pending.get(command)?.controller === controller) {
				pending.delete(command);
			}
		});
	const lookup = { controller, result, subscribers: new Set<() => void>() };
	pending.set(command, lookup);
	return lookup;
}

async function subscribeToSecret(
	lookup: PendingSecretLookup,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const aborted = Promise.withResolvers<never>();
	const onAbort = (): void => {
		aborted.reject(new Error("Secret resolution aborted.", { cause: signal?.reason }));
		lookup.subscribers.delete(onAbort);
		if (lookup.subscribers.size === 0) {
			lookup.controller.abort();
		}
	};
	lookup.subscribers.add(onAbort);
	const listener = signal && addAbortListener(signal, onAbort);
	try {
		return await Promise.race([lookup.result, aborted.promise]);
	} finally {
		listener?.[Symbol.dispose]();
		lookup.subscribers.delete(onAbort);
	}
}

export function resolveCommandSecretAsync(
	command: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
	run: RunSecretCommand,
): Promise<string | undefined> {
	const cache = getEnvSecretCache(commandSecretCache, env);
	const cached = cache.get(command);
	if (cached !== undefined) {
		return Promise.resolve(cached);
	}
	const pending = getEnvSecretCache(pendingSecretLookups, env);
	const current = pending.get(command);
	const lookup =
		current && !current.controller.signal.aborted
			? current
			: startSecretLookup(command, cache, pending, run);
	return subscribeToSecret(lookup, signal);
}

export function clearSecretCache(): void {
	commandSecretCache = new WeakMap();
	pendingSecretLookups = new WeakMap();
}
