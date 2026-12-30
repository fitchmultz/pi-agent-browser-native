import { addAbortListener } from "node:events";
import type { ParsedArgv } from "../../../src/portable/argv.js";
import { isCrossMachineMove } from "../../../src/portable/logical-state.js";
import { hasText } from "../../../src/portable/text.js";
import { getLocalMachineId } from "./machine-id.js";
import type { AgentBrowserParams } from "./browser-tool.js";
import type { BrowserToolRuntime } from "./managed-sessions.js";
import {
	buildFreshSessionName,
	isRootFreshSession,
	inventoryEnv,
	type DaemonInventory,
} from "./session.js";
import { listTabMarkerFiles } from "./shared-reap.js";
import { inspectActiveDaemonPid, scopedMarkerPath } from "./shared-session.js";
import { readLocalSessionMarker } from "./tab-sync.js";

interface FreshSessionResolution {
	readonly name: string | undefined;
	readonly fromLedger: boolean;
}

function resolveManagedFreshSession(
	sessionMode: AgentBrowserParams["sessionMode"],
	parsed: ParsedArgv,
	rootSessionId: string,
	runtime: BrowserToolRuntime,
	freshKey: string,
	savedFresh: string | undefined,
): FreshSessionResolution {
	if (
		sessionMode !== "fresh" ||
		(parsed.explicitSession !== undefined && parsed.explicitSession.length > 0) ||
		parsed.isInspection ||
		parsed.isStatelessLocal
	) {
		return { name: undefined, fromLedger: false };
	}
	const active = runtime.activeFreshSessions?.get(freshKey);
	if (parsed.isCloseAll || active !== undefined) {
		return { name: active, fromLedger: false };
	}
	if (savedFresh !== undefined) {
		// Concurrent callers must verify the saved daemon before any caller publishes it as live.
		return { name: savedFresh, fromLedger: true };
	}
	const name = buildFreshSessionName(rootSessionId);
	runtime.activeFreshSessions?.set(freshKey, name);
	return { name, fromLedger: false };
}

function findFreshApprovalSession(options: {
	readonly rootSessionId: string;
	readonly freshKey: string;
	readonly runtime: BrowserToolRuntime;
	readonly savedFresh: string | undefined;
	readonly inventory: DaemonInventory;
	readonly env: NodeJS.ProcessEnv;
	readonly id: string;
}): string | undefined {
	const { rootSessionId, freshKey, runtime, savedFresh, inventory, env, id } = options;
	const checkedFiles = new Set<string>();
	const check = (name: string | undefined): string | undefined => {
		if (name === undefined || !isRootFreshSession(rootSessionId, name)) {
			return undefined;
		}
		const path = scopedMarkerPath(name, inventory, env);
		if (checkedFiles.has(path)) {
			return undefined;
		}
		checkedFiles.add(path);
		const record = readLocalSessionMarker(path, env);
		return record?.pendingApproval?.id === id ? name : undefined;
	};
	const active = check(runtime.activeFreshSessions?.get(freshKey));
	if (active !== undefined) {
		return active;
	}
	const fromLedger = check(savedFresh);
	if (fromLedger !== undefined) {
		return fromLedger;
	}
	for (const file of listTabMarkerFiles(env)) {
		if (checkedFiles.has(file)) {
			continue;
		}
		checkedFiles.add(file);
		const record = readLocalSessionMarker(file, env);
		if (
			record?.sessionName !== undefined &&
			record.socketDir === inventory.socketDir &&
			record.namespace === inventory.namespace &&
			isRootFreshSession(rootSessionId, record.sessionName) &&
			record.pendingApproval?.id === id
		) {
			return record.sessionName;
		}
	}
	return undefined;
}

interface FreshVerificationContext {
	readonly runtime: BrowserToolRuntime;
	readonly rootSessionId: string;
	readonly freshKey: string;
	readonly inventory: DaemonInventory;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
	readonly parsed: ParsedArgv;
}

type FreshProbe = ReturnType<typeof inspectActiveDaemonPid>;
const freshVerifications = new WeakMap<BrowserToolRuntime, Map<string, FreshProbe>>();

async function awaitWithAbortSignal<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (signal === undefined) {
		return promise;
	}
	signal.throwIfAborted();
	const abort = Promise.withResolvers<never>();
	using _listener = addAbortListener(signal, () => {
		try {
			signal.throwIfAborted();
		} catch (error) {
			abort.reject(error);
		}
	});
	return await Promise.race([promise, abort.promise]);
}

export async function coalesceFreshVerification(
	ctx: FreshVerificationContext,
	name: string,
): Promise<string | undefined> {
	const { runtime, rootSessionId, freshKey, inventory, cwd, env } = ctx;
	ctx.signal?.throwIfAborted();
	const verifications = freshVerifications.get(runtime) ?? new Map<string, FreshProbe>();
	freshVerifications.set(runtime, verifications);
	const probeKey = `${freshKey}\0${name}`;
	let probe = verifications.get(probeKey);
	if (probe === undefined) {
		probe = inspectActiveDaemonPid(name, cwd, inventoryEnv(inventory, env)).finally(() => {
			verifications.delete(probeKey);
		});
		verifications.set(probeKey, probe);
	}
	const daemon = await awaitWithAbortSignal(probe, ctx.signal);
	ctx.signal?.throwIfAborted();
	if (daemon.status === "unknown") {
		throw new Error(`Cannot verify browser daemon PID ${daemon.pid}; retry the command.`);
	}
	if (ctx.parsed.isClose && daemon.status === "dead") {
		return undefined;
	}
	const latest = runtime.activeFreshSessions?.get(freshKey);
	if (latest !== undefined) {
		return latest;
	}
	const selected = daemon.status === "live" ? name : buildFreshSessionName(rootSessionId);
	runtime.activeFreshSessions?.set(freshKey, selected);
	return selected;
}

export function isApprovalResolutionCommand(
	command: string | undefined,
): command is "confirm" | "deny" {
	return command === "confirm" || command === "deny";
}

function resolveSavedFreshSession(
	runtime: BrowserToolRuntime,
	rootSessionId: string,
	sessionId: string,
	env: NodeJS.ProcessEnv,
): string | undefined {
	const state = runtime.ledger?.current;
	if (state?.rootId !== rootSessionId || state.sessionNamespace !== sessionId) {
		return undefined;
	}
	const fresh = state.activeFreshSession;
	if (
		fresh === undefined ||
		!isRootFreshSession(rootSessionId, fresh) ||
		isCrossMachineMove(state, getLocalMachineId(env))
	) {
		return undefined;
	}
	return fresh;
}

function shouldTargetFreshApproval(
	params: AgentBrowserParams,
	parsed: ParsedArgv,
	rootMarker: ReturnType<typeof readLocalSessionMarker>,
): boolean {
	return (
		params.sessionMode !== "fresh" &&
		isApprovalResolutionCommand(parsed.command) &&
		hasText(parsed.subcommand) &&
		!hasText(parsed.explicitSession) &&
		!parsed.bypassesSharedHost &&
		!parsed.isInspection &&
		!parsed.isStatelessLocal &&
		!parsed.isCloseAll &&
		rootMarker?.pendingApproval?.id !== parsed.subcommand
	);
}

interface FreshCallState {
	readonly managedFreshSession: string | undefined;
	readonly freshNeedsLivenessCheck: boolean;
}

export function resolveFreshCallState(options: {
	readonly params: AgentBrowserParams;
	readonly parsed: ParsedArgv;
	readonly rootSessionId: string;
	readonly sessionId: string;
	readonly runtime: BrowserToolRuntime;
	readonly freshKey: string;
	readonly inventory: DaemonInventory;
	readonly env: NodeJS.ProcessEnv;
	readonly rootMarker: ReturnType<typeof readLocalSessionMarker>;
}): FreshCallState {
	const {
		params,
		parsed,
		rootSessionId,
		sessionId,
		runtime,
		freshKey,
		inventory,
		env,
		rootMarker,
	} = options;
	const savedFresh = resolveSavedFreshSession(runtime, rootSessionId, sessionId, env);
	const resolution = resolveManagedFreshSession(
		params.sessionMode,
		parsed,
		rootSessionId,
		runtime,
		freshKey,
		savedFresh,
	);
	let managedFreshSession = resolution.name;
	let freshNeedsLivenessCheck = resolution.fromLedger;
	if (shouldTargetFreshApproval(params, parsed, rootMarker) && parsed.subcommand !== undefined) {
		const target = findFreshApprovalSession({
			rootSessionId,
			freshKey,
			runtime,
			savedFresh,
			inventory,
			env,
			id: parsed.subcommand,
		});
		if (target !== undefined) {
			managedFreshSession = target;
			freshNeedsLivenessCheck = false;
			runtime.activeFreshSessions?.set(freshKey, target);
		}
	}
	return { managedFreshSession, freshNeedsLivenessCheck };
}
