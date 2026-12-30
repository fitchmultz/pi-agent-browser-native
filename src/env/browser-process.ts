import type {
	BrowserProcessResult,
	BrowserProcessRunOptions,
	BrowserMachineCapabilities,
	DurableExecutionEnv,
	DurableContext,
} from "../portable/env-types.js";
import {
	DEFAULT_TIMEOUT_MS,
	parseProcessJson,
	resolveWatchdogTimeoutMs,
} from "../portable/tab-sync.js";
import type { ParsedArgv } from "../portable/argv.js";
import { isRecord, type BrowserToolArgs } from "../portable/schemas.js";

export interface Machine extends BrowserMachineCapabilities {
	readonly env: DurableExecutionEnv;
	readonly cwd: string;
	readonly context: DurableContext;
}
export interface BrowserCall {
	readonly machine: Machine;
	readonly parsed: ParsedArgv;
	readonly params: BrowserToolArgs;
	readonly rootId: string;
}
export function combineSignals(
	...signals: readonly (AbortSignal | undefined)[]
): AbortSignal | undefined {
	const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (active.length === 0) {
		return undefined;
	}
	if (active.length === 1) {
		return active[0];
	}
	return AbortSignal.any(active);
}
export function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new Error("The browser operation was aborted.", { cause: signal.reason });
}
function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted === true) {
		throw abortReason(signal);
	}
}
export function throwIfProcessAborted(context: DurableContext, aborted: boolean): void {
	context.abortSignal?.throwIfAborted();
	if (aborted) {
		throw new Error("The browser operation was aborted.");
	}
}
export function isAbortFailure(error: unknown): boolean {
	if (!isRecord(error)) {
		return false;
	}
	const { code, message, name } = error;
	return (
		code === "aborted" ||
		code === "AbortError" ||
		code === "ABORT_ERR" ||
		name === "AbortError" ||
		(code === undefined && typeof message === "string" && /^abort(?:ed)?\b/iu.test(message))
	);
}
const contextRoots = new WeakMap<DurableContext, DurableContext>();
export function withContextSignal(
	original: DurableContext,
	abortSignal: AbortSignal | undefined,
): DurableContext {
	const root = contextRoots.get(original) ?? original;
	if (root.abortSignal === abortSignal) {
		return root;
	}
	if (original.abortSignal === abortSignal) {
		return original;
	}
	// Proxy a fresh facade so frozen contexts never violate the non-configurable Proxy get invariant,
	// while forwarding other reads and bound methods to the root context (preserving private fields).
	const facade: DurableContext = { abortSignal };
	Object.setPrototypeOf(facade, root);
	const methods = new Map<PropertyKey, { source: unknown; bound: unknown }>();
	const proxy = new Proxy(facade, {
		get(_target, prop): unknown {
			if (prop === "abortSignal") {
				return abortSignal;
			}
			const value: unknown = Reflect.get(root, prop, root);
			if (typeof value !== "function") {
				return value;
			}
			const cached = methods.get(prop);
			if (cached?.source === value) {
				return cached.bound;
			}
			const bound: unknown = value.bind(root);
			methods.set(prop, { source: value, bound });
			return bound;
		},
	});
	contextRoots.set(proxy, root);
	return proxy;
}
export function withSignal(machine: Machine, abortSignal: AbortSignal | undefined): Machine {
	if (machine.context.abortSignal === abortSignal) {
		return machine;
	}
	return { ...machine, context: withContextSignal(machine.context, abortSignal) };
}
export function withLockMachine(
	machine: Machine,
	...signals: readonly (AbortSignal | undefined)[]
): Machine {
	return withSignal(machine, combineSignals(machine.context.abortSignal, ...signals));
}
export function cleanupMachine(machine: Machine, lockSignal?: AbortSignal): Machine {
	// Ignore caller cancellation during cleanup, but never outlive a held lock.
	return {
		...withSignal(machine, lockSignal),
		...(machine.cleanupFetcher ? { fetcher: machine.cleanupFetcher } : {}),
		...(machine.cleanupRunner ? { processRunner: machine.cleanupRunner } : {}),
	};
}
const RUNNER_HINT =
	"Supply a BrowserProcessRunner with supportsStdin: true for batch or eval --stdin.";
const NO_STDIN = "This ExecutionEnv does not support ShellExecOptions.stdin. " + RUNNER_HINT;
const PROBE_TIMEOUT = "ExecutionEnv stdin probe timed out. " + RUNNER_HINT;
const STDIN_PROBE_TOKEN = "pi-agent-browser-stdin-probe";
const stdinSupportCache = new WeakMap<DurableExecutionEnv, boolean>();
const stdinProbeInFlight = new WeakMap<DurableExecutionEnv, Map<string, Promise<boolean>>>();

function hasDaemonInfo(
	env: unknown,
): env is { connection: { info: (signal?: AbortSignal) => unknown } } {
	return (
		isRecord(env) && isRecord(env["connection"]) && typeof env["connection"]["info"] === "function"
	);
}

async function daemonSupportsStdin({ env, context }: Machine): Promise<boolean | undefined> {
	if (!hasDaemonInfo(env)) {
		return undefined;
	}
	// Connection.info tracks the live daemon, including reconnects and upgrades.
	const signal = context.abortSignal;
	let info: unknown;
	try {
		info = await env.connection.info(signal);
	} catch (error) {
		signal?.throwIfAborted();
		throw error;
	}
	signal?.throwIfAborted();
	if (isRecord(info)) {
		if (Array.isArray(info["features"])) {
			return info["features"].includes("execStdin");
		}
		if (typeof info["protocol"] === "number") {
			return false;
		}
	}
	return undefined;
}

async function isWindowsTarget({ env, cwd, context }: Machine): Promise<boolean> {
	if (env.os !== undefined) {
		return env.os === "win32";
	}
	const resolved = await env.absolutePath(cwd, context);
	return /^(?:[a-z]:[\\/]|\\\\)/iu.test(resolved.ok ? resolved.value : cwd);
}

async function probeStdin(machine: Machine, timeoutMs: number): Promise<boolean> {
	async function probe(argv: string[]): Promise<BrowserProcessResult> {
		const result = await exec(machine, {
			argv,
			cwd: machine.cwd,
			timeoutMs,
			stdin: `${STDIN_PROBE_TOKEN}\n`,
		});
		if (result.aborted) {
			throw new Error("Aborted while probing ExecutionEnv stdin support.");
		}
		if (result.timedOut) {
			throw new Error(PROBE_TIMEOUT);
		}
		return result;
	}
	const windows = await isWindowsTarget(machine);
	let result = await probe(windows ? ["findstr", "^"] : ["cat"]);
	if (result.spawnError !== undefined && !/stdin/iu.test(result.spawnError)) {
		const cwdExists = await machine.env.exists(machine.cwd, machine.context);
		if (cwdExists.ok && !cwdExists.value) {
			throw new Error(result.spawnError);
		}
		if (!windows) {
			result = await probe(["/bin/sh", "-c", 'IFS= read -r line && printf "%s\\n" "$line" || :']);
		}
	}
	if (
		windows &&
		result.spawnError === undefined &&
		result.exitCode === 1 &&
		result.stdout === "" &&
		result.stderr === ""
	) {
		// findstr reports no matching lines on empty stdin.
		stdinSupportCache.set(machine.env, false);
		return false;
	}
	if (result.spawnError !== undefined || result.exitCode !== 0) {
		const reason = result.spawnError ?? `exit code ${String(result.exitCode)}`;
		throw new Error(`ExecutionEnv stdin probe failed: ${reason}. ${RUNNER_HINT}`);
	}
	const supported = result.stdout.trim() === STDIN_PROBE_TOKEN;
	stdinSupportCache.set(machine.env, supported);
	return supported;
}

async function sharedStdinProbe(machine: Machine, timeoutMs: number): Promise<boolean> {
	const { env, context } = machine;
	const waitSignal = context.abortSignal;
	throwIfAborted(waitSignal);
	const cached = stdinSupportCache.get(env);
	if (cached !== undefined) {
		return cached;
	}
	const probeTimeoutMs = Math.max(DEFAULT_TIMEOUT_MS, timeoutMs);
	const key = `${probeTimeoutMs}\0${machine.cwd}`;
	let inFlight = stdinProbeInFlight.get(env);
	let pending = inFlight?.get(key);
	if (!pending) {
		if (!inFlight) {
			inFlight = new Map();
			stdinProbeInFlight.set(env, inFlight);
		}
		const bucket = inFlight;
		// Only share probes with the same working directory and watchdog budget.
		pending = Promise.resolve()
			.then(() => probeStdin(withSignal(machine, undefined), probeTimeoutMs))
			.finally(() => {
				bucket.delete(key);
				if (bucket.size === 0) {
					stdinProbeInFlight.delete(env);
				}
			});
		void pending.catch(() => undefined);
		bucket.set(key, pending);
	}
	if (!waitSignal) {
		return pending;
	}
	const wait = Promise.withResolvers<never>();
	const onAbort = () => wait.reject(abortReason(waitSignal));
	if (waitSignal.aborted) {
		onAbort();
	} else {
		waitSignal.addEventListener("abort", onAbort, { once: true });
	}
	try {
		return await Promise.race([pending, wait.promise]);
	} finally {
		waitSignal.removeEventListener("abort", onAbort);
	}
}

export async function requireStdin(
	machine: Machine,
	stdin: string | undefined,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<void> {
	if (stdin === undefined) {
		return;
	}
	const callerSignal = machine.context.abortSignal;
	throwIfAborted(callerSignal);
	const { processRunner, env } = machine;
	if (processRunner !== undefined) {
		if (processRunner.supportsStdin !== true) {
			throw new Error("The selected process runner does not support stdin. " + RUNNER_HINT);
		}
		return;
	}
	if (!env.exec) {
		throw new Error("Supply a BrowserProcessRunner or an ExecutionEnv with exec.");
	}
	if (env.supportsStdin === true) {
		return;
	}
	if (env.supportsStdin === false) {
		throw new Error(NO_STDIN);
	}
	const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
	const deadline = combineSignals(callerSignal, timeoutSignal);
	const deadlineMachine = withSignal(machine, deadline);
	try {
		if ((await daemonSupportsStdin(deadlineMachine)) === false) {
			throw new Error(
				"The pi-env daemon lacks the execStdin feature. Update the daemon or supply a BrowserProcessRunner with supportsStdin: true.",
			);
		}
		// Even a capable daemon can be paired with a client that ignores options.stdin.
		if (!(await sharedStdinProbe(deadlineMachine, timeoutMs))) {
			throw new Error(NO_STDIN);
		}
	} catch (error) {
		throwIfAborted(callerSignal);
		if (timeoutSignal.aborted) {
			throw new Error(PROBE_TIMEOUT, { cause: error });
		}
		throw error;
	}
}
export async function exec(
	machine: Machine,
	options: BrowserProcessRunOptions,
): Promise<BrowserProcessResult> {
	const { env, context } = machine;
	if (!env.exec) {
		throw new Error("Supply a BrowserProcessRunner or an ExecutionEnv with exec.");
	}
	let stdout = "",
		stderr = "";
	const response = await env.exec(
		options.argv,
		{
			cwd: options.cwd,
			...(options.env ? { env: options.env } : {}),
			timeout: options.timeoutMs / 1000,
			...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
			onOutput: (chunk, _ctx, info) => {
				if (info?.stream === "stderr") {
					stderr += chunk;
				} else {
					stdout += chunk;
				}
			},
		},
		context,
	);
	if (!response.ok) {
		const timedOut = response.error.code === "timeout";
		const aborted = context.abortSignal?.aborted === true || isAbortFailure(response.error);
		return {
			stdout,
			stderr,
			exitCode: null,
			timedOut,
			aborted,
			...(timedOut || aborted ? {} : { spawnError: response.error.message }),
		};
	}
	return {
		stdout: streamedOutput(response.value.stdout, stdout),
		stderr: streamedOutput(response.value.stderr, stderr),
		exitCode: response.value.exitCode,
		timedOut: false,
		aborted: false,
	};
}
function streamedOutput(returned: string | undefined, streamed: string): string {
	return returned === undefined || returned.length === 0 ? streamed : returned;
}
export async function run(
	machine: Machine,
	args: readonly string[],
	timeoutMs: number,
	stdin?: string,
	defaults: Record<string, string> = {},
): Promise<BrowserProcessResult> {
	await requireStdin(machine, stdin, timeoutMs);
	const signal = machine.context.abortSignal;
	signal?.throwIfAborted();
	const env: Record<string, string> = { ...defaults };
	for (const [key, value] of Object.entries(machine.envVars ?? {})) {
		if (value !== undefined) {
			env[key] = value;
		}
	}
	const options = {
		argv: ["agent-browser", ...args],
		cwd: machine.cwd,
		env,
		timeoutMs,
		...(stdin !== undefined ? { stdin } : {}),
		...(signal ? { signal } : {}),
	};
	const runner = machine.processRunner;
	if (runner) {
		return runner.run(machine.env, options, machine.context);
	}
	return exec(machine, options);
}
const invokedResults = new WeakSet<BrowserProcessResult>();
export async function invoke(
	call: BrowserCall,
	flags: readonly string[],
	idle: boolean,
): Promise<BrowserProcessResult> {
	const { parsed, params, machine } = call;
	const plain = parsed.isInspection || parsed.isStatelessLocal;
	const defaults: Record<string, string> = {};
	if (!plain && !parsed.explicitHeaded && parsed.explicitBackground !== false) {
		defaults["AGENT_BROWSER_BACKGROUND"] = "1";
	}
	if (idle && !parsed.explicitIdleTimeout && !parsed.explicitHeaded && !parsed.isClose) {
		defaults["AGENT_BROWSER_IDLE_TIMEOUT_MS"] = "300000";
	}
	const json = !plain && parsed.explicitJson === undefined ? ["--json"] : [];
	const result = await run(
		machine,
		[...flags, ...json, ...params.args],
		resolveWatchdogTimeoutMs(params.timeoutMs, parsed.evalTimeoutMs),
		params.stdin,
		defaults,
	);
	invokedResults.add(result);
	return result;
}
export function synthetic(data: unknown): BrowserProcessResult {
	return {
		stdout: JSON.stringify({ success: true, data }),
		stderr: "",
		exitCode: 0,
		aborted: false,
		timedOut: false,
	};
}
export function closeAllSucceeded(proc: BrowserProcessResult): boolean {
	if (proc.exitCode !== 0 || proc.aborted || proc.timedOut || proc.spawnError !== undefined) {
		return false;
	}
	const raw = parseProcessJson(proc);
	if (!isRecord(raw)) {
		return (
			!proc.stdout.trimStart().startsWith("Confirmation required:") &&
			!proc.stdout.includes("confirmation_required")
		);
	}
	return (
		raw["success"] !== false &&
		raw["confirmation_required"] !== true &&
		(!isRecord(raw["data"]) || raw["data"]["confirmation_required"] !== true)
	);
}
export function tracksFreshSession(proc: BrowserProcessResult, hasLiveApproval: boolean): boolean {
	// A verified pending approval already has a daemon, even when replaying it without invoking the CLI.
	return (
		(invokedResults.has(proc) || hasLiveApproval) &&
		proc.spawnError === undefined &&
		!proc.aborted &&
		!proc.timedOut
	);
}
