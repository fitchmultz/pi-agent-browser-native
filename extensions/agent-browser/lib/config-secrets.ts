import { addAbortListener } from "node:events";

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

function nonEmptyString(raw: string | undefined): string | undefined {
	const value = raw?.trim();
	return value === "" ? undefined : value;
}

type SecretDescriptor =
	| { readonly kind: "value"; readonly value: string | undefined }
	| { readonly kind: "command"; readonly command: string };

function parseEnvVarReference(configured: string): string | undefined {
	if (!configured.startsWith("${")) {
		return nonEmptyString(configured.slice(1));
	}
	return configured.endsWith("}") ? nonEmptyString(configured.slice(2, -1)) : undefined;
}

function parseCommand(trimmed: string): string | undefined {
	return trimmed.startsWith("!") ? trimmed.slice(1).trim() : undefined;
}

export function resolveSecretDescriptor(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv,
): SecretDescriptor {
	const trimmed = configured?.trim();
	if (trimmed === undefined || trimmed === "") {
		return { kind: "value", value: nonEmptyString(env[fallbackEnvName]) };
	}
	if (trimmed.startsWith("$")) {
		const name = parseEnvVarReference(trimmed);
		return { kind: "value", value: name === undefined ? undefined : nonEmptyString(env[name]) };
	}
	const command = parseCommand(trimmed);
	if (command !== undefined) {
		return command.length > 0 ? { kind: "command", command } : { kind: "value", value: undefined };
	}
	return { kind: "value", value: trimmed };
}

/** Check whether a configured secret or fallback env var is present without executing `!command`. */
export function hasConfiguredSecretSource(
	configured: string | undefined,
	fallbackEnvName: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const descriptor = resolveSecretDescriptor(configured, fallbackEnvName, env);
	return descriptor.kind === "command" || descriptor.value !== undefined;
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
