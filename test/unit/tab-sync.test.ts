import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	collectCreationTimes,
	getOwnedTargets,
	ownerCreationStamps,
	ownerHasUnstampedEntry,
	readSessionMarker,
	refreshOwnersMarkerIfNeeded,
	type SharedSessionRecord,
	withOwnerPidCreationTime,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import { applyTabSyncUpdates, extractParsedTabSyncEvents } from "../../src/portable/tab-sync.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

function createTempDir(t: TestContext, prefix: string): string {
	const fixtures = createSharedFixtureTracker();
	t.after(fixtures.cleanup);
	const dir = mkdtempSync(join(tmpdir(), prefix));
	fixtures.tempDirs.push(dir);
	return dir;
}

await describe("tab marker ownership & shared tab sync", async () => {
	await it("isolates local and foreign owner identities even when their numeric PIDs match", () => {
		const pid = 42;
		const env = { PI_AGENT_BROWSER_MACHINE_ID: "local" };
		const record = {
			daemonOnly: true,
			owners: [pid],
			sharedClaims: [
				{ pid, sessionId: "local", machineId: "local", creationTime: "current" },
				{ pid, sessionId: "foreign", machineId: "foreign", creationTime: "foreign" },
			],
			leases: [
				{ pid, id: "foreign", sessionId: "foreign", machineId: "foreign" },
				{
					pid,
					id: "foreign-stamped",
					sessionId: "foreign",
					machineId: "foreign",
					creationTime: "other",
				},
			],
		} satisfies SharedSessionRecord;
		assert.deepEqual(ownerCreationStamps(record, pid, env), ["current"]);
		assert.equal(ownerHasUnstampedEntry(record, pid, env), false);
		assert.deepEqual(
			collectCreationTimes([pid], record.leases, record.sharedClaims, undefined, env),
			{ [pid]: "current" },
		);
		assert.deepEqual(withOwnerPidCreationTime(record, pid, "current", env).leases, record.leases);
		assert.equal(withOwnerPidCreationTime(record, pid, "recycled", env), record);
	});

	await it("does not promote a recycled PID with a conflicting claim, lease, or map stamp", () => {
		const pid = 42;
		const base: SharedSessionRecord = { daemonOnly: true, owners: [pid] };
		const lease = { pid, id: "legacy", sessionId: "root" };
		const claim = { pid, sessionId: "root" };
		const records: SharedSessionRecord[] = [
			{ ...base, sharedClaims: [{ ...claim, creationTime: "old" }], leases: [lease] },
			{ ...base, sharedClaims: [claim], leases: [{ ...lease, creationTime: "old" }] },
			{ ...base, sharedClaims: [claim], leases: [lease], ownerCreationTimes: { [pid]: "old" } },
		];
		for (const record of records) {
			assert.equal(withOwnerPidCreationTime(record, pid, "new"), record);
		}
	});

	await it("keeps the marker inode when only field order changes, but persists changed content", (t) => {
		const dir = createTempDir(t, "piab-marker-refresh-");
		const path = join(dir, "session.json");
		const previous: SharedSessionRecord = {
			owners: [42],
			daemonOnly: true,
			sharedClaims: [{ sessionId: "owner", pid: 42 }],
		};
		writeSessionMarker(path, previous);
		const original = statSync(path).ino;
		refreshOwnersMarkerIfNeeded(path, previous, {
			daemonOnly: true,
			sharedClaims: [{ pid: 42, sessionId: "owner" }],
			owners: [42],
		});
		assert.equal(statSync(path).ino, original);
		refreshOwnersMarkerIfNeeded(path, previous, { ...previous, sharedProfile: "work" });
		assert.equal(readSessionMarker(path)?.sharedProfile, "work");
	});

	await it("drops invalid PIDs at every marker boundary without dropping valid owners", (t) => {
		const dir = createTempDir(t, "piab-marker-pids-");
		const path = join(dir, "session.json");
		const pids = [42, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "43"];
		writeFileSync(
			path,
			JSON.stringify({
				daemonOnly: true,
				pid: 0,
				owners: pids,
				sharedOwners: pids,
				leases: pids.map((pid) => ({ pid, id: "lease", sessionId: "session" })),
				sharedClaims: pids.map((pid) => ({ pid, sessionId: "session" })),
				ownerCreationTimes: Object.fromEntries(pids.slice(0, -1).map((pid) => [pid, "stamp"])),
				pendingApproval: { id: "click", action: "click", daemonPid: 1.5 },
			}),
		);
		assert.deepEqual(readSessionMarker(path), {
			daemonOnly: true,
			owners: [42],
			sharedOwners: [42],
			leases: [{ pid: 42, id: "lease", sessionId: "session" }],
			sharedClaims: [{ pid: 42, sessionId: "session" }],
			ownerCreationTimes: { 42: "stamp" },
			pendingApproval: { id: "click", action: "click" },
		});
	});

	await it("leaves no temporary file when the marker path is a directory", (t) => {
		const dir = createTempDir(t, "piab-marker-rename-");
		const path = join(dir, "session.json");
		mkdirSync(path);
		assert.throws(() => writeSessionMarker(path, { daemonOnly: true, owners: [] }));
		assert.deepEqual(readdirSync(dir), ["session.json"]);
	});

	await it(
		"writes and replaces a marker with a 255-byte basename",
		{ skip: process.platform === "win32" },
		(t) => {
			const dir = createTempDir(t, "piab-marker-long-name-");
			const name = `${"s".repeat(250)}.json`;
			const path = join(dir, name);
			writeSessionMarker(path, { daemonOnly: true, owners: [] });
			writeSessionMarker(path, { daemonOnly: true, owners: [42] });
			assert.deepEqual(readSessionMarker(path), { daemonOnly: true, owners: [42] });
			assert.deepEqual(readdirSync(dir), [name]);
		},
	);

	await it("extracts gone-then-switch batch events and never promotes unowned targetId to ownedTargetIds", () => {
		const events = extractParsedTabSyncEvents(parseArgv(["batch"]), [
			{ command: ["tab", "new"], success: false, code: "tab_gone", error: "tab_gone" },
			{ command: ["tab", "switch", "t2"], success: true, result: { targetId: "T2" } },
		]);
		assert.deepEqual(events, [{ action: "gone" }, { action: "switch", targetId: "T2" }]);

		assert.deepEqual(
			getOwnedTargets({
				port: 9222,
				browserId: "/devtools/browser/fixture",
				profileDir: "/tmp/profile",
				hostSession: "pi-shared-browser",
				owners: [process.pid],
				targetId: "A",
			}),
			[],
		);
		assert.deepEqual(applyTabSyncUpdates({ targetId: "A" }, [{ action: "new", targetId: "B" }]), {
			targetId: "B",
			ownedTargetIds: ["B"],
		});
		assert.deepEqual(
			applyTabSyncUpdates({ targetId: "A" }, [{ action: "switch", targetId: "B" }]),
			{ targetId: "B", ownedTargetIds: [] },
		);
	});

	await it("syncs inline/batch/spilled tab updates, warns on marker sync failure, reattaches past recycled daemon PIDs, and closes only owned tabs", async (t) => {
		const fixtures = createSharedFixtureTracker();
		t.after(fixtures.cleanup);
		const dir = mkdtempSync(join(tmpdir(), "piab-shared-tab-sync-"));
		fixtures.tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const cdp = await fixtures.startMockCdpServer();
		const fakeBin = join(dir, "fake-agent-browser");
		writeFileSync(
			fakeBin,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
${FAKE_DAEMON}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
const profileIdx = args.indexOf("--profile");
if (profileIdx !== -1 && args.includes("open")) {
	const pdir = args[profileIdx + 1];
	fs.mkdirSync(pdir, { recursive: true });
	fs.writeFileSync(path.join(pdir, "DevToolsActivePort"), "${cdp.port}\\n/devtools/browser/fixture\\n");
	console.log(JSON.stringify({ success: true, data: { url: "about:blank" }, error: null }));
	process.exit(0);
}
const pidPath = path.join(${JSON.stringify(dir)}, args[args.indexOf("--session") + 1] + ".pid");
if (args.includes("--cdp")) fs.writeFileSync(pidPath, process.env.FAKE_DAEMON_PID);
if (args.includes("close") && !args.includes("tab")) fs.rmSync(pidPath, { force: true });
if (args.includes("tab") && args.includes("new")) {
	if (args.includes("https://third.example") && process.env.FAULT_MARKER_PATH) {
		fs.rmSync(process.env.FAULT_MARKER_PATH, { force: true });
		fs.mkdirSync(process.env.FAULT_MARKER_PATH, { recursive: true });
	}
	const targetId = args.includes("https://second.example") ? "T3" : "T2";
	console.log(JSON.stringify({ success: true, data: { tabId: targetId.toLowerCase(), targetId, url: "about:blank" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("close")) {
	console.log(JSON.stringify({ success: true, data: { closed: true, targetId: "T2" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("switch") && args.includes("t-other-spill")) {
	console.log(JSON.stringify({ success: true, data: { snapshot: "S".repeat(270 * 1024), tabId: "t1", targetId: "T_OTHER" }, error: null }));
	return;
}
if (args.includes("tab") && args.includes("t-other")) {
	console.log(JSON.stringify({ success: true, data: { tabId: "t1", targetId: "T_OTHER" }, error: null }));
	process.exit(0);
}
if (args.includes("batch") && args.includes("tab-batch")) {
	console.log(JSON.stringify([
		{ command: ["tab", "new", "https://fourth.example"], success: true, result: { targetId: "T4" } },
	]));
	process.exit(0);
}
console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
`,
		);
		chmodSync(fakeBin, 0o755);
		const fakeDaemonPid = await fixtures.spawnFakeDaemonProcess(fakeBin);
		const env = createIsolatedTestEnv({
			AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
			PI_AGENT_BROWSER_BIN: fakeBin,
			AGENT_BROWSER_SOCKET_DIR: dir,
			FAKE_DAEMON_PID: String(fakeDaemonPid),
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config.json"),
			PI_AGENT_BROWSER_MODE: "shared",
			PI_INTERCOM_ROOT_SESSION_ID: "",
			PI_INTERCOM_PARENT_SESSION_ID: "",
			PI_SUBAGENT_CHILD: "0",
		});

		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const ctx = await createTestToolContext(dir, "tab-sync-session");
		const marker = sessionPath(buildRootSessionName("tab-sync-session"), dir, env);

		// Attach creates T2 -> tab new adds T3 -> switch moves active to T_OTHER -> close removes T2 -> batch adds T4.
		await tool.execute(
			"s1",
			{ args: ["tab", "new", "https://second.example"] },
			undefined,
			undefined,
			ctx,
		);
		let rec = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(rec["targetId"], "T3");
		assert.deepEqual(rec["ownedTargetIds"], ["T2", "T3"]);

		await tool.execute("s2", { args: ["tab", "t-other"] }, undefined, undefined, ctx);
		rec = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(rec["targetId"], "T_OTHER");
		assert.deepEqual(rec["ownedTargetIds"], ["T2", "T3"]);

		await tool.execute("s3", { args: ["tab", "close", "t2"] }, undefined, undefined, ctx);
		rec = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(rec["targetId"], "T_OTHER");
		assert.deepEqual(rec["ownedTargetIds"], ["T3"]);

		await tool.execute("s4", { args: ["batch", "tab-batch"] }, undefined, undefined, ctx);
		rec = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(rec["targetId"], "T4");
		assert.deepEqual(rec["ownedTargetIds"], ["T3", "T4"]);

		// Oversized (>256 KiB) spilled tab mutations still sync .pi-tabs/<session>.json.
		const spillSwitchRes = await tool.execute(
			"s4-spill-switch",
			{ args: ["tab", "switch", "t-other-spill"] },
			undefined,
			undefined,
			ctx,
		);
		if (typeof spillSwitchRes.details.outputPath === "string") {
			rmSync(spillSwitchRes.details.outputPath, { force: true });
		}
		rec = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(rec["targetId"], "T_OTHER");
		assert.deepEqual(rec["ownedTargetIds"], ["T3", "T4"]);

		// Post-run tab-marker sync failure must warn without failing a completed command.
		env["FAULT_MARKER_PATH"] = marker;
		try {
			const syncFailRes = await tool.execute(
				"s4b",
				{ args: ["tab", "new", "https://third.example"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(syncFailRes.isError, false);
			assert.match(syncFailRes.details.tabSyncWarning ?? "", /Tab state sync skipped:/u);
			assert.deepEqual(
				readdirSync(dirname(marker)).filter((name) => name.endsWith(".tmp")),
				[],
			);
		} finally {
			delete env["FAULT_MARKER_PATH"];
			rmSync(marker, { recursive: true, force: true });
		}

		// Recycled non-agent-browser PID in .pi-tabs marker is not trusted as live.
		writeFileSync(marker, JSON.stringify({ ...rec, pid: process.pid }));
		const callsBeforeRecycled = readFileSync(logPath, "utf8").trim().split("\n").length;
		assert.equal(
			(await tool.execute("s5", { args: ["get", "title"] }, undefined, undefined, ctx)).isError,
			false,
		);
		const callsAfterRecycled = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.slice(callsBeforeRecycled);
		assert.ok(
			callsAfterRecycled.some((line) => line.includes('"--cdp"')),
			"recycled unrelated PID must reattach instead of fast-pathing",
		);
		assert.doesNotMatch(callsAfterRecycled.join("\n"), /"session","info"/u);

		// Failed shared close omits structuredContent and honors outputPath; successful close closes T3 & T4, never T_OTHER.
		cdp.failTarget = "T3";
		const closeErrOut = join(dir, "close-err.txt");
		const failedClose = await tool.execute(
			"s6",
			{ args: ["close"], outputPath: closeErrOut },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(failedClose.isError, true);
		assert.equal(failedClose.structuredContent, undefined);
		assert.equal(failedClose.details.outputPath, closeErrOut);
		assert.match(readFileSync(closeErrOut, "utf8"), /T3/u);
		cdp.failTarget = undefined;

		const closeOkOut = join(dir, "close-ok.txt");
		const okClose = await tool.execute(
			"s7",
			{ args: ["close"], outputPath: closeOkOut },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(okClose.isError, false);
		assert.equal(okClose.details.outputPath, closeOkOut);
		assert.ok(cdp.closedTargets.includes("T3"));
		assert.ok(cdp.closedTargets.includes("T4"));
		assert.ok(!cdp.closedTargets.includes("T_OTHER"), "shutdown must never close unowned tabs");

		const reopen = await tool.execute(
			"s8",
			{ args: ["tab", "new", "https://second.example"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(reopen.isError, false);
		const closeSaveFail = await tool.execute(
			"s9",
			{ args: ["close"], outputPath: dir },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(closeSaveFail.isError, false);
		assert.equal(closeSaveFail.details.exitCode, 0);
		assert.equal(closeSaveFail.details.outputPath, undefined);
		const closeSaveFailText = getFirstText(closeSaveFail.content);
		assert.match(closeSaveFailText, /Warning: Failed to save output to .*after command execution/u);
		assert.match(closeSaveFailText, /Closed session tab/u);
		assert.equal(
			expectRecord(closeSaveFail.structuredContent, "closeSaveFail.structuredContent")[
				"outputPath"
			],
			undefined,
		);
	});
});
