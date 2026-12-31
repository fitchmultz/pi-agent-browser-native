import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { readProcessCreationTimeSync } from "../../extensions/agent-browser/lib/process-observation.js";
import {
	buildRootSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import { withSharedSessionOwner } from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	claimSharedOwner,
	liveSharedOwners,
	releaseSharedOwner,
} from "../../extensions/agent-browser/lib/shared-ownership.js";
import {
	recordAttachmentAttempt,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { createIsolatedTestEnv } from "../helpers.js";

const FIRST = "Tue Jan  1 01:02:03 2030";
const SECOND = "Wed Jan  2 04:05:06 2031";
const ROOT = "root";
const PROC = { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
const SHARED = { mode: "shared" as const, idleTimeoutMs: 0 };

function ownerFixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "piab-reap-ownership-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, ".pi-tabs"));
	const log = join(cwd, "ps.log");
	writeFileSync(
		join(cwd, "ps"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE/ps.log"
while [ "$#" -gt 0 ] && [ "$1" != '-p' ]; do shift; done
[ "$#" -ge 4 ] || exit 1
pids=$2
shift 2
batch=$2
IFS=,
for pid in $pids; do
	file="$FIXTURE/start-$pid"
	[ -s "$file" ] || continue
	if [ "$batch" = 'pid=,lstart=' ]; then printf '%s ' "$pid"; fi
	/bin/cat "$file"
done
`,
		{ mode: 0o755 },
	);
	const env = createIsolatedTestEnv({
		PATH: `${cwd}:${process.env["PATH"] ?? ""}`,
		FIXTURE: cwd,
		HOME: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		AGENT_BROWSER_SOCKET_DIR: cwd,
	});
	const spawnOwner = (stamp = "") => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			stdio: "ignore",
		});
		const closed = once(child, "close");
		t.after(async () => {
			child.kill();
			await closed;
		});
		const pid = child.pid;
		assert.ok(pid !== undefined);
		const setStamp = (value: string) =>
			writeFileSync(join(cwd, `start-${pid}`), value.length > 0 ? `${value}\n` : "");
		setStamp(stamp);
		return { pid, setStamp };
	};
	return { cwd, env, log, spawnOwner };
}

await it(
	"batches macOS owner identity probes before claiming a shared session",
	{ skip: process.platform !== "darwin" },
	async (t) => {
		const { cwd, env, log, spawnOwner } = ownerFixture(t);
		const { pid } = spawnOwner(FIRST);
		const sibling = spawnOwner(SECOND).pid;
		const sessionName = "batch-owners";
		writeSessionMarker(sessionPath(sessionName, cwd, env), {
			daemonOnly: true,
			owners: [pid, sibling],
			sharedOwners: [pid, sibling],
			sharedClaims: [
				{ pid, sessionId: ROOT, creationTime: FIRST },
				{ pid: sibling, sessionId: "sibling", creationTime: SECOND },
			],
		});
		const owners = await withSharedSessionOwner(
			{ sessionName, ownerPid: pid, sessionId: ROOT, config: SHARED, cwd, env },
			async ({ record }) => record.owners,
		);
		assert.deepEqual(new Set(owners), new Set([pid, sibling]));
		const ownerProbes = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => {
				const pids = /-p ([\d,]+)/u.exec(line)?.[1]?.split(",");
				return pids !== undefined && (pids.includes(String(pid)) || pids.includes(String(sibling)));
			});
		assert.equal(ownerProbes.length, 1, ownerProbes.join("\n"));
	},
);

for (const operation of ["shared command", "managed command"] as const) {
	await it(
		`uses fresh macOS process identity inside a ${operation}`,
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const { cwd, env, spawnOwner } = ownerFixture(t);
			const { pid, setStamp } = spawnOwner(FIRST);
			const sessionName = buildRootSessionName(ROOT);
			const run = async () => {
				setStamp(SECOND);
				assert.equal(readProcessCreationTimeSync(pid, env), SECOND);
				return { proc: PROC };
			};
			if (operation === "shared command") {
				await withSharedSessionOwner(
					{ sessionName, ownerPid: pid, sessionId: ROOT, config: SHARED, cwd, env },
					run,
				);
			} else {
				await runManaged(
					{
						runtime: initRuntime({}),
						inventory: daemonInventory(cwd, env),
						sessionName,
						ownerPid: pid,
						sessionId: ROOT,
						isClose: false,
						root: ROOT,
						env,
					},
					run,
				);
			}
		},
	);
}

for (const operation of ["claim", "release", "lease", "handoff"] as const) {
	await it(
		`a macOS ${operation} write clears unreadable stamps only for its own PID`,
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const { cwd, env, spawnOwner } = ownerFixture(t);
			const { pid, setStamp } = spawnOwner();
			const sibling = spawnOwner(SECOND).pid;
			const sessionName = buildRootSessionName(ROOT);
			const path = sessionPath(sessionName, cwd, env);
			const record = {
				daemonOnly: true as const,
				sessionName,
				managedRoot: sessionName,
				owners: [pid, sibling],
				sharedOwners: [pid, sibling],
				ownerCreationTimes: { [pid]: FIRST, [sibling]: SECOND },
				sharedClaims: [
					{ pid, sessionId: "older", creationTime: FIRST },
					{ pid: sibling, sessionId: "sibling", creationTime: SECOND },
				],
				leases:
					operation === "handoff"
						? [{ id: "handoff", pid, sessionId: ROOT, handoff: true }]
						: [{ id: "old-lease", pid, sessionId: "older", creationTime: FIRST }],
			};
			writeSessionMarker(path, record);
			const runtime = initRuntime({});
			if (operation === "claim") {
				await withSharedSessionOwner(
					{ sessionName, ownerPid: pid, sessionId: ROOT, config: SHARED, cwd, env },
					async () => {},
				);
			} else if (operation === "release") {
				assert.equal(releaseSharedOwner(path, record, pid, ROOT, undefined, env), false);
			} else if (operation === "lease") {
				await runManaged(
					{
						runtime,
						inventory: daemonInventory(cwd, env),
						sessionName,
						ownerPid: pid,
						sessionId: ROOT,
						isClose: false,
						root: ROOT,
						env,
					},
					async () => ({ proc: PROC }),
				);
			} else {
				await shutdownManaged({
					sessionId: ROOT,
					root: ROOT,
					env,
					cwd,
					runtime,
					ownerPid: pid,
					event: { type: "session_shutdown", reason: "reload" },
				});
			}
			const saved = readSessionMarker(path);
			assert.ok(saved !== undefined);
			assert.deepEqual(saved.ownerCreationTimes, { [sibling]: SECOND });
			const olderClaim = saved.sharedClaims?.find(
				(claim) => claim.pid === pid && claim.sessionId === "older",
			);
			assert.ok(olderClaim !== undefined);
			assert.equal(olderClaim.creationTime, undefined);
			const lease = saved.leases?.find((entry) => entry.pid === pid);
			assert.ok(lease !== undefined);
			assert.equal(lease.creationTime, undefined);
			setStamp(SECOND);
			assert.deepEqual(new Set(liveSharedOwners(saved, env)), new Set([pid, sibling]));
		},
	);
}

await it(
	"verified macOS identity backfills legacy siblings without keeping claims from a recycled PID",
	{ skip: process.platform !== "darwin" },
	(t) => {
		const { env, spawnOwner } = ownerFixture(t);
		const { pid, setStamp } = spawnOwner(FIRST);
		const legacy = {
			daemonOnly: true as const,
			managedRoot: buildRootSessionName(ROOT),
			owners: [pid],
			sharedOwners: [pid],
			sharedClaims: [{ pid, sessionId: "sibling" }],
			leases: [{ pid, id: "sibling-lease", sessionId: "sibling" }],
		};
		const claimed = claimSharedOwner(legacy, pid, ROOT, undefined, env);
		assert.equal(
			claimed.sharedClaims?.find((claim) => claim.sessionId === "sibling")?.creationTime,
			FIRST,
		);
		assert.equal(
			claimed.leases?.find((lease) => lease.id === "sibling-lease")?.creationTime,
			FIRST,
		);
		setStamp(SECOND);
		const reclaimed = claimSharedOwner({ ...legacy, ...claimed }, pid, ROOT, undefined, env);
		assert.deepEqual(
			reclaimed.sharedClaims?.map((claim) => [claim.sessionId, claim.creationTime]),
			[[ROOT, SECOND]],
		);
		assert.deepEqual(reclaimed.leases, []);
	},
);

await it(
	"does not promote an old claim's stamp over an unstamped live lease",
	{ skip: process.platform === "win32" },
	(t) => {
		const { env, spawnOwner } = ownerFixture(t);
		const { pid } = spawnOwner(SECOND);
		const sibling = spawnOwner(FIRST).pid;
		const claimed = claimSharedOwner(
			{
				daemonOnly: true,
				owners: [pid, sibling],
				sharedOwners: [pid, sibling],
				sharedClaims: [{ pid, sessionId: "old-session", creationTime: FIRST }],
				leases: [{ pid, id: "live-lease", sessionId: "new-session" }],
			},
			sibling,
			ROOT,
			undefined,
			env,
		);
		assert.equal(claimed.ownerCreationTimes?.[pid], undefined);
		assert.deepEqual(new Set(claimed.owners), new Set([pid, sibling]));
	},
);

await it("does not carry old owner stamps into a pending attachment approval", async () => {
	using fixture = mkdtempDisposableSync(join(tmpdir(), "piab-reap-approval-"));
	const cwd = fixture.path;
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		AGENT_BROWSER_SOCKET_DIR: cwd,
	});
	const path = join(cwd, "approval-marker.json");
	const host = { port: 9222, browserId: "/devtools/browser/test" };
	const ownership = { owners: [process.pid], sharedOwners: [process.pid] };
	await recordAttachmentAttempt({
		path,
		prev: { ...host, ...ownership, ownerCreationTimes: { [process.pid]: FIRST } },
		host,
		ownership,
		sessionName: "approval-session",
		cwd,
		env,
		existingTarget: undefined,
		attempt: { approval: { id: "approval-1", action: "click" }, proc: PROC },
	});
	const saved = readSessionMarker(path);
	assert.equal(saved?.pendingApproval?.id, "approval-1");
	assert.equal(saved.ownerCreationTimes?.[process.pid], undefined);
});
