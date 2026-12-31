import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

async function setupReplayHarness(
	t: TestContext,
	prefix: string,
	sessionId: string,
	handlerBody: string,
) {
	const fixtures = createSharedFixtureTracker();
	t.after(fixtures.cleanup);
	const dir = mkdtempSync(join(tmpdir(), prefix));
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
	${handlerBody}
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
	const ctx = await createTestToolContext(dir, sessionId);
	const matchingCalls = (needle: string) =>
		readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => parseJsonRecord(line))
			.filter(
				(entry) =>
					JSON.stringify(entry["args"]).includes(needle) ||
					(typeof entry["stdin"] === "string" && entry["stdin"].includes(needle)),
			).length;
	return { dir, tool, ctx, matchingCalls };
}

await describe("shared rogue launch recovery & replay safety", async () => {
	await it("recovers from rogue local browser launches on failed, batch, and >256 KiB spilled calls", async (t) => {
		const statePath = "rogue-state.json";
		const { tool, ctx } = await setupReplayHarness(
			t,
			"piab-rogue-recovery-",
			"tab-sync-rogue-session",
			`
	if (args.includes("data-rogue-fail") || args.includes("data-rogue-spill") || args.includes("batch")) {
		const stateFile = path.join(path.dirname(pidPath), ${JSON.stringify(statePath)});
		const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, "utf8")) : 0;
		fs.writeFileSync(stateFile, String(count + 1));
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
`,
		);

		const failRecover = await tool.execute(
			"rogue-fail",
			{ args: ["get", "attr", "data-rogue-fail"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(failRecover.isError, false);
		assert.equal(getFirstText(failRecover.content), "RecoveredAfterFail");

		const batchRecover = await tool.execute(
			"rogue-batch",
			{ args: ["batch"], stdin: '[["get","title"]]' },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(batchRecover.isError, false);
		assert.match(getFirstText(batchRecover.content), /RecoveredAfterBatch/u);

		const spillRecover = await tool.execute(
			"rogue-spill",
			{ args: ["get", "text", "data-rogue-spill"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(spillRecover.isError, false);
		assert.equal(getFirstText(spillRecover.content), "RecoveredAfterSpill");
	});

	await it("never replays mutating commands, mutating batches, or outcome_unknown failures, while retrying proven pre-execution failures", async (t) => {
		const { tool, ctx, matchingCalls } = await setupReplayHarness(
			t,
			"piab-shared-replay-safety-",
			"tab-sync-replay-session",
			`
	const stateFile = path.join(path.dirname(pidPath), "probe-state.json");
	const bump = (key) => {
		const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
		state[key] = (state[key] ?? 0) + 1;
		fs.writeFileSync(stateFile, JSON.stringify(state));
		return state[key];
	};
	if (JSON.stringify(args).includes("data-replay-probe") || stdin.includes("data-replay-probe")) {
		const attempt = bump(JSON.stringify({ args, stdin }));
		if (args.includes("batch")) {
			if (attempt === 1) {
				console.log(JSON.stringify([{ command: ["get", "title"], success: false, error: "CDP connection failed: Could not connect to http://127.0.0.1:9: Connection refused" }]));
				process.exit(1);
			}
			console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { ok: true } }]));
			process.exit(0);
		}
		if (attempt === 1) {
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
			if (bump("retry-click") === 1) {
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
`,
		);

		const staleClick = await tool.execute(
			"stale-click",
			{ args: ["click", "data-stale-click"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(staleClick.isError, true);
		assert.equal(matchingCalls("data-stale-click"), 1);

		const mutatingStdinBatch = await tool.execute(
			"mutating-stdin-batch",
			{ args: ["batch"], stdin: '[["click","#batch-buy"]]' },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(mutatingStdinBatch.isError, true);
		assert.equal(matchingCalls("#batch-buy"), 1);

		const mutatingPreDispatchBatch = await tool.execute(
			"mutating-positional-batch",
			{ args: ["batch", "wait --fn mutate() data-replay-probe-mut-batch"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(mutatingPreDispatchBatch.isError, true);
		assert.equal(matchingCalls("data-replay-probe-mut-batch"), 1);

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
		assert.match(getFirstText(unsupportedWait.content), /Unsupported wait option --timeout=90000/u);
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

		const positionalReadOnlyBatch = await tool.execute(
			"ro-batch-positional",
			{ args: ["batch", "get title data-replay-probe-ro-positional"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(positionalReadOnlyBatch.isError, false);
		assert.equal(matchingCalls("data-replay-probe-ro-positional"), 2);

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
	});
});
