import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	applyTabSyncUpdates,
	getOwnedTargets,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

nodeDescribe("shared tab sync & rogue launch recovery", () => {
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
if (args[0] === "--fake-daemon") {
	setInterval(() => {}, 60_000);
	process.on("SIGTERM", () => process.exit(0));
	return;
}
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
if (args.includes("rogue-fail") || args.includes("rogue-spill") || args.includes("rogue-batch")) {
	const count = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
	fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
	const isFirst = count % 2 === 0;
	if (args.includes("rogue-fail")) {
		if (isFirst) {
			console.log(JSON.stringify({ success: false, error: "Not logged in", data: { lifecycle: { launched: true, reused: false } } }));
			process.exit(1);
		}
		console.log(JSON.stringify({ success: true, data: { title: "RecoveredAfterFail", lifecycle: { launched: false, reused: true } }, error: null }));
		process.exit(0);
	}
	if (args.includes("rogue-batch")) {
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
			const fakeDaemonPid = fixtures.spawnFakeDaemonProcess(fakeBin);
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

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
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
			} finally {
				delete env.FAULT_MARKER_PATH;
				rmSync(marker, { recursive: true, force: true });
			}

			// 2) Rogue local browser recovery on failed calls, batch calls, and >256 KiB spills.
			const failRecover = await tool.execute(
				"s5",
				{ args: ["rogue-fail"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(failRecover.isError, false);
			assert.equal(getFirstText(failRecover.content), "RecoveredAfterFail");

			const batchRecover = await tool.execute(
				"s5b",
				{ args: ["batch", "rogue-batch"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(batchRecover.isError, false);
			assert.match(getFirstText(batchRecover.content), /RecoveredAfterBatch/u);

			const spillRecover = await tool.execute(
				"s6",
				{ args: ["rogue-spill"] },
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
		},
	);
});
