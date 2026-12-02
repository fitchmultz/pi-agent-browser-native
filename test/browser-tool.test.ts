import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { restoreBrowserFixtures, writeBrowserFixture } from "./helpers/browser-fixture.mjs";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { redactChunks, redactText } from "../extensions/agent-browser/lib/redact.js";
import { runAgentBrowser } from "../extensions/agent-browser/lib/process.js";
import { createBrowserTool } from "../extensions/agent-browser/lib/browser-tool.js";
import { resolveWatchdogTimeoutMs } from "../extensions/agent-browser/lib/process.js";

const tempDirs: string[] = [];

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function makeCtx(cwd: string): ExtensionToolContext {
	return {
		cwd,
		isProjectTrusted: () => false,
		sessionManager: { getSessionId: () => "test-root-session-1" },
	} as unknown as ExtensionToolContext;
}

function makePi(): Pick<ExtensionAPI, "events"> {
	return { events: { emit: () => undefined } as unknown as ExtensionAPI["events"] };
}

function makeFakeBinary(dir: string, logPath: string): string {
	const bin = join(dir, "fake-ab");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin, backgroundEnv: process.env.AGENT_BROWSER_BACKGROUND }) + "\\n");

	if (args.includes("--version")) {
		console.log("agent-browser 0.45.0-fake");
		process.exit(0);
	}
	if (args.includes("screenshot")) {
		const changedFalse = args.includes("--unchanged");
		if (changedFalse) {
			console.log(JSON.stringify({ success: true, data: { changed: false }, error: null }));
			process.exit(0);
		}
		const target = args[args.length - 1];
		fs.writeFileSync(target, Buffer.from(${JSON.stringify(TINY_PNG.toString("base64"))}, "base64"));
		console.log(JSON.stringify({
			success: true,
			data: {
				path: target,
				lifecycle: { effectiveLaunch: { browserLaunched: true, engine: "chrome" } },
			},
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("cookies")) {
		console.log(JSON.stringify({
			success: true,
			data: {
				cookies: [{ name: "auth", value: "super-secret-token", domain: "example.com" }],
				lifecycle: { reused: true },
			},
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("streamed")) {
		const fd = args.includes("fail") ? 2 : 1;
		const write = text => fs.writeSync(fd, text);
		if (fd === 1) write('{"success":true,"data":{"token":"field-secret","text":"');
		for (let i=0;i<32;i++) write("x".repeat(32764) + " ");
		write("Bea"); write("rer split-secret-credential");
		if (fd === 1) write('","lifecycle":{"unused":true}}}');
		else write("\\nCookie: session=private-value\\nlast line\\n");
		process.exit(fd === 1 ? 0 : 1);
	}
	if (args.includes("huge")) {
		console.log(JSON.stringify({
			success: true,
			data: { text: "X".repeat(60000) },
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("empty-title")) {
		console.log(JSON.stringify({
			success: true,
			data: { title: "" },
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("fill")) {
		console.log(JSON.stringify({
			success: true,
			data: { filled: args[args.length - 1], lifecycle: { reused: true } },
			error: null,
		}));
		process.exit(0);
	}
	console.log(JSON.stringify({
		success: true,
		data: { title: "Example Domain", lifecycle: { reused: true } },
		error: null,
	}));
});
`;
	return writeBrowserFixture(bin, script);
}

const savedEnv = { ...process.env };

afterEach(() => {
	restoreBrowserFixtures();
	process.env.PI_AGENT_BROWSER_BIN = savedEnv.PI_AGENT_BROWSER_BIN;
	process.env.PI_AGENT_BROWSER_MODE = savedEnv.PI_AGENT_BROWSER_MODE;
	process.env.AGENT_BROWSER_BACKGROUND = savedEnv.AGENT_BROWSER_BACKGROUND;
	if (savedEnv.PI_AGENT_BROWSER_BIN === undefined) {
		delete process.env.PI_AGENT_BROWSER_BIN;
	}
	if (savedEnv.PI_AGENT_BROWSER_MODE === undefined) {
		delete process.env.PI_AGENT_BROWSER_MODE;
	}
	if (savedEnv.AGENT_BROWSER_BACKGROUND === undefined) {
		delete process.env.AGENT_BROWSER_BACKGROUND;
	}
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) {
			rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
		}
	}
});

describe("agent_browser tool execution", () => {
	it("runs single spawn with zero hidden probes, strips lifecycle noise, and returns structuredContent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-test-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });
		const res = await tool.execute(
			"c1",
			{ args: ["get", "title"] },
			undefined,
			undefined,
			makeCtx(dir),
		);

		assert.equal(res.isError, false);
		const calls = readFileSync(logPath, "utf8").trim().split("\n");
		assert.equal(calls.length, 1, "Must invoke agent-browser exactly once with zero hidden probes");
		const text = res.content[0]?.type === "text" ? res.content[0].text : "";
		assert.equal(text, "Example Domain");
		assert.ok(!text.includes("lifecycle"));
		assert.equal((res.structuredContent as Record<string, unknown>)?.ok, true);
	});

	it("passes literal shell chars (fill #field '|') and -- operands through untouched", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-pipe-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });
		const res = await tool.execute(
			"c2",
			{ args: ["fill", "#field", "|"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(res.isError, false);
		const logged = JSON.parse(readFileSync(logPath, "utf8").trim()) as { args: string[] };
		assert.deepEqual(logged.args.slice(-3), ["fill", "#field", "|"]);
	});

	it("attaches screenshots natively and skips conditional unchanged screenshots", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-shot-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });
		const shotPath = join(dir, "page.png");
		const res = await tool.execute(
			"c3",
			{ args: ["screenshot", shotPath] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(res.isError, false);
		const imageBlock = res.content.find((b) => b.type === "image");
		assert.ok(imageBlock && imageBlock.type === "image");
		assert.equal(imageBlock.mimeType, "image/png");
		assert.equal(imageBlock.data, TINY_PNG.toString("base64"));

		const unchanged = await tool.execute(
			"c4",
			{ args: ["screenshot", "--unchanged"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(
			unchanged.content.some((b) => b.type === "image"),
			false,
		);
	});

	it("redacts cookies, writes outputPath, spills >DEFAULT_MAX_BYTES via Pi truncateHead, and never emits empty text", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-out-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });

		const cookiesRes = await tool.execute(
			"c5",
			{ args: ["cookies"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		const cookiesText = cookiesRes.content[0]?.type === "text" ? cookiesRes.content[0].text : "";
		assert.ok(!cookiesText.includes("super-secret-token"));
		assert.ok(cookiesText.includes("[REDACTED]"));

		const outFile = join(dir, "saved", "out.txt");
		const savedRes = await tool.execute(
			"c6",
			{ args: ["huge"], outputPath: outFile },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(existsSync(outFile), true);
		assert.equal(readFileSync(outFile, "utf8").length, 60_000);
		assert.equal(savedRes.details?.outputPath, outFile);

		const spilledRes = await tool.execute(
			"c7",
			{ args: ["huge"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		const spilledText = spilledRes.content[0]?.type === "text" ? spilledRes.content[0].text : "";
		assert.ok(spilledText.includes("Output truncated"));
		assert.ok(spilledRes.details?.outputPath && existsSync(spilledRes.details.outputPath));

		const emptyRes = await tool.execute(
			"c7b",
			{ args: ["empty-title"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(emptyRes.isError, false);
		assert.equal(emptyRes.content[0]?.type === "text" ? emptyRes.content[0].text : "", "(empty)");
	});

	it("streams large stdout and stderr, redacts split credentials, and keeps results bounded", async () => {
		const credentials =
			"a".repeat(41) +
			" Bearer split-credential 😀 https://user:pw@example.com/?token=private Cookie: value=hidden\nend";
		for (let cut = 1; cut < credentials.length; cut++) {
			assert.equal(
				[...redactChunks([credentials.slice(0, cut), credentials.slice(cut)])].join(""),
				redactText(credentials),
			);
		}
		const dir = mkdtempSync(join(tmpdir(), "piab-stream-"));
		tempDirs.push(dir);
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, join(dir, "calls"));
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });
		const path = join(dir, "out.json");
		const res = await tool.execute(
			"big",
			{ args: ["--json", "streamed"], outputPath: path },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(res.isError, false);
		assert.ok(JSON.stringify(res).length < 8192);
		assert.equal(
			JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "").outputPath,
			path,
		);
		const json = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(json.data.token, "[REDACTED]");
		assert.equal(json.data.lifecycle, undefined);
		assert.equal(json.data.text, ("x".repeat(32764) + " ").repeat(32) + "Bearer [REDACTED]");
		const fail = await tool.execute(
			"bad",
			{ args: ["streamed", "fail"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(fail.isError, true);
		assert.equal(fail.structuredContent, undefined);
		assert.ok(fail.details?.outputPath);
		try {
			assert.match(fail.content[0]?.type === "text" ? fail.content[0].text : "", /of 3 lines/);
			const saved = readFileSync(fail.details.outputPath, "utf8");
			assert.ok(saved.endsWith("Bearer [REDACTED]\nCookie: [REDACTED]\nlast line\n"));
			assert.doesNotMatch(saved, /split-secret|private-value/);
		} finally {
			rmSync(fail.details.outputPath, { force: true });
		}
		const preview = await runAgentBrowser({ args: ["streamed"], cwd: dir });
		assert.match(preview.stdout, /^\{"success":true/);
		assert.ok(Buffer.byteLength(preview.stdout) < 8192);
	});

	it("keeps explicit --json parseable and reports ENOENT clearly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-json-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });
		const jsonRes = await tool.execute(
			"c8",
			{ args: ["--json", "get", "title"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		const parsed = JSON.parse(
			jsonRes.content[0]?.type === "text" ? jsonRes.content[0].text : "",
		) as {
			success: boolean;
			data: { title: string };
		};
		assert.equal(parsed.success, true);
		assert.equal(parsed.data.title, "Example Domain");

		process.env.PI_AGENT_BROWSER_BIN = join(dir, "does-not-exist-binary");
		const missing = await tool.execute(
			"c9",
			{ args: ["--version"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(missing.isError, true);
		const missingText = missing.content[0]?.type === "text" ? missing.content[0].text : "";
		assert.match(
			missingText,
			process.platform === "win32" ? /agent-browser\.exe/ : /npm install -g agent-browser/,
		);
	});

	it("defaults AGENT_BROWSER_BACKGROUND=1 on non-headed calls and respects opt-outs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-bg-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
		delete process.env.AGENT_BROWSER_BACKGROUND;

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });

		await tool.execute(
			"bg1",
			{ args: ["--cdp", "9222", "tab", "new", "https://example.com"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		await tool.execute(
			"bg2",
			{ args: ["--headed", "open", "https://example.com"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		await tool.execute(
			"bg3",
			{ args: ["--background", "false", "tab", "new"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		process.env.AGENT_BROWSER_BACKGROUND = "0";
		await tool.execute("bg4", { args: ["get", "title"] }, undefined, undefined, makeCtx(dir));

		const records = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { backgroundEnv?: string });
		assert.equal(records[0]?.backgroundEnv, "1");
		assert.equal(records[1]?.backgroundEnv, undefined);
		assert.equal(records[2]?.backgroundEnv, undefined);
		assert.equal(records[3]?.backgroundEnv, "0");
	});

	it("preserves upstream error code in --json output and clarifies wrapper watchdog timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-timeout-"));
		tempDirs.push(dir);
		const bin = join(dir, "fake-timeout-browser.mjs");
		writeBrowserFixture(
			bin,
			`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("sleep-long")) {
  setTimeout(() => {}, 5000);
} else {
  console.log(JSON.stringify({
    success: false,
    data: null,
    code: "outcome_unknown",
    error: "Timed out after 30s waiting for daemon response (the command reached the daemon but no response came back; it may or may not have run, so it was not retried)",
  }));
  process.exit(1);
}
`,
		);
		process.env.PI_AGENT_BROWSER_BIN = bin;
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(makePi(), { freshSessions: new Set() });

		const jsonErr = await tool.execute(
			"t1",
			{ args: ["--json", "eval", "1+1"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(jsonErr.isError, true);
		const payload = JSON.parse(
			jsonErr.content[0]?.type === "text" ? jsonErr.content[0].text : "{}",
		) as { code?: string; error?: string };
		assert.equal(payload.code, "outcome_unknown");
		assert.match(payload.error ?? "", /may or may not have run/u);
		assert.equal(jsonErr.details.errorCode, "outcome_unknown");

		const watchdog = await tool.execute(
			"t2",
			{ args: ["eval", "--timeout", "90000", "sleep-long"], timeoutMs: 120 },
			undefined,
			undefined,
			makeCtx(dir),
		);
		assert.equal(watchdog.isError, true);
		assert.equal(watchdog.details.timedOut, true);
		const watchdogText = watchdog.content[0]?.type === "text" ? watchdog.content[0].text : "";
		assert.match(watchdogText, /Browser wrapper timed out after 120ms/u);
		assert.match(watchdogText, /may still have run in the daemon/u);

		assert.equal(resolveWatchdogTimeoutMs(undefined, undefined), 60_000);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 45_000), 60_000);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 300_000), 315_000);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 585_000), 600_000);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 600_000), 615_000);
		assert.equal(resolveWatchdogTimeoutMs(undefined, 700_000), 615_000);
		assert.equal(resolveWatchdogTimeoutMs(25_000, 600_000), 25_000);
	});
});
