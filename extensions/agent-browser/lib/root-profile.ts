import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { isRecord } from "../../../src/portable/schemas.js";
import { hasText } from "../../../src/portable/text.js";
import {
	inventoryEnv,
	scopedMarkerPath,
	setSharedProfileSelection,
	type DaemonInventory,
} from "./shared-session.js";
import { readLocalSessionMarker, writeAtomicSessionFile } from "./tab-sync.js";

export function rootProfileSelectionPath(
	baseRootSession: string,
	inventory: DaemonInventory,
	env: NodeJS.ProcessEnv,
): string {
	return `${scopedMarkerPath(baseRootSession, inventory, env)}.profile`;
}

export function readRootProfileSelection(
	baseRootSession: string,
	inventory: DaemonInventory,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (inventory.socketDir === "") {
		return undefined;
	}
	try {
		const raw = readFileSync(
			rootProfileSelectionPath(baseRootSession, inventory, env),
			"utf8",
		).trim();
		return raw.length > 0 ? raw : undefined;
	} catch (error) {
		if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return undefined;
		}
		throw error;
	}
}

export function writeRootProfileSelection(
	baseRootSession: string,
	inventory: DaemonInventory,
	env: NodeJS.ProcessEnv,
	profile: string | undefined,
): void {
	if (inventory.socketDir === "") {
		return;
	}
	const file = rootProfileSelectionPath(baseRootSession, inventory, env);
	const trimmed = profile?.trim();
	if (!hasText(trimmed)) {
		rmSync(file, { force: true });
		return;
	}
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeAtomicSessionFile(file, `${trimmed}\n`);
}

export async function syncRootProfileSelection(options: {
	readonly baseRootSession: string;
	readonly inventory: DaemonInventory;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly profileOverride: string | undefined;
	readonly profileExplicit: boolean;
	readonly profileCleared: boolean;
	readonly isSharedRoute: boolean;
	readonly isClose: boolean;
	readonly explicitSession: boolean;
	readonly signal?: AbortSignal;
}): Promise<void> {
	if (options.explicitSession || options.inventory.socketDir === "") {
		return;
	}
	const scopedEnv = inventoryEnv(options.inventory, options.env);
	if (options.profileCleared) {
		writeRootProfileSelection(options.baseRootSession, options.inventory, options.env, undefined);
		await setSharedProfileSelection(
			options.baseRootSession,
			options.cwd,
			scopedEnv,
			undefined,
			options.signal,
		);
		return;
	}
	if (
		options.profileExplicit &&
		options.isSharedRoute &&
		!options.isClose &&
		hasText(options.profileOverride)
	) {
		writeRootProfileSelection(
			options.baseRootSession,
			options.inventory,
			options.env,
			options.profileOverride,
		);
		const legacy = readLocalSessionMarker(
			scopedMarkerPath(options.baseRootSession, options.inventory, options.env),
			options.env,
		)?.sharedProfile;
		if (legacy !== undefined) {
			await setSharedProfileSelection(
				options.baseRootSession,
				options.cwd,
				scopedEnv,
				undefined,
				options.signal,
				legacy,
			);
		}
	}
}

export function readPersistedRootProfile(
	baseRootSession: string,
	inventory: DaemonInventory,
	env: NodeJS.ProcessEnv,
	fallback?: string,
): string | undefined {
	return readRootProfileSelection(baseRootSession, inventory, env) ?? fallback;
}

export function resolveRootProfileSelection(options: {
	readonly profileParam: string | undefined;
	readonly restoredProfile: string | undefined;
	readonly persistedProfile: string | undefined;
}): {
	readonly profileOverride: string | undefined;
	readonly profileExplicit: boolean;
	readonly profileCleared: boolean;
} {
	const hasProfileParam = options.profileParam !== undefined;
	const trimmed = options.profileParam?.trim();
	const explicitProfile = hasText(trimmed) ? trimmed : undefined;
	const profileCleared = hasProfileParam && explicitProfile === undefined;
	if (profileCleared) {
		return { profileOverride: undefined, profileExplicit: false, profileCleared: true };
	}
	return {
		profileOverride: explicitProfile ?? options.restoredProfile ?? options.persistedProfile,
		profileExplicit: explicitProfile !== undefined,
		profileCleared: false,
	};
}

export async function clearRootProfileSelectionIfMatches(options: {
	readonly baseRootSession: string;
	readonly inventory: DaemonInventory;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly closedProfile: string | undefined;
	readonly signal?: AbortSignal;
}): Promise<boolean> {
	if (options.inventory.socketDir === "" || !hasText(options.closedProfile)) {
		return false;
	}
	const target = options.closedProfile.trim();
	const current = readRootProfileSelection(options.baseRootSession, options.inventory, options.env);
	const legacy = readLocalSessionMarker(
		scopedMarkerPath(options.baseRootSession, options.inventory, options.env),
		options.env,
	)?.sharedProfile;
	const matchedSidecar = current !== undefined && current === target;
	const matchedLegacy = legacy !== undefined && legacy === target;
	if (matchedSidecar) {
		writeRootProfileSelection(options.baseRootSession, options.inventory, options.env, undefined);
	}
	if (legacy !== undefined && (matchedLegacy || matchedSidecar)) {
		await setSharedProfileSelection(
			options.baseRootSession,
			options.cwd,
			inventoryEnv(options.inventory, options.env),
			undefined,
			options.signal,
			legacy,
		);
	}
	return matchedSidecar || matchedLegacy;
}

export async function reconcileClosedProfileSelection(options: {
	readonly baseRootSession: string;
	readonly inventory: DaemonInventory;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly closedProfile: string | undefined;
	readonly restoredProfile: string | undefined;
	readonly profileExplicit: boolean;
	readonly signal?: AbortSignal;
}): Promise<{
	readonly clearProfileOverride: boolean;
	readonly preserveProfileOverride: boolean;
}> {
	const selectionCleared = await clearRootProfileSelectionIfMatches(options);
	const clearProfileOverride =
		selectionCleared ||
		(hasText(options.closedProfile) && options.restoredProfile === options.closedProfile.trim());
	return {
		clearProfileOverride,
		preserveProfileOverride: !clearProfileOverride && options.profileExplicit,
	};
}
