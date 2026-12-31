import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LogicalLedger } from "../../extensions/agent-browser/lib/logical-ledger.js";
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { withSessionLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	isRetiredHandoff,
	recordRetiredHandoff,
	retiredMarkerPathsForSession,
} from "../../extensions/agent-browser/lib/retired-handoffs.js";
import {
	readRootProfileSelection,
	reconcileClosedProfileSelection,
	rootProfileSelectionPath,
	writeRootProfileSelection,
} from "../../extensions/agent-browser/lib/root-profile.js";
import {
	buildRootSessionName,
	daemonInventory,
	planSessionRoute,
	resolveOwnerPid,
} from "../../extensions/agent-browser/lib/session.js";
import {
	claimSharedOwner,
	handoffSharedOwner,
} from "../../extensions/agent-browser/lib/shared-ownership.js";
import {
	ensurePinnedTargetBinding,
	readLiveAttachmentRecord,
	runSharedConfirmation,
	scopedMarkerPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readLocalSessionMarker,
	readSessionMarker,
	type SharedSessionRecord,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import {
	type AgentBrowserLogicalState,
	createInitialLogicalState,
	LOGICAL_STATE_CUSTOM_TYPE,
	reduceLogicalState,
} from "../../src/portable/logical-state.js";
import { createIsolatedTestEnv, parseJsonRecord } from "../helpers.js";

function sessionFixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "piab-extension-session-"));
	t.after(() => {
		rmSync(cwd, { recursive: true, force: true });
	});
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		AGENT_BROWSER_SOCKET_DIR: cwd,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing-config"),
		PI_AGENT_BROWSER_MACHINE_ID: "test-machine",
		PI_AGENT_BROWSER_BIN: process.execPath,
	});
	const root = "session-root";
	const sessionName = buildRootSessionName(root);
	const inventory = daemonInventory(cwd, env);
	const path = scopedMarkerPath(sessionName, inventory, env);
	mkdirSync(join(cwd, ".pi-tabs"));
	return { cwd, env, root, sessionName, inventory, path, ownerPid: process.pid, sessionId: root };
}

function holdLock(markerPath: string): void {
	const lock = `${markerPath}.lock`;
	mkdirSync(lock, { recursive: true });
	writeFileSync(join(lock, "owner-held"), `${process.pid}\n`);
}

const successfulRun = async () => ({
	proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
});

await describe("extension session bookkeeping", async () => {
	await it("marks only its local claim on handoff and makes an instance-less reclaim active again", (t) => {
		const f = sessionFixture(t);
		const claim = { pid: process.pid, sessionId: f.sessionId, instanceId: "previous" };
		const foreign = { ...claim, machineId: "other-machine" };
		const local = { ...claim, machineId: getLocalMachineId(f.env) };
		const record: SharedSessionRecord = {
			daemonOnly: true,
			owners: [process.pid],
			sharedClaims: [local, foreign],
			machineId: getLocalMachineId(f.env),
		};
		handoffSharedOwner(f.path, record, process.pid, f.sessionId, "previous", f.env);
		const saved = readLocalSessionMarker(f.path, f.env);
		assert.deepEqual(saved?.sharedClaims, [{ ...local, handoff: true }, foreign]);
		assert.equal(
			readLocalSessionMarker(f.path, { PI_AGENT_BROWSER_MACHINE_ID: "other-machine" }),
			undefined,
		);
		const claimed = claimSharedOwner(saved, process.pid, f.sessionId, undefined, f.env, f.path);
		assert.equal(claimed.sharedClaims?.length, 1);
		assert.equal(claimed.sharedClaims[0]?.handoff, undefined);
		assert.equal(claimed.sharedClaims[0]?.instanceId, undefined);
	});

	await it("does not adopt another launcher PID's lock-free retirement without an explicit handoff", (t) => {
		const f = sessionFixture(t);
		const predecessor = { pid: process.ppid, sessionId: f.sessionId, instanceId: "predecessor" };
		const record: SharedSessionRecord = {
			daemonOnly: true,
			owners: [process.ppid],
			sharedClaims: [predecessor],
		};
		writeSessionMarker(f.path, record);
		recordRetiredHandoff({
			instanceId: predecessor.instanceId,
			markerPath: f.path,
			sessionId: f.sessionId,
			ownerPid: process.ppid,
			env: f.env,
		});
		assert.equal(isRetiredHandoff(predecessor.instanceId, f.path, f.sessionId, f.env), true);
		const unrelated = claimSharedOwner(
			record,
			process.pid,
			f.sessionId,
			"replacement",
			f.env,
			f.path,
		);
		assert.deepEqual(unrelated.owners, [process.ppid, process.pid]);
		handoffSharedOwner(f.path, record, process.ppid, f.sessionId, predecessor.instanceId, f.env);
		const handedOff = claimSharedOwner(
			readSessionMarker(f.path),
			process.pid,
			f.sessionId,
			"replacement",
			f.env,
			f.path,
		);
		assert.deepEqual(handedOff.owners, [process.pid]);
	});

	await it("prunes dead, corrupt, and missing-marker retirements without blocking a valid entry", (t) => {
		const f = sessionFixture(t);
		writeSessionMarker(f.path, { daemonOnly: true, owners: [process.pid] });
		const dir = join(f.cwd, ".pi-retired-handoffs");
		mkdirSync(dir);
		mkdirSync(join(dir, "00-stray.json"));
		writeFileSync(join(dir, "01-corrupt.json"), "{");
		const record = {
			instanceId: "retired",
			markerPath: f.path,
			sessionId: f.sessionId,
			ownerPid: process.pid,
			machineId: getLocalMachineId(f.env),
			createdAt: 0,
		};
		writeFileSync(
			join(dir, "02-dead.json"),
			JSON.stringify({ ...record, ownerPid: 2_147_483_647 }),
		);
		writeFileSync(
			join(dir, "03-missing.json"),
			JSON.stringify({ ...record, markerPath: join(dir, "absent") }),
		);
		recordRetiredHandoff({ ...record, env: f.env });
		assert.deepEqual([...retiredMarkerPathsForSession(f.sessionId, f.env)], [f.path]);
		assert.equal(readdirSync(dir).length, 2, "only the directory and valid file remain");
		rmSync(join(dir, "00-stray.json"), { recursive: true });
		rmSync(f.path);
		assert.equal(isRetiredHandoff(record.instanceId, f.path, f.sessionId, f.env), false);
		assert.equal(existsSync(dir), false);
	});

	await it("does not publish retirement for a predecessor lease the failing worker never tracked", async (t) => {
		const f = sessionFixture(t);
		writeSessionMarker(f.path, {
			daemonOnly: true,
			sessionName: f.sessionName,
			managedRoot: f.sessionName,
			owners: [process.pid],
			leases: [{ id: "previous", pid: process.pid, sessionId: f.sessionId, handoff: true }],
		});
		holdLock(f.path);
		const failures = await shutdownManaged({
			...f,
			runtime: initRuntime({}),
			markerFiles: [f.path],
			event: { type: "session_shutdown", reason: "reload" },
			signal: AbortSignal.timeout(40),
		});
		assert.equal(failures.length, 1);
		assert.equal(existsSync(join(f.cwd, ".pi-retired-handoffs")), false);
		assert.equal(readSessionMarker(f.path)?.leases?.[0]?.id, "previous");
	});

	await it("rolls back aborted managed registration without losing earlier fresh tracking", async (t) => {
		const f = sessionFixture(t);
		const runtime = initRuntime({});
		const request = { ...f, runtime, freshKey: "fresh", isClose: false };
		const canceled = AbortSignal.abort();
		await assert.rejects(runManaged({ ...request, signal: canceled }, successfulRun), {
			name: "AbortError",
		});
		assert.equal(runtime.managed.size, 0);
		assert.equal(runtime.activeFreshSessions.size, 0);
		assert.equal(existsSync(f.path), false);
		await runManaged(request, successfulRun);
		const original = runtime.managed.get(f.path);
		assert.ok(original !== undefined);
		await assert.rejects(runManaged({ ...request, signal: canceled }, successfulRun), {
			name: "AbortError",
		});
		assert.equal(runtime.managed.get(f.path), original);
		assert.equal(runtime.activeFreshSessions.get("fresh"), f.sessionName);
	});

	await it("does not restore an aborted waiter after a newer queued registration also aborts", async (t) => {
		const f = sessionFixture(t);
		const runtime = initRuntime({});
		const request = { ...f, runtime, freshKey: "fresh", isClose: false };
		holdLock(f.path);
		const older = new AbortController();
		const newer = new AbortController();
		const unexpected = async () => assert.fail("aborted registration dispatched");
		const first = assert.rejects(runManaged({ ...request, signal: older.signal }, unexpected), {
			name: "AbortError",
		});
		const second = assert.rejects(runManaged({ ...request, signal: newer.signal }, unexpected), {
			name: "AbortError",
		});
		try {
			older.abort();
			await first;
			assert.equal(runtime.managed.has(f.path), true);
		} finally {
			newer.abort();
			await second;
		}
		assert.equal(runtime.managed.size, 0);
		assert.equal(runtime.activeFreshSessions.size, 0);
	});

	await it("keeps the marker and lease when a newer open supersedes an unfinished managed close", async (t) => {
		const f = sessionFixture(t);
		const runtime = initRuntime({});
		const dispatch: PromiseWithResolvers<void> = Promise.withResolvers();
		const finish: PromiseWithResolvers<void> = Promise.withResolvers();
		const close = runManaged({ ...f, runtime, isClose: true }, async () => {
			dispatch.resolve();
			await finish.promise;
			return successfulRun();
		});
		await dispatch.promise;
		const open = runManaged({ ...f, runtime, isClose: false }, successfulRun);
		finish.resolve();
		await Promise.all([close, open]);
		assert.equal(runtime.managed.has(f.path), true);
		assert.equal(readSessionMarker(f.path)?.leases?.[0]?.id, runtime.instance);
	});

	await it("retains the lease after JSON close failure and cancels a contended post-close lock", async (t) => {
		const f = sessionFixture(t);
		const runtime = initRuntime({});
		const request = { ...f, runtime, isClose: true };
		const failed = await successfulRun();
		await runManaged(request, async () => ({
			proc: { ...failed.proc, stdout: '{"success":false,"error":"could not close"}' },
		}));
		assert.equal(readSessionMarker(f.path)?.leases?.[0]?.id, runtime.instance);

		const controller = new AbortController();
		const held: PromiseWithResolvers<void> = Promise.withResolvers();
		const release: PromiseWithResolvers<void> = Promise.withResolvers();
		let lock: Promise<void> | undefined;
		const closed = assert.rejects(
			runManaged({ ...request, signal: controller.signal }, async () => {
				lock = withSessionLock(
					`${f.path}.lock`,
					async () => {
						held.resolve();
						await release.promise;
					},
					undefined,
					f.env,
				);
				await held.promise;
				return successfulRun();
			}),
			{ name: "AbortError" },
		);
		try {
			await held.promise;
			controller.abort();
			assert.equal(await Promise.race([closed.then(() => true), sleep(250, false)]), true);
		} finally {
			release.resolve();
			await lock;
		}
		assert.equal(runtime.managed.has(f.path), true);
		assert.equal(readSessionMarker(f.path)?.leases?.[0]?.id, runtime.instance);
	});

	await it("expires stored approvals missing a PID or creation time without dispatching an unverified confirmation", async (t) => {
		const f = sessionFixture(t);
		writeFileSync(join(f.cwd, `${f.sessionName}.pid`), String(process.pid));
		const base: SharedSessionRecord = { daemonOnly: true, owners: [] };
		for (const identity of [{ daemonPid: process.pid }, { daemonCreationTime: "recorded" }]) {
			const record: SharedSessionRecord = {
				...base,
				pendingApproval: { id: "click", action: "click", ...identity },
			};
			writeSessionMarker(f.path, record);
			await assert.rejects(
				runSharedConfirmation({
					...f,
					record,
					expired: false,
					confirmationId: "click",
					command: "confirm",
					run: async () => assert.fail("unverified approval dispatched"),
				}),
				/approval expired/u,
			);
			assert.equal(readSessionMarker(f.path)?.pendingApproval, undefined);
			writeSessionMarker(f.path, record);
			const refreshed = await readLiveAttachmentRecord(f);
			assert.equal(refreshed.expired, true);
			assert.equal(readSessionMarker(f.path)?.pendingApproval, undefined);
		}
	});

	await it("retains complete approvals through unknown daemon probes and honors confirmation cancellation", async (t) => {
		const f = sessionFixture(t);
		writeFileSync(join(f.cwd, `${f.sessionName}.pid`), String(process.pid));
		const record: SharedSessionRecord = {
			owners: [],
			port: 9222,
			profileDir: join(f.cwd, "profile"),
			pendingApproval: {
				id: "click",
				action: "click",
				daemonPid: process.pid,
				daemonCreationTime: "recorded",
			},
		};
		writeSessionMarker(f.path, record);
		const kill = t.mock.method(process, "kill", () => {
			throw Object.assign(new Error("transient"), { code: "EIO" });
		});
		await assert.rejects(readLiveAttachmentRecord(f), /Cannot verify browser daemon PID/u);
		assert.deepEqual(readSessionMarker(f.path)?.pendingApproval, record.pendingApproval);
		await assert.rejects(
			runSharedConfirmation({
				...f,
				record,
				expired: false,
				confirmationId: "click",
				command: "deny",
				signal: AbortSignal.abort(),
				run: async () => assert.fail("aborted approval dispatched"),
			}),
			{ name: "AbortError" },
		);
		assert.equal(kill.mock.callCount(), 1, "the cancelled run did not probe the daemon");
		assert.deepEqual(readSessionMarker(f.path)?.pendingApproval, record.pendingApproval);
	});

	await it("seeds a missing pinned target without overwriting the daemon's existing binding", (t) => {
		const f = sessionFixture(t);
		const path = join(f.cwd, `${f.sessionName}.target`);
		ensurePinnedTargetBinding(f.sessionName, "old-target", f.cwd, f.env);
		assert.deepEqual(parseJsonRecord(readFileSync(path, "utf8")), {
			targetId: "old-target",
			url: "",
			pinned: true,
		});
		ensurePinnedTargetBinding(f.sessionName, "new-target", f.cwd, f.env);
		assert.equal(parseJsonRecord(readFileSync(path, "utf8"))["targetId"], "old-target");
		assert.ok(readdirSync(f.cwd).every((name) => !name.endsWith(".tmp")));
	});

	await it("surfaces root profile I/O failures without leaving temporary files", (t) => {
		const f = sessionFixture(t);
		const path = rootProfileSelectionPath(f.sessionName, f.inventory, f.env);
		assert.equal(readRootProfileSelection(f.sessionName, f.inventory, f.env), undefined);
		mkdirSync(path);
		assert.throws(() => readRootProfileSelection(f.sessionName, f.inventory, f.env), {
			code: "EISDIR",
		});
		assert.throws(() => writeRootProfileSelection(f.sessionName, f.inventory, f.env, "work"));
		assert.deepEqual(readdirSync(join(f.cwd, ".pi-tabs")), [basename(path)]);
	});

	await it("reconciles a closing profile without deleting a newer legacy selection under the lock", async (t) => {
		const f = sessionFixture(t);
		const { sessionName: baseRootSession, cwd, env, inventory } = f;
		const marker: SharedSessionRecord = { daemonOnly: true, owners: [] };
		writeSessionMarker(f.path, { ...marker, sharedProfile: "legacy" });
		writeRootProfileSelection(baseRootSession, inventory, env, "closing");
		const ready: PromiseWithResolvers<void> = Promise.withResolvers();
		const replace: PromiseWithResolvers<void> = Promise.withResolvers();
		const holder = withSessionLock(
			`${f.path}.lock`,
			async () => {
				ready.resolve();
				await replace.promise;
				writeSessionMarker(f.path, { ...marker, sharedProfile: "newer" });
			},
			undefined,
			env,
		);
		await ready.promise;
		const closing = reconcileClosedProfileSelection({
			baseRootSession,
			cwd,
			env,
			inventory,
			closedProfile: "closing",
			restoredProfile: "closing",
			profileExplicit: true,
		});
		replace.resolve();
		await holder;
		assert.deepEqual(await closing, {
			clearProfileOverride: true,
			preserveProfileOverride: false,
		});
		assert.equal(readRootProfileSelection(baseRootSession, inventory, env), undefined);
		assert.equal(readSessionMarker(f.path)?.sharedProfile, "newer");
	});

	await it("ignores whitespace-only profile selections and invalid managed host PIDs", () => {
		const profile = planSessionRoute({
			parsed: parseArgv(["get", "title"]),
			config: {
				mode: "profile",
				idleTimeoutMs: 0,
				defaultProfile: { policy: "always", name: " ", path: "\t" },
			},
			rootSessionId: "root",
			profileOverride: "  ",
		});
		assert.equal(profile.effectiveMode, "profile");
		assert.deepEqual(profile.injectedFlags, ["--session", buildRootSessionName("root")]);
		for (const pid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			assert.equal(resolveOwnerPid({ cwd: "", managedHost: { owner: { pid } } }), process.pid);
		}
		assert.equal(resolveOwnerPid({ cwd: "", managedHost: { owner: { pid: 42 } } }), 42);
	});

	await it("journals a colliding approval's expiration immediately and just once", () => {
		const entries: AgentBrowserLogicalState[] = [];
		const ledger = new LogicalLedger({
			appendEntry(type, state) {
				assert.equal(type, LOGICAL_STATE_CUSTOM_TYPE);
				entries.push(state);
			},
		});
		const start = createInitialLogicalState({ rootId: "root", sessionNamespace: "namespace" });
		ledger.publish(reduceLogicalState(start, { approval: { id: "same", action: "read" } }));
		ledger.checkApprovalAction({ id: "same", action: "click" });
		assert.equal(entries[1]?.expiredApprovalId, "same");
		assert.equal(entries[1].approval, undefined);
		ledger.checkApprovalAction({ id: "same", action: "click" });
		assert.equal(entries.length, 2);
	});
});
