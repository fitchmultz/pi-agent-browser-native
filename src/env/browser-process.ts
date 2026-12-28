import type {
	BrowserProcessResult,
	BrowserProcessRunOptions,
	BrowserMachineCapabilities,
	DurableExecutionEnv,
	DurableContext,
} from "../portable/env-types.js";
import { resolveWatchdogTimeoutMs } from "../portable/tab-sync.js";
import type { ParsedArgv } from "../portable/argv.js";
import type { BrowserToolArgs } from "../portable/schemas.js";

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
export function withSignal(machine: Machine, abortSignal: AbortSignal | undefined): Machine {
	const context: DurableContext = { abortSignal };
	Object.setPrototypeOf(context, machine.context);
	return { ...machine, context };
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
export function requireStdin(machine: Machine, stdin: string | undefined): void {
	const selected = machine.processRunner ?? machine.env;
	if (stdin !== undefined && selected.supportsStdin !== true) {
		throw new Error(
			"The selected process runner does not support stdin. Supply a BrowserProcessRunner with supportsStdin: true for batch or eval --stdin.",
		);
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
				if (info.stream === "stderr") {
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
	requireStdin(machine, stdin);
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
