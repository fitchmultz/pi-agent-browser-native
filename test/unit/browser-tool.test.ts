import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { parseArgv } from "../../extensions/agent-browser/lib/argv.js";
import {
	buildJsonEnvelopeResult,
	parseProcessJson,
} from "../../extensions/agent-browser/lib/browser-output.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { resolveWatchdogTimeoutMs } from "../../extensions/agent-browser/lib/process.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { recordCommandApproval } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	extractParsedTabSyncUpdates,
	reportsUnexpectedLaunch,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";

const tempDirs: string[] = [];

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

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
	if (args.includes("snapshot")) {
		console.log(JSON.stringify({ success: true, data: JSON.parse(stdin) }));
		process.exit(0);
	}
	if (args.includes("batch")) {
		process.stdout.write(stdin);
		return;
	}
	if (args.includes("read")) {
		const data = { url: args[args.indexOf("read") + 1], source: "accept-markdown", content: "# Fixture page" };
		console.log(args.includes("--json") ? JSON.stringify({ success: true, data, error: null }) : data.content);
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
	writeFileSync(bin, script);
	chmodSync(bin, 0o755);
	return bin;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d !== undefined) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

nodeDescribe("agent_browser tool execution", () => {
	nodeIt(
		"parses each shared response once without stripping metadata from the cached value",
		async (t) => {
			const cwd = tmpdir();
			const args = ["tab", "new"];
			const parsed = parseArgv(args);
			const context = {
				cwd,
				parsed,
				redactedArgs: args,
				timeoutMs: 1000,
				route: {
					kind: "shared",
					sessionName: "test",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
			} as const;
			const data = { targetId: "tab-2", lifecycle: { launched: true }, token: "secret" };
			const stdout = JSON.stringify({ success: true, data });
			const proc = { stdout, stderr: "", exitCode: 0, timedOut: false, aborted: false };
			const parse = t.mock.method(JSON, "parse");
			assert.equal(
				await recordCommandApproval({
					path: join(cwd, "unused"),
					cwd,
					env: {},
					sessionName: "test",
					proc,
				}),
				false,
			);
			const rendered = buildJsonEnvelopeResult(proc, context);
			assert.doesNotMatch(getFirstText(rendered.content), /lifecycle|secret/u);
			assert.equal(reportsUnexpectedLaunch(parseProcessJson(proc)), true);
			assert.deepEqual(extractParsedTabSyncUpdates(parsed, parseProcessJson(proc)), [
				{ action: "new", targetId: "tab-2" },
			]);
			assert.deepEqual(parseProcessJson(proc), { success: true, data });
			assert.equal(parse.mock.callCount(), 1);

			const malformed = { ...proc, stdout: '{"success":' };
			assert.equal(parseProcessJson(malformed), undefined);
			assert.equal(
				getFirstText(buildJsonEnvelopeResult(malformed, context).content),
				malformed.stdout,
			);
			assert.equal(parse.mock.callCount(), 2);
		},
	);

	nodeIt(
		"runs single spawn with zero hidden probes, strips lifecycle noise, and returns structuredContent",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-test-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);
			const res = await tool.execute("c1", { args: ["get", "title"] }, undefined, undefined, ctx);

			assert.equal(res.isError, false);
			const calls = readFileSync(logPath, "utf8").trim().split("\n");
			assert.equal(
				calls.length,
				1,
				"Must invoke agent-browser exactly once with zero hidden probes",
			);
			const text = getFirstText(res.content);
			assert.equal(text, "Example Domain");
			assert.ok(!text.includes("lifecycle"));
			assert.equal(expectRecord(res.structuredContent, "structuredContent").ok, true);
		},
	);

	nodeIt("reuses a fresh browser session until it is closed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-fresh-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const runtime = { freshSessions: new Set<string>() };
		const tool = createBrowserTool(createTestEventsPi(), runtime, { env });
		const ctx = await createTestToolContext(dir);
		const runFresh = async (args: string[]) => {
			const result = await tool.execute(
				"fresh",
				{ args, sessionMode: "fresh" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(result.isError, false);
			const line = readFileSync(logPath, "utf8").trim().split("\n").at(-1) ?? "";
			const logged = parseJsonRecord(line);
			assert.ok(Array.isArray(logged.args));
			const index = logged.args.indexOf("--session");
			if (index === -1) {
				return null;
			}
			const name: unknown = logged.args[index + 1];
			assert.ok(typeof name === "string");
			assert.match(name, /^pi-fresh-[0-9a-f]{8}-[0-9a-f]{8}$/u);
			return name;
		};

		const opened = await runFresh(["open", "https://example.com"]);
		assert.ok(opened !== null);
		assert.equal(await runFresh(["get", "title"]), opened);
		assert.equal(await runFresh(["read", "https://example.com/docs"]), opened);
		assert.deepEqual([...runtime.freshSessions], [opened]);

		assert.equal(await runFresh(["close"]), opened);
		assert.equal(runtime.freshSessions.size, 0);
		const reopened = await runFresh(["read", "https://example.com/docs"]);
		assert.ok(reopened !== null);
		assert.notEqual(reopened, opened);
		assert.deepEqual([...runtime.freshSessions], [reopened]);

		assert.equal(await runFresh(["close", "--all"]), null);
		assert.equal(runtime.freshSessions.size, 0);
	});

	nodeIt("keeps the URL read JSON contract on the root daemon", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-read-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const bin = makeFakeBinary(dir, logPath);
		const configPath = join(dir, "config.json");
		writeFileSync(configPath, JSON.stringify({ browser: { executablePath: bin } }));
		const runtime = { freshSessions: new Set<string>(), bypassSessions: new Set<string>() };
		const tool = createBrowserTool(createTestEventsPi(), runtime, {
			env: createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: configPath,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			}),
		});
		const ctx = await createTestToolContext(dir);
		const url = "https://example.com/docs";
		const data = { url, source: "accept-markdown", content: "# Fixture page" };
		const outputPath = join(dir, "read.json");
		const saved = await tool.execute(
			"read",
			{ args: ["read", url, "--json"], outputPath },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(saved.isError, false);
		assert.deepEqual(parseJsonRecord(getFirstText(saved.content)), { success: true, outputPath });
		assert.deepEqual(parseJsonRecord(readFileSync(outputPath, "utf8")), {
			success: true,
			data,
			error: null,
		});
		assert.deepEqual(expectRecord(saved.structuredContent, "saved read").data, data);

		const inline = await tool.execute("read", { args: ["read", url] }, undefined, undefined, ctx);
		assert.deepEqual(expectRecord(inline.structuredContent, "inline read").data, data);
		const session = buildRootSessionName(ctx.sessionManager.getSessionId());
		assert.deepEqual(
			readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseJsonRecord(line).args),
			[
				["--session", session, "read", url, "--json"],
				["--session", session, "--json", "read", url],
			],
		);
		assert.equal(runtime.bypassSessions.size, 0);
	});

	nodeIt(
		"passes literal shell chars (fill #field '|') and -- operands through untouched",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-pipe-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const sentinel = join(dir, "shell-expanded-sentinel");
			const payloads = [
				"|",
				`$(touch ${sentinel})`,
				`\`touch ${sentinel}\``,
				`; touch ${sentinel}`,
			];
			const res = await tool.execute(
				"c2",
				{ args: ["fill", "#field", ...payloads, "--", "--flag-operand"] },
				undefined,
				undefined,
				await createTestToolContext(dir),
			);
			assert.equal(res.isError, false);
			assert.equal(existsSync(sentinel), false, "spawn must never invoke a shell on args");
			const logged = parseJsonRecord(readFileSync(logPath, "utf8").trim());
			assert.ok(Array.isArray(logged.args));
			assert.deepEqual(logged.args.slice(-8), [
				"fill",
				"#field",
				...payloads,
				"--",
				"--flag-operand",
			]);
		},
	);

	nodeIt("attaches screenshots natively and skips conditional unchanged screenshots", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-shot-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const ctx = await createTestToolContext(dir);
		const shotPath = join(dir, "page.png");
		const res = await tool.execute(
			"c3",
			{ args: ["screenshot", shotPath] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(res.isError, false);
		const imageBlock = res.content.find((b) => b.type === "image");
		assert.ok(imageBlock !== undefined);
		assert.equal(imageBlock.mimeType, "image/png");
		assert.equal(imageBlock.data, TINY_PNG.toString("base64"));

		const unchanged = await tool.execute(
			"c4",
			{ args: ["screenshot", "--unchanged"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(
			unchanged.content.some((b) => b.type === "image"),
			false,
		);
	});

	nodeIt("keeps explicit --json parseable and reports ENOENT clearly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-json-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const ctx = await createTestToolContext(dir);
		const jsonRes = await tool.execute(
			"c8",
			{ args: ["--json", "get", "title"] },
			undefined,
			undefined,
			ctx,
		);
		const parsed = parseJsonRecord(getFirstText(jsonRes.content));
		assert.equal(parsed.success, true);
		assert.equal(expectRecord(parsed.data, "parsed data").title, "Example Domain");

		env.PI_AGENT_BROWSER_BIN = join(dir, "does-not-exist-binary");
		const missing = await tool.execute("c9", { args: ["--version"] }, undefined, undefined, ctx);
		assert.equal(missing.isError, true);
		const missingText = getFirstText(missing.content);
		assert.ok(missingText.includes("npm install -g agent-browser"));
	});

	nodeIt(
		"defaults AGENT_BROWSER_BACKGROUND=1 on non-headed calls and respects opt-outs",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-bg-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);

			await tool.execute(
				"bg1",
				{ args: ["--cdp", "9222", "tab", "new", "https://example.com"] },
				undefined,
				undefined,
				ctx,
			);
			await tool.execute(
				"bg2",
				{ args: ["--headed", "open", "https://example.com"] },
				undefined,
				undefined,
				ctx,
			);
			await tool.execute(
				"bg3",
				{ args: ["--background", "false", "tab", "new"] },
				undefined,
				undefined,
				ctx,
			);
			env.AGENT_BROWSER_BACKGROUND = "0";
			await tool.execute("bg4", { args: ["get", "title"] }, undefined, undefined, ctx);

			const records = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseJsonRecord(line));
			assert.equal(records[0]?.backgroundEnv, "1");
			assert.equal(records[1]?.backgroundEnv, undefined);
			assert.equal(records[2]?.backgroundEnv, undefined);
			assert.equal(records[3]?.backgroundEnv, "0");
		},
	);

	nodeIt(
		"preserves upstream error code in --json output and clarifies wrapper watchdog timeout",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-timeout-"));
			tempDirs.push(dir);
			const bin = join(dir, "fake-timeout-browser.mjs");
			writeFileSync(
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
			chmodSync(bin, 0o755);
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);

			const jsonErr = await tool.execute(
				"t1",
				{ args: ["--json", "eval", "1+1"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(jsonErr.isError, true);
			const payloadText = getFirstText(jsonErr.content);
			const payload = parseJsonRecord(payloadText.length > 0 ? payloadText : "{}");
			assert.equal(payload.code, "outcome_unknown");
			assert.match(
				typeof payload.error === "string" ? payload.error : "",
				/may or may not have run/u,
			);
			assert.equal(jsonErr.details.errorCode, "outcome_unknown");

			const watchdog = await tool.execute(
				"t2",
				{ args: ["eval", "--timeout", "90000", "sleep-long"], timeoutMs: 120 },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(watchdog.isError, true);
			assert.equal(watchdog.details.timedOut, true);
			const watchdogText = getFirstText(watchdog.content);
			assert.match(watchdogText, /Browser wrapper timed out after 120ms/u);
			assert.match(watchdogText, /may still have run in the daemon/u);

			assert.equal(resolveWatchdogTimeoutMs(undefined, undefined), 60_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 45_000), 60_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 300_000), 315_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 585_000), 600_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 600_000), 615_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 700_000), 615_000);
			assert.equal(resolveWatchdogTimeoutMs(25_000, 600_000), 25_000);
		},
	);
});
