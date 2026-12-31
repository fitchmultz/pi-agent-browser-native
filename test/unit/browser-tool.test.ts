import assert from "node:assert/strict";
import { prepareBrowserCall } from "../../extensions/agent-browser/lib/browser-call.js";
import {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
	createBrowserTool,
	type AgentBrowserParams,
} from "../../extensions/agent-browser/lib/browser-tool.js";
import { resolveCallSharedProfile } from "../../extensions/agent-browser/lib/browser-state.js";
import { initRuntime } from "../../extensions/agent-browser/lib/managed-sessions.js";
import { writeRootProfileSelection } from "../../extensions/agent-browser/lib/root-profile.js";
import {
	buildRootSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import { scopedMarkerPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";

async function dispatchFixture(t: TestContext) {
	const temp = mkdtempDisposableSync(join(tmpdir(), "piab-dispatch-"));
	t.after(() => temp.remove());
	const dir = temp.path;
	const bin = join(dir, "agent-browser");
	const log = join(dir, "calls.jsonl");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const stdin = args.includes("batch") ? fs.readFileSync(0, "utf8") : undefined;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin, background: process.env.AGENT_BROWSER_BACKGROUND }) + "\\n");
if (args.includes("wait")) {
	setTimeout(() => {}, 5000);
} else if (args.includes("batch")) {
	console.log(JSON.stringify([{ command: ["get", "title"], success: true, data: { title: "Example Domain" } }]));
} else if (args.includes("outcome-unknown")) {
	console.log(JSON.stringify({ success: false, code: "outcome_unknown", error: "The command may or may not have run" }));
	process.exitCode = 1;
} else if (args.includes("remove-cwd")) {
	fs.rmdirSync(${JSON.stringify(join(dir, "selected"))});
	console.log(JSON.stringify({ success: true, data: { clicked: true } }));
} else {
	console.log(JSON.stringify({ success: true, data: { title: "Example Domain", lifecycle: { reused: true } } }));
}
`,
		{ mode: 0o755 },
	);
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_BIN: bin,
		PI_AGENT_BROWSER_MODE: "ephemeral",
		AGENT_BROWSER_SOCKET_DIR: join(dir, "run"),
	});
	const pi = createTestEventsPi();
	const tool = createBrowserTool(pi, {}, { env });
	const ctx = await createTestToolContext(dir);
	const run = (params: AgentBrowserParams, context = ctx) =>
		tool.execute("browser", params, undefined, undefined, context);
	const calls = () =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => parseJsonRecord(line))
			: [];
	return { dir, env, pi, run, calls };
}

await it("accounts for cumulative waits when preparing batch calls", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-batch-timeout-"));
	const ctx = await createTestToolContext(dir.path);
	const env = createIsolatedTestEnv({
		AGENT_BROWSER_SOCKET_DIR: dir.path,
		PI_AGENT_BROWSER_MODE: "ephemeral",
	});
	for (const [params, expected] of [
		[{ args: ["batch"], stdin: '[["wait","40000"],["wait","40000"]]' }, 95_000],
		[{ args: ["batch", "wait 40000", "wait 40000"] }, 95_000],
		[{ args: ["batch", "wait 40000"], stdin: '[["wait","40000"]]' }, 60_000],
	] satisfies [AgentBrowserParams, number][]) {
		const call = prepareBrowserCall({
			pi: createTestEventsPi(),
			runtime: {},
			ctx,
			env,
			params,
			signal: undefined,
		});
		assert.ok("timeoutMs" in call);
		assert.equal(call.timeoutMs, expected);
	}
});

await it("runs a routine command with no extra CLI probes", async (t) => {
	const { run, calls } = await dispatchFixture(t);
	const result = await run({ args: ["get", "title"] });
	assert.equal(getFirstText(result.content), "Example Domain");
	assert.equal(expectRecord(result.structuredContent)["ok"], true);
	assert.equal(calls().length, 1);
});

await it("delivers batch stdin and literal operands to the CLI", async (t) => {
	const { dir, run, calls } = await dispatchFixture(t);
	const stdin = '[["get","title"]]\n';
	assert.equal((await run({ args: ["batch"], stdin })).isError, false);
	assert.equal(calls()[0]?.["stdin"], stdin);

	const sentinel = join(dir, "shell-expanded");
	const args = ["fill", "#field", "--", `$(touch ${sentinel}) | some literal text`];
	assert.equal((await run({ args })).isError, false);
	const launched = calls()[1]?.["args"];
	assert.ok(Array.isArray(launched));
	assert.deepEqual(launched.slice(-args.length), args);
	assert.equal(existsSync(sentinel), false);
});

await it("defaults to background launch without overriding headed, CLI, or environment opt-outs", async (t) => {
	const { env, run, calls } = await dispatchFixture(t);
	for (const args of [
		["--cdp", "9222", "tab", "new", "about:blank"],
		["--headed", "open", "about:blank"],
		["--background", "false", "tab", "new"],
	]) {
		assert.equal((await run({ args })).isError, false);
	}
	env["AGENT_BROWSER_BACKGROUND"] = "0";
	assert.equal((await run({ args: ["get", "title"] })).isError, false);
	assert.deepEqual(
		calls().map((call) => call["background"]),
		["1", undefined, undefined, "0"],
	);
});

await it("gives install guidance when the browser CLI is missing", async (t) => {
	const { dir, env, run } = await dispatchFixture(t);
	env["PI_AGENT_BROWSER_BIN"] = join(dir, "missing-agent-browser");
	const result = await run({ args: ["--version"] });
	assert.equal(result.isError, true);
	assert.match(getFirstText(result.content), /npm install -g agent-browser/u);
});

await it("preserves an unknown upstream outcome in JSON and distinguishes a local watchdog", async (t) => {
	const { run } = await dispatchFixture(t);
	const upstream = await run({ args: ["--json", "eval", "outcome-unknown"] });
	assert.equal(upstream.isError, true);
	assert.equal(upstream.details.errorCode, "outcome_unknown");
	assert.equal(parseJsonRecord(getFirstText(upstream.content))["code"], "outcome_unknown");

	const watchdog = await run({ args: ["wait", "90000"], timeoutMs: 120 });
	assert.equal(watchdog.details.timedOut, true);
	assert.match(
		getFirstText(watchdog.content),
		/Browser wrapper timed out after 120ms[\s\S]*may still have run in the daemon/u,
	);
});

await it("rejects a vanished context directory rather than falling back or starting the CLI", async (t) => {
	const { dir, env, run, calls } = await dispatchFixture(t);
	const vanished = join(dir, "vanished");
	mkdirSync(vanished);
	const ctx = await createTestToolContext(vanished);
	rmSync(vanished, { recursive: true });
	const result = await run({ args: ["get", "title"], outputPath: "artifact.txt" }, ctx);
	assert.equal(result.isError, true);
	assert.equal(getFirstText(result.content), `Execution directory does not exist: ${vanished}`);
	const spawn = await runAgentBrowser({ args: ["--version"], cwd: vanished, env });
	assert.equal(spawn.spawnError, `Working directory does not exist: ${vanished}`);
	assert.deepEqual(calls(), []);
});

await it("rejects a vanished directory selected through pi-change-working-dir", async (t) => {
	const { dir, pi, run, calls } = await dispatchFixture(t);
	const vanished = join(dir, "selected-worktree");
	pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
		expectRecord(request)["result"] = { cwd: vanished };
	});
	const ctx = await createTestToolContext(dir);
	// The legacy selection event is only used when the host has no native selection.
	Object.defineProperty(ctx, "executionCwd", { value: undefined });
	const result = await run({ args: ["get", "title"] }, ctx);
	assert.equal(result.isError, true);
	assert.equal(getFirstText(result.content), `Execution directory does not exist: ${vanished}`);
	assert.deepEqual(calls(), []);
});

await it("returns the command result when its directory disappears before saving relative output", async (t) => {
	const { dir, run } = await dispatchFixture(t);
	const cwd = join(dir, "selected");
	mkdirSync(cwd);
	const result = await run(
		{ args: ["click", "remove-cwd"], outputPath: "artifact.txt" },
		await createTestToolContext(cwd),
	);
	assert.equal(result.isError, false);
	assert.equal(result.details.outputPath, undefined);
	const text = getFirstText(result.content);
	assert.match(text, /clicked/u);
	assert.match(
		text,
		/Failed to save output to artifact\.txt after command execution[\s\S]*Working directory does not exist/u,
	);
});

await it("skips the legacy base marker when the named profile is already selected", () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "piab-lazy-base-profile-"));
	const cwd = temp.path;
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		AGENT_BROWSER_SOCKET_DIR: join(cwd, "run"),
	});
	const inventory = daemonInventory(cwd, env);
	const rootSessionId = "root-profile-test";
	const base = buildRootSessionName(rootSessionId);
	writeRootProfileSelection(base, inventory, env, "persisted");
	const marker = scopedMarkerPath(base, inventory, env);
	symlinkSync(marker, marker);
	const options = {
		defaultProfile: undefined,
		inventory,
		rootSessionId,
		sessionId: rootSessionId,
		env,
		runtime: initRuntime({}),
	};
	assert.equal(
		resolveCallSharedProfile({ ...options, profile: "explicit" }).effectiveSharedProfile,
		"explicit",
	);
	assert.equal(
		resolveCallSharedProfile({ ...options, profile: undefined }).effectiveSharedProfile,
		"persisted",
	);
});
