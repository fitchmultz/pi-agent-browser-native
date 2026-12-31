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
	const run = (id: string, params: Parameters<typeof tool.execute>[1]) =>
		tool.execute(id, params, undefined, undefined, ctx);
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
	return { run, matchingCalls };
}

await describe("shared rogue launch recovery & replay safety", async () => {
	await it("recovers from rogue local browser launches on failed, batch, and >256 KiB spilled calls", async (t) => {
		const { run } = await setupReplayHarness(
			t,
			"piab-rogue-recovery-",
			"tab-sync-rogue-session",
			`
	if (args.includes("data-rogue-fail") || args.includes("data-rogue-spill") || args.includes("batch")) {
		const key = args.includes("batch") ? "batch" : args.includes("data-rogue-fail") ? "fail" : "spill";
		const stateFile = path.join(path.dirname(pidPath), "attempt-" + key);
		const isFirst = !fs.existsSync(stateFile);
		fs.writeFileSync(stateFile, "");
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

		for (const [id, params, expectedText] of [
			["rogue-fail", { args: ["get", "attr", "data-rogue-fail"] }, /^RecoveredAfterFail$/u],
			["rogue-batch", { args: ["batch"], stdin: '[["get","title"]]' }, /RecoveredAfterBatch/u],
			["rogue-spill", { args: ["get", "text", "data-rogue-spill"] }, /^RecoveredAfterSpill$/u],
		] satisfies [string, Parameters<typeof run>[1], RegExp][]) {
			const result = await run(id, params);
			assert.equal(result.isError, false, id);
			assert.match(getFirstText(result.content), expectedText, id);
		}
	});

	await it("never replays mutating commands, mutating batches, or outcome_unknown failures, while retrying proven pre-execution failures", async (t) => {
		const { run, matchingCalls } = await setupReplayHarness(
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
	if ((JSON.stringify(args).includes("data-replay-probe") || stdin.includes("data-replay-probe")) && args.includes("batch")) {
		const attempt = bump(JSON.stringify({ args, stdin }));
		if (attempt === 1) {
			console.log(JSON.stringify([{ command: ["get", "title"], success: false, error: "CDP connection failed: Could not connect to http://127.0.0.1:9: Connection refused" }]));
			process.exit(1);
		}
		console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { title: "RecoveredBatch", stdin } }]));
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

		const replayCases: ReadonlyArray<{
			readonly id: string;
			readonly params: Parameters<typeof run>[1];
			readonly needle: string;
			readonly isError: boolean;
			readonly calls: number;
			readonly errorCode?: string;
			readonly textMatch?: RegExp;
		}> = [
			{
				id: "stale-click",
				params: { args: ["click", "data-stale-click"] },
				needle: "data-stale-click",
				isError: true,
				calls: 1,
			},
			{
				id: "mutating-stdin-batch",
				params: { args: ["batch"], stdin: '[["click","#batch-buy"]]' },
				needle: "#batch-buy",
				isError: true,
				calls: 1,
			},
			{
				id: "mutating-positional-batch",
				params: { args: ["batch", "wait --fn mutate() data-replay-probe-mut-batch"] },
				needle: "data-replay-probe-mut-batch",
				isError: true,
				calls: 1,
			},
			{
				id: "outcome-unknown",
				params: { args: ["get", "attr", "data-outcome-unknown"] },
				needle: "data-outcome-unknown",
				isError: true,
				calls: 1,
				errorCode: "outcome_unknown",
			},
			{
				id: "outcome-unknown-text",
				params: { args: ["get", "attr", "data-outcome-text"] },
				needle: "data-outcome-text",
				isError: true,
				calls: 1,
			},
			{
				id: "rogue-click",
				params: { args: ["click", "data-rogue-click"] },
				needle: "data-rogue-click",
				isError: false,
				calls: 1,
			},
			{
				id: "retry-click",
				params: { args: ["click", "data-retry-click"] },
				needle: "data-retry-click",
				isError: false,
				calls: 2,
			},
			{
				id: "unsupported-wait",
				params: { args: ["wait", "--timeout=90000", "data-replay-probe-wait-eq"] },
				needle: "data-replay-probe-wait-eq",
				isError: true,
				calls: 0,
				textMatch: /Unsupported wait option --timeout=90000/u,
			},
			{
				id: "newline-eval",
				params: { args: ["eval", "data-eval-newline-cdp"] },
				needle: "data-eval-newline-cdp",
				isError: true,
				calls: 1,
			},
			{
				id: "ro-batch-positional",
				params: { args: ["batch", "get title data-replay-probe-ro-positional"] },
				needle: "data-replay-probe-ro-positional",
				isError: false,
				calls: 2,
				textMatch: /RecoveredBatch/u,
			},
			{
				id: "ro-batch-stdin",
				params: { args: ["batch"], stdin: '[["get","title","data-replay-probe-ro-stdin"]]' },
				needle: "data-replay-probe-ro-stdin",
				isError: false,
				calls: 2,
				textMatch: /data-replay-probe-ro-stdin/u,
			},
		];

		for (const testCase of replayCases) {
			const result = await run(testCase.id, testCase.params);
			assert.equal(result.isError, testCase.isError, testCase.id);
			assert.equal(matchingCalls(testCase.needle), testCase.calls, testCase.id);
			if (testCase.errorCode !== undefined) {
				assert.equal(result.details.errorCode, testCase.errorCode, testCase.id);
			}
			if (testCase.textMatch !== undefined) {
				assert.match(getFirstText(result.content), testCase.textMatch, testCase.id);
			}
		}
	});
});
