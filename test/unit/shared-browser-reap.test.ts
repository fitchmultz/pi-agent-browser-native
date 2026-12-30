import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import {
	backfillClaimCreationTimeForPid,
	backfillLeaseCreationTimeForPid,
	getOwnedTargets,
	readSessionMarker,
	type SharedSessionRecord,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	hasLiveSessionOwner,
	reapDeadTabMarkers,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import {
	claimSharedOwner,
	isLiveOwnerPid,
	liveLeases,
	liveSharedOwners,
	releaseSharedOwner,
} from "../../extensions/agent-browser/lib/shared-ownership.js";
import {
	daemonInventory,
	buildRootSessionName,
} from "../../extensions/agent-browser/lib/session.js";
import {
	recordAttachmentAttempt,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import { readProcessCreationTimeSync } from "../../extensions/agent-browser/lib/process-observation.js";
import {
	closeSharedAttachedSession,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { stopSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { createIsolatedTestEnv, parseJsonRecord } from "../helpers.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

function installFakePs(dir: string, startFile: string, logFile: string): void {
	const ps = join(dir, "ps");
	writeFileSync(
		ps,
		`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
case "$*" in
	*"-o pid=,lstart="*)
		pids=
		previous=
		for arg in "$@"; do
			if [ "$previous" = "-p" ]; then pids=$arg; fi
			previous=$arg
		done
		old_ifs=$IFS
		IFS=,
		for pid in $pids; do
			if [ -n "$pid" ]; then printf '%s %s\\n' "$pid" "$(cat ${JSON.stringify(startFile)})"; fi
		done
		IFS=$old_ifs
		;;
	*)
		cat ${JSON.stringify(startFile)}
		;;
esac
`,
		{ mode: 0o755 },
	);
}

await it("keeps a live registered marker when reaping with an injected machine ID", async () => {
	const dir = mkdtempSync(join(tmpdir(), "piab-reap-machine-id-"));
	fixtures.tempDirs.push(dir);
	const machineId = `${getLocalMachineId()}:reap`;
	const env = createIsolatedTestEnv({
		AGENT_BROWSER_SOCKET_DIR: dir,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir,
		PI_AGENT_BROWSER_MACHINE_ID: machineId,
	});
	const root = "reap-machine-id";
	const sessionName = buildRootSessionName(root);
	const path = sessionPath(sessionName, dir, env);
	await runManaged(
		{
			runtime: initRuntime({}),
			inventory: daemonInventory(dir, env),
			sessionName,
			ownerPid: process.pid,
			sessionId: root,
			isClose: false,
			root,
			env,
		},
		async () => ({
			proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
		}),
	);
	const registered = readSessionMarker(path);
	assert.ok(registered);
	assert.equal(registered.machineId, machineId);
	assert.equal(
		registered.leases?.some((lease) => lease.pid === process.pid),
		true,
	);
	assert.deepEqual(
		await reapDeadTabMarkers({
			cwd: dir,
			env,
			callbacks: {
				closeRecordedTarget: async () => assert.fail("live tab must not be closed"),
				inspectActiveDaemonPid: async () => assert.fail("live owner must be checked first"),
				disconnectDaemon: async () => assert.fail("live daemon must not be disconnected"),
			},
		}),
		{ reapedRecords: [], unreapedRecords: [], hasUnknownUnreaped: false },
	);
	assert.deepEqual(readSessionMarker(path), registered);
});

await describe("shared persistent browser lifecycle", async () => {
	await it("scopes default inventory markers by runtime directory even when the profile root is shared", () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-xdg-"));
		fixtures.tempDirs.push(cwd);
		const id = "root";
		const paths = ["one", "two"].map((name) => {
			const runtime = join(cwd, name);
			const env = createIsolatedTestEnv({
				HOME: cwd,
				XDG_RUNTIME_DIR: runtime,
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				AGENT_BROWSER_NAMESPACE: undefined,
				AGENT_BROWSER_SOCKET_DIR: undefined,
				AGENT_BROWSER_CONFIG: undefined,
			});
			const digest = createHash("sha256")
				.update(join(runtime, "agent-browser"))
				.digest("hex")
				.slice(0, 16);
			const path = sessionPath(id, cwd, env);
			assert.equal(path, join(cwd, ".pi-tabs", `root.${digest}.json`));
			return path;
		});
		assert.notEqual(paths[0], paths[1]);
	});

	await it("only releases legacy unscoped markers in their original inventory", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-legacy-"));
		fixtures.tempDirs.push(cwd);
		const sessionName = "old-session";
		const env = createIsolatedTestEnv({
			HOME: cwd,
			XDG_RUNTIME_DIR: cwd,
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			AGENT_BROWSER_NAMESPACE: undefined,
			AGENT_BROWSER_CONFIG: undefined,
		});
		const custom = {
			...env,
			AGENT_BROWSER_NAMESPACE: "work",
			AGENT_BROWSER_SOCKET_DIR: join(cwd, "custom"),
		};
		mkdirSync(join(cwd, ".pi-tabs"));
		const file = join(cwd, ".pi-tabs", sessionName + ".json");
		const close = (inventory: NodeJS.ProcessEnv) =>
			closeSharedAttachedSession({ sessionName, cwd, env: inventory });
		const base = { sessionName, daemonOnly: true, owners: [process.pid] };
		writeFileSync(
			file,
			JSON.stringify({ ...base, socketDir: custom.AGENT_BROWSER_SOCKET_DIR, namespace: "work" }),
		);
		await close(env);
		await close({ ...custom, AGENT_BROWSER_NAMESPACE: "other" });
		await close({ ...custom, AGENT_BROWSER_SOCKET_DIR: cwd });
		assert.ok(existsSync(file));
		await close(custom);
		assert.equal(existsSync(file), false);
		writeFileSync(file, JSON.stringify(base));
		await close(custom);
		assert.ok(existsSync(file));
		await close(env);
		assert.equal(existsSync(file), false);
	});
	await it("assigns separate locks before simultaneous first use of two socket directories", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-scope-"));
		fixtures.tempDirs.push(cwd);
		const sessionName = "same-root";
		const env = createIsolatedTestEnv({ HOME: cwd, PI_AGENT_BROWSER_PROFILE_ROOT: cwd });
		const scope = (name: string) => ({ ...env, AGENT_BROWSER_SOCKET_DIR: join(cwd, name) });
		const [a, b] = [
			sessionPath(sessionName, cwd, scope("a")),
			sessionPath(sessionName, cwd, scope("b")),
		];
		assert.notEqual(a, b);
		const base = join(cwd, ".pi-tabs", sessionName + ".json");
		assert.notEqual(a, base);
		assert.notEqual(b, base);
		assert.notEqual(sessionPath(sessionName, cwd, env), base);
		assert.notEqual(
			sessionPath(sessionName, cwd, { ...env, AGENT_BROWSER_NAMESPACE: "work" }),
			base,
		);
		const first = async (name: string) =>
			withSharedSessionOwner(
				{
					sessionName,
					cwd,
					ownerPid: process.pid,
					env: scope(name),
					config: { mode: "shared", idleTimeoutMs: 0 },
				},
				async ({ path }) => path,
			);
		assert.deepEqual(await Promise.all([first("a"), first("b")]), [a, b]);
		assert.equal(parseJsonRecord(readFileSync(a, "utf8"))["socketDir"], join(cwd, "a"));
		assert.equal(parseJsonRecord(readFileSync(b, "utf8"))["socketDir"], join(cwd, "b"));
	});
	await it(
		"disconnects dead URL readers and attached sessions in the recorded inventory from another cwd",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-inventory-"));
			fixtures.tempDirs.push(dir);
			const log = join(dir, "calls"),
				bin = join(dir, "agent-browser-inventory");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
${FAKE_DAEMON}
 require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify({ns:process.env.AGENT_BROWSER_NAMESPACE,dir:process.env.AGENT_BROWSER_SOCKET_DIR})+"\\n");
 console.log(JSON.stringify({success:true,data:{closed:true}}));
`,
				{ mode: 0o755 },
			);
			const pid = await fixtures.spawnFakeDaemonProcess(bin);
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: "sockets",
				AGENT_BROWSER_NAMESPACE: "other",
			});
			const inventory = join(dir, "sockets", "namespaces", "other", "run");
			mkdirSync(inventory, { recursive: true });
			for (const sessionName of ["reader", "attached"]) {
				writeFileSync(join(inventory, sessionName + ".pid"), String(pid));
				await withSharedSessionOwner(
					{
						sessionName,
						ownerPid: process.pid,
						cwd: dir,
						env,
						config: { mode: "shared", idleTimeoutMs: 0 },
					},
					async ({ path, record }) => {
						assert.equal(record.namespace, "other");
						assert.equal(record.socketDir, join(dir, "sockets"));
						writeFileSync(
							path,
							JSON.stringify({
								...record,
								owners: [],
								...(sessionName === "attached" ? { port: 1234 } : {}),
							}),
						);
					},
				);
			}
			await closeSharedAttachedSession({
				sessionName: "elsewhere",
				cwd: inventory,
				env: { ...env, AGENT_BROWSER_NAMESPACE: "current" },
			});
			const calls = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseJsonRecord(line));
			assert.deepEqual(
				calls,
				Array.from({ length: 2 }, () => ({ ns: "other", dir: join(dir, "sockets") })),
			);
		},
	);

	await it(
		"retains unverified and approval-pending root and delegated daemons until a successful close",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-daemon-close-"));
			fixtures.tempDirs.push(dir);
			const log = join(dir, "calls"),
				bin = join(dir, "agent-browser-close");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
${FAKE_DAEMON}
 require("node:fs").appendFileSync(${JSON.stringify(log)},process.argv.join(" ")+"\\n");
 console.log(JSON.stringify({success:true,data:process.env.CONFIRM?{confirmation_required:true,confirmation_id:"id",action:"close"}:{closed:true}}));
`,
				{ mode: 0o755 },
			);
			const pid = await fixtures.spawnFakeDaemonProcess(bin);
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				CONFIRM: "1",
			});
			const sessionName = "pi-root-retry",
				marker = sessionPath(sessionName, dir, env);
			mkdirSync(join(dir, ".pi-tabs"));
			writeFileSync(marker, JSON.stringify({ sessionName, daemonOnly: true, owners: [] }));
			writeFileSync(join(dir, sessionName + ".pid"), String(pid));
			const options = { sessionName, cwd: dir, env };
			if (process.platform === "darwin") {
				const unknown = { ...options, env: { ...env, PATH: dir } };
				const result = await closeSharedAttachedSession(unknown);
				assert.equal(result.closed, false);
				assert.match(result.stderr, /Cannot verify/u);
				await closeSharedAttachedSession({ ...unknown, sessionName: "elsewhere" });
				assert.ok(existsSync(marker));
				assert.equal(existsSync(log), false);
			}
			assert.equal((await closeSharedAttachedSession(options)).closed, false);
			assert.ok(existsSync(marker));
			await closeSharedAttachedSession({ ...options, sessionName: "elsewhere" });
			assert.ok(existsSync(marker));
			const config = { mode: "shared" as const, idleTimeoutMs: 0 };
			mkdirSync(join(dir, "profile"));
			const hold = join(dir, "profile", ".pi-headed-hold.json");
			writeFileSync(hold, "");
			writeFileSync(join(dir, "pi-shared-browser.pid"), String(pid));
			await assert.rejects(stopSharedHost({ cwd: dir, env, config }), /confirmation_required/u);
			assert.ok(existsSync(hold));
			delete env["CONFIRM"];
			assert.equal((await closeSharedAttachedSession(options)).closed, true);
			assert.equal(existsSync(marker), false);
			await stopSharedHost({ cwd: dir, env, config });
			assert.equal(existsSync(hold), false);
			assert.match(readFileSync(log, "utf8"), /pi-shared-browser close/u);
		},
	);

	await it(
		"rejects recycled-PID leases and owners while preserving legacy identity-less records",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recycled-owner-"));
			fixtures.tempDirs.push(dir);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				AGENT_BROWSER_NAMESPACE: undefined,
				AGENT_BROWSER_CONFIG: undefined,
			});
			const path = sessionPath("recycled-owner", dir, env);
			const actualCreationTime = readProcessCreationTimeSync(process.pid);
			assert.ok(actualCreationTime !== undefined);
			const base = {
				daemonOnly: true as const,
				owners: [process.pid],
				sharedOwners: [process.pid],
			};
			const staleClaim = {
				pid: process.pid,
				sessionId: "root",
				creationTime: "stale-start-time",
			};
			const staleLease = {
				id: "lease-1",
				pid: process.pid,
				sessionId: "root",
				creationTime: "stale-start-time",
			};
			writeSessionMarker(path, {
				...base,
				sharedClaims: [staleClaim],
				leases: [staleLease],
			});
			const recycled = readSessionMarker(path);
			assert.ok(recycled !== undefined);
			assert.deepEqual(liveSharedOwners(recycled), []);
			assert.deepEqual(liveLeases(recycled), []);
			assert.equal(hasLiveSessionOwner(recycled), false);

			writeSessionMarker(path, {
				...base,
				sharedClaims: [{ ...staleClaim, creationTime: actualCreationTime }],
				leases: [{ ...staleLease, creationTime: actualCreationTime }],
			});
			const live = readSessionMarker(path);
			assert.ok(live !== undefined);
			assert.deepEqual(liveSharedOwners(live), [process.pid]);
			assert.equal(liveLeases(live).length, 1);
			assert.equal(hasLiveSessionOwner(live), true);

			writeSessionMarker(path, {
				...base,
				leases: [{ id: "legacy-lease", pid: process.pid, sessionId: "root" }],
			});
			const legacy = readSessionMarker(path);
			assert.ok(legacy !== undefined);
			assert.deepEqual(liveSharedOwners(legacy), [process.pid]);
			assert.equal(liveLeases(legacy).length, 1);
			assert.equal(hasLiveSessionOwner(legacy), true);
		},
	);

	await it(
		"reaps markers whose only owner is a recycled PID so a leaked shared host can stop",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recycled-reap-"));
			fixtures.tempDirs.push(dir);
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const env = createIsolatedTestEnv({
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
				AGENT_BROWSER_NAMESPACE: undefined,
				AGENT_BROWSER_CONFIG: undefined,
			});
			const recycledPath = sessionPath("recycled-reap", dir, env);
			writeSessionMarker(recycledPath, {
				port: 9222,
				browserId: "/devtools/browser/fixture",
				profileDir: join(dir, "profile"),
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				sharedOwners: [process.pid],
				ownerCreationTimes: { [String(process.pid)]: "stale-start-time" },
				sharedClaims: [{ pid: process.pid, sessionId: "root", creationTime: "stale-start-time" }],
				targetId: "T_RECYCLED",
				ownedTargetIds: ["T_RECYCLED"],
			});
			const legacyPath = sessionPath("legacy-live", dir, env);
			writeSessionMarker(legacyPath, {
				port: 9222,
				browserId: "/devtools/browser/fixture",
				profileDir: join(dir, "profile"),
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				sharedOwners: [process.pid],
				targetId: "T_LEGACY",
				ownedTargetIds: ["T_LEGACY"],
			});
			const closedTargets: string[] = [];
			const summary = await reapDeadTabMarkers({
				cwd: dir,
				env,
				callbacks: {
					async closeRecordedTarget(record) {
						closedTargets.push(...getOwnedTargets(record));
						return { closed: true };
					},
					inspectActiveDaemonPid: async () => ({ status: "dead" }),
					disconnectDaemon: async () => assert.fail("no daemon to disconnect"),
				},
			});
			assert.equal(summary.reapedRecords.length, 1);
			assert.deepEqual(closedTargets, ["T_RECYCLED"]);
			assert.equal(existsSync(recycledPath), false);
			assert.equal(existsSync(legacyPath), true);
		},
	);

	await it(
		"deduplicates process identity reads within one ownership pass but re-reads on later passes",
		{ skip: process.platform !== "darwin" },
		(t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-owner-identity-pass-"));
			fixtures.tempDirs.push(dir);
			const countFile = join(dir, "ps-count");
			const startFile = join(dir, "ps-start");
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			writeFileSync(startFile, startOne);
			const ps = join(dir, "ps");
			writeFileSync(
				ps,
				`#!/bin/sh
printf x >> ${JSON.stringify(countFile)}
cat ${JSON.stringify(startFile)}
`,
			);
			chmodSync(ps, 0o755);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			assert.ok(child.pid !== undefined);
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const record = {
				daemonOnly: true as const,
				owners: [child.pid],
				sharedOwners: [child.pid],
				sharedClaims: [{ pid: child.pid, sessionId: "root", creationTime: startOne }],
				leases: [{ id: "lease", pid: child.pid, sessionId: "root", creationTime: startOne }],
				ownerCreationTimes: { [String(child.pid)]: startOne },
			};
			const psCalls = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);

			const previousPath = process.env["PATH"];
			process.env["PATH"] = `${dir}:${previousPath ?? ""}`;
			try {
				const claimed = claimSharedOwner(record, child.pid, "root");
				assert.deepEqual(claimed.sharedOwners, [child.pid]);
				assert.equal(psCalls(), 1, "one ownership pass must share its identity lookup");

				writeFileSync(startFile, startTwo);
				assert.deepEqual(liveSharedOwners(record), []);
				assert.equal(psCalls(), 2, "later passes must refresh process identity");
			} finally {
				if (previousPath === undefined) {
					delete process.env["PATH"];
				} else {
					process.env["PATH"] = previousPath;
				}
			}
		},
	);

	await it(
		"prefetches all shared owner PIDs in one batch before claiming ownership",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-multi-owner-prefetch-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const children = [0, 1].map(() =>
				spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
			);
			t.after(() => {
				for (const child of children) {
					if (child.exitCode === null) {
						child.kill("SIGTERM");
					}
				}
			});
			const firstPid = children[0]?.pid;
			const secondPid = children[1]?.pid;
			assert.ok(firstPid !== undefined && secondPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env["PATH"] ?? ""}`,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			const sessionName = "multi-owner-prefetch";
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			writeSessionMarker(sessionPath(sessionName, dir, env), {
				daemonOnly: true,
				owners: [firstPid, secondPid],
				sharedOwners: [firstPid, secondPid],
				sharedClaims: [
					{ pid: firstPid, sessionId: "root", creationTime: startOne },
					{ pid: secondPid, sessionId: "root", creationTime: startOne },
				],
				leases: [
					{ id: "lease-1", pid: firstPid, sessionId: "root", creationTime: startOne },
					{ id: "lease-2", pid: secondPid, sessionId: "root", creationTime: startOne },
				],
				ownerCreationTimes: {
					[String(firstPid)]: startOne,
					[String(secondPid)]: startOne,
				},
			});
			const previousPath = process.env["PATH"];
			process.env["PATH"] = `${dir}:${previousPath ?? ""}`;
			try {
				const claimed = await withSharedSessionOwner(
					{
						sessionName,
						ownerPid: firstPid,
						sessionId: "root",
						config: { mode: "shared", idleTimeoutMs: 0 },
						cwd: dir,
						env,
					},
					async (state) => state.record,
				);
				assert.deepEqual(
					[...claimed.owners].sort((a, b) => a - b),
					[firstPid, secondPid].sort((a, b) => a - b),
				);
				const ownerCalls = readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.filter((line) => line.includes(String(firstPid)) || line.includes(String(secondPid)));
				assert.equal(ownerCalls.length, 1, ownerCalls.join("\n"));
				assert.match(ownerCalls[0] ?? "", new RegExp(`${firstPid},${secondPid}`, "u"));
			} finally {
				if (previousPath === undefined) {
					delete process.env["PATH"];
				} else {
					process.env["PATH"] = previousPath;
				}
			}
		},
	);

	await it(
		"refreshes process identity inside the shared-session callback instead of across the lock",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-pass-scope-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env["PATH"] ?? ""}`,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			await withSharedSessionOwner(
				{
					sessionName: "shared-pass-scope",
					ownerPid,
					sessionId: "root",
					config: { mode: "shared", idleTimeoutMs: 0 },
					cwd: dir,
					env,
				},
				async () => {
					writeFileSync(startFile, startTwo);
					assert.equal(readProcessCreationTimeSync(ownerPid, env, "darwin"), startTwo);
				},
			);
		},
	);

	await it(
		"refreshes process identity inside runManaged instead of across its full lifetime",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-managed-pass-scope-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env["PATH"] ?? ""}`,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			const runtime = initRuntime({});
			await runManaged(
				{
					runtime,
					inventory: daemonInventory(dir, env),
					sessionName: "managed-pass-scope",
					ownerPid,
					sessionId: "root",
					isClose: false,
					root: "root",
					env,
				},
				async () => {
					writeFileSync(startFile, startTwo);
					assert.equal(readProcessCreationTimeSync(ownerPid, env, "darwin"), startTwo);
					return {
						proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
					};
				},
			);
		},
	);

	await it(
		"filters legacy sharedClaims against ownerCreationTimes when merging and retaining claims",
		{ skip: process.platform !== "darwin" },
		(t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-claim-filter-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			writeFileSync(startFile, startTwo);
			const previousPath = process.env["PATH"];
			process.env["PATH"] = `${dir}:${previousPath ?? ""}`;
			try {
				const record = {
					daemonOnly: true as const,
					owners: [pid],
					sharedOwners: [pid],
					ownerCreationTimes: { [String(pid)]: startOne },
					sharedClaims: [{ pid, sessionId: "root" }],
				};
				const claimed = claimSharedOwner(record, pid);
				assert.deepEqual(claimed.sharedClaims, []);

				const marker = join(dir, "release-marker.json");
				const liveRecord = {
					daemonOnly: true as const,
					owners: [pid],
					sharedOwners: [pid],
					ownerCreationTimes: { [String(pid)]: startTwo },
					sharedClaims: [{ pid, sessionId: "other-session" }],
				};
				assert.equal(releaseSharedOwner(marker, liveRecord, pid, "current-session"), false);
				assert.deepEqual(readSessionMarker(marker)?.sharedClaims, [
					{ pid, sessionId: "other-session" },
				]);
			} finally {
				if (previousPath === undefined) {
					delete process.env["PATH"];
				} else {
					process.env["PATH"] = previousPath;
				}
			}
		},
	);

	await it(
		"deletes stale ownerCreationTimes when identity reads return undefined during claim or lease writes",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-stale-owner-times-"));
			fixtures.tempDirs.push(dir);
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const previousPath = process.env["PATH"];
			process.env["PATH"] = `${dir}:${previousPath ?? ""}`;
			try {
				const record = {
					daemonOnly: true as const,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
					sharedClaims: [{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" }],
				};
				const claimed = claimSharedOwner(record, ownerPid, "root");
				assert.equal(claimed.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.deepEqual(claimed.sharedClaims, [{ pid: ownerPid, sessionId: "root" }]);
				const { ownerCreationTimes: _staleTimes, ...recordBase } = record;
				writeFileSync(startFile, "recovered-start-time");
				assert.deepEqual(liveSharedOwners({ ...recordBase, ...claimed }), [ownerPid]);
			} finally {
				if (previousPath === undefined) {
					delete process.env["PATH"];
				} else {
					process.env["PATH"] = previousPath;
				}
			}

			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env["PATH"] ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				AGENT_BROWSER_SOCKET_DIR: dir,
			});
			mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
			const root = "root";
			const sessionName = "managed-stale-owner-times";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				managedRoot: buildRootSessionName(root),
				ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
				sharedClaims: [{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" }],
			});
			const runtime = initRuntime({});
			await runManaged(
				{
					runtime,
					inventory: daemonInventory(dir, env),
					sessionName,
					ownerPid,
					sessionId: "root",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
				}),
			);
			assert.equal(readSessionMarker(path)?.ownerCreationTimes?.[String(ownerPid)], undefined);

			const reloadRoot = "reload-root";
			const rootSessionName = buildRootSessionName(reloadRoot);
			const reloadPath = sessionPath(rootSessionName, dir, env);
			writeSessionMarker(reloadPath, {
				daemonOnly: true,
				sessionName: rootSessionName,
				managedRoot: rootSessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				leases: [{ id: "handoff-lease", pid: ownerPid, sessionId: reloadRoot, handoff: true }],
				ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
				sharedClaims: [{ pid: ownerPid, sessionId: reloadRoot, creationTime: "stale-start-time" }],
			});
			assert.deepEqual(
				await shutdownManaged({
					sessionId: reloadRoot,
					root: reloadRoot,
					env,
					cwd: dir,
					runtime: initRuntime({}),
					ownerPid,
					event: { type: "session_shutdown", reason: "reload" },
				}),
				[],
			);
			assert.equal(
				readSessionMarker(reloadPath)?.ownerCreationTimes?.[String(ownerPid)],
				undefined,
			);
		},
	);

	await it(
		"preserves live legacy sibling claims when learning or matching ownerCreationTimes",
		{ skip: process.platform !== "darwin" },
		(t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-live-legacy-claim-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, startOne);
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			const base = {
				daemonOnly: true as const,
				owners: [pid],
				sharedOwners: [pid],
				sharedClaims: [{ pid, sessionId: "sibling" }],
			};
			const previousPath = process.env["PATH"];
			process.env["PATH"] = `${dir}:${previousPath ?? ""}`;
			try {
				const learned = claimSharedOwner(base, pid, "root");
				assert.equal(learned.ownerCreationTimes?.[String(pid)], startOne);
				const learnedClaims = learned.sharedClaims;
				assert.ok(learnedClaims !== undefined);
				assert.deepEqual(learnedClaims.map((entry) => entry.sessionId).sort(), ["root", "sibling"]);
				const learnedSibling = learnedClaims.find((entry) => entry.sessionId === "sibling");
				assert.ok(learnedSibling !== undefined);
				assert.ok(
					learnedSibling.creationTime === undefined || learnedSibling.creationTime === startOne,
				);
				assert.equal(
					learnedClaims.find((entry) => entry.sessionId === "root")?.creationTime,
					startOne,
				);

				const matched = claimSharedOwner(
					{ ...base, ownerCreationTimes: { [String(pid)]: startOne } },
					pid,
					"root",
				);
				const matchedClaims = matched.sharedClaims;
				assert.ok(matchedClaims !== undefined);
				assert.deepEqual(matchedClaims.map((entry) => entry.sessionId).sort(), ["root", "sibling"]);
				assert.equal(matched.ownerCreationTimes?.[String(pid)], startOne);

				writeFileSync(startFile, startTwo);
				const reused = claimSharedOwner(
					{ ...base, ownerCreationTimes: { [String(pid)]: startOne } },
					pid,
					"root",
				);
				const reusedClaims = reused.sharedClaims;
				assert.ok(reusedClaims !== undefined);
				assert.deepEqual(
					reusedClaims.map((entry) => entry.sessionId),
					["root"],
				);
				assert.equal(reusedClaims[0]?.creationTime, startTwo);
				assert.equal(reused.ownerCreationTimes?.[String(pid)], startTwo);
			} finally {
				if (previousPath === undefined) {
					delete process.env["PATH"];
				} else {
					process.env["PATH"] = previousPath;
				}
			}
		},
	);

	await it(
		"clears stale owner state in shared-session markers when the own PID lookup is unreadable",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-stale-owner-times-"));
			fixtures.tempDirs.push(dir);
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env["PATH"] ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const sessionName = "shared-stale-owner-times";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				ownerCreationTimes: { [String(ownerPid)]: "stale-start-time" },
				sharedClaims: [{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" }],
			});
			const record = await withSharedSessionOwner(
				{
					sessionName,
					ownerPid,
					sessionId: "root",
					config: { mode: "shared", idleTimeoutMs: 0 },
					cwd: dir,
					env,
				},
				async (state) => state.record,
			);
			assert.equal(record.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.deepEqual(record.sharedClaims, [{ pid: ownerPid, sessionId: "root" }]);
			const persisted = readSessionMarker(path);
			assert.equal(persisted?.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.deepEqual(persisted?.sharedClaims, [{ pid: ownerPid, sessionId: "root" }]);
			assert.ok(!JSON.stringify(persisted).includes("stale-start-time"));
			writeFileSync(startFile, "recovered-start-time");
			assert.deepEqual(liveSharedOwners(persisted), [ownerPid]);
		},
	);

	await it(
		"preserves ownerCreationTimes for unrelated PIDs during lease and handoff writes",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-preserve-third-party-times-"));
			fixtures.tempDirs.push(dir);
			const thirdStart = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const children = [0, 1].map(() =>
				spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
			);
			t.after(() => {
				for (const child of children) {
					if (child.exitCode === null) {
						child.kill("SIGTERM");
					}
				}
			});
			const ownerPid = children[0]?.pid;
			const thirdPid = children[1]?.pid;
			assert.ok(ownerPid !== undefined && thirdPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${process.env["PATH"] ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const root = "root";
			const sessionName = "managed-preserve-third-party-times";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid, thirdPid],
				sharedOwners: [ownerPid, thirdPid],
				managedRoot: buildRootSessionName(root),
				ownerCreationTimes: {
					[String(ownerPid)]: "stale-start-time",
					[String(thirdPid)]: thirdStart,
				},
				sharedClaims: [
					{ pid: ownerPid, sessionId: "root", creationTime: "stale-start-time" },
					{ pid: thirdPid, sessionId: "root", creationTime: thirdStart },
				],
			});
			const runtime = initRuntime({});
			await runManaged(
				{
					runtime,
					inventory: daemonInventory(dir, env),
					sessionName,
					ownerPid,
					sessionId: "root",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
				}),
			);
			const afterLease = readSessionMarker(path);
			assert.ok(afterLease !== undefined);
			assert.equal(afterLease.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.equal(afterLease.ownerCreationTimes?.[String(thirdPid)], thirdStart);
			assert.ok(afterLease.sharedOwners?.includes(thirdPid) === true);

			const reloadRoot = "reload-preserve-third-party-times";
			const rootSessionName = buildRootSessionName(reloadRoot);
			const reloadPath = sessionPath(rootSessionName, dir, env);
			writeSessionMarker(reloadPath, {
				daemonOnly: true,
				sessionName: rootSessionName,
				managedRoot: rootSessionName,
				owners: [ownerPid, thirdPid],
				sharedOwners: [ownerPid, thirdPid],
				leases: [
					{ id: "handoff-lease", pid: ownerPid, sessionId: reloadRoot, handoff: true },
					{ id: "third-lease", pid: thirdPid, sessionId: reloadRoot, creationTime: thirdStart },
				],
				ownerCreationTimes: {
					[String(ownerPid)]: "stale-start-time",
					[String(thirdPid)]: thirdStart,
				},
				sharedClaims: [
					{ pid: ownerPid, sessionId: reloadRoot, creationTime: "stale-start-time" },
					{ pid: thirdPid, sessionId: reloadRoot, creationTime: thirdStart },
				],
			});
			assert.deepEqual(
				await shutdownManaged({
					sessionId: reloadRoot,
					root: reloadRoot,
					env,
					cwd: dir,
					runtime: initRuntime({}),
					ownerPid,
					event: { type: "session_shutdown", reason: "reload" },
				}),
				[],
			);
			const afterHandoff = readSessionMarker(reloadPath);
			assert.equal(afterHandoff?.ownerCreationTimes?.[String(ownerPid)], undefined);
			assert.equal(afterHandoff?.ownerCreationTimes?.[String(thirdPid)], thirdStart);
		},
	);

	await it(
		"strips stale owner stamps across all structures and recognizes recovered live owners",
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-recovered-owner-stamps-"));
			fixtures.tempDirs.push(dir);
			const startOne = "Tue Jan  1 01:02:03 2030";
			const startTwo = "Wed Jan  2 04:05:06 2031";
			const startFile = join(dir, "ps-start");
			const logFile = join(dir, "ps.log");
			writeFileSync(startFile, "");
			writeFileSync(logFile, "");
			installFakePs(dir, startFile, logFile);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const previousPath = process.env["PATH"];
			process.env["PATH"] = `${dir}:${previousPath ?? ""}`;
			const env = createIsolatedTestEnv({
				PATH: `${dir}:${previousPath ?? ""}`,
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const root = "root";
			const managedRoot = buildRootSessionName(root);
			const assertRecovered = (persisted: SharedSessionRecord | undefined): void => {
				assert.ok(persisted !== undefined);
				assert.deepEqual(liveSharedOwners(persisted), [ownerPid]);
				assert.equal(hasLiveSessionOwner(persisted), true);
			};
			try {
				const sessionA = "combo-managed-managed";
				const pathA = sessionPath(sessionA, dir, env);
				writeSessionMarker(pathA, {
					daemonOnly: true,
					sessionName: sessionA,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					leases: [
						{
							id: "old-managed-lease",
							pid: ownerPid,
							sessionId: "old-root",
							creationTime: startOne,
						},
					],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				await runManaged(
					{
						runtime: initRuntime({}),
						inventory: daemonInventory(dir, env),
						sessionName: sessionA,
						ownerPid,
						sessionId: "new-root",
						isClose: false,
						root,
						env,
					},
					async () => ({
						proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
					}),
				);
				const persistedA = readSessionMarker(pathA);
				assert.ok(persistedA !== undefined);
				assert.equal(persistedA.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedA.leases !== undefined);
				assert.ok(persistedA.leases.some((lease) => lease.id === "old-managed-lease"));
				assert.ok(persistedA.leases.every((lease) => lease.creationTime === undefined));
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedA);

				writeFileSync(startFile, "");
				const sessionB = "combo-shared-claim-managed-lease";
				const pathB = sessionPath(sessionB, dir, env);
				writeSessionMarker(pathB, {
					daemonOnly: true,
					sessionName: sessionB,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					sharedClaims: [{ pid: ownerPid, sessionId: "old-root", creationTime: startOne }],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				await runManaged(
					{
						runtime: initRuntime({}),
						inventory: daemonInventory(dir, env),
						sessionName: sessionB,
						ownerPid,
						sessionId: "new-root",
						isClose: false,
						root,
						env,
					},
					async () => ({
						proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
					}),
				);
				const persistedB = readSessionMarker(pathB);
				assert.ok(persistedB !== undefined);
				assert.equal(persistedB.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedB.sharedClaims !== undefined);
				assert.ok(persistedB.sharedClaims.some((claim) => claim.sessionId === "old-root"));
				assert.ok(persistedB.sharedClaims.every((claim) => claim.creationTime === undefined));
				assert.ok((persistedB.leases ?? []).every((lease) => lease.creationTime === undefined));
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedB);

				writeFileSync(startFile, "");
				const sessionC = "combo-managed-lease-shared-claim";
				const pathC = sessionPath(sessionC, dir, env);
				writeSessionMarker(pathC, {
					daemonOnly: true,
					sessionName: sessionC,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					leases: [
						{
							id: "old-managed-lease",
							pid: ownerPid,
							sessionId: "old-root",
							creationTime: startOne,
						},
					],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				await withSharedSessionOwner(
					{
						sessionName: sessionC,
						ownerPid,
						sessionId: "root",
						config: { mode: "shared", idleTimeoutMs: 0 },
						cwd: dir,
						env,
					},
					async (state) => state.record,
				);
				const persistedC = readSessionMarker(pathC);
				assert.ok(persistedC !== undefined);
				assert.equal(persistedC.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedC.leases !== undefined);
				assert.ok(persistedC.leases.some((lease) => lease.id === "old-managed-lease"));
				assert.ok(persistedC.leases.every((lease) => lease.creationTime === undefined));
				assert.ok(
					(persistedC.sharedClaims ?? []).every((claim) => claim.creationTime === undefined),
				);
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedC);

				writeFileSync(startFile, "");
				const pathD = join(dir, "release-stale-stamps.json");
				writeSessionMarker(pathD, {
					daemonOnly: true,
					sessionName: "release-stale-stamps",
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					leases: [
						{
							id: "sibling-lease",
							pid: ownerPid,
							sessionId: "sibling",
							creationTime: startOne,
						},
					],
					sharedClaims: [{ pid: ownerPid, sessionId: "sibling", creationTime: startOne }],
					ownerCreationTimes: { [String(ownerPid)]: startOne },
				});
				const recordD = readSessionMarker(pathD);
				assert.ok(recordD !== undefined);
				assert.equal(releaseSharedOwner(pathD, recordD, ownerPid, "current-session"), false);
				const persistedD = readSessionMarker(pathD);
				assert.ok(persistedD !== undefined);
				assert.equal(persistedD.ownerCreationTimes?.[String(ownerPid)], undefined);
				assert.ok(persistedD.leases?.every((lease) => lease.creationTime === undefined) === true);
				assert.ok(
					persistedD.sharedClaims?.every((claim) => claim.creationTime === undefined) === true,
				);
				writeFileSync(startFile, startTwo);
				assertRecovered(persistedD);

				const mixed: SharedSessionRecord = {
					daemonOnly: true,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					sharedClaims: [{ pid: ownerPid, sessionId: "old", creationTime: startOne }],
					leases: [{ id: "new", pid: ownerPid, sessionId: "new" }],
				};
				assert.deepEqual(liveSharedOwners(mixed), [ownerPid]);
				assert.equal(hasLiveSessionOwner(mixed), true);
			} finally {
				if (previousPath === undefined) {
					delete process.env["PATH"];
				} else {
					process.env["PATH"] = previousPath;
				}
			}
		},
	);

	await it(
		"rejects legacy unstamped claims when ownerCreationTimes detects PID reuse",
		{ skip: process.platform === "win32" },
		(t) => {
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const record: SharedSessionRecord = {
				daemonOnly: true,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				sharedClaims: [{ pid: ownerPid, sessionId: "dead-legacy" }],
				ownerCreationTimes: { [String(ownerPid)]: "Mon Jan  1 00:00:00 2020" },
			};
			assert.equal(isLiveOwnerPid(record, ownerPid), false);
			assert.deepEqual(liveSharedOwners(record), []);
			assert.equal(hasLiveSessionOwner(record), false);
		},
	);

	await it(
		"does not rebuild stale ownerCreationTimes from claims when an unstamped lease exists",
		{ skip: process.platform === "win32" },
		(t) => {
			const children = [0, 1].map(() =>
				spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
			);
			t.after(() => {
				for (const child of children) {
					if (child.exitCode === null) {
						child.kill("SIGTERM");
					}
				}
			});
			const ownerPid = children[0]?.pid;
			const otherPid = children[1]?.pid;
			assert.ok(ownerPid !== undefined && otherPid !== undefined);
			const record: SharedSessionRecord = {
				daemonOnly: true,
				owners: [ownerPid, otherPid],
				sharedOwners: [ownerPid, otherPid],
				sharedClaims: [
					{
						pid: ownerPid,
						sessionId: "old-session",
						creationTime: "Mon Jan  1 00:00:00 2020",
					},
				],
				leases: [{ id: "new-lease", pid: ownerPid, sessionId: "new-session" }],
			};
			const claimed = claimSharedOwner(record, otherPid, "other-session");
			assert.equal(claimed.ownerCreationTimes?.[String(ownerPid)], undefined);
			const persisted: SharedSessionRecord = { ...record, ...claimed };
			assert.deepEqual(
				liveSharedOwners(persisted).sort((a, b) => a - b),
				[ownerPid, otherPid].sort((a, b) => a - b),
			);
		},
	);

	await it("pending approval attachment writes omit stale ownerCreationTimes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-approval-owner-times-"));
		fixtures.tempDirs.push(dir);
		const env = createIsolatedTestEnv({
			HOME: dir,
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
			AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
		});
		const path = join(dir, "approval-marker.json");
		const stale = "Mon Jan  1 00:00:00 2020";
		const result = await recordAttachmentAttempt({
			path,
			prev: {
				sessionName: "approval-session",
				owners: [process.pid],
				sharedOwners: [process.pid],
				ownerCreationTimes: { [String(process.pid)]: stale },
				port: 9222,
				browserId: "/devtools/browser/test",
			},
			host: { port: 9222, browserId: "/devtools/browser/test" },
			ownership: { owners: [process.pid], sharedOwners: [process.pid] },
			sessionName: "approval-session",
			cwd: dir,
			env,
			existingTarget: undefined,
			attempt: {
				approval: { id: "approval-1", action: "click" },
				proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
			},
		});
		assert.ok(result !== undefined);
		const saved = readSessionMarker(path);
		assert.ok(saved !== undefined);
		assert.equal(saved.ownerCreationTimes?.[String(process.pid)], undefined);
		assert.equal(saved.pendingApproval?.id, "approval-1");
	});

	await it(
		"releaseSharedOwner omits stale ownerCreationTimes when releasing the last stamped owner",
		{ skip: process.platform === "win32" },
		() => {
			const dir = mkdtempSync(join(tmpdir(), "piab-release-owner-times-"));
			fixtures.tempDirs.push(dir);
			const path = join(dir, "release-marker.json");
			const stale = "Mon Jan  1 00:00:00 2020";
			const record: SharedSessionRecord = {
				daemonOnly: true,
				owners: [process.pid],
				sharedOwners: [process.pid],
				ownerCreationTimes: { [String(process.pid)]: stale },
				sharedClaims: [{ pid: process.pid, sessionId: "current-session", creationTime: stale }],
			};
			assert.equal(releaseSharedOwner(path, record, process.pid, "current-session"), true);
			const saved = readSessionMarker(path);
			assert.ok(saved !== undefined);
			assert.equal(saved.ownerCreationTimes?.[String(process.pid)], undefined);
		},
	);

	await it(
		"backfills unstamped siblings with freshly verified owner identity",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-verified-owner-backfill-"));
			fixtures.tempDirs.push(dir);
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(() => {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			});
			const ownerPid = child.pid;
			assert.ok(ownerPid !== undefined);
			const env = createIsolatedTestEnv({
				PATH: process.env["PATH"] ?? "",
				HOME: dir,
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
				AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
			});
			mkdirSync(join(dir, "profiles", ".pi-tabs"), { recursive: true });
			const root = "root";
			const managedRoot = buildRootSessionName(root);
			const sessionName = "verified-owner-managed";
			const path = sessionPath(sessionName, dir, env);
			writeSessionMarker(path, {
				daemonOnly: true,
				sessionName,
				owners: [ownerPid],
				sharedOwners: [ownerPid],
				managedRoot,
				sharedClaims: [{ pid: ownerPid, sessionId: "legacy" }],
				leases: [{ id: "legacy-lease", pid: ownerPid, sessionId: "legacy" }],
			});
			const fresh = readProcessCreationTimeSync(ownerPid, env);
			assert.ok(fresh !== undefined);
			await runManaged(
				{
					runtime: initRuntime({}),
					inventory: daemonInventory(dir, env),
					sessionName,
					ownerPid,
					sessionId: "root",
					isClose: false,
					root,
					env,
				},
				async () => ({
					proc: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false },
				}),
			);
			const persisted = readSessionMarker(path);
			assert.ok(persisted !== undefined);
			assert.equal(persisted.ownerCreationTimes?.[String(ownerPid)], fresh);
			assert.ok(persisted.sharedClaims?.every((claim) => claim.creationTime === fresh) === true);
			assert.ok(persisted.leases?.every((lease) => lease.creationTime === fresh) === true);

			const claimed = claimSharedOwner(
				{
					daemonOnly: true,
					owners: [ownerPid],
					sharedOwners: [ownerPid],
					managedRoot,
					sharedClaims: [{ pid: ownerPid, sessionId: "legacy" }],
					leases: [{ id: "legacy-lease", pid: ownerPid, sessionId: "legacy" }],
				},
				ownerPid,
				"root",
			);
			assert.equal(claimed.ownerCreationTimes?.[String(ownerPid)], fresh);
			assert.ok(claimed.sharedClaims?.every((claim) => claim.creationTime === fresh) === true);
			assert.ok(claimed.leases?.every((lease) => lease.creationTime === fresh) === true);
		},
	);

	await it("backfills only unstamped claims and leases without overwriting explicit stamps", () => {
		const claims = [
			{ pid: 42, sessionId: "legacy" },
			{ pid: 42, sessionId: "stamped", creationTime: "explicit" },
		];
		assert.deepEqual(backfillClaimCreationTimeForPid(claims, 42, "fresh"), [
			{ pid: 42, sessionId: "legacy", creationTime: "fresh" },
			{ pid: 42, sessionId: "stamped", creationTime: "explicit" },
		]);
		const leases = [
			{ id: "legacy", pid: 42, sessionId: "legacy" },
			{
				id: "stamped",
				pid: 42,
				sessionId: "stamped",
				handoff: true,
				creationTime: "explicit",
			},
		];
		assert.deepEqual(backfillLeaseCreationTimeForPid(leases, 42, "fresh"), [
			{ id: "legacy", pid: 42, sessionId: "legacy", creationTime: "fresh" },
			{
				id: "stamped",
				pid: 42,
				sessionId: "stamped",
				handoff: true,
				creationTime: "explicit",
			},
		]);
	});
});
