import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { resolveWindowsAgentBrowser } from "../../../scripts/windows-paths.mjs";
import { isExistingDirectory, resolveSelectedWorkingDirectory } from "./config.js";
import {
	DEFAULT_TIMEOUT_MS,
	type Approval,
	type TabSyncEvent,
} from "../../../src/portable/tab-sync.js";

/** Keep ordinary envelopes on the existing JSON.parse path. Larger streams live in an anonymous temp file. */
const CAPTURE_BYTES = 256 * 1024;

export interface FileOutput {
	readonly fd: number;
	readonly bytes: number;
	readonly lines: number;
}

export interface SpillResult {
	readonly path?: string;
	readonly head: string;
	readonly bytes: number;
	readonly lines: number;
	readonly saveError?: string;
	readonly saveTarget?: string;
	readonly ok: boolean;
	readonly errorCode?: string;
	readonly tabGone?: boolean;
	readonly partialBatch?: boolean;
	readonly unexpectedLocalBrowser?: boolean;
	readonly tabUpdates?: readonly TabSyncEvent[];
	readonly approval?: Approval;
	readonly confirmation?: Record<string, unknown>;
	readonly screenshots?: string[];
	readonly hasStructuredData?: boolean;
	readonly structuredData?: unknown;
	readonly structuredText?: string;
}

class OutputCapture {
	private chunks: Buffer[] = [];
	private bytes = 0;
	private newlines = 0;
	private endsInNewline = false;
	private fd: number | undefined;

	append(chunk: Buffer): void {
		if (chunk.length === 0) {
			return;
		}
		this.bytes += chunk.length;
		for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
			this.newlines++;
		}
		this.endsInNewline = chunk.at(-1) === 10;
		if (this.fd === undefined && this.bytes <= CAPTURE_BYTES) {
			this.chunks.push(chunk);
			return;
		}
		if (this.fd === undefined) {
			const path = join(tmpdir(), `pi-agent-browser-${randomUUID()}`);
			this.fd = openSync(path, "wx+", 0o600);
			// Raw credentials must never be left in a named spill or a crash artifact.
			unlinkSync(path);
			for (const buffered of this.chunks) {
				this.write(buffered);
			}
			this.chunks = [];
		}
		this.write(chunk);
	}

	private write(chunk: Buffer): void {
		const fd = this.fd;
		if (fd === undefined) {
			throw new Error("Missing output file");
		}
		// Complete this chunk before accepting another; the child's pipe provides backpressure.
		for (let n = 0; n < chunk.length;) {
			n += writeSync(fd, chunk, n, chunk.length - n);
		}
	}

	result(): string | FileOutput {
		return this.fd === undefined
			? Buffer.concat(this.chunks).toString("utf8")
			: { fd: this.fd, bytes: this.bytes, lines: this.newlines + Number(!this.endsInNewline) };
	}

	preview(result: string | FileOutput): string {
		if (typeof result === "string") {
			return result;
		}
		const head = Buffer.alloc(4096);
		const n = readSync(result.fd, head, 0, head.length, 0);
		const decoded = new StringDecoder("utf8").write(head.subarray(0, n));
		return `${decoded}\n[Output truncated: ${result.bytes} bytes, ${result.lines} lines]`;
	}

	close(): void {
		if (this.fd !== undefined) {
			closeSync(this.fd);
		}
	}
}

export interface RunProcessOptions {
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdin?: string;
	readonly renderOverflow?: (
		stdout: string | FileOutput,
		stderr: string | FileOutput,
		exitCode: number,
	) => SpillResult | undefined;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface RunProcessResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
	readonly timedOut: boolean;
	readonly aborted: boolean;
	readonly stdoutSpilled?: boolean;
	readonly spawnError?: string;
	readonly spill?: SpillResult;
}

export {
	DEFAULT_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	EVAL_WATCHDOG_MARGIN_MS,
	MAX_DERIVED_EVAL_WATCHDOG_MS,
	resolveWatchdogTimeoutMs,
} from "../../../src/portable/tab-sync.js";

/** Short flush grace after `exit` so a detached background browser holding piped FDs never hangs spawn. */
const EXIT_STDIO_GRACE_MS = 250;
const SIGTERM_GRACE_MS = 250;
/** Node's signed 32-bit timer ceiling (`TIMEOUT_MAX`); higher values warn and fire in 1 ms. */
const MAX_ABORT_SIGNAL_TIMEOUT_MS = 2_147_483_647;

export function getAgentBrowserBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (process.platform === "win32") {
		return resolveWindowsAgentBrowser(env);
	}
	const override = env["PI_AGENT_BROWSER_BIN"]?.trim();
	return override !== undefined && override.length > 0 ? override : "agent-browser";
}

/**
 * Default `AGENT_BROWSER_BACKGROUND=1` for non-interactive automation calls so CDP-attached
 * headed browsers do not steal OS focus. Respects any explicit `AGENT_BROWSER_BACKGROUND` value
 * already present in `env`.
 */
export function withBackgroundEnv(
	env: NodeJS.ProcessEnv | undefined,
	enableBackground: boolean,
): NodeJS.ProcessEnv {
	const base = env ?? process.env;
	if (!enableBackground || base["AGENT_BROWSER_BACKGROUND"] !== undefined) {
		return base;
	}
	return { ...base, AGENT_BROWSER_BACKGROUND: "1" };
}

/**
 * Default `AGENT_BROWSER_IDLE_TIMEOUT_MS` for wrapper-managed ephemeral (`fresh` / `bypass`)
 * routes while honoring any explicit `AGENT_BROWSER_IDLE_TIMEOUT_MS` already set in `env`.
 */
export function withDefaultIdleTimeoutEnv(
	env: NodeJS.ProcessEnv,
	defaultIdleTimeoutMs: string | undefined,
): NodeJS.ProcessEnv {
	if (defaultIdleTimeoutMs === undefined || env["AGENT_BROWSER_IDLE_TIMEOUT_MS"] !== undefined) {
		return env;
	}
	return { ...env, AGENT_BROWSER_IDLE_TIMEOUT_MS: defaultIdleTimeoutMs };
}

function formatOverflowError(error: unknown): string {
	if (error instanceof SyntaxError) {
		return "Could not decode oversized browser output.";
	}
	return error instanceof Error ? error.message : String(error);
}

function buildFinalResult(
	stdout: OutputCapture,
	stderr: OutputCapture,
	options: RunProcessOptions,
	exitCode: number,
	flags: { readonly aborted: boolean; readonly timedOut: boolean; readonly spawnError?: string },
): RunProcessResult {
	const out = stdout.result();
	const err = stderr.result();
	const hasSpawnError = flags.spawnError !== undefined && flags.spawnError.length > 0;
	const spill =
		!hasSpawnError &&
		!flags.aborted &&
		!flags.timedOut &&
		(typeof out !== "string" || typeof err !== "string")
			? options.renderOverflow?.(out, err, exitCode)
			: undefined;
	return {
		stdout: stdout.preview(out),
		stderr: stderr.preview(err),
		exitCode,
		timedOut: flags.timedOut,
		aborted: flags.aborted,
		...(typeof out !== "string" ? { stdoutSpilled: true } : {}),
		...(spill !== undefined ? { spill } : {}),
		...(flags.spawnError !== undefined ? { spawnError: flags.spawnError } : {}),
	};
}

function spawnErrorResult(spawnError: string, exitCode = 1): RunProcessResult {
	return {
		stdout: "",
		stderr: "",
		exitCode,
		timedOut: false,
		aborted: false,
		spawnError,
	};
}

/**
 * Spawn `agent-browser` directly without a shell using Node's native AbortSignal support.
 * Resolves promptly even if a detached browser/daemon inherits stdio FDs.
 */
export function runAgentBrowser(options: RunProcessOptions): Promise<RunProcessResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	if (options.signal?.aborted === true) {
		return Promise.resolve({
			stdout: "",
			stderr: "Aborted before launch.",
			exitCode: 130,
			timedOut: false,
			aborted: true,
		});
	}

	if (
		!Number.isFinite(timeoutMs) ||
		timeoutMs < 0 ||
		Math.ceil(timeoutMs) > MAX_ABORT_SIGNAL_TIMEOUT_MS
	) {
		return Promise.resolve(spawnErrorResult(`Invalid timeoutMs: ${String(timeoutMs)}`));
	}

	const spawnCwd = resolveSelectedWorkingDirectory(options.cwd);
	if (!isExistingDirectory(spawnCwd)) {
		return Promise.resolve(spawnErrorResult(`Working directory does not exist: ${spawnCwd}`));
	}
	const env = options.env ?? process.env;
	const binary = getAgentBrowserBinary(env);
	if (binary === undefined) {
		return Promise.resolve(
			spawnErrorResult(
				'Could not resolve "agent-browser.exe". Install it with npm install -g agent-browser or set PI_AGENT_BROWSER_BIN to its absolute path.',
				127,
			),
		);
	}

	const captureFailure = new AbortController();
	const signals = [captureFailure.signal];
	if (options.signal) {
		signals.push(options.signal);
	}
	if (timeoutMs > 0) {
		signals.push(AbortSignal.timeout(Math.ceil(timeoutMs)));
	}

	let child: ChildProcess;
	try {
		child = spawn(binary, [...options.args], {
			cwd: spawnCwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			signal: AbortSignal.any(signals),
			killSignal: "SIGTERM",
		});
	} catch (error) {
		return Promise.resolve(
			spawnErrorResult(error instanceof Error ? error.message : String(error)),
		);
	}

	return new Promise<RunProcessResult>((resolvePromise) => {
		const stdout = new OutputCapture();
		const stderr = new OutputCapture();
		let settled = false;
		let terminationCode: 1 | 124 | 130 | undefined;
		let captureError: string | undefined;
		let exitTimer: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;

		const clearKillTimer = () => {
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = undefined;
			}
		};

		const finish = (exitCode: number, spawnError = captureError) => {
			if (settled) {
				return;
			}
			settled = true;
			if (exitTimer) {
				clearTimeout(exitTimer);
			}
			clearKillTimer();
			const aborted = terminationCode === 130;
			const timedOut = terminationCode === 124;
			let result: RunProcessResult;
			try {
				result = buildFinalResult(stdout, stderr, options, terminationCode ?? exitCode, {
					aborted,
					timedOut,
					...(spawnError !== undefined ? { spawnError } : {}),
				});
			} catch (error) {
				result = {
					stdout: "",
					stderr: "",
					exitCode: 1,
					timedOut,
					aborted,
					spawnError: formatOverflowError(error),
				};
			} finally {
				stdout.close();
				stderr.close();
			}
			resolvePromise(result);
		};

		const pipes = [
			[child.stdout, stdout],
			[child.stderr, stderr],
		] as const;
		for (const [pipe, capture] of pipes) {
			if (pipe === null) {
				continue;
			}
			pipe.on("data", (chunk: Buffer) => {
				if (settled || captureError !== undefined) {
					return;
				}
				try {
					capture.append(chunk);
				} catch (error) {
					// Keep draining both pipes while the original termination request runs to exit.
					captureError = error instanceof Error ? error.message : String(error);
					terminationCode ??= 1;
					captureFailure.abort();
				}
			});
		}
		if (child.stdin !== null) {
			child.stdin.on("error", () => {
				// Ignore EPIPE if child closes stdin early.
			});
			child.stdin.end(options.stdin ?? "");
		}

		child.on("error", (error: NodeJS.ErrnoException) => {
			if (settled) {
				return;
			}
			if (error.name === "AbortError") {
				// Node sent SIGTERM, but the CLI may still be running. Only signal this child.
				terminationCode ??= options.signal?.aborted === true ? 130 : 124;
				if (killTimer === undefined && child.exitCode === null && child.signalCode === null) {
					killTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							child.kill("SIGKILL");
						}
					}, SIGTERM_GRACE_MS);
					killTimer.unref();
				}
				return;
			}
			if (error.code === "ENOENT") {
				if (!isExistingDirectory(spawnCwd)) {
					finish(1, `Working directory does not exist: ${spawnCwd}`);
					return;
				}
				finish(
					127,
					`Could not find "${binary}" on PATH. Install it with: npm install -g agent-browser`,
				);
				return;
			}
			finish(1, error.message);
		});

		child.once("exit", (code, sig) => {
			clearKillTimer();
			const resolvedCode = code ?? (sig !== null ? 128 : 1);
			exitTimer = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				finish(resolvedCode);
			}, EXIT_STDIO_GRACE_MS);
			exitTimer.unref();
		});

		child.once("close", (code, sig) => {
			finish(code ?? (sig !== null ? 128 : 1));
		});
	});
}
