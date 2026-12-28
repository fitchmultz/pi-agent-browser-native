import { randomUUID } from "node:crypto";
import { isRecord } from "../portable/schemas.js";
import { MAX_TIMEOUT_MS } from "../portable/tab-sync.js";
import { join, unwrap } from "./files.js";
import { cleanupMachine, combineSignals, withSignal, type Machine } from "./browser-process.js";

export const LOCK_LEASE_LOST = "Browser session lock lease lost before completion.";

const LOCK_TTL_MS = 60_000;
const LOCK_RENEW_MS = 15_000;
const LOCK_MARGIN_MS = 5_000;

export interface LockLease {
	readonly signal: AbortSignal;
	readonly fence: number;
	readonly assertOwned: () => Promise<void>;
	readonly nextSeq: () => number;
}
export interface InventoryLease extends LockLease {
	readonly kind: "inventory";
}
export interface SessionLease extends LockLease {
	readonly kind: "session";
}
interface LockOwner {
	readonly machineId: string;
	readonly ownerId: string;
	readonly acquiredAt: number;
	fence: number;
	generation: number;
	expiresAt: number;
}
export function leaseLostError(cause?: unknown): Error {
	return cause !== undefined ? new Error(LOCK_LEASE_LOST, { cause }) : new Error(LOCK_LEASE_LOST);
}
export function throwIfLockLost(...leases: readonly LockLease[]): void {
	for (const lease of leases) {
		if (lease.signal.aborted) {
			throw lease.signal.reason instanceof Error
				? lease.signal.reason
				: leaseLostError(lease.signal.reason);
		}
	}
}
export function formatFence(fence: number): string {
	return String(fence).padStart(16, "0");
}
export async function atomicWrite(
	machine: Machine,
	path: string,
	content: string,
	tempPrefix = path,
	lockSignal?: AbortSignal,
	beforeRename?: () => Promise<void>,
): Promise<void> {
	const { env, context } = cleanupMachine(machine, lockSignal);
	const cleanupContext = cleanupMachine(machine).context;
	const temp = tempPrefix + "." + randomUUID() + ".tmp";
	const written = await env.writeFile(temp, content, context);
	if (!written.ok) {
		await env.remove(temp, { force: true }, cleanupContext).catch(() => undefined);
		throw new Error(written.error.message);
	}
	if (beforeRename) {
		try {
			await beforeRename();
		} catch (error) {
			await env.remove(temp, { force: true }, cleanupContext).catch(() => undefined);
			throw error;
		}
	}
	const renamed = await env.renameFile(temp, path, context);
	if (!renamed.ok) {
		await env.remove(temp, { force: true }, cleanupContext).catch(() => undefined);
		throw new Error(renamed.error.message);
	}
}
function ownerFile(owner: LockOwner): string {
	return `owner-f${String(owner.fence)}-${owner.ownerId}-${String(owner.generation)}.json`;
}
function parseOwnerFence(name: string): number | undefined {
	const match = /^owner-f(\d+)-/u.exec(name);
	if (!match) {
		return undefined;
	}
	const fence = Number(match[1]);
	return Number.isSafeInteger(fence) ? fence : undefined;
}
function isDirectoryError(error: { code?: string; message: string }): boolean {
	return (
		error.code === "is_directory" ||
		error.code === "EISDIR" ||
		/EISDIR|is a directory/iu.test(error.message)
	);
}
function isAlreadyExistsError(error: { code?: string; message: string }): boolean {
	return (
		error.code === "already_exists" ||
		error.code === "EEXIST" ||
		/EEXIST|already exists/iu.test(error.message)
	);
}
async function clearOwner(machine: Machine, lock: string, path?: string): Promise<void> {
	const { env, context } = cleanupMachine(machine);
	if (path !== undefined) {
		unwrap(await env.remove(path, { force: true }, context));
	}
	const removed = await env.remove(lock, { recursive: false }, context);
	if (removed.ok || !env.exec) {
		return;
	}
	if (isDirectoryError(removed.error)) {
		// rmdir can never unlink a successor's populated directory.
		await env.exec(
			["rmdir", lock],
			{ cwd: machine.cwd, timeout: 5, onOutput: () => undefined },
			context,
		);
	}
}
async function publish({ env, context }: Machine, lock: string, stage: string): Promise<boolean> {
	const acquired = await env.renameFile(stage, lock, context);
	if (acquired.ok) {
		return true;
	}
	if (acquired.error.code === "permission_denied") {
		throw new Error(acquired.error.message);
	}
	return false;
}
async function recover(machine: Machine, lock: string): Promise<void> {
	const { env, context } = machine;
	const files = await env.listDir(lock, context);
	if (!files.ok) {
		return;
	}
	if (files.value.length === 0) {
		const info = await env.fileInfo(lock, context);
		if (
			info.ok &&
			info.value.mtimeMs !== undefined &&
			Date.now() - info.value.mtimeMs > LOCK_TTL_MS
		) {
			await clearOwner(machine, lock);
		}
		return;
	}
	for (const file of files.value) {
		if (!/^owner-[\w-]+\.json$/u.test(file.name)) {
			continue;
		}
		const path = await join(env, context, lock, file.name);
		const data = await env.readTextFile(path, context);
		if (!data.ok) {
			continue;
		}
		let owner: unknown;
		try {
			owner = JSON.parse(data.value);
		} catch {
			if (file.mtimeMs !== undefined && Date.now() - file.mtimeMs >= 2000) {
				await clearOwner(machine, lock, path);
			}
			continue;
		}
		if (isRecord(owner) && typeof owner.expiresAt === "number" && owner.expiresAt <= Date.now()) {
			await clearOwner(machine, lock, path);
		}
	}
}
export async function lockActive(
	machine: Machine,
	directory: string,
	name: string,
): Promise<boolean> {
	const { env, context } = machine;
	const lock = await join(env, context, directory, name + ".lock");
	await recover(machine, lock);
	const files = await env.listDir(lock, context);
	if (!files.ok && !unwrap(await env.exists(lock, context))) {
		return false;
	}
	return unwrap(files).length > 0;
}
function isExpiredPredecessor(owner: LockOwner, name: string): boolean {
	if (owner.fence <= 0) {
		return false;
	}
	const otherFence = parseOwnerFence(name);
	return otherFence !== undefined && otherFence > 0 && otherFence < owner.fence;
}
async function isExpiredOrLowerOwner(
	machine: Machine,
	lock: string,
	owner: LockOwner,
	name: string,
	signal?: AbortSignal,
): Promise<boolean> {
	if (isExpiredPredecessor(owner, name)) {
		return true;
	}
	const { env, context } = cleanupMachine(machine, signal);
	const path = await join(env, context, lock, name);
	const data = await env.readTextFile(path, context);
	if (!data.ok) {
		return data.error.code === "not_found";
	}
	try {
		const raw: unknown = JSON.parse(data.value);
		return isRecord(raw) && typeof raw.expiresAt === "number" && raw.expiresAt <= Date.now();
	} catch {
		return false;
	}
}
async function verifySoleOwner(
	machine: Machine,
	lock: string,
	owner: LockOwner,
	expectedName = ownerFile(owner),
	signal?: AbortSignal,
): Promise<boolean> {
	const { env, context } = cleanupMachine(machine, signal);
	const listed = await env.listDir(lock, context);
	if (!listed.ok) {
		return false;
	}
	const ownToken = `-${owner.ownerId}-`;
	let foundExpected = false;
	const stragglers: string[] = [];
	for (const entry of listed.value) {
		if (entry.name === expectedName) {
			foundExpected = true;
		} else if (!entry.name.includes(ownToken)) {
			if (!(await isExpiredOrLowerOwner(machine, lock, owner, entry.name, signal))) {
				return false;
			}
			stragglers.push(entry.name);
		}
	}
	if (!foundExpected) {
		return false;
	}
	for (const straggler of stragglers) {
		const stalePath = await join(env, context, lock, straggler);
		await env.remove(stalePath, { force: true }, context).catch(() => undefined);
	}
	return true;
}
interface FenceEntry {
	readonly name: string;
	readonly fence: number;
}
async function readFenceDir(
	machine: Machine,
	directory: string,
	name: string,
): Promise<{
	readonly fenceDir: string;
	readonly exists: boolean;
	readonly maxFence: number;
	readonly entries: FenceEntry[];
}> {
	const { env, context } = machine;
	const fenceDir = await join(env, context, directory, ".fences", name);
	const listed = await env.listDir(fenceDir, context);
	if (!listed.ok) {
		if (listed.error.code !== "not_found" && unwrap(await env.exists(fenceDir, context))) {
			throw new Error(listed.error.message);
		}
		return { fenceDir, exists: false, maxFence: 0, entries: [] };
	}
	let maxFence = 0;
	const entries: FenceEntry[] = [];
	for (const file of listed.value) {
		const match = /^f-(\d+)$/u.exec(file.name);
		if (!match) {
			continue;
		}
		const parsed = Number(match[1]);
		if (Number.isSafeInteger(parsed)) {
			entries.push({ name: file.name, fence: parsed });
			if (parsed > maxFence) {
				maxFence = parsed;
			}
		}
	}
	return { fenceDir, exists: true, maxFence, entries };
}
async function compactOlderFences(
	machine: Machine,
	fenceDir: string,
	entries: readonly FenceEntry[],
	keepFence: number,
): Promise<void> {
	const { env, context } = cleanupMachine(machine);
	for (const entry of entries) {
		if (entry.fence < keepFence) {
			const oldPath = await join(env, context, fenceDir, entry.name);
			await env.remove(oldPath, { recursive: true, force: true }, context).catch(() => undefined);
		}
	}
}
async function allocateFence(
	machine: Machine,
	directory: string,
	name: string,
	fallbackMaxFence?: () => Promise<number>,
): Promise<number> {
	const { env, context } = machine;
	const state = await readFenceDir(machine, directory, name);
	if (!state.exists) {
		unwrap(await env.createDir(state.fenceDir, { recursive: true }, context));
	}
	let maxFence = state.maxFence;
	if (maxFence === 0 && fallbackMaxFence) {
		maxFence = await fallbackMaxFence();
	}
	let candidate = maxFence + 1;
	for (;;) {
		context.abortSignal?.throwIfAborted();
		const candidatePath = await join(env, context, state.fenceDir, "f-" + formatFence(candidate));
		const created = await env.createDir(candidatePath, { recursive: false }, context);
		if (!created.ok) {
			if (!isAlreadyExistsError(created.error)) {
				throw new Error(created.error.message);
			}
			candidate += 1;
			continue;
		}
		const after = await readFenceDir(machine, directory, name);
		if (after.maxFence > candidate) {
			const cleanupCtx = cleanupMachine(machine).context;
			await env
				.remove(candidatePath, { recursive: true, force: true }, cleanupCtx)
				.catch(() => undefined);
			candidate = after.maxFence + 1;
			continue;
		}
		await compactOlderFences(machine, state.fenceDir, after.entries, candidate);
		return candidate;
	}
}
async function tryAcquireFencedLock(
	machine: Machine,
	directory: string,
	lock: string,
	name: string,
	owner: LockOwner,
	stage: string,
): Promise<boolean> {
	const { env, context } = machine;
	const file = ownerFile(owner);
	const staged = await join(env, context, stage, file);
	const path = await join(env, context, lock, file);
	if (Date.now() >= owner.expiresAt - LOCK_TTL_MS + LOCK_RENEW_MS) {
		owner.expiresAt = Date.now() + LOCK_TTL_MS;
		unwrap(await env.writeFile(staged, JSON.stringify(owner), context));
	}
	const remaining = owner.expiresAt - LOCK_MARGIN_MS - Date.now();
	if (remaining <= 0) {
		return false;
	}
	const publishSignal = combineSignals(machine.context.abortSignal, AbortSignal.timeout(remaining));
	const publishMachine = withSignal(machine, publishSignal);
	if (!(await publish(publishMachine, lock, stage))) {
		return false;
	}
	try {
		const { maxFence } = await readFenceDir(publishMachine, directory, name);
		if (
			maxFence <= owner.fence &&
			Date.now() < owner.expiresAt - LOCK_MARGIN_MS &&
			(await verifySoleOwner(machine, lock, owner, undefined, publishSignal))
		) {
			return true;
		}
	} catch (error) {
		await clearOwner(machine, lock, path).catch(() => undefined);
		throw error;
	}
	// Overtaken by a higher fence reservation or expired during publish; release and retry.
	await clearOwner(machine, lock, path).catch(() => undefined);
	owner.fence = 0;
	owner.expiresAt = 0;
	unwrap(await env.createDir(stage, { recursive: false }, context));
	return false;
}
async function acquireFencedLock(
	machine: Machine,
	directory: string,
	lock: string,
	name: string,
	owner: LockOwner,
	timeoutMs: number,
	fallbackMaxFence?: () => Promise<number>,
): Promise<void> {
	const { env, context } = machine;
	const deadline = Date.now() + timeoutMs;
	const stage = lock + ".pending-" + owner.ownerId;
	unwrap(await env.createDir(stage, { recursive: false }, context));
	try {
		for (;;) {
			context.abortSignal?.throwIfAborted();
			if (owner.fence === 0) {
				owner.fence = await allocateFence(machine, directory, name, fallbackMaxFence);
				owner.expiresAt = 0;
			}
			// Publish an already fenced directory. Atomic rename cannot overwrite a non-empty lock.
			if (await tryAcquireFencedLock(machine, directory, lock, name, owner, stage)) {
				return;
			}
			if (Date.now() > deadline) {
				throw new Error("Timed out waiting for the browser session lock.");
			}
			await recover(machine, lock);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 30);
			});
		}
	} catch (error) {
		await env
			.remove(stage, { recursive: true, force: true }, cleanupMachine(machine).context)
			.catch(() => undefined);
		throw error;
	}
}
async function releaseLock(machine: Machine, lock: string, owner: LockOwner): Promise<void> {
	const { env, context } = cleanupMachine(machine);
	const ownToken = `-${owner.ownerId}-`;
	const listed = await env.listDir(lock, context);
	if (listed.ok) {
		for (const entry of listed.value) {
			if (entry.name.includes(ownToken)) {
				const filePath = await join(env, context, lock, entry.name);
				await env.remove(filePath, { force: true }, context).catch(() => undefined);
			}
		}
	}
	const currentPath = await join(env, context, lock, ownerFile(owner));
	await clearOwner(machine, lock, currentPath).catch(() => undefined);
}
export async function withLock<T>(
	machine: Machine,
	directory: string,
	machineId: string,
	name: string,
	update: (lease: LockLease) => Promise<T>,
	timeoutMs = MAX_TIMEOUT_MS,
	fallbackMaxFence?: () => Promise<number>,
): Promise<T> {
	const { env, context } = machine;
	unwrap(await env.createDir(directory, { recursive: true }, context));
	const lock = await join(env, context, directory, name + ".lock");
	const owner: LockOwner = {
		machineId,
		ownerId: randomUUID(),
		acquiredAt: Date.now(),
		fence: 0,
		generation: 0,
		expiresAt: 0,
	};
	await acquireFencedLock(machine, directory, lock, name, owner, timeoutMs, fallbackMaxFence);
	try {
		return await whileOwned(machine, lock, owner, update);
	} finally {
		await releaseLock(machine, lock, owner).catch(() => undefined);
	}
}
async function whileOwned<T>(
	machine: Machine,
	lock: string,
	owner: LockOwner,
	update: (lease: LockLease) => Promise<T>,
): Promise<T> {
	const { env } = cleanupMachine(machine);
	const controller = new AbortController();
	const renewAbort = new AbortController();
	let active = true;
	let seq = 0;
	let pending: Promise<void> | undefined;
	let expiryTimer: ReturnType<typeof setTimeout> | undefined;

	function isActive(): boolean {
		return active;
	}
	function isAborted(): boolean {
		return controller.signal.aborted;
	}
	function abortLease(cause?: unknown): Error {
		if (!isAborted()) {
			controller.abort(leaseLostError(cause));
		}
		return controller.signal.reason instanceof Error
			? controller.signal.reason
			: leaseLostError(cause);
	}
	function armExpiry(): void {
		if (expiryTimer !== undefined) {
			clearTimeout(expiryTimer);
			expiryTimer = undefined;
		}
		if (isAborted()) {
			return;
		}
		const remaining = owner.expiresAt - LOCK_MARGIN_MS - Date.now();
		if (remaining <= 0) {
			abortLease();
			return;
		}
		expiryTimer = setTimeout(() => {
			expiryTimer = undefined;
			if (isAborted()) {
				return;
			}
			if (Date.now() >= owner.expiresAt - LOCK_MARGIN_MS) {
				abortLease();
			} else {
				armExpiry();
			}
		}, remaining);
		expiryTimer.unref();
	}
	async function assertOwned(): Promise<void> {
		if (isAborted() || Date.now() >= owner.expiresAt - LOCK_MARGIN_MS) {
			throw abortLease();
		}
		if (pending) {
			await pending;
		}
		if (isAborted() || Date.now() >= owner.expiresAt - LOCK_MARGIN_MS) {
			throw abortLease();
		}
		if (!(await verifySoleOwner(machine, lock, owner, undefined, controller.signal))) {
			throw abortLease();
		}
		if (isAborted() || Date.now() >= owner.expiresAt - LOCK_MARGIN_MS) {
			throw abortLease();
		}
	}
	async function renewLock(): Promise<void> {
		if (!isActive() || isAborted()) {
			return;
		}
		const renewSignal = combineSignals(controller.signal, renewAbort.signal);
		const renewContext = cleanupMachine(machine, renewSignal).context;
		const ownedBefore =
			Date.now() < owner.expiresAt - LOCK_MARGIN_MS &&
			(await verifySoleOwner(machine, lock, owner, undefined, renewSignal));
		if (!isActive()) {
			return;
		}
		if (!ownedBefore) {
			abortLease();
			return;
		}
		const path = await join(env, renewContext, lock, ownerFile(owner));
		const next: LockOwner = {
			...owner,
			generation: owner.generation + 1,
			expiresAt: Date.now() + LOCK_TTL_MS,
		};
		const nextPath = await join(env, renewContext, lock, ownerFile(next));
		// A stale reader can only unlink the generation it observed.
		// Stage outside the lock so a crashed writer cannot prevent rmdir.
		await atomicWrite(machine, nextPath, JSON.stringify(next), lock, renewSignal);
		if (!isActive()) {
			await env.remove(nextPath, { force: true }, renewContext).catch(() => undefined);
			return;
		}
		const ownedAfter =
			!isAborted() &&
			Date.now() < owner.expiresAt - LOCK_MARGIN_MS &&
			(await verifySoleOwner(machine, lock, owner, undefined, renewSignal));
		if (!isActive()) {
			await env.remove(nextPath, { force: true }, renewContext).catch(() => undefined);
			return;
		}
		if (!ownedAfter) {
			await env.remove(nextPath, { force: true }, renewContext).catch(() => undefined);
			abortLease();
			return;
		}
		Object.assign(owner, next);
		armExpiry();
		unwrap(await env.remove(path, { force: true }, renewContext));
	}
	async function runRenewal(): Promise<void> {
		try {
			await renewLock();
		} catch (error) {
			if (!isActive()) {
				return;
			}
			const stillMine = await verifySoleOwner(
				machine,
				lock,
				owner,
				undefined,
				combineSignals(controller.signal, renewAbort.signal),
			).catch(() => false);
			if (!isActive()) {
				return;
			}
			if (!stillMine || Date.now() + LOCK_RENEW_MS >= owner.expiresAt - LOCK_MARGIN_MS) {
				abortLease(error);
			}
		} finally {
			pending = undefined;
		}
	}

	armExpiry();
	const renewTimer = setInterval(() => {
		if (!active || isAborted() || pending !== undefined) {
			return;
		}
		pending = runRenewal();
	}, LOCK_RENEW_MS);
	renewTimer.unref();

	const lease: LockLease = {
		signal: controller.signal,
		fence: owner.fence,
		assertOwned,
		nextSeq: () => ++seq,
	};
	try {
		let result: T;
		try {
			result = await update(lease);
		} catch (error) {
			if (isAborted()) {
				throw abortLease(error);
			}
			throw error;
		} finally {
			active = false;
			clearInterval(renewTimer);
			renewAbort.abort();
			await pending;
		}
		await assertOwned();
		return result;
	} finally {
		if (expiryTimer !== undefined) {
			clearTimeout(expiryTimer);
			expiryTimer = undefined;
		}
	}
}
