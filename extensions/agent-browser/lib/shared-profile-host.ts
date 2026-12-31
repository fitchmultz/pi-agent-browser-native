import { mkdirSync } from "node:fs";
import { hasText } from "../../../src/portable/text.js";
import { authFollowUpCommand, quitBrowserHint, type AuthSurface } from "./auth-messages.js";
import type { BrowserEndpoint } from "./browser-cdp.js";
import {
	authMarkerPath,
	hostMarkerPath,
	readLiveProcessMarker,
	readVerifiedProcessMarker,
} from "./browser-profile-markers.js";
import { type BrowserConfig, resolveSharedProfileDir } from "./config.js";
import {
	type OpenSharedAuthResult,
	resolveDirectBrowserExecutable,
	runSharedAuthWindowLocked,
	shouldUseDirectSharedBrowser,
	startAgentBrowserHostProcess,
	startDirectHeadlessHost,
	stopSharedHostLocked,
	tryReleaseWindowlessDarwinAuthBrowser,
} from "./direct-browser.js";
import { withProfileLock } from "./profile-lock.js";
import {
	probeProfileEndpoint,
	readGenerationHold,
	verifiedProfileEndpoint,
} from "./shared-host-probe.js";
import { reapDeadSessionsForEnsure } from "./shared-reap.js";

export interface SharedHostInfo extends BrowserEndpoint {
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
}

/** Gracefully stop the persistent shared browser host so cookies and storage flush cleanly. */
export async function stopSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
	const env = options.env ?? process.env;
	const { profileDir, hostSession } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	await withProfileLock(
		`${profileDir}.lock`,
		async () => {
			await readVerifiedProcessMarker(authMarkerPath(profileDir), env);
			await stopSharedHostLocked({
				profileDir,
				hostSession,
				cwd: options.cwd,
				env,
			});
		},
		undefined,
		env,
	);
}

async function startSharedHostProcess(options: {
	readonly hostSession: string;
	readonly profileDir: string;
	readonly config: BrowserConfig;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly profileFlag?: string;
	readonly signal?: AbortSignal;
}): Promise<BrowserEndpoint> {
	const { hostSession, profileDir, config, cwd, env, signal } = options;
	const timing = signal === undefined ? {} : { signal };
	signal?.throwIfAborted();
	const liveAuth = await readVerifiedProcessMarker(authMarkerPath(profileDir), env);
	signal?.throwIfAborted();
	if (liveAuth !== undefined) {
		const followUp = authFollowUpCommand("slash", options.profileFlag);
		const stillOpenMessage =
			`Shared browser sign-in window is currently open (PID ${liveAuth.pid}, profile ${profileDir}). ` +
			`Finish signing in and ${quitBrowserHint()}, or run ${followUp} so agents can attach.`;
		const released = await tryReleaseWindowlessDarwinAuthBrowser({
			profileDir,
			liveAuth,
			env,
			stillRunningMessage: stillOpenMessage,
			...timing,
		});
		signal?.throwIfAborted();
		if (!released) {
			throw new Error(stillOpenMessage);
		}
	}

	mkdirSync(profileDir, { recursive: true, mode: 0o700 });
	const directBin = resolveDirectBrowserExecutable(config, env, cwd);
	if (shouldUseDirectSharedBrowser(directBin, config.idleTimeoutMs, env, cwd)) {
		await stopSharedHostLocked({
			profileDir,
			hostSession,
			cwd,
			env,
			...timing,
		});
		signal?.throwIfAborted();
		return startDirectHeadlessHost({
			hostSession,
			executablePath: directBin,
			profileDir,
			cwd,
			env,
			...timing,
		});
	}

	const host = await readVerifiedProcessMarker(hostMarkerPath(profileDir), env);
	signal?.throwIfAborted();
	if (host !== undefined) {
		await stopSharedHostLocked(options);
	}
	signal?.throwIfAborted();
	return startAgentBrowserHostProcess(options);
}

const reapedOnEnsure = new WeakSet<SharedHostInfo>();

/**
 * Ensure the persistent shared browser host is running for the selected profile and return its live CDP port.
 * Fast path when already running: reads DevToolsActivePort + 1 ms loopback check (zero subprocesses).
 */
export async function ensureSharedHost(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<SharedHostInfo> {
	const env = options.env ?? process.env;
	const { cwd, signal } = options;
	const timing = signal === undefined ? {} : { signal };
	const { profileDir, hostSession, profileLabel, profileSource } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);

	const existing = await probeProfileEndpoint(profileDir, { env, ...timing });
	signal?.throwIfAborted();
	if (existing.kind === "match") {
		const reaped = await reapDeadSessionsForEnsure({
			profileDir,
			cwd,
			env,
			force: false,
			...timing,
		});
		signal?.throwIfAborted();
		const info = { ...existing.endpoint, profileDir, hostSession, profileLabel };
		if (reaped) {
			reapedOnEnsure.add(info);
		}
		return info;
	}

	// Finish cancellable housekeeping before launch, outside the profile lock.
	// Once started, hand the host to attachment, which owns cleanup on abort.
	await reapDeadSessionsForEnsure({ profileDir, cwd, env, force: true, ...timing });
	const lockPath = `${profileDir}.lock`;
	const info = await withProfileLock(
		lockPath,
		async () => {
			const rechecked = await probeProfileEndpoint(profileDir, { env, ...timing });
			signal?.throwIfAborted();
			if (rechecked.kind === "match") {
				return { ...rechecked.endpoint, profileDir, hostSession, profileLabel };
			}
			if (rechecked.kind === "inconclusive") {
				if (rechecked.error !== undefined) {
					throw new Error(rechecked.error);
				}
				// An inconclusive CDP probe must not hide a live process whose identity is unknown.
				try {
					for (const marker of [authMarkerPath(profileDir), hostMarkerPath(profileDir)]) {
						await readVerifiedProcessMarker(marker, env);
						signal?.throwIfAborted();
					}
				} catch (error) {
					signal?.throwIfAborted();
					throw error;
				}
				throw new Error("The shared browser CDP endpoint did not respond cleanly. Please retry.");
			}
			const endpoint = await startSharedHostProcess({
				hostSession,
				profileDir,
				config: options.config,
				cwd,
				env,
				...(profileSource === "named" ? { profileFlag: profileLabel } : {}),
				...timing,
			});
			return { ...endpoint, profileDir, hostSession, profileLabel };
		},
		signal,
		env,
	);
	reapedOnEnsure.add(info);
	return info;
}

export function takeEnsuredReap(host: SharedHostInfo): boolean {
	return reapedOnEnsure.delete(host);
}

/**
 * Open the shared persistent browser in clean sign-in mode (no `--remote-debugging-port`, no
 * automation flags, real OS keychain) so Google, passkeys/Touch ID, Cloudflare, and Okta accept
 * the sign-in once for all agents. Passing `headless: true` closes the sign-in window and starts
 * the persistent headless CDP host on the exact same profile so every agent reuses the saved logins.
 */
export async function openSharedAuthWindow(options: {
	readonly config: BrowserConfig;
	readonly profileOverride?: string;
	readonly url?: string;
	readonly headless?: boolean;
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly authSurface?: AuthSurface;
}): Promise<OpenSharedAuthResult> {
	const env = options.env ?? process.env;
	const headed = options.headless !== true;
	const trimmedUrl = options.url?.trim();
	const requestedUrl = hasText(trimmedUrl) ? trimmedUrl : undefined;
	const { profileDir, hostSession, profileLabel, profileSource } = resolveSharedProfileDir(
		options.config,
		options.profileOverride,
		env,
	);
	return withProfileLock(
		`${profileDir}.lock`,
		() => {
			mkdirSync(profileDir, { recursive: true, mode: 0o700 });
			return runSharedAuthWindowLocked({
				config: options.config,
				hostSession,
				profileDir,
				headed,
				requestedUrl,
				cwd: options.cwd,
				env,
				authRetryHint: `${quitBrowserHint()} first, then run ${authFollowUpCommand(options.authSurface ?? "slash", profileSource === "named" ? profileLabel : undefined)} again.`,
			});
		},
		undefined,
		env,
	);
}

function markerStatus(
	marker: Awaited<ReturnType<typeof readLiveProcessMarker>>,
	verified: "authWindowPid" | "hostPid",
	unverified: "unverifiedAuthWindowPid" | "unverifiedHostPid",
): Partial<Record<typeof verified | typeof unverified, number>> {
	return marker === undefined
		? {}
		: {
				[marker.identity === "match" ? verified : unverified]: marker.pid,
			};
}

export async function inspectSharedHostStatus(
	config: BrowserConfig,
	profileOverride?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{
	readonly running: boolean;
	readonly port?: number;
	readonly authWindowPid?: number;
	readonly unverifiedAuthWindowPid?: number;
	readonly hostPid?: number;
	readonly unverifiedHostPid?: number;
	readonly headedHoldMarkerPath?: string;
	readonly headedHoldPid?: number;
	readonly profileDir: string;
	readonly hostSession: string;
	readonly profileLabel: string;
	readonly profileSource: "default" | "named" | "custom-dir";
	readonly executablePath?: string;
}> {
	const { profileDir, hostSession, profileLabel, profileSource } = resolveSharedProfileDir(
		config,
		profileOverride,
		env,
	);
	const executablePath = resolveDirectBrowserExecutable(config, env);
	// Read-only status skips the profile lock and leaves stale marker cleanup to mutating paths.
	const [liveAuth, liveHost, endpoint] = await Promise.all([
		readLiveProcessMarker(authMarkerPath(profileDir), { pruneStale: false, env }).catch(
			() => undefined,
		),
		readLiveProcessMarker(hostMarkerPath(profileDir), { pruneStale: false, env }).catch(
			() => undefined,
		),
		verifiedProfileEndpoint(profileDir, undefined, env),
	]);
	const headedHold = readGenerationHold(profileDir, () => endpoint) ?? undefined;
	return {
		running: endpoint !== undefined || liveHost?.identity === "match",
		...(endpoint !== undefined ? { port: endpoint.port } : {}),
		...markerStatus(liveHost, "hostPid", "unverifiedHostPid"),
		...markerStatus(liveAuth, "authWindowPid", "unverifiedAuthWindowPid"),
		...(headedHold !== undefined
			? {
					headedHoldMarkerPath: headedHold.markerPath,
					...(headedHold.pid !== undefined ? { headedHoldPid: headedHold.pid } : {}),
				}
			: {}),
		profileDir,
		hostSession,
		profileLabel,
		profileSource,
		...(hasText(executablePath) ? { executablePath } : {}),
	};
}
