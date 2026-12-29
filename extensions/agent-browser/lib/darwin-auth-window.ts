import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type AuthWindowState = "open" | "none" | "unknown";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 1_500;
const OSASCRIPT_BIN = "/usr/bin/osascript";

/**
 * Inspect whether a verified macOS GUI browser process still has any real browser windows.
 *
 * On macOS, closing the last Chrome/Brave window with Cmd+W or the window close button leaves
 * the app process running with 0 standard windows. Checking NSRunningApplication plus
 * CGWindowListCopyWindowInfo (layer 0, >= 100x100 px) distinguishes:
 * - "open": finished launching and has >= 1 real browser window (including minimized or other Spaces),
 *   or is still starting up (`!finishedLaunching`)
 * - "none": confirmed macOS GUI app that has finished launching and currently has 0 browser windows
 * - "unknown": non-GUI process or probe failure (callers must fail safe and never terminate)
 */
const DARWIN_WINDOW_PROBE_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run(argv) {
	const pid = Number(argv[0]);
	if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
	const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
	if (!app || app.isNil()) return "unknown";
	if (app.isTerminated) return "none";
	if (!app.isFinishedLaunching) return "open";
	const ref = $.CGWindowListCopyWindowInfo(
		$.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements,
		$.kCGNullWindowID
	);
	if (!ref) return "unknown";
	const arr = ObjC.deepUnwrap(ObjC.castRefToObject(ref));
	if (!Array.isArray(arr)) return "unknown";
	const hasWindow = arr.some((w) =>
		w &&
		w.kCGWindowOwnerPID === pid &&
		w.kCGWindowLayer === 0 &&
		(w.kCGWindowAlpha === undefined || w.kCGWindowAlpha > 0) &&
		w.kCGWindowBounds &&
		w.kCGWindowBounds.Width >= 100 &&
		w.kCGWindowBounds.Height >= 100
	);
	return hasWindow ? "open" : "none";
}
`;

export async function probeDarwinAuthWindowState(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
	signal?: AbortSignal,
): Promise<AuthWindowState> {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return "unknown";
	}
	signal?.throwIfAborted();
	try {
		const { stdout } = await execFileAsync(
			OSASCRIPT_BIN,
			["-l", "JavaScript", "-e", DARWIN_WINDOW_PROBE_SCRIPT, String(pid)],
			{
				encoding: "utf8",
				env,
				timeout: PROBE_TIMEOUT_MS,
				...(signal !== undefined ? { signal } : {}),
			},
		);
		const trimmed = stdout.trim();
		if (trimmed === "open" || trimmed === "none") {
			return trimmed;
		}
		return "unknown";
	} catch (error) {
		if (signal?.aborted === true) {
			throw error;
		}
		return "unknown";
	}
}

export const darwinAuthWindowProbe: {
	readonly probe: (
		pid: number,
		env?: NodeJS.ProcessEnv,
		signal?: AbortSignal,
	) => Promise<AuthWindowState>;
	readonly platform: () => NodeJS.Platform;
} = {
	probe: probeDarwinAuthWindowState,
	platform: () => process.platform,
};
