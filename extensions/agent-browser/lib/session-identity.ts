import { createHash } from "node:crypto";
import { sanitizeProfileName } from "../../../src/portable/config-shared.js";

export interface ManagedContext {
	// Official Pi needs a shared context field because it doesn't declare managedHost.
	readonly cwd: string;
	readonly managedHost?: {
		readonly owner?: { readonly pid?: number };
		readonly ready?: Promise<boolean>;
	};
}

export async function managedHostReady(
	ctx: ManagedContext,
	signal?: AbortSignal,
): Promise<boolean> {
	const ready = ctx.managedHost?.ready;
	if (ready === undefined) {
		return true;
	}
	if (signal === undefined) {
		return ready;
	}
	if (signal.aborted) {
		return false;
	}
	const aborted: PromiseWithResolvers<boolean> = Promise.withResolvers();
	const onAbort = () => aborted.resolve(false);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([ready, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export function isValidPid(value: number): boolean;
export function isValidPid(value: unknown): value is number;
export function isValidPid(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function resolveOwnerPid(ctx: ManagedContext): number {
	const pid = ctx.managedHost?.owner?.pid;
	return isValidPid(pid) ? pid : process.pid;
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Derive a stable root Pi session identifier shared by a parent session and all of its subagents,
 * while isolating unrelated root Pi sessions.
 */
export function resolveRootSessionId(
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	ownerPid = process.pid,
): string {
	const intercomRoot = nonEmptyTrimmed(env["PI_INTERCOM_ROOT_SESSION_ID"]);
	const intercomParent = nonEmptyTrimmed(env["PI_INTERCOM_PARENT_SESSION_ID"]);
	if (intercomRoot !== undefined && intercomRoot === intercomParent) {
		return intercomRoot;
	}
	const subagentRoot =
		env["PI_SUBAGENT_CHILD"] === "1"
			? nonEmptyTrimmed(env["PI_SUBAGENT_ROOT_SESSION_ID"])
			: undefined;
	if (subagentRoot !== undefined) {
		return subagentRoot;
	}
	return nonEmptyTrimmed(sessionId) ?? nonEmptyTrimmed(env["PI_SESSION_ID"]) ?? `pid-${ownerPid}`;
}

export function buildRootSessionName(rootId: string, profile?: string): string {
	const hash = createHash("sha256").update(rootId).digest("hex").slice(0, 20);
	const normalized = nonEmptyTrimmed(profile);
	if (normalized === undefined) {
		return `pi-root-${hash}`;
	}
	const slug = sanitizeProfileName(normalized);
	const profilePart =
		slug.length <= 20
			? slug
			: `${slug.slice(0, 11)}-${createHash("sha256").update(slug).digest("hex").slice(0, 8)}`;
	return `pi-root-${hash}-${profilePart}`;
}

export function matchesRootSessionName(baseRootSession: string, candidate: string): boolean {
	return candidate === baseRootSession || candidate.startsWith(`${baseRootSession}-`);
}
