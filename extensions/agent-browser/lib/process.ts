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
const EXIT_STDIO_GRACE_MS = 250;
const KILL_GRACE_MS = 1_500;

export function getAgentBrowserBinary(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_AGENT_BROWSER_BIN?.trim();
	return override && override.length > 0 ? override : "agent-browser";
}

/**
 * Spawn `agent-browser` directly without a shell.
 * Resolves promptly even if a detached browser/daemon inherits stdio FDs.
 */
export function runAgentBrowser(options: RunProcessOptions): Promise<RunProcessResult> {
	const env = options.env ?? process.env;
	const binary = getAgentBrowserBinary(env);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	return new Promise<RunProcessResult>((resolvePromise) => {
		if (options.signal?.aborted) {
			resolvePromise({
				stdout: "",
				stderr: "Aborted before launch.",
				exitCode: 130,
				timedOut: false,
				aborted: true,
			});
			return;
		}

		const child = spawn(binary, [...options.args], {
			cwd: options.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let exitTimer: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;

		const cleanup = () => {
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
			}
			if (exitTimer) {
				clearTimeout(exitTimer);
			}
			if (killTimer) {
				clearTimeout(killTimer);
			}
			options.signal?.removeEventListener("abort", onAbort);
		};

		const finish = (exitCode: number, spawnError?: string) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			resolvePromise({
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				exitCode,
				timedOut,
				aborted,
				...(spawnError !== undefined ? { spawnError } : {}),
			});
		};

		const terminate = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Ignore if already exited.
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Ignore if already exited.
				}
			}, KILL_GRACE_MS);
			killTimer.unref();
		};

		const onAbort = () => {
			aborted = true;
			terminate();
		};

		const timeoutTimer =
			timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						terminate();
					}, timeoutMs)
				: undefined;
		timeoutTimer?.unref();

		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});

		child.stdin.on("error", () => {
			// Ignore EPIPE if child closes stdin early.
		});
		if (options.stdin !== undefined) {
			child.stdin.end(options.stdin);
		} else {
			child.stdin.end();
		}

		child.once("error", (error: NodeJS.ErrnoException) => {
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
			// Wait briefly for normal stdio flush, then destroy inherited pipes so background Chrome never hangs us.
			exitTimer = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
				finish(resolvedCode);
			}, EXIT_STDIO_GRACE_MS);
			exitTimer.unref();
		});

		child.once("close", (code, sig) => {
			const resolvedCode = code ?? (sig ? 128 : 1);
			finish(resolvedCode);
		});
	});
}
