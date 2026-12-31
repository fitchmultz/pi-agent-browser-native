import assert from "node:assert/strict";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	buildAbortedOrTimedOutResult,
	buildJsonEnvelopeResult,
} from "../../extensions/agent-browser/lib/browser-output.js";
import {
	createBrowserTool,
	type AgentBrowserParams,
} from "../../extensions/agent-browser/lib/browser-tool.js";
import { LogicalLedger } from "../../extensions/agent-browser/lib/logical-ledger.js";
import { DEFAULT_MAX_BYTES } from "../../extensions/agent-browser/lib/pi-host.js";
import {
	buildRootSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import { scopedMarkerPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { parseArgv } from "../../src/portable/argv.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

async function sharedOutputFixture(t: TestContext, script: string) {
	const temp = mkdtempDisposableSync(join(tmpdir(), "piab-shared-output-"));
	const cwd = temp.path;
	const fixtures = createSharedFixtureTracker();
	t.after(async () => {
		await fixtures.cleanup();
		temp.remove();
	});
	const cdp = await fixtures.startMockCdpServer();
	const profile = join(cwd, "profile");
	mkdirSync(profile);
	writeFileSync(join(profile, "DevToolsActivePort"), `${cdp.port}\n/devtools/browser/fixture\n`);
	const native = await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port);
	const bin = native.PI_AGENT_BROWSER_BIN;
	const original = readFileSync(bin, "utf8");
	writeFileSync(bin, original.replace("const profileIdx", `${script}\nconst profileIdx`));
	const env = createIsolatedTestEnv({
		...native,
		HOME: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
		PI_AGENT_BROWSER_MODE: "shared",
		AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "browser-launch-not-expected"),
	});
	const tool = createBrowserTool(createTestEventsPi(), {}, { env });
	const ctx = await createTestToolContext(cwd);
	const run = (args: string[], signal?: AbortSignal) =>
		tool.execute("shared-output", { args, timeoutMs: 6000 }, signal, undefined, ctx);
	const first = await run(["get", "title"]);
	assert.equal(first.isError, false, getFirstText(first.content));
	const root = first.details.session;
	assert.ok(root !== undefined);
	const cleanup = async (): Promise<void> => {
		writeFileSync(bin, original);
		const closed = await run(["close"]);
		assert.equal(closed.isError, false, getFirstText(closed.content));
	};
	return { cwd, run, cleanup, marker: scopedMarkerPath(root, daemonInventory(cwd, env), env) };
}

await it("keeps a shared tab-sync warning on abort and uses stdout when close stderr is blank", async (t) => {
	const { cwd, run, marker, cleanup } = await sharedOutputFixture(
		t,
		`
if (args.includes("abort-fixture")) {
	process.stderr.write("tab_gone\\n", () => fs.writeFileSync("abort.ready", ""));
	setInterval(() => {}, 1000);
	return;
}
if (args.includes("close")) {
	process.stdout.write("Could not close fixture tab\\n");
	process.stderr.write(" \\n");
	process.exitCode = 1;
	return;
}
`,
	);
	const controller = new AbortController();
	const pending = run(["get", "title", "abort-fixture"], controller.signal);
	const ready = join(cwd, "abort.ready");
	let result: Awaited<typeof pending>;
	try {
		const deadline = Date.now() + 5000;
		while (!existsSync(ready) && Date.now() < deadline) {
			await sleep(10);
		}
		assert.ok(existsSync(ready));
		const rename = fs.renameSync;
		t.mock.method(fs, "renameSync", (from: string, to: string) => {
			if (to === marker) {
				throw new Error("fixture marker write failed");
			}
			rename(from, to);
		});
		syncBuiltinESMExports();
	} finally {
		controller.abort();
		try {
			result = await pending;
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	}
	try {
		assert.equal(result.details.aborted, true);
		assert.match(result.details.tabSyncWarning ?? "", /fixture marker write failed/u);
		const close = await run(["close"]);
		assert.equal(close.isError, true);
		assert.equal(getFirstText(close.content), "Could not close fixture tab");
	} finally {
		await cleanup();
	}
});

await it("does not let failed cleanup of a pre-retry spill mask recovery", async (t) => {
	const { cwd, run, cleanup } = await sharedOutputFixture(
		t,
		`
if (args.includes("retry-fixture") && !fs.existsSync("retry.dispatched")) {
	fs.writeFileSync("retry.dispatched", "");
	console.log(JSON.stringify({ success: false, code: "tab_gone", error: "tab_gone " + "x".repeat(270 * 1024) }));
	process.exitCode = 1;
	return;
}
`,
	);
	const remove = fs.rmSync;
	const leftovers: string[] = [];
	t.mock.method(os, "tmpdir", () => cwd);
	t.mock.method(fs, "rmSync", (path: Parameters<typeof remove>[0], options?: fs.RmOptions) => {
		if (typeof path === "string" && /\/pi-agent-browser-output\/output-.*\.txt$/u.test(path)) {
			leftovers.push(path);
			throw new Error("fixture spill cleanup failed");
		}
		remove(path, options);
	});
	syncBuiltinESMExports();
	try {
		const result = await run(["get", "title", "retry-fixture"]);
		assert.equal(result.isError, false, getFirstText(result.content));
		assert.equal(result.details.outputPath, undefined);
		assert.equal(leftovers.length, 1);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		for (const path of leftovers) {
			rmSync(path, { force: true });
		}
		await cleanup();
	}
});

await it("bounds aborted output after picking and redacting the non-empty stream", () => {
	const args = ["get", "title"];
	const result = buildAbortedOrTimedOutResult(
		{
			stdout: `Bearer secret123 ${"x".repeat(DEFAULT_MAX_BYTES + 1)}`,
			stderr: " \n\t",
			exitCode: 1,
			aborted: true,
			timedOut: false,
		},
		{
			parsed: parseArgv(args),
			route: {
				kind: "direct",
				sessionName: undefined,
				effectiveMode: "ephemeral",
				isFresh: false,
				injectedFlags: [],
			},
			cwd: tmpdir(),
			timeoutMs: 1000,
			redactedArgs: args,
		},
	);
	const text = getFirstText(result.content);
	assert.match(text, /^Browser command aborted\.\nBearer \[REDACTED\]/u);
	assert.match(text, /Output truncated/u);
	assert.ok(Buffer.byteLength(text) < DEFAULT_MAX_BYTES + 200);
});

await it("retains approval guidance when only the inline structured payload needs a temp spill", (t) => {
	const args = ["click", "@e1"];
	const proc = {
		stdout: JSON.stringify({
			success: false,
			error: "Confirmation pending",
			data: {
				confirmation_required: true,
				confirmation_id: "pending",
				action: "click",
				receipt: "x".repeat(DEFAULT_MAX_BYTES + 1),
			},
		}),
		stderr: "",
		exitCode: 1,
		timedOut: false,
		aborted: false,
	};
	const result = buildJsonEnvelopeResult(proc, {
		parsed: parseArgv(args),
		route: {
			kind: "direct",
			sessionName: undefined,
			effectiveMode: "ephemeral",
			isFresh: false,
			injectedFlags: [],
		},
		cwd: tmpdir(),
		timeoutMs: 1000,
		redactedArgs: args,
	});
	const path = result.details.outputPath;
	assert.ok(path !== undefined);
	t.after(() => rmSync(path, { force: true }));
	const structured = expectRecord(result.structuredContent);
	assert.equal(structured["outputPath"], path);
	assert.equal(structured["data"], undefined);
	assert.equal(expectRecord(structured["approval"])["confirm"], "confirm pending");
	assert.equal(readFileSync(path, "utf8"), "Confirmation pending");
});

const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function outputFixture(t: TestContext, mode: "ephemeral" | "shared" = "ephemeral") {
	const temp = mkdtempDisposableSync(join(tmpdir(), "piab-output-"));
	t.after(() => temp.remove());
	const dir = temp.path;
	const bin = join(dir, "agent-browser");
	const log = join(dir, "calls");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args }) + "\\n");
const ok = data => console.log(JSON.stringify({ success: true, data, error: null }));
if (args.includes("deny")) {
	ok({ denied: true, action: "click", receipt: "D".repeat(270 * 1024) });
} else if (args.includes("read")) {
	ok({ url: args[args.indexOf("read") + 1], source: "accept-markdown", content: "# Fixture page" });
} else if (args.includes("screenshot")) {
	if (args.includes("--unchanged")) {
		ok({ changed: false });
	} else {
		const path = args.at(-1);
		fs.writeFileSync(path, Buffer.from(${JSON.stringify(TINY_PNG)}, "base64"));
		ok({ path });
	}
} else if (args.includes("batch")) {
	console.log(JSON.stringify([{ command: ["click", "#buy"], success: false, code: "outcome_unknown", error: "Lost daemon response" }]));
	process.exitCode = 2;
} else if (args.includes("malformed")) {
	process.stdout.write('{"success":');
} else if (args.includes("text")) {
	ok({ text: "PREVIEW-MARKER " + "Y".repeat(80_000) });
} else {
	ok({ title: "Fixture" });
}
`,
		{ mode: 0o755 },
	);
	const config = join(dir, "config.json");
	writeFileSync(config, JSON.stringify({ browser: { executablePath: bin } }));
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_BIN: bin,
		PI_AGENT_BROWSER_MODE: mode,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: config,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir,
		AGENT_BROWSER_SOCKET_DIR: join(dir, "run"),
	});
	const ledger = new LogicalLedger({}, env);
	const tool = createBrowserTool(createTestEventsPi(), { ledger }, { env });
	const ctx = await createTestToolContext(dir);
	const run = (params: AgentBrowserParams) =>
		tool.execute("output", params, undefined, undefined, ctx);
	const calls = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => parseJsonRecord(line)["args"]);
	return { dir, ledger, ctx, run, calls };
}

await it("clears stale fresh approval and recognizes a denial even when its response spills", async (t) => {
	const { dir, ledger, run } = await outputFixture(t);
	const fresh = (args: string[], outputPath?: string) =>
		run({ args, sessionMode: "fresh", ...(outputPath === undefined ? {} : { outputPath }) });
	assert.equal((await fresh(["open", "about:blank"])).isError, false);
	const state = ledger.current;
	assert.ok(state?.activeFreshSession !== undefined);
	ledger.publish({
		...state,
		approval: { id: "stale", action: "click", sessionName: `${state.activeFreshSession}-old` },
	});
	assert.equal((await fresh(["get", "title"])).isError, false);
	assert.equal(ledger.current?.approval, undefined);
	ledger.publish({ ...state, expiredApprovalId: "stale" });
	const denied = await fresh(["deny", "stale"], "denied.txt");
	assert.equal(denied.details.outputPath, join(dir, "denied.txt"));
	assert.equal(ledger.current?.expiredApprovalId, undefined);
});

await it("keeps URL reads on the root daemon with parseable saved and structured results", async (t) => {
	const { dir, ctx, run, calls } = await outputFixture(t, "shared");
	const url = "https://example.com/docs";
	const data = { url, source: "accept-markdown", content: "# Fixture page" };
	const outputPath = join(dir, "read.json");
	const saved = await run({ args: ["read", url, "--json"], outputPath });
	assert.deepEqual(parseJsonRecord(getFirstText(saved.content)), { success: true, outputPath });
	assert.deepEqual(parseJsonRecord(readFileSync(outputPath, "utf8")), {
		success: true,
		data,
		error: null,
	});
	assert.deepEqual(expectRecord(saved.structuredContent)["data"], data);
	const inline = await run({ args: ["read", url] });
	assert.deepEqual(expectRecord(inline.structuredContent)["data"], data);
	const session = buildRootSessionName(ctx.sessionManager.getSessionId());
	assert.deepEqual(calls(), [
		["--session", session, "read", url, "--json"],
		["--session", session, "--json", "read", url],
	]);
});

await it("attaches screenshot bytes only when the page changed", async (t) => {
	const { run } = await outputFixture(t);
	const screenshot = await run({ args: ["screenshot", "page.png"] });
	const image = screenshot.content.find((block) => block.type === "image");
	assert.deepEqual(image, { type: "image", mimeType: "image/png", data: TINY_PNG });
	const unchanged = await run({ args: ["screenshot", "--unchanged"] });
	assert.equal(unchanged.isError, false);
	assert.ok(!unchanged.content.some((block) => block.type === "image"));
});

await it("renders malformed external JSON as text", async (t) => {
	const { run } = await outputFixture(t);
	const result = await run({ args: ["get", "text", "malformed"] });
	assert.equal(getFirstText(result.content), '{"success":');
});

await it("preserves a failed batch's error and bounds successful output when saving fails", async (t) => {
	const { dir, run } = await outputFixture(t);
	const outputPath = join(dir, "existing-dir");
	mkdirSync(outputPath);
	const failed = await run({ args: ["batch", "click #buy"], outputPath });
	assert.equal(failed.isError, true);
	assert.equal(failed.details.errorCode, "outcome_unknown");
	assert.equal(failed.details.outputPath, undefined);
	const failedText = getFirstText(failed.content);
	assert.match(failedText, /Failed to save output to .*existing-dir after command execution/u);
	assert.match(failedText, /Lost daemon response/u);

	const huge = await run({ args: ["get", "text"], outputPath });
	assert.equal(huge.isError, false);
	assert.equal(huge.details.outputPath, undefined);
	const preview = getFirstText(huge.content);
	assert.match(preview, /PREVIEW-MARKER/u);
	assert.match(preview, /Output truncated/u);
	assert.ok(Buffer.byteLength(preview) < 60_000);
	assert.equal(expectRecord(huge.structuredContent)["data"], undefined);
});
