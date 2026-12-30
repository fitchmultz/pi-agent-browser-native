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
	shutdownTimeoutMs: 5_000,
};

export const DAEMON_CLOSE_TIMEOUT_MS = 10_000;
// Keep the shorter Pi shutdown budget for managed sessions.
export const SHUTDOWN_CLOSE_TIMEOUT_MS = 5_000;
