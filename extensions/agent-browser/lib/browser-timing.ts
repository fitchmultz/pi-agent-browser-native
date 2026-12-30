export const browserTiming: {
	readonly cdpProbeMs: number;
	readonly sigtermGraceMs: number;
	readonly authWindowGraceMs: number;
	readonly hostWatchEnabled: boolean;
	readonly hostWatchIntervalMs: number;
	readonly hostWatchGraceMs: number;
	readonly shutdownTimeoutMs: number;
} = {
	cdpProbeMs: 1_000,
	sigtermGraceMs: 3_000,
	authWindowGraceMs: 2_000,
	hostWatchEnabled: true,
	hostWatchIntervalMs: 30_000,
	hostWatchGraceMs: 60_000,
	shutdownTimeoutMs: 5_000, // Each Pi shutdown phase, including locks and daemon closes.
};

// Per daemon CLI close outside Pi shutdown, including explicit close and background reaping.
export const DAEMON_CLOSE_TIMEOUT_MS = 10_000;
// Browser.close delivery over CDP, after endpoint verification (cdpProbeMs).
export const CDP_CLOSE_TIMEOUT_MS = 3_000;

/** A shutdown signal replaces the CLI watchdog; ordinary cancellation does not. */
export type DaemonCloseTiming =
	| { readonly shutdown: true; readonly signal: AbortSignal }
	| { readonly shutdown?: false; readonly signal?: AbortSignal | undefined };

export function describeShutdownFailure(error: unknown, signal: AbortSignal | undefined): string {
	if (
		signal?.aborted === true &&
		error === signal.reason &&
		error instanceof DOMException &&
		error.name === "TimeoutError"
	) {
		return "Timed out waiting for browser session shutdown.";
	}
	return error instanceof Error ? error.message : String(error);
}
