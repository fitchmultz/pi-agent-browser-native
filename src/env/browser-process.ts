import type {
	BrowserProcessResult,
	BrowserProcessRunOptions,
	BrowserMachineCapabilities,
	DurableExecutionEnv,
	DurableContext,
} from "../portable/env-types.js";
import { DEFAULT_TIMEOUT_MS, resolveWatchdogTimeoutMs } from "../portable/tab-sync.js";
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
export function withContextSignal(
	original: DurableContext,
	abortSignal: AbortSignal | undefined,
): DurableContext {
	if (original.abortSignal === abortSignal) {
		return original;
	}
	// Proxy a fresh facade so frozen contexts never violate the non-configurable Proxy get invariant,
	// while forwarding other reads and bound methods to the original context (preserving private fields).
	const facade: DurableContext = { abortSignal };
	Object.setPrototypeOf(facade, original);
	return new Proxy(facade, {
		get(_target, prop): unknown {
			if (prop === "abortSignal") {
				return abortSignal;
			}
			const value: unknown = Reflect.get(original, prop, original);
			return typeof value === "function" ? value.bind(original) : value;
		},
	});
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
const stdinProbeInFlight = new WeakMap<DurableExecutionEnv, Map<number, Promise<boolean>>>();

function hasDaemonInfo(
	env: unknown,
): env is { connection: { info: (signal?: AbortSignal) => unknown } } {
	return isRecord(env) && isRecord(env.connection) && typeof env.connection.info === "function";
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
		if (Array.isArray(info.features)) {
			return info.features.includes("execStdin");
		}
		if (typeof info.protocol === "number") {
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
	waitSignal?.throwIfAborted();
	const cached = stdinSupportCache.get(env);
	if (cached !== undefined) {
		return cached;
	}
	const probeTimeoutMs = Math.max(DEFAULT_TIMEOUT_MS, timeoutMs);
	let inFlight = stdinProbeInFlight.get(env);
	let pending = inFlight?.get(probeTimeoutMs);
	if (!pending) {
		if (!inFlight) {
			inFlight = new Map();
			stdinProbeInFlight.set(env, inFlight);
		}
		const bucket = inFlight;
		// Coalesce probes per (env, normalized budget) so callers never inherit a longer or shorter watchdog.
		pending = Promise.resolve()
			.then(() => probeStdin(withSignal(machine, undefined), probeTimeoutMs))
			.finally(() => {
				bucket.delete(probeTimeoutMs);
				if (bucket.size === 0) {
					stdinProbeInFlight.delete(env);
				}
			});
		void pending.catch(() => undefined);
		bucket.set(probeTimeoutMs, pending);
	}
	if (!waitSignal) {
		return pending;
	}
	const wait = Promise.withResolvers<never>();
	const onAbort = () => wait.reject(waitSignal.reason ?? new Error(PROBE_TIMEOUT));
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
	callerSignal?.throwIfAborted();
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
		if (callerSignal?.aborted === true) {
			callerSignal.throwIfAborted();
		}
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
		return {
			stdout,
			stderr,
			exitCode: null,
			timedOut: response.error.code === "timeout",
			aborted: response.error.code === "aborted",
			spawnError: response.error.message,
		};
	}
	return {
		stdout: response.value.stdout ?? stdout,
		stderr: response.value.stderr ?? stderr,
		exitCode: response.value.exitCode,
		timedOut: false,
		aborted: false,
	};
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
export function invoke(
	call: BrowserCall,
	flags: readonly string[],
	idle: boolean,
): Promise<BrowserProcessResult> {
	const { parsed, params, machine } = call;
	const plain = parsed.isInspection || parsed.isStatelessLocal;
	const defaults: Record<string, string> = {};
	if (!plain && !parsed.explicitHeaded && parsed.explicitBackground !== false) {
		defaults.AGENT_BROWSER_BACKGROUND = "1";
	}
	if (idle && !parsed.explicitIdleTimeout && !parsed.explicitHeaded && !parsed.isClose) {
		defaults.AGENT_BROWSER_IDLE_TIMEOUT_MS = "300000";
	}
	const json = !plain && parsed.explicitJson === undefined ? ["--json"] : [];
	return run(
		machine,
		[...flags, ...json, ...params.args],
		resolveWatchdogTimeoutMs(params.timeoutMs, parsed.evalTimeoutMs),
		params.stdin,
		defaults,
	);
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
