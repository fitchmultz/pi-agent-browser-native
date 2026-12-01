import { spawn } from "node:child_process";

export interface RunProcessOptions {
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdin?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface RunProcessResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
	readonly timedOut: boolean;
	readonly aborted: boolean;
	readonly spawnError?: string;
}

export const DEFAULT_TIMEOUT_MS = 60_000;
/** Short flush grace after `exit` so a detached background browser holding piped FDs never hangs spawn. */
const EXIT_STDIO_GRACE_MS = 250;

export function getAgentBrowserBinary(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_AGENT_BROWSER_BIN?.trim();
	return override && override.length > 0 ? override : "agent-browser";
}

/**
 * Default `AGENT_BROWSER_BACKGROUND=1` for non-interactive automation calls so CDP-attached
 * headed browsers do not steal OS focus. Respects any explicit `AGENT_BROWSER_BACKGROUND` value
 * already present in `env` and stays a no-op on older `agent-browser` binaries that ignore it.
 */
export function withBackgroundEnv(
	env: NodeJS.ProcessEnv | undefined,
	enableBackground: boolean,
): NodeJS.ProcessEnv {
	const base = env ?? process.env;
	if (!enableBackground || base.AGENT_BROWSER_BACKGROUND !== undefined) {
		return base;
	}
	return { ...base, AGENT_BROWSER_BACKGROUND: "1" };
}

/**
 * Spawn `agent-browser` directly without a shell using Node's native AbortSignal support.
 * Resolves promptly even if a detached browser/daemon inherits stdio FDs.
 */
export function runAgentBrowser(options: RunProcessOptions): Promise<RunProcessResult> {
	if (process.platform === "win32") {
		return Promise.resolve({
			stdout: "",
			stderr: "",
			exitCode: 1,
			timedOut: false,
			aborted: false,
			spawnError:
				"pi-agent-browser-native supports macOS and Linux only; native Windows is not supported.",
		});
	}

	const env = options.env ?? process.env;
	const binary = getAgentBrowserBinary(env);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	if (options.signal?.aborted) {
		return Promise.resolve({
			stdout: "",
			stderr: "Aborted before launch.",
			exitCode: 130,
			timedOut: false,
			aborted: true,
		});
	}

	const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
	const combinedSignal =
		options.signal && timeoutSignal
			? AbortSignal.any([options.signal, timeoutSignal])
			: (options.signal ?? timeoutSignal);

	return new Promise<RunProcessResult>((resolvePromise) => {
		const child = spawn(binary, [...options.args], {
			cwd: options.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			...(combinedSignal ? { signal: combinedSignal, killSignal: "SIGTERM" } : {}),
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;
		let exitTimer: NodeJS.Timeout | undefined;

		const finish = (exitCode: number, spawnError?: string) => {
			if (settled) {
				return;
			}
			settled = true;
			if (exitTimer) {
				clearTimeout(exitTimer);
			}
			const aborted = Boolean(options.signal?.aborted);
			const timedOut = !aborted && Boolean(timeoutSignal?.aborted);
			resolvePromise({
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				exitCode,
				timedOut,
				aborted,
				...(spawnError !== undefined ? { spawnError } : {}),
			});
		};

		child.stdout.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});
		child.stdin.on("error", () => {
			// Ignore EPIPE if child closes stdin early.
		});
		child.stdin.end(options.stdin ?? "");

		child.once("error", (error: NodeJS.ErrnoException) => {
			if (error.name === "AbortError") {
				finish(options.signal?.aborted ? 130 : 124);
				return;
			}
			if (error.code === "ENOENT") {
				finish(
					127,
					`Could not find "${binary}" on PATH. Install it with: npm install -g agent-browser`,
				);
				return;
			}
			finish(1, error.message);
		});

		child.once("exit", (code, sig) => {
			const resolvedCode = code ?? (sig ? 128 : 1);
			exitTimer = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
				finish(resolvedCode);
			}, EXIT_STDIO_GRACE_MS);
			exitTimer.unref();
		});

		child.once("close", (code, sig) => {
			finish(code ?? (sig ? 128 : 1));
		});
	});
}
