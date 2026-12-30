import { getLocalMachineId, isLocalMachine } from "./machine-id.js";
import {
	probeProcess,
	readProcessCreationTimeSync,
	runWithProcessIdentityPass,
	runWithProcessIdentityPassAsync,
} from "./process-observation.js";
import {
	clearRetiredHandoffsForIds,
	isClaimHandoff,
	retiredClaimScope,
	type RetiredClaimScope,
} from "./retired-handoffs.js";
import {
	collectCreationTimes,
	filterClaimsByOwnerCreationTimes,
	type ManagedLease,
	omitOwnerCreationTimesRecord,
	ownerCreationStamps,
	ownerHasUnstampedEntry,
	type SharedClaim,
	type SharedSessionRecord,
	withOwnerPidCreationTime,
	withoutOwnerPidCreationTimesWhenUnreadable,
	writeSessionMarker,
} from "./tab-sync.js";

export type Ownership = Pick<
	SharedSessionRecord,
	| "machineId"
	| "owners"
	| "leases"
	| "sharedOwners"
	| "managedRoot"
	| "sharedClaims"
	| "ownerCreationTimes"
>;

function localOwner(
	record: SharedSessionRecord | undefined,
	pid: number,
	env: NodeJS.ProcessEnv,
): boolean {
	if (!isLocalMachine(record, env)) {
		return false;
	}
	const entries = [...(record?.sharedClaims ?? []), ...(record?.leases ?? [])].filter(
		(entry) => entry.pid === pid,
	);
	return entries.length === 0 || entries.some((entry) => isLocalMachine(entry, env));
}

export function collectSharedRecordPids(
	record: SharedSessionRecord | undefined,
	extra: Iterable<number> = [],
	env: NodeJS.ProcessEnv = process.env,
): number[] {
	const pids = new Set(extra);
	if (record !== undefined && isLocalMachine(record, env)) {
		const candidates = new Set([
			...record.owners,
			...(record.sharedOwners ?? []),
			...(record.leases ?? []).map((entry) => entry.pid),
			...(record.sharedClaims ?? []).map((entry) => entry.pid),
			...Object.keys(record.ownerCreationTimes ?? {}).map(Number),
		]);
		for (const pid of candidates) {
			if (localOwner(record, pid, env)) {
				pids.add(pid);
			}
		}
	}
	return [...pids];
}

function isLiveProcessIdentity(
	pid: number,
	creationTime: string | undefined,
	env: NodeJS.ProcessEnv,
): boolean {
	const status = probeProcess(pid);
	if (status === "dead") {
		return false;
	}
	if (status === "unknown" || creationTime === undefined) {
		return true;
	}
	const actual = readProcessCreationTimeSync(pid, env);
	return actual === undefined || actual === creationTime;
}

export function liveLeases(
	record: SharedSessionRecord | undefined,
	env: NodeJS.ProcessEnv = process.env,
): ManagedLease[] {
	return runWithProcessIdentityPass(() =>
		(record?.leases ?? []).filter(
			(lease) =>
				isLocalMachine(record, env) &&
				isLocalMachine(lease, env) &&
				isLiveProcessIdentity(
					lease.pid,
					lease.creationTime ?? record?.ownerCreationTimes?.[String(lease.pid)],
					env,
				),
		),
	);
}

export function liveSharedOwners(
	record: SharedSessionRecord | undefined,
	env: NodeJS.ProcessEnv = process.env,
): number[] {
	const owners = record?.sharedOwners ?? record?.owners ?? [];
	return runWithProcessIdentityPass(() => owners.filter((pid) => isLiveOwnerPid(record, pid, env)));
}

export function isLiveOwnerPid(
	record: SharedSessionRecord | undefined,
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!localOwner(record, pid, env)) {
		return false;
	}
	return runWithProcessIdentityPass(() => {
		const status = probeProcess(pid);
		if (status === "dead") {
			return false;
		}
		const stamps = ownerCreationStamps(record, pid, env);
		if (status === "unknown" || stamps.length === 0) {
			return true;
		}
		const actual = readProcessCreationTimeSync(pid, env);
		if (actual === undefined || stamps.includes(actual)) {
			return true;
		}
		return (
			record?.ownerCreationTimes?.[String(pid)] === undefined &&
			ownerHasUnstampedEntry(record, pid, env)
		);
	});
}

/** Keep the union available to the shell watcher and older readers. */
export function ownership(
	sharedOwners: readonly number[],
	leases: readonly ManagedLease[],
	managedRoot: string | undefined,
	sharedClaims?: readonly SharedClaim[],
	ownerCreationTimes?: Readonly<Record<string, string>>,
	env: NodeJS.ProcessEnv = process.env,
): Ownership {
	const owners = [...new Set([...sharedOwners, ...leases.map((lease) => lease.pid)])];
	const filteredClaims = filterClaimsByOwnerCreationTimes(
		sharedClaims,
		ownerCreationTimes,
		(pid) => readProcessCreationTimeSync(pid, env),
		env,
	)?.filter((entry) => sharedOwners.includes(entry.pid));
	const creationTimes = collectCreationTimes(
		owners,
		leases,
		filteredClaims,
		ownerCreationTimes,
		env,
	);
	return {
		owners,
		sharedOwners,
		...(filteredClaims !== undefined ? { sharedClaims: filteredClaims } : {}),
		...(creationTimes !== undefined ? { ownerCreationTimes: creationTimes } : {}),
		...(managedRoot !== undefined ? { leases, managedRoot } : {}),
	};
}

/** Drop a retiring PID only once its last claim has transferred. Unstamped
 * legacy owners still release through the ordinary PID-based path. */
function remainingSharedOwners(
	record: SharedSessionRecord | undefined,
	claims: readonly SharedClaim[] | undefined,
	releasing?: number,
	scope: RetiredClaimScope = { env: process.env },
): number[] {
	const retiring = new Set(
		record?.sharedClaims
			?.filter((c) => isLocalMachine(c, scope.env) && isClaimHandoff(c, scope))
			.map((c) => c.pid),
	);
	if (releasing !== undefined) {
		retiring.add(releasing);
	}
	return liveSharedOwners(record, scope.env).filter(
		(pid) => !retiring.has(pid) || claims?.some((c) => c.pid === pid) === true,
	);
}

export function claimSharedOwner(
	record: SharedSessionRecord | undefined,
	pid: number,
	sessionId?: string,
	instanceId?: string,
	env: NodeJS.ProcessEnv = process.env,
	location?: string,
): Ownership {
	return runWithProcessIdentityPass(() => {
		const scope = retiredClaimScope(env, location);
		const creationTime = readProcessCreationTimeSync(pid, env);
		const sourceRecord = withoutOwnerPidCreationTimesWhenUnreadable(
			isLocalMachine(record, env) ? record : undefined,
			pid,
			creationTime,
			env,
		);
		const verifiedRecord =
			creationTime === undefined || sourceRecord === undefined
				? sourceRecord
				: withOwnerPidCreationTime(sourceRecord, pid, creationTime, env);
		const active = updatedClaims(
			verifiedRecord?.sharedClaims ?? [],
			pid,
			sessionId,
			creationTime,
			verifiedRecord?.ownerCreationTimes,
			instanceId,
			scope,
		);
		const previousTimes = verifiedRecord?.ownerCreationTimes;
		// Without an existing map, conflicting stamps must not implicitly promote
		// an unstamped sibling to the current process through a newly seeded map.
		const creationTimes =
			creationTime !== undefined &&
			(sourceRecord === undefined ||
				verifiedRecord !== sourceRecord ||
				previousTimes?.[String(pid)] !== undefined)
				? { ...previousTimes, [String(pid)]: creationTime }
				: previousTimes;
		const sharedOwners = [
			...new Set([...remainingSharedOwners(verifiedRecord, active, undefined, scope), pid]),
		];
		const result = ownership(
			sharedOwners,
			liveLeases(verifiedRecord, env),
			verifiedRecord?.managedRoot,
			active,
			creationTimes,
			env,
		);
		return { ...result, machineId: getLocalMachineId(env) };
	});
}

export async function claimSharedOwnerWithPrefetch(
	record: SharedSessionRecord | undefined,
	pid: number,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
	instanceId?: string,
	location?: string,
): Promise<Ownership> {
	return runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [pid], env),
		() => claimSharedOwner(record, pid, sessionId, instanceId, env, location),
		env,
	);
}

function selectedClaim(
	claims: readonly SharedClaim[],
	pid: number,
	sessionId: string | undefined,
	instanceId: string | undefined,
	scope: RetiredClaimScope,
) {
	const matches = (claim: SharedClaim) =>
		claim.pid === pid && (sessionId === undefined || claim.sessionId === sessionId);
	const active = (c: SharedClaim) =>
		matches(c) && c.instanceId !== undefined && !isClaimHandoff(c, scope);
	const own = claims.some((c) => active(c) && c.instanceId === instanceId);
	const sibling = claims.some((c) => active(c) && c.instanceId !== instanceId);
	// An explicit handoff transfers across launchers. Lock-free retirement only
	// stands in for the failed handoff of a worker sharing this launcher PID.
	const handoff = (claim: SharedClaim): boolean =>
		claim.sessionId === sessionId &&
		(claim.handoff === true || (claim.pid === pid && isClaimHandoff(claim, scope)));
	return (claim: SharedClaim) =>
		(!own && handoff(claim)) ||
		(matches(claim) &&
			(instanceId === undefined ||
				claim.instanceId === instanceId ||
				(!sibling && claim.instanceId === undefined)));
}

function updatedClaims(
	claims: readonly SharedClaim[],
	pid: number,
	sessionId: string | undefined,
	creationTime: string | undefined,
	ownerCreationTimes: Readonly<Record<string, string>> | undefined,
	instanceId: string | undefined,
	scope: RetiredClaimScope,
): readonly SharedClaim[] {
	const valid =
		filterClaimsByOwnerCreationTimes(
			claims,
			ownerCreationTimes,
			(candidate) => readProcessCreationTimeSync(candidate, scope.env),
			scope.env,
		) ?? [];
	const compatible = valid.filter(
		(entry) =>
			entry.pid !== pid ||
			creationTime === undefined ||
			entry.creationTime === undefined ||
			entry.creationTime === creationTime,
	);
	if (sessionId === undefined) {
		return compatible;
	}
	if (
		instanceId === undefined &&
		compatible.some((c) => c.pid === pid && c.sessionId === sessionId && !isClaimHandoff(c, scope))
	) {
		return compatible;
	}
	const own = selectedClaim(compatible, pid, sessionId, instanceId, scope);
	return [
		...compatible.filter((c) => !own(c)),
		{
			pid,
			sessionId,
			machineId: getLocalMachineId(scope.env),
			...(instanceId !== undefined ? { instanceId } : {}),
			...(creationTime !== undefined ? { creationTime } : {}),
		},
	];
}

export function handoffSharedOwner(
	path: string,
	record: SharedSessionRecord,
	pid: number,
	sessionId: string | undefined,
	instanceId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const claims = record.sharedClaims;
	if (claims === undefined || instanceId === undefined) {
		return;
	}
	const next = claims.map((claim) =>
		claim.pid === pid &&
		claim.sessionId === sessionId &&
		claim.instanceId === instanceId &&
		isLocalMachine(claim, env)
			? { ...claim, handoff: true }
			: claim,
	);
	if (next.some((claim, i) => claim !== claims[i])) {
		writeSessionMarker(path, { ...record, sharedClaims: next });
	}
}

/** A PID may serve several logical Pi sessions. Only the last claim releases that PID.
 * Records predating structured claims fall back to their existing PID ownership. */
export function releaseSharedOwner(
	location: string,
	record: SharedSessionRecord,
	ownerPid: number,
	sessionId: string | undefined,
	instanceId?: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	// A managed-only daemon can share the root name but has no shared claim to release.
	if (
		!isLocalMachine(record, env) ||
		(record.managedRoot !== undefined && record.sharedOwners?.length === 0)
	) {
		return false;
	}
	return runWithProcessIdentityPass(() => {
		const sourceRecord =
			withoutOwnerPidCreationTimesWhenUnreadable(
				record,
				ownerPid,
				readProcessCreationTimeSync(ownerPid, env),
				env,
			) ?? record;
		const valid = filterClaimsByOwnerCreationTimes(
			sourceRecord.sharedClaims,
			sourceRecord.ownerCreationTimes,
			(pid) => readProcessCreationTimeSync(pid, env),
			env,
		);
		const scope = retiredClaimScope(env, location);
		const own = selectedClaim(valid ?? [], ownerPid, sessionId, instanceId, scope);
		const claims = valid?.filter(
			(entry) =>
				!own(entry) ||
				(isClaimHandoff(entry, scope) &&
					instanceId !== undefined &&
					entry.instanceId === instanceId),
		);
		const sharedOwners = remainingSharedOwners(sourceRecord, claims, ownerPid, scope);
		const next = ownership(
			sharedOwners,
			liveLeases(sourceRecord, env),
			sourceRecord.managedRoot,
			claims,
			sourceRecord.ownerCreationTimes,
			env,
		);
		writeSessionMarker(location, { ...omitOwnerCreationTimesRecord(sourceRecord), ...next });
		clearRetiredHandoffsForIds(
			(valid ?? []).flatMap((e) => (own(e) && e.instanceId !== instanceId ? [e.instanceId] : [])),
			location,
			env,
		);
		return next.owners.length === 0;
	});
}

export async function releaseSharedOwnerWithPrefetch(
	location: string,
	record: SharedSessionRecord,
	ownerPid: number,
	sessionId: string | undefined,
	env: NodeJS.ProcessEnv,
	instanceId?: string,
): Promise<boolean> {
	return runWithProcessIdentityPassAsync(
		collectSharedRecordPids(record, [ownerPid], env),
		() => releaseSharedOwner(location, record, ownerPid, sessionId, instanceId, env),
		env,
	);
}
