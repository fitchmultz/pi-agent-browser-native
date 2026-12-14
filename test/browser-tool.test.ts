import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { parseArgv } from "../extensions/agent-browser/lib/argv.js";
import { createBrowserTool } from "../extensions/agent-browser/lib/browser-tool.js";
import {
	resolveWatchdogTimeoutMs,
	runAgentBrowser,
} from "../extensions/agent-browser/lib/process.js";
import { redactChunks, redactText } from "../extensions/agent-browser/lib/redact.js";
import { buildRootSessionName } from "../extensions/agent-browser/lib/session.js";
import { renderOverflow } from "../extensions/agent-browser/lib/spill.js";
import {
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "./helpers.js";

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

const savedEnv = { ...process.env };

afterEach(() => {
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
		if (d !== undefined) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

nodeDescribe("agent_browser tool execution", () => {
	nodeIt("compacts only inline batch snapshot steps, within their own trees", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-batch-snapshot-"));
		tempDirs.push(dir);
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, join(dir, "calls.jsonl"));
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
		const ctx = await createTestToolContext(dir);
		const snapshot = '- button "Go" [ref=e1]';
		const e1 = { role: "button", name: "Go" };
		const e2 = { role: "link", name: "More" };
		const result = { snapshot, refs: { e1, e2 } };
		const first = { command: ["snapshot", "-i"], result };
		const second = {
			command: ["snapshot"],
			result: { ...result, snapshot: '- link "More" [ref=e2]' },
		};
		const other = [
			{ command: ["eval", "data"], result },
			{ command: ["snapshot", "--json"], result },
			{ ...first, warning: "Partial snapshot" },
		];
		const steps = [first, second, ...other];
		const run = (stdin: string, args = ["batch"], outputPath?: string) =>
			tool.execute(
				"batch",
				{ args, stdin, ...(outputPath === undefined ? {} : { outputPath }) },
				undefined,
				undefined,
				ctx,
			);
		const full = JSON.stringify(steps, null, 2);
		const inline = await run(full);
		assert.equal(
			getFirstText(inline.content),
			JSON.stringify(
				[
					{ ...first, result: { snapshot, refs: { e2 } } },
					{ ...second, result: { snapshot: second.result.snapshot, refs: { e1 } } },
					...other,
				],
				null,
				2,
			),
		);
		assert.deepEqual(expectRecord(inline.structuredContent).data, steps);
		assert.equal(getFirstText((await run(full, ["batch", "--json"])).content), full);
		const path = join(dir, "batch.json");
		await run(full, ["batch"], path);
		assert.equal(readFileSync(path, "utf8"), full);
		const failed = JSON.stringify([first, { command: ["click"], error: "Failed" }], null, 2);
		assert.ok(getFirstText((await run(failed)).content).endsWith(failed));
	});

	nodeIt(
		"omits only exact snapshot duplicates from inline text, never from JSON or saved data",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-snapshot-"));
			tempDirs.push(dir);
			process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, join(dir, "calls.jsonl"));
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
			const ctx = await createTestToolContext(dir);
			const data = {
				origin: "https://example.com",
				snapshot: [
					'  - checkbox "Done" [checked=false, ref=e1]',
					'- button "Go" [ref=e2]',
					'- link "Different" [ref=e3]',
					'- button "Save" [ref=e4]',
					'- link "Info" [ref=e5]',
					'- button "More [ref=e6]" [ref=e7]',
					'- button "OK" [ref=e8]',
					'- button "Maybe" [ref=e8]',
				].join("\n"),
				refs: {
					e1: { role: "checkbox", name: "Done" },
					e2: { role: "button", name: "Go" },
					e3: { role: "link", name: "Original" },
					e4: { role: "link", name: "Save" },
					e5: { role: "link", name: "Info", extra: true },
					e6: { role: "button", name: "More" },
					e8: { role: "button", name: "OK" },
				},
			};
			const run = (args: string[], outputPath?: string) =>
				tool.execute(
					"snap",
					{
						args,
						stdin: JSON.stringify(data),
						...(outputPath === undefined ? {} : { outputPath }),
					},
					undefined,
					undefined,
					ctx,
				);
			const inline = await run(["snapshot", "-i"]);
			const { e3, e4, e5, e6, e8 } = data.refs;
			assert.deepEqual(parseJsonRecord(getFirstText(inline.content)), {
				...data,
				refs: { e3, e4, e5, e6, e8 },
			});
			assert.deepEqual(expectRecord(inline.structuredContent).data, data);
			const explicit = await run(["snapshot", "--json"]);
			assert.deepEqual(parseJsonRecord(getFirstText(explicit.content)).data, data);
			const path = join(dir, "saved.json");
			await run(["snapshot"], path);
			assert.deepEqual(parseJsonRecord(readFileSync(path, "utf8")), data);
		},
	);

	nodeIt(
		"runs single spawn with zero hidden probes, strips lifecycle noise, and returns structuredContent",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-test-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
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
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const runtime = { freshSessions: new Set<string>() };
		const tool = createBrowserTool(createTestEventsPi(), runtime);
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
			env: {
				...process.env,
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: configPath,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			},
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
			process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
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
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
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

	nodeIt(
		"redacts cookies, writes outputPath, spills >DEFAULT_MAX_BYTES via Pi truncateHead, and never emits empty text",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-out-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
			const ctx = await createTestToolContext(dir);

			const cookiesRes = await tool.execute("c5", { args: ["cookies"] }, undefined, undefined, ctx);
			const cookiesText = getFirstText(cookiesRes.content);
			assert.ok(!cookiesText.includes("super-secret-token"));
			assert.ok(cookiesText.includes("[REDACTED]"));

			const outFile = join(dir, "saved", "out.txt");
			const savedRes = await tool.execute(
				"c6",
				{ args: ["huge"], outputPath: outFile },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(existsSync(outFile), true);
			assert.equal(readFileSync(outFile, "utf8").length, 60_000);
			assert.equal(savedRes.details.outputPath, outFile);

			const spilledRes = await tool.execute("c7", { args: ["huge"] }, undefined, undefined, ctx);
			const spilledText = getFirstText(spilledRes.content);
			assert.ok(spilledText.includes("Output truncated"));
			const spilledPath = spilledRes.details.outputPath;
			assert.ok(spilledPath !== undefined && existsSync(spilledPath));

			const emptyRes = await tool.execute(
				"c7b",
				{ args: ["empty-title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(emptyRes.isError, false);
			assert.equal(getFirstText(emptyRes.content), "(empty)");
		},
	);

	nodeIt(
		"streams large stdout and stderr, redacts split credentials, and keeps results bounded",
		async () => {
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
			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
			const ctx = await createTestToolContext(dir);
			const path = join(dir, "out.json");
			const res = await tool.execute(
				"big",
				{ args: ["--json", "streamed"], outputPath: path },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(res.isError, false);
			assert.ok(JSON.stringify(res).length < 8192);
			assert.equal(parseJsonRecord(getFirstText(res.content)).outputPath, path);
			const json = parseJsonRecord(readFileSync(path, "utf8"));
			const data = expectRecord(json.data, "streamed data");
			assert.equal(data.token, "[REDACTED]");
			assert.equal(data.lifecycle, undefined);
			assert.equal(data.text, ("x".repeat(32764) + " ").repeat(32) + "Bearer [REDACTED]");
			const fail = await tool.execute(
				"bad",
				{ args: ["streamed", "fail"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(fail.isError, true);
			assert.equal(fail.structuredContent, undefined);
			const failPath = fail.details.outputPath;
			assert.ok(failPath !== undefined && failPath.length > 0);
			try {
				assert.match(getFirstText(fail.content), /of 3 lines/);
				const saved = readFileSync(failPath, "utf8");
				assert.ok(saved.endsWith("Bearer [REDACTED]\nCookie: [REDACTED]\nlast line\n"));
				assert.doesNotMatch(saved, /split-secret|private-value/);
			} finally {
				rmSync(failPath, { force: true });
			}
			const preview = await runAgentBrowser({ args: ["streamed"], cwd: dir });
			assert.match(preview.stdout, /^\{"success":true/);
			assert.ok(Buffer.byteLength(preview.stdout) < 8192);
		},
	);

	nodeIt("keeps explicit --json parseable and reports ENOENT clearly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-json-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
		process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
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

		process.env.PI_AGENT_BROWSER_BIN = join(dir, "does-not-exist-binary");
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
			process.env.PI_AGENT_BROWSER_BIN = makeFakeBinary(dir, logPath);
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
			delete process.env.AGENT_BROWSER_BACKGROUND;

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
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
			process.env.AGENT_BROWSER_BACKGROUND = "0";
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
			process.env.PI_AGENT_BROWSER_BIN = bin;
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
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

	nodeIt(
		"preserves failing batch step errors/results inline and in >256 KiB spills, plus success:false steps",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-batch-err-"));
			tempDirs.push(dir);
			const bin = join(dir, "fake-batch-err.cjs");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("large-fail")) {
	const huge = "S".repeat(270 * 1024);
	const longCookie = "LONG-COOKIE-SECRET-" + "x".repeat(1200);
	const longAuthUrl = "https://" + "u".repeat(80) + ":hunter2@example.com/" + "a".repeat(200);
	const longErrWithAuthUrl =
		"e".repeat(468) + " https://admin:errsecret42@" + "h".repeat(30) + ".example.com/path";
	console.log(JSON.stringify([
		{ command: ["snapshot"], success: true, result: { snapshot: huge } },
		{ command: ["cookies", "set", "sid", longCookie], success: false, code: "TIMEOUT", error: "Timeout waiting for #missing" },
		{ command: ["cookies", "set", 123, "mixed-type-secret"], success: false, code: "ERR_MIXED", error: "Mixed token step failed" },
		{ command: ["open", longAuthUrl], success: false, code: "ERR_URL", error: longErrWithAuthUrl },
	]));
	return;
}
console.log(JSON.stringify([
	{ command: ["open", "https://example.com"], success: true, result: { url: "https://example.com" } },
	{ command: ["click", "#submit"], success: false, code: "ELEMENT_NOT_FOUND", error: "Element #submit not found" },
	{ command: ["cookies", "set", "sid", "inline-cookie-secret"], success: false },
	{ command: ["cookies", "set", 123, "inline-mixed-secret"], success: false, error: "Mixed inline fail" },
]));
`,
			);
			chmodSync(bin, 0o755);
			process.env.PI_AGENT_BROWSER_BIN = bin;
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
			const ctx = await createTestToolContext(dir);

			const inlineErr = await tool.execute(
				"b1",
				{ args: ["batch", "--bail"], stdin: '[["open","https://example.com"]]' },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(inlineErr.isError, true);
			assert.equal(inlineErr.structuredContent, undefined);
			assert.equal(inlineErr.details.errorCode, "ELEMENT_NOT_FOUND");
			const inlineText = getFirstText(inlineErr.content);
			assert.match(inlineText, /Element #submit not found/u);
			assert.match(inlineText, /https:\/\/example\.com/u);
			assert.match(inlineText, /Step 3/u);
			assert.ok(
				!inlineText.includes("inline-cookie-secret"),
				"batch failure command must be redacted",
			);
			assert.ok(
				!inlineText.includes("inline-mixed-secret"),
				"inline mixed-type batch failure command must redact positional secrets",
			);
			assert.match(inlineText, /Step 4 \(cookies set … \[REDACTED\]\)/u);

			const spilledErr = await tool.execute(
				"b2",
				{ args: ["batch", "large-fail"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(spilledErr.isError, true);
			assert.equal(spilledErr.structuredContent, undefined);
			assert.equal(spilledErr.details.errorCode, "TIMEOUT");
			const spilledText = getFirstText(spilledErr.content);
			assert.match(spilledText, /Timeout waiting for #missing/u);
			assert.match(spilledText, /Step 2 \(cookies set sid \[REDACTED\]\)/u);
			assert.ok(
				!spilledText.includes("LONG-COOKIE-SECRET"),
				"oversized spilled batch command secret must not leak into spill head",
			);
			assert.ok(
				!spilledText.includes("hunter2"),
				"long URL userinfo must be redacted before summary truncation",
			);
			assert.ok(
				!spilledText.includes("https://admin:") &&
					!spilledText.includes("errse") &&
					!spilledText.includes("errsecret42"),
				"URL userinfo straddling error summary truncation boundary must be redacted",
			);
			assert.ok(
				spilledText.includes("https://%5BREDACTED"),
				"redacted error summary must retain redacted URL prefix",
			);
			const spillFile = spilledErr.details.outputPath;
			assert.ok(typeof spillFile === "string" && existsSync(spillFile));
			const spillRaw = readFileSync(spillFile, "utf8");
			assert.ok(!spillRaw.includes("hunter2"), "long URL userinfo must not leak into spill file");
			assert.ok(
				!spillRaw.includes("https://admin:") &&
					!spillRaw.includes("errse") &&
					!spillRaw.includes("errsecret42"),
				"URL userinfo in error summary must not leak into spill file",
			);
			assert.ok(
				!spillRaw.includes("LONG-COOKIE-SECRET"),
				"oversized (>1 KiB) spilled batch failure command must be redacted",
			);
			assert.ok(
				!spillRaw.includes("mixed-type-secret"),
				"mixed-type spilled batch command must still redact secret positions",
			);
			assert.match(
				spillRaw,
				/\["cookies","set",123,"\[REDACTED\]"\]/u,
				"mixed-type spilled batch command must preserve non-string tokens instead of dropping them",
			);
			rmSync(spillFile, { force: true });
		},
	);

	nodeIt(
		"honors --json false, avoids orphan spill files on small unwrapped envelopes, and preserves UTF-8 boundaries",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-json-utf8-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const bin = join(dir, "fake-edge.cjs");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, bg: process.env.AGENT_BROWSER_BACKGROUND }) + "\\n");
if (args.includes("plain-out")) {
	process.stdout.write("Plain human text\\n");
	return;
}
if (args.includes("small-in-large-envelope")) {
	console.log(JSON.stringify({
		success: true,
		data: { text: "tiny payload", lifecycle: { debug: "X".repeat(270 * 1024) } },
		error: null,
	}));
	return;
}
if (args.includes("small-error-in-large-envelope")) {
	console.log(JSON.stringify({
		success: false,
		code: "ERR_NAV",
		error: "tiny navigation error",
		data: { snapshot: "X".repeat(270 * 1024) },
	}));
	process.exitCode = 1;
	return;
}
if (args.includes("utf8-boundary")) {
	// Place 4-byte emoji repeatedly across the 50 KiB DEFAULT_MAX_BYTES spill boundary.
	const emojis = "A" + "😀".repeat(70_000);
	console.log(JSON.stringify({ success: true, data: { text: emojis }, error: null }));
	return;
}
console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
`,
			);
			chmodSync(bin, 0o755);
			process.env.PI_AGENT_BROWSER_BIN = bin;
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";
			delete process.env.AGENT_BROWSER_BACKGROUND;
			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
			const ctx = await createTestToolContext(dir);

			const plainRes = await tool.execute(
				"j1",
				{ args: ["--json", "false", "plain-out"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(plainRes.isError, false);
			assert.equal(getFirstText(plainRes.content), "Plain human text");
			const firstCall = parseJsonRecord(
				readFileSync(logPath, "utf8").trim().split("\n")[0] ?? "{}",
			);
			assert.equal(firstCall.bg, "1", "--json false must preserve AGENT_BROWSER_BACKGROUND=1");
			assert.ok(
				Array.isArray(firstCall.args) && firstCall.args.filter((a) => a === "--json").length === 1,
				"--json false must not inject an extra --json flag",
			);

			const smallRes = await tool.execute(
				"j2",
				{ args: ["get", "text", "small-in-large-envelope"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(smallRes.isError, false);
			assert.equal(smallRes.details.outputPath, undefined);
			assert.equal(getFirstText(smallRes.content), "tiny payload");
			const smallSc = expectRecord(smallRes.structuredContent, "smallRes.structuredContent");
			assert.deepEqual(smallSc.data, { text: "tiny payload" });

			const smallErrRes = await tool.execute(
				"j2b",
				{ args: ["open", "small-error-in-large-envelope"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(smallErrRes.isError, true);
			assert.equal(smallErrRes.details.outputPath, undefined);
			assert.equal(smallErrRes.details.errorCode, "ERR_NAV");
			assert.equal(getFirstText(smallErrRes.content), "tiny navigation error");

			const utf8Res = await tool.execute(
				"j3",
				{ args: ["get", "text", "utf8-boundary"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(utf8Res.isError, false);
			const utf8Text = getFirstText(utf8Res.content);
			assert.ok(
				!utf8Text.includes("\uFFFD"),
				"spill head must never split a multi-byte UTF-8 rune",
			);
			if (typeof utf8Res.details.outputPath === "string") {
				rmSync(utf8Res.details.outputPath, { force: true });
			}
		},
	);

	nodeIt(
		"extracts spill.tabUpdates for >256 KiB single-command tab new/switch/close and omits failed or read-only tab spills",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-spill-tab-"));
			tempDirs.push(dir);
			const bin = join(dir, "fake-spill-tab.cjs");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
const pad = "S".repeat(270 * 1024);
if (args.includes("fail-tab")) {
	console.log(JSON.stringify({ success: false, error: "Tab failed", data: { snapshot: pad, targetId: "T_SHOULD_IGNORE" } }));
	process.exitCode = 1;
	return;
}
if (args.includes("tab") && args.includes("new")) {
	console.log(JSON.stringify({ success: true, data: { snapshot: pad, targetId: "T_SPILL_NEW" }, error: null }));
	return;
}
if (args.includes("tab") && args.includes("switch")) {
	console.log(JSON.stringify({ success: true, data: { snapshot: pad, targetId: "T_SPILL_SWITCH" }, error: null }));
	return;
}
if (args.includes("tab") && args.includes("close")) {
	console.log(JSON.stringify({ success: true, data: { snapshot: pad, closed: true, targetId: "T_SPILL_CLOSE" }, error: null }));
	return;
}
console.log(JSON.stringify({ success: true, data: { tabs: [{ targetId: "T1", title: pad }], targetId: "T_LIST" }, error: null }));
`,
			);
			chmodSync(bin, 0o755);
			const env = { ...process.env, PI_AGENT_BROWSER_BIN: bin };
			const runSpill = async (args: readonly string[]) => {
				const parsed = parseArgv(args);
				const proc = await runAgentBrowser({
					args,
					cwd: dir,
					env,
					renderOverflow: (out, err, code) =>
						renderOverflow(out, err, code, {
							json: true,
							explicitJson: parsed.explicitJson === true,
							cwd: dir,
							...(parsed.command !== undefined ? { command: parsed.command } : {}),
							...(parsed.subcommand !== undefined ? { subcommand: parsed.subcommand } : {}),
							maxScreenshots: 4,
						}),
				});
				if (proc.spill?.path !== undefined) {
					rmSync(proc.spill.path, { force: true });
				}
				return proc;
			};

			const newProc = await runSpill(["tab", "new", "https://example.com"]);
			assert.deepEqual(newProc.spill?.tabUpdates, [{ action: "new", targetId: "T_SPILL_NEW" }]);

			const switchProc = await runSpill(["tab", "switch", "t2"]);
			assert.deepEqual(switchProc.spill?.tabUpdates, [
				{ action: "switch", targetId: "T_SPILL_SWITCH" },
			]);

			const closeProc = await runSpill(["tab", "close", "t2"]);
			assert.deepEqual(closeProc.spill?.tabUpdates, [
				{ action: "close", targetId: "T_SPILL_CLOSE" },
			]);

			const failedProc = await runSpill(["tab", "new", "fail-tab"]);
			assert.equal(failedProc.exitCode, 1);
			assert.ok(failedProc.spill !== undefined);
			assert.equal(failedProc.spill.ok, false);
			assert.equal(failedProc.spill.tabUpdates, undefined);

			const listProc = await runSpill(["tab", "list"]);
			assert.ok(listProc.spill !== undefined);
			assert.ok(listProc.spill.bytes > 256 * 1024);
			assert.equal(listProc.spill.tabUpdates, undefined);
		},
	);

	nodeIt(
		"preserves <=50 KiB structured payloads on >256 KiB spills, enforces JSON-escaped 50 KiB caps, and survives deleted cwd",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-spill-json-cwd-"));
			tempDirs.push(dir);
			const bin = join(dir, "fake-pab-215.cjs");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
const hugeLifecycle = { debug: "L".repeat(270 * 1024) };
if (args.includes("spilled-object-small-data")) {
	console.log(JSON.stringify({
		success: true,
		data: {
			title: "Spilled But Compact",
			items: [1, 2, 3],
			cookies: [{ name: "sid", value: "TOP_SECRET_COOKIE" }],
			lifecycle: hugeLifecycle,
		},
		error: null,
	}));
	return;
}
if (args.includes("spilled-batch-small-data")) {
	console.log(JSON.stringify([
		{ command: ["open", "https://example.com"], result: { url: "https://example.com", lifecycle: hugeLifecycle } },
		{ command: ["cookies", "set", "sid", "BATCH_SECRET"], result: { ok: true } },
	]));
	return;
}
if (args.includes("inline-quote-heavy")) {
	// 48,000 raw UTF-8 bytes (< 50 KiB raw), ~80,000 JSON-escaped bytes (> 50 KiB serialized).
	console.log(JSON.stringify({
		success: true,
		data: { text: "\\"\\\\n".repeat(24_000) },
		error: null,
	}));
	return;
}
if (args.includes("plain-quote-heavy")) {
	process.stdout.write("\\"".repeat(30_000));
	return;
}
if (args.includes("spilled-quote-heavy")) {
	console.log(JSON.stringify({
		success: true,
		data: { text: "\\"".repeat(30_000), lifecycle: hugeLifecycle },
		error: null,
	}));
	return;
}
console.log(JSON.stringify({ success: true, data: { cwdOk: process.cwd().length > 0 }, error: null }));
`,
			);
			chmodSync(bin, 0o755);
			process.env.PI_AGENT_BROWSER_BIN = bin;
			process.env.PI_AGENT_BROWSER_MODE = "ephemeral";

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() });
			const ctx = await createTestToolContext(dir);
			const createdSpills: string[] = [];

			try {
				// 1. >256 KiB raw stdout with <=50 KiB multi-field object preserves redacted data inline.
				const objRes = await tool.execute(
					"p1",
					{ args: ["get", "spilled-object-small-data"] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(objRes.isError, false);
				assert.equal(objRes.details.outputPath, undefined);
				const objSc = expectRecord(objRes.structuredContent, "objRes.structuredContent");
				assert.deepEqual(objSc.data, {
					title: "Spilled But Compact",
					items: [1, 2, 3],
					cookies: [{ name: "sid", value: "[REDACTED]" }],
				});

				// 2. >256 KiB raw stdout batch rendering <=50 KiB preserves redacted batch array inline.
				const batchRes = await tool.execute(
					"p2",
					{ args: ["batch", "spilled-batch-small-data"] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(batchRes.isError, false);
				assert.equal(batchRes.details.outputPath, undefined);
				const batchSc = expectRecord(batchRes.structuredContent, "batchRes.structuredContent");
				assert.ok(Array.isArray(batchSc.data) && batchSc.data.length === 2);
				assert.equal(JSON.stringify(batchSc.data).includes("BATCH_SECRET"), false);

				// 3. Quote/newline-heavy inline JSON, plain text, and >256 KiB spilled strings never push structuredContent past 50 KiB.
				for (const [id, callArgs] of [
					["p3", ["get", "text", "inline-quote-heavy"]],
					["p4", ["--json", "false", "plain-quote-heavy"]],
					["p5", ["get", "text", "spilled-quote-heavy"]],
				] as const) {
					const heavyRes = await tool.execute(
						id,
						{ args: [...callArgs] },
						undefined,
						undefined,
						ctx,
					);
					assert.equal(heavyRes.isError, false);
					const serializedBytes = Buffer.byteLength(
						JSON.stringify(heavyRes.structuredContent),
						"utf8",
					);
					assert.ok(
						serializedBytes <= DEFAULT_MAX_BYTES,
						`Expected structuredContent <= ${DEFAULT_MAX_BYTES} bytes for ${id}, got ${serializedBytes}`,
					);
					const heavySc = expectRecord(heavyRes.structuredContent, `${id}.structuredContent`);
					assert.equal(heavySc.data, undefined);
					assert.equal(heavySc.text, undefined);
					assert.ok(
						typeof heavySc.outputPath === "string" && existsSync(heavySc.outputPath),
						`Expected spill outputPath for ${id}`,
					);
					assert.equal(heavyRes.details.outputPath, heavySc.outputPath);
					createdSpills.push(heavySc.outputPath);
				}

				// 4. Deleted ctx.cwd does not cause spawn ENOENT or relative outputPath resolution crash.
				const vanishingDir = join(dir, "vanished-worktree");
				mkdirSync(vanishingDir);
				const deadCtx = await createTestToolContext(vanishingDir);
				rmSync(vanishingDir, { recursive: true, force: true });

				const deadCwdRes = await tool.execute(
					"p6",
					{ args: ["get", "url"] },
					undefined,
					undefined,
					deadCtx,
				);
				assert.equal(deadCwdRes.isError, false);
				const deadSc = expectRecord(deadCwdRes.structuredContent, "deadCwdRes.structuredContent");
				assert.deepEqual(deadSc.data, { cwdOk: true });
			} finally {
				for (const spillFile of createdSpills) {
					rmSync(spillFile, { force: true });
				}
			}
		},
	);
});
