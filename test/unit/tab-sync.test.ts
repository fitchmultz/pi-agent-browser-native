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
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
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
import {
	DEFAULT_TIMEOUT_MS,
	MAX_DERIVED_EVAL_WATCHDOG_MS,
	applyTabSyncUpdates,
	extractParsedTabSyncEvents,
	resolveWatchdogTimeoutMs,
} from "../../src/portable/tab-sync.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

nodeDescribe("shared tab sync & rogue launch recovery", () => {
	nodeIt("isolates local and foreign owner identities even when their numeric PIDs match", () => {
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
			{
				[pid]: "current",
			},
		);
		assert.deepEqual(withOwnerPidCreationTime(record, pid, "current", env).leases, record.leases);
		assert.equal(withOwnerPidCreationTime(record, pid, "recycled", env), record);
	});

	nodeIt("does not promote a recycled PID with a conflicting claim, lease, or map stamp", () => {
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

	nodeIt(
		"keeps the marker inode when only field order changes, but persists changed content",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "piab-marker-refresh-"));
			fixtures.tempDirs.push(dir);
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
		},
	);

	nodeIt("drops invalid PIDs at every marker boundary without dropping valid owners", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-marker-pids-"));
		fixtures.tempDirs.push(dir);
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

	nodeIt("leaves no temporary file when the marker path is a directory", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-marker-rename-"));
		fixtures.tempDirs.push(dir);
		const path = join(dir, "session.json");
		mkdirSync(path);
		assert.throws(() => writeSessionMarker(path, { daemonOnly: true, owners: [] }));
		assert.deepEqual(readdirSync(dir), ["session.json"]);
	});

	nodeIt(
		"writes and replaces a marker with a 255-byte basename",
		{ skip: process.platform === "win32" },
		() => {
			const dir = mkdtempSync(join(tmpdir(), "piab-marker-long-name-"));
			fixtures.tempDirs.push(dir);
			const name = `${"s".repeat(250)}.json`;
			const path = join(dir, name);
			writeSessionMarker(path, { daemonOnly: true, owners: [] });
			writeSessionMarker(path, { daemonOnly: true, owners: [42] });
			assert.deepEqual(readSessionMarker(path), { daemonOnly: true, owners: [42] });
			assert.deepEqual(readdirSync(dir), [name]);
		},
	);

	nodeIt("caps derived watchdogs at the 615s ceiling and extracts gone tab events", () => {
		assert.equal(resolveWatchdogTimeoutMs(undefined, undefined), DEFAULT_TIMEOUT_MS);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 45_000), DEFAULT_TIMEOUT_MS);
		assert.equal(MAX_DERIVED_EVAL_WATCHDOG_MS, 615_000);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 600_000), MAX_DERIVED_EVAL_WATCHDOG_MS);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 700_000), MAX_DERIVED_EVAL_WATCHDOG_MS);
		assert.equal(resolveWatchdogTimeoutMs(25_000, 700_000), 25_000);
		assert.equal(
			resolveWatchdogTimeoutMs(undefined, parseArgv(["wait", "700000"]).evalTimeoutMs),
			MAX_DERIVED_EVAL_WATCHDOG_MS,
		);

		const events = extractParsedTabSyncEvents(parseArgv(["batch"]), [
			{ command: ["tab", "new"], success: false, code: "tab_gone", error: "tab_gone" },
			{ command: ["tab", "switch", "t2"], success: true, result: { targetId: "T2" } },
		]);
		assert.deepEqual(events, [{ action: "gone" }, { action: "switch", targetId: "T2" }]);
	});

	nodeIt(
		"treats missing ownedTargetIds as zero owned targets instead of promoting targetId on tab sync",
		() => {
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
		},
	);

	nodeIt(
		"syncs tab new/switch/close/batch, ignores recycled daemon PIDs, honors close outputPath/errors, and retries failed/spilled/batch rogue launches",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-audit-"));
			fixtures.tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const stateFile = join(dir, "rogue-state.json");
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
	if (args.includes("https://spill-new.example")) {
		console.log(JSON.stringify({ success: true, data: { snapshot: "S".repeat(270 * 1024), tabId: "t5", targetId: "T5", url: "https://spill-new.example" }, error: null }));
		return;
	}
	const targetId = args.includes("https://second.example") ? "T3" : "T2";
	console.log(JSON.stringify({ success: true, data: { tabId: targetId.toLowerCase(), targetId, url: "about:blank" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("close")) {
	if (args.includes("t5")) {
		console.log(JSON.stringify({ success: true, data: { snapshot: "S".repeat(270 * 1024), closed: true, targetId: "T5" }, error: null }));
		return;
	}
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
if (args.includes("data-rogue-fail") || args.includes("data-rogue-spill") || (args.includes("batch") && !args.includes("tab-batch"))) {
	const count = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
	fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
	const isFirst = count % 2 === 0;
	if (args.includes("data-rogue-fail")) {
		if (isFirst) {
			console.log(JSON.stringify({ success: false, error: "Not logged in", data: { lifecycle: { launched: true, reused: false } } }));
			process.exit(1);
		}
		console.log(JSON.stringify({ success: true, data: { title: "RecoveredAfterFail", lifecycle: { launched: false, reused: true } }, error: null }));
		process.exit(0);
	}
	if (args.includes("batch")) {
		if (isFirst) {
			console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { title: "Wrong", lifecycle: { launched: true, reused: false } } }]));
			process.exit(0);
		}
		console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { title: "RecoveredAfterBatch", lifecycle: { launched: false, reused: true } } }]));
		process.exit(0);
	}
	if (isFirst) {
		console.log(JSON.stringify({ success: true, data: { text: "R".repeat(270 * 1024), lifecycle: { launched: true, reused: false } }, error: null }));
		return;
	}
	console.log(JSON.stringify({ success: true, data: { text: "RecoveredAfterSpill", lifecycle: { launched: false, reused: true } }, error: null }));
	return;
}
console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
`,
			);
			chmodSync(fakeBin, 0o755);
			const fakeDaemonPid = await fixtures.spawnFakeDaemonProcess(fakeBin);
			const profileRoot = join(dir, "profiles-root");
			const env = createIsolatedTestEnv({
				AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
				PI_AGENT_BROWSER_BIN: fakeBin,
				AGENT_BROWSER_SOCKET_DIR: dir,
				FAKE_DAEMON_PID: String(fakeDaemonPid),
				PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config.json"),
				PI_AGENT_BROWSER_MODE: "shared",
				PI_INTERCOM_ROOT_SESSION_ID: "",
				PI_INTERCOM_PARENT_SESSION_ID: "",
				PI_SUBAGENT_CHILD: "0",
			});

			const tool = createBrowserTool(createTestEventsPi(), {}, { env });
			const ctx = await createTestToolContext(dir, "tab-sync-session");
			const sessionName = buildRootSessionName("tab-sync-session");
			const marker = sessionPath(sessionName, dir, env);

			// 1) Tab sync: attach creates T2 -> tab new adds T3 -> switch moves active to T_OTHER -> close removes T2 -> batch adds T4.
			await tool.execute(
				"s1",
				{ args: ["tab", "new", "https://second.example"] },
				undefined,
				undefined,
				ctx,
			);
			let rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T3");
			assert.deepEqual(rec.ownedTargetIds, ["T2", "T3"]);

			await tool.execute("s2", { args: ["tab", "t-other"] }, undefined, undefined, ctx);
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T2", "T3"]);

			await tool.execute("s3", { args: ["tab", "close", "t2"] }, undefined, undefined, ctx);
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T3"]);

			await tool.execute("s4", { args: ["batch", "tab-batch"] }, undefined, undefined, ctx);
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T4");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4"]);

			// Oversized (>256 KiB) single-command tab new / tab switch / tab close spills must still sync .pi-tabs/<session>.json.
			const spillNewRes = await tool.execute(
				"s4-spill-new",
				{ args: ["tab", "new", "https://spill-new.example"] },
				undefined,
				undefined,
				ctx,
			);
			if (typeof spillNewRes.details.outputPath === "string") {
				rmSync(spillNewRes.details.outputPath, { force: true });
			}
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T5");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4", "T5"]);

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
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4", "T5"]);

			const spillCloseRes = await tool.execute(
				"s4-spill-close",
				{ args: ["tab", "close", "t5"] },
				undefined,
				undefined,
				ctx,
			);
			if (typeof spillCloseRes.details.outputPath === "string") {
				rmSync(spillCloseRes.details.outputPath, { force: true });
			}
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4"]);

			// Post-run tab-marker sync failures must not turn a completed command into a tool error.
			env.FAULT_MARKER_PATH = marker;
			try {
				const syncFailRes = await tool.execute(
					"s4b",
					{ args: ["tab", "new", "https://third.example"] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(syncFailRes.isError, false);
				assert.equal(typeof syncFailRes.details.tabSyncWarning, "string");
				assert.match(syncFailRes.details.tabSyncWarning ?? "", /Tab state sync skipped:/u);
				assert.deepEqual(
					readdirSync(dirname(marker)).filter((name) => name.endsWith(".tmp")),
					[],
				);
			} finally {
				delete env.FAULT_MARKER_PATH;
				rmSync(marker, { recursive: true, force: true });
			}

			// 2) Rogue local browser recovery on failed calls, batch calls, and >256 KiB spills.
			const failRecover = await tool.execute(
				"s5",
				{ args: ["get", "attr", "data-rogue-fail"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(failRecover.isError, false);
			assert.equal(getFirstText(failRecover.content), "RecoveredAfterFail");

			const batchRecover = await tool.execute(
				"s5b",
				{ args: ["batch"], stdin: '[["get","title"]]' },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(batchRecover.isError, false);
			assert.match(getFirstText(batchRecover.content), /RecoveredAfterBatch/u);

			const spillRecover = await tool.execute(
				"s6",
				{ args: ["get", "text", "data-rogue-spill"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(spillRecover.isError, false);
			assert.equal(getFirstText(spillRecover.content), "RecoveredAfterSpill");

			// 3) Recycled non-agent-browser PID in .pi-tabs marker is NOT trusted as live.
			writeFileSync(marker, JSON.stringify({ ...rec, pid: process.pid }));
			const callsBeforeRecycled = readFileSync(logPath, "utf8").trim().split("\n").length;
			assert.equal(
				(await tool.execute("s7", { args: ["get", "title"] }, undefined, undefined, ctx)).isError,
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

			// 4) Failed shared close omits structuredContent and honors outputPath; successful close closes T3 & T4 (never T_OTHER).
			cdp.failTarget = "T3";
			const closeErrOut = join(dir, "close-err.txt");
			const failedClose = await tool.execute(
				"s8",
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
				"s9",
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
				"s10",
				{ args: ["tab", "new", "https://second.example"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(reopen.isError, false);
			const closeSaveFail = await tool.execute(
				"s11",
				{ args: ["close"], outputPath: dir },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(closeSaveFail.isError, false);
			assert.equal(closeSaveFail.details.exitCode, 0);
			assert.equal(closeSaveFail.details.outputPath, undefined);
			const closeSaveFailText = getFirstText(closeSaveFail.content);
			assert.match(
				closeSaveFailText,
				/Warning: Failed to save output to .*after command execution/u,
			);
			assert.match(closeSaveFailText, /Closed session tab/u);
			assert.equal(
				expectRecord(closeSaveFail.structuredContent, "closeSaveFail.structuredContent").outputPath,
				undefined,
			);
		},
	);

	nodeIt(
		"never replays mutating commands, mutating batches, or outcome_unknown failures, while retrying proven pre-execution failures",
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-replay-safety-"));
			fixtures.tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const stateFile = join(dir, "retry-state.json");
			const probeStateFile = join(dir, "probe-state.json");
			const cdp = await fixtures.startMockCdpServer();
			const fakeBin = join(dir, "fake-agent-browser");
			writeFileSync(
				fakeBin,
				`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
${FAKE_DAEMON}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n");
	const profileIdx = args.indexOf("--profile");
	if (profileIdx !== -1 && args.includes("open")) {
		const pdir = args[profileIdx + 1];
		fs.mkdirSync(pdir, { recursive: true });
		fs.writeFileSync(path.join(pdir, "DevToolsActivePort"), "${cdp.port}\\n/devtools/browser/fixture\\n");
		console.log(JSON.stringify({ success: true, data: { url: "about:blank" }, error: null }));
		process.exit(0);
	}
	const sessionIdx = args.indexOf("--session");
	const pidPath = path.join(${JSON.stringify(dir)}, args[sessionIdx + 1] + ".pid");
	if (args.includes("--cdp")) fs.writeFileSync(pidPath, process.env.FAKE_DAEMON_PID);
	if (args.includes("close") && !args.includes("tab")) {
		fs.rmSync(pidPath, { force: true });
		console.log(JSON.stringify({ success: true, data: { closed: true }, error: null }));
		process.exit(0);
	}
	if (args.includes("tab") && args.includes("new")) {
		console.log(JSON.stringify({ success: true, data: { tabId: "t2", targetId: "T2", url: "about:blank" }, error: null }));
		process.exit(0);
	}
	if (JSON.stringify(args).includes("data-replay-probe") || stdin.includes("data-replay-probe")) {
		const state = fs.existsSync(${JSON.stringify(probeStateFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(probeStateFile)}, "utf8")) : {};
		const key = JSON.stringify({ args, stdin });
		state[key] = (state[key] ?? 0) + 1;
		fs.writeFileSync(${JSON.stringify(probeStateFile)}, JSON.stringify(state));
		if (args.includes("batch")) {
			if (state[key] === 1) {
				console.log(JSON.stringify([{ command: ["get", "title"], success: false, error: "CDP connection failed: Could not connect to http://127.0.0.1:9: Connection refused" }]));
				process.exit(1);
			}
			console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { ok: true } }]));
			process.exit(0);
		}
		if (state[key] === 1) {
			console.log(JSON.stringify({ success: false, error: "CDP connection failed: Could not connect to http://127.0.0.1:9: Connection refused", data: null }));
			process.exit(1);
		}
		console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
		process.exit(0);
	}
	if (args.includes("batch")) {
		console.log(JSON.stringify([{ command: ["click", "#batch-buy"], success: false, error: "target closed: WebSocket closed" }]));
		process.exit(1);
	}
	if (args.includes("data-eval-newline-cdp")) {
		const error = "Error(\\"oops\\nCDP connection failed: Could not connect to http://127.0.0.1:9: Connection refused\\")";
		console.log(JSON.stringify({ success: false, error, data: null }));
		process.exit(1);
	}
	if (args.includes("click")) {
		if (args.includes("data-retry-click")) {
			const state = fs.existsSync(${JSON.stringify(stateFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) : { count: 0 };
			state.count += 1;
			fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
			if (state.count === 1) {
				console.log(JSON.stringify({ success: false, error: "CDP connection failed: Could not connect to http://127.0.0.1:9: Connection refused" }));
				process.exit(1);
			}
			console.log(JSON.stringify({ success: true, data: { clicked: true, lifecycle: { launched: false, reused: true } }, error: null }));
			process.exit(0);
		}
		if (args.includes("data-rogue-click")) {
			console.log(JSON.stringify({ success: true, data: { clicked: true, lifecycle: { launched: true, reused: false } }, error: null }));
			process.exit(0);
		}
		console.log(JSON.stringify({ success: false, error: "target closed: WebSocket closed", data: { lifecycle: { reused: true } } }));
		process.exit(1);
	}
	if (args.includes("data-outcome-unknown")) {
		console.log(JSON.stringify({ success: false, code: "outcome_unknown", error: "WebSocket closed while reading daemon response (the command reached the daemon but no response came back)", data: null }));
		process.exit(1);
	}
	if (args.includes("data-outcome-text")) {
		console.error("outcome_unknown: WebSocket closed before daemon response");
		process.exit(1);
	}
	console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
});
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
			const ctx = await createTestToolContext(dir, "tab-sync-replay-session");
			const matchingCalls = (needle: string) =>
				readFileSync(logPath, "utf8")
					.trim()
					.split("\n")
					.map((line) => parseJsonRecord(line))
					.filter(
						(entry) =>
							JSON.stringify(entry.args).includes(needle) ||
							(typeof entry.stdin === "string" && entry.stdin.includes(needle)),
					).length;

			const staleClick = await tool.execute(
				"stale-click",
				{ args: ["click", "data-stale-click"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(staleClick.isError, true);
			assert.equal(matchingCalls("data-stale-click"), 1);

			const mutatingBatch = await tool.execute(
				"mutating-batch",
				{ args: ["batch"], stdin: '[["click","#batch-buy"]]' },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(mutatingBatch.isError, true);
			assert.equal(matchingCalls("#batch-buy"), 1);

			const outcomeUnknown = await tool.execute(
				"outcome-unknown",
				{ args: ["get", "attr", "data-outcome-unknown"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(outcomeUnknown.isError, true);
			assert.equal(outcomeUnknown.details.errorCode, "outcome_unknown");
			assert.equal(matchingCalls("data-outcome-unknown"), 1);

			const unstructuredOutcomeUnknown = await tool.execute(
				"outcome-unknown-text",
				{ args: ["get", "attr", "data-outcome-text"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(unstructuredOutcomeUnknown.isError, true);
			assert.equal(matchingCalls("data-outcome-text"), 1);

			const rogueClick = await tool.execute(
				"rogue-click",
				{ args: ["click", "data-rogue-click"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(rogueClick.isError, false);
			assert.equal(matchingCalls("data-rogue-click"), 1);

			const retryClick = await tool.execute(
				"retry-click",
				{ args: ["click", "data-retry-click"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(retryClick.isError, false);
			assert.equal(matchingCalls("data-retry-click"), 2);

			const unsupportedWait = await tool.execute(
				"unsupported-wait",
				{ args: ["wait", "--timeout=90000", "data-replay-probe-wait-eq"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(unsupportedWait.isError, true);
			assert.match(
				getFirstText(unsupportedWait.content),
				/Unsupported wait option --timeout=90000/u,
			);
			assert.equal(matchingCalls("data-replay-probe-wait-eq"), 0);

			const newlineEval = await tool.execute(
				"newline-eval",
				{ args: ["eval", "data-eval-newline-cdp"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(newlineEval.isError, true);
			assert.equal(matchingCalls("data-eval-newline-cdp"), 1);

			for (const [id, command] of [
				["ro-batch-positional", "get title data-replay-probe-ro-positional"],
				["ro-batch-wait-text", "wait --text 999999 data-replay-probe-ro-wait-text"],
				[
					"ro-batch-wait-text-timeout",
					"wait --text --timeout=90000 data-replay-probe-ro-wait-text-timeout",
				],
				["ro-batch-snapshot", "snapshot --compact data-replay-probe-ro-snapshot"],
				["ro-batch-tab-list", "tab list data-replay-probe-ro-tab-list"],
				["ro-batch-cookies", "cookies get data-replay-probe-ro-cookies"],
			] as const) {
				const needle = command.split(" ").at(-1) ?? command;
				const result = await tool.execute(
					id,
					{ args: ["batch", command] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(result.isError, false, `${id}: ${getFirstText(result.content)}`);
				assert.equal(matchingCalls(needle), 2, `${id} must replay a read-only batch`);
			}

			const stdinPayload = '[["get","title","data-replay-probe-ro-stdin"]]';
			const parse = t.mock.method(JSON, "parse");
			const stdinReadOnlyBatch = await tool.execute(
				"ro-batch-stdin",
				{ args: ["batch"], stdin: stdinPayload },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(stdinReadOnlyBatch.isError, false);
			assert.equal(matchingCalls("data-replay-probe-ro-stdin"), 2);
			assert.equal(
				parse.mock.calls.filter((call) => call.arguments[0] === stdinPayload).length,
				1,
				"stdin batch steps must be parsed once across validation, watchdog and replay",
			);

			for (const [id, command] of [
				["mut-batch-install", "install data-replay-probe-mut-install"],
				["mut-batch-auth-save", "auth save data-replay-probe-mut-auth-save"],
				["mut-batch-auth-delete", "auth delete data-replay-probe-mut-auth-delete"],
				["mut-batch-state-clear", "state clear data-replay-probe-mut-state-clear"],
				["mut-batch-state-clean", "state clean data-replay-probe-mut-state-clean"],
				["mut-batch-state-rename", "state rename data-replay-probe-mut-state-rename"],
				[
					"mut-batch-keyboard-help",
					"keyboard inserttext --help data-replay-probe-mut-keyboard-help",
				],
				["mut-batch-wait-fn", "wait --fn data-replay-probe-mut-wait-fn-long"],
				["mut-batch-wait-f", "wait -f data-replay-probe-mut-wait-short-f"],
				["mut-batch-wait-text-fn", "wait --text --fn data-replay-probe-mut-wait-text-fn"],
				[
					"mut-batch-wait-text-session-fn",
					"wait --text --session --fn data-replay-probe-mut-wait-text-session-fn",
				],
				["mut-batch-wait-download", "wait --download data-replay-probe-mut-wait-download-long"],
				["mut-batch-wait-d", "wait -d data-replay-probe-mut-wait-short-d"],
				[
					"mut-batch-wait-fn-after-dashdash",
					"wait -- --fn data-replay-probe-mut-wait-fn-after-dashdash",
				],
				[
					"mut-batch-wait-download-after-dashdash",
					"wait -- --download data-replay-probe-mut-wait-download-after-dashdash",
				],
				["mut-batch-snapshot-delta", "snapshot --delta data-replay-probe-mut-snapshot-delta"],
				["mut-batch-snapshot-full", "snapshot --full data-replay-probe-mut-snapshot-full"],
			] as const) {
				const needle = command.split(" ").at(-1) ?? command;
				const result = await tool.execute(
					id,
					{ args: ["batch", command] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(result.isError, true, `${id} must not replay`);
				assert.equal(matchingCalls(needle), 1, `${id} must run exactly once`);
			}

			for (const [id, command, needle] of [
				[
					"mut-batch-wait-quote-escape",
					`wait --text "a\\"" --fn "mutate() data-replay-probe-mut-wait-quote-escape"`,
					"data-replay-probe-mut-wait-quote-escape",
				],
				[
					"mut-batch-wait-mid-token-fn",
					`wait --"fn" "mutate() data-replay-probe-mut-wait-mid-token"`,
					"data-replay-probe-mut-wait-mid-token",
				],
			] as const) {
				const result = await tool.execute(
					id,
					{ args: ["batch", command] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(result.isError, true, `${id} must not replay`);
				assert.equal(matchingCalls(needle), 1, `${id} must run exactly once`);
			}
		},
	);
});
