import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type {
	MachineFetcher,
	MachineProcess,
	MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import type {
	BrowserMachineCapabilities,
	BrowserProcessRunner,
	BrowserProcessRunOptions,
	BrowserProcessResult,
} from "../dist/durable/index.js";

function inFolder(env: ExecutionEnv, argv: readonly string[], cwd?: string): readonly string[] {
	if (cwd === undefined || cwd === env.cwd) {
		return argv;
	}
	if (
		("platform" in env && env.platform === "win32") ||
		/^(?:[A-Za-z]:|\\\\)/u.test(cwd) ||
		/^(?:[A-Za-z]:|\\\\)/u.test(env.cwd)
	) {
		throw new Error("The browser must start in the session’s working folder on Windows.");
	}
	return [
		"/bin/sh",
		"-c",
		'cd -- "$1" && shift && exec "$@"',
		"_",
		cwd === "-" ? "./-" : cwd,
		...argv,
	];
}

function stream() {
	const decoder = new TextDecoder();
	let text = "";
	return {
		push: (bytes: Uint8Array) => {
			text += decoder.decode(bytes, { stream: true });
		},
		finish: () => text + decoder.decode(),
	};
}

function completion(exitCode: number | null, stop: AbortSignal, timer: AbortSignal) {
	const timedOut = exitCode === null && timer.aborted && stop.reason === timer.reason;
	return { exitCode, timedOut, aborted: exitCode === null && stop.aborted && !timedOut };
}

async function run(
	starter: MachineProcessStarter,
	env: ExecutionEnv,
	options: BrowserProcessRunOptions,
	context: Context,
): Promise<BrowserProcessResult> {
	const { stdin, signal, timeoutMs } = options;
	if (signal?.aborted === true || context.abortSignal?.aborted === true) {
		return { stdout: "", stderr: "", exitCode: null, timedOut: false, aborted: true };
	}
	const argv = inFolder(env, options.argv, options.cwd);
	const out = stream();
	const err = stream();
	const timeout = new AbortController();
	const timer = timeout.signal;
	const deadline = setTimeout(() => timeout.abort(), timeoutMs);
	const stop = AbortSignal.any(
		[timer, signal, context.abortSignal].filter((source) => source !== undefined),
	);
	let proc: MachineProcess | undefined;
	let exitCode: number | null = null;
	let spawnError: string | undefined;
	const close = () => proc?.close();
	try {
		stop.throwIfAborted();
		proc = await starter.start(
			env,
			{
				argv,
				...(options.env ? { env: options.env } : {}),
				onStdout: out.push,
				onStderr: err.push,
			},
			withAbortSignal(stop, context),
		);
		stop.addEventListener("abort", close, { once: true });
		if (stop.aborted) {
			close();
		} else {
			if (stdin !== undefined) {
				proc.write(stdin);
			}
			proc.closeStdin();
		}
		exitCode = await proc.exited;
	} catch (error) {
		if (!stop.aborted) {
			spawnError = error instanceof Error ? error.message : "The browser could not start.";
			proc?.close();
		}
	} finally {
		clearTimeout(deadline);
		stop.removeEventListener("abort", close);
	}
	return {
		stdout: out.finish(),
		stderr: err.finish(),
		...completion(exitCode, stop, timer),
		...(spawnError === undefined ? {} : { spawnError }),
	};
}

export async function machineCapabilities(
	env: ExecutionEnv,
	context: Context,
	starter: MachineProcessStarter,
	fetches: MachineFetcher,
): Promise<BrowserMachineCapabilities> {
	const home = await env.absolutePath("~", context);
	if (!home.ok) {
		throw home.error;
	}
	// Cleanup runs after the call ends. Keep its machine but not the caller's cancelled signal.
	const runner = (ctx: Context): BrowserProcessRunner => ({
		supportsStdin: true,
		run: (_machine, options) => run(starter, env, options, ctx),
	});
	return {
		homeDir: home.value,
		processRunner: runner(context),
		fetcher: fetches.fetch(env, context),
		cleanupRunner: runner(BACKGROUND_CONTEXT),
		cleanupFetcher: fetches.fetch(env, BACKGROUND_CONTEXT),
	};
}
