import assert from "node:assert/strict";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { parseArgv } from "../../src/portable/argv.js";
import {
	buildJsonEnvelopeResult,
	collectScreenshotPaths,
} from "../../extensions/agent-browser/lib/browser-output.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { JsonDocument } from "../../extensions/agent-browser/lib/json-document.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import { redactArgv, redactChunks, redactText } from "../../src/portable/redact.js";
import { renderOverflow } from "../../extensions/agent-browser/lib/spill.js";
import {
	buildInlineStructuredPayload,
	finalizeBoundedStructured,
} from "../../extensions/agent-browser/lib/structured-output.js";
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

await describe("structured payload budgets and JSON formatting", async () => {
	await it("keeps deep JSON, own __proto__ data, repeated references, and finite cycles", () => {
		const shared = { nested: true };
		const root: Record<string, unknown> = { first: shared, second: shared };
		Object.defineProperty(root, "__proto__", { value: { browserData: true }, enumerable: true });
		root["self"] = root;
		let deep: unknown = root;
		for (let i = 0; i < 7000; i++) {
			deep = [deep];
		}
		const payload = buildInlineStructuredPayload(deep, "");
		const result = finalizeBoundedStructured({}, payload, undefined, undefined);
		let value: unknown = expectRecord(result.structured)["data"];
		for (let i = 0; i < 7000; i++) {
			assert.ok(Array.isArray(value));
			const items: readonly unknown[] = value;
			value = items[0];
		}
		const data = expectRecord(value);
		assert.equal(Object.getPrototypeOf(data), Object.prototype);
		assert.equal(Object.hasOwn(data, "__proto__"), true);
		assert.deepEqual(data["__proto__"], { browserData: true });
		assert.deepEqual(data["first"], shared);
		assert.deepEqual(data["second"], shared);
		assert.equal(data["self"], null);
	});

	await it("counts UTF-8, escapes, keys, and array punctuation at the exact structured budget", () => {
		const escaped = '\n\u0001\t"\\é中😀\ud800';
		const sample = (tail: string) => ({
			data: { [escaped]: [true, null, 100, `${escaped}${tail}`] },
		});
		const available = DEFAULT_MAX_BYTES - Buffer.byteLength(JSON.stringify(sample("")));
		for (const extra of [0, 1]) {
			const payload = sample("a".repeat(available + extra));
			const result = finalizeBoundedStructured({}, payload, undefined, () => "budget.txt");
			assert.deepEqual(result.structured, extra === 0 ? payload : { outputPath: "budget.txt" });
		}
		assert.equal(
			buildInlineStructuredPayload(undefined, "a".repeat(DEFAULT_MAX_BYTES + 1)),
			undefined,
		);
	});
});

await describe("agent_browser output formatting, redaction & structured contracts", async () => {
	await it("compacts only inline batch snapshot steps, within their own trees", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-batch-snapshot-"));
		tempDirs.push(dir);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, join(dir, "calls.jsonl")),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
		assert.deepEqual(expectRecord(inline.structuredContent)["data"], steps);
		assert.equal(getFirstText((await run(full, ["batch", "--json"])).content), full);
		const wrapped = (secret: string) => ({
			success: true,
			warning: "partial",
			token: secret,
			data: { count: 2, results: [first, { command: ["cookies", "set", "sid", secret], result }] },
		});
		const raw = wrapped("hidden");
		const input = { ...raw, data: { ...raw.data, lifecycle: { launched: false } } };
		const explicit = await run(JSON.stringify(input), ["batch", "--json"]);
		const expected = wrapped("[REDACTED]");
		assert.deepEqual(parseJsonRecord(getFirstText(explicit.content)), expected);
		assert.deepEqual(expectRecord(explicit.structuredContent)["data"], expected.data);
		const implicit = await run(JSON.stringify(input));
		assert.deepEqual(expectRecord(implicit.structuredContent)["data"], expected.data);
		const implicitText = getFirstText(implicit.content);
		assert.match(implicitText, /^Warning: partial\n/u);
		assert.deepEqual(parseJsonRecord(implicitText.slice(implicitText.indexOf("\n") + 1)), {
			count: 2,
			results: [{ ...first, result: { snapshot, refs: { e2 } } }, expected.data.results[1]],
		});
		const failure = {
			success: false,
			data: { results: [{ command: ["click"], error: "Failed" }] },
		};
		assert.match(
			getFirstText((await run(JSON.stringify(failure))).content),
			/Step 1 \(click\): Failed/u,
		);
		const rejected = { success: false, error: "Rejected Bearer secret123", data: { results: [] } };
		assert.match(
			getFirstText((await run(JSON.stringify(rejected))).content),
			/^Rejected Bearer \[REDACTED\]/u,
		);
		const path = join(dir, "batch.json");
		await run(full, ["batch"], path);
		assert.equal(readFileSync(path, "utf8"), full);
		const failed = JSON.stringify([first, { command: ["click"], error: "Failed" }], null, 2);
		assert.ok(getFirstText((await run(failed)).content).endsWith(failed));
	});

	await it("omits only exact snapshot duplicates from inline text, never from JSON or saved data", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-snapshot-"));
		tempDirs.push(dir);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, join(dir, "calls.jsonl")),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
		assert.deepEqual(expectRecord(inline.structuredContent)["data"], data);
		const explicit = await run(["snapshot", "--json"]);
		assert.deepEqual(parseJsonRecord(getFirstText(explicit.content))["data"], data);
		const path = join(dir, "saved.json");
		await run(["snapshot"], path);
		assert.deepEqual(parseJsonRecord(readFileSync(path, "utf8")), data);
	});

	await it("redacts cookies, writes outputPath, spills >DEFAULT_MAX_BYTES via Pi truncateHead, and never emits empty text", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-out-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const ctx = await createTestToolContext(dir);

		const cookiesRes = await tool.execute("c5", { args: ["cookies"] }, undefined, undefined, ctx);
		const cookiesText = getFirstText(cookiesRes.content);
		assert.ok(!cookiesText.includes("super-secret-token"));
		assert.ok(cookiesText.includes("[REDACTED]"));

		const outFile = join(dir, "saved", "out.txt");
		const savedRes = await tool.execute(
			"c6",
			{ args: ["huge"], outputPath: ` ${outFile} \t` },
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
		t.after(() => rmSync(spilledPath, { force: true }));

		const emptyRes = await tool.execute(
			"c7b",
			{ args: ["empty-title"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(emptyRes.isError, false);
		assert.equal(getFirstText(emptyRes.content), "(empty)");
	});

	await it("streams large stdout and stderr, redacts split credentials, and keeps results bounded", async () => {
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
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, join(dir, "calls")),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
		assert.equal(parseJsonRecord(getFirstText(res.content))["outputPath"], path);
		const json = parseJsonRecord(readFileSync(path, "utf8"));
		const data = expectRecord(json["data"], "streamed data");
		assert.equal(data["token"], "[REDACTED]");
		assert.equal(data["lifecycle"], undefined);
		assert.equal(data["text"], ("x".repeat(32764) + " ").repeat(32) + "Bearer [REDACTED]");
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
		const preview = await runAgentBrowser({ args: ["streamed"], cwd: dir, env });
		assert.match(preview.stdout, /^\{"success":true/);
		assert.ok(Buffer.byteLength(preview.stdout) < 8192);
	});

	await it("preserves failing batch step errors/results inline and in >256 KiB spills, plus success:false steps", async () => {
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
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
	});

	await it("honors --json false, avoids orphan spill files on small unwrapped envelopes, and preserves UTF-8 boundaries", async () => {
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
	process.stdout.write("  \\n");
	process.stderr.write("Plain human text\\n");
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
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const ctx = await createTestToolContext(dir);

		const plainRes = await tool.execute(
			"j1",
			{ args: ["--session", "named", "--json", "false", "plain-out"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(plainRes.isError, false);
		assert.equal(plainRes.details.session, "named");
		assert.equal(getFirstText(plainRes.content), "Plain human text");
		const firstCall = parseJsonRecord(readFileSync(logPath, "utf8").trim().split("\n")[0] ?? "{}");
		assert.equal(firstCall["bg"], "1", "--json false must preserve AGENT_BROWSER_BACKGROUND=1");
		assert.ok(
			Array.isArray(firstCall["args"]) &&
				firstCall["args"].filter((a) => a === "--json").length === 1,
			"--json false must not inject an extra --json flag",
		);

		const smallRes = await tool.execute(
			"j2",
			{ args: ["get", "text", "small-in-large-envelope"], outputPath: " \t " },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(smallRes.isError, false);
		assert.equal(smallRes.details.outputPath, undefined);
		assert.equal(getFirstText(smallRes.content), "tiny payload");
		const smallSc = expectRecord(smallRes.structuredContent, "smallRes.structuredContent");
		assert.deepEqual(smallSc["data"], { text: "tiny payload" });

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
			{ args: ["get", "text", "utf8-boundary"], outputPath: "  emoji.txt \t" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(utf8Res.isError, false);
		assert.equal(utf8Res.details.outputPath, join(dir, "emoji.txt"));
		assert.equal(readFileSync(join(dir, "emoji.txt"), "utf8"), `A${"😀".repeat(70_000)}`);
		const utf8Text = getFirstText(utf8Res.content);
		assert.ok(!utf8Text.includes("\uFFFD"), "spill head must never split a multi-byte UTF-8 rune");
	});

	await it("preserves <=50 KiB structured payloads on >256 KiB spills, enforces JSON-escaped 50 KiB caps, and fails explicitly on deleted cwd", async () => {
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
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
			assert.deepEqual(objSc["data"], {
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
			assert.ok(Array.isArray(batchSc["data"]) && batchSc["data"].length === 2);
			assert.equal(JSON.stringify(batchSc["data"]).includes("BATCH_SECRET"), false);

			// 3. Quote/newline-heavy inline JSON, plain text, and >256 KiB spilled strings never push structuredContent past 50 KiB.
			for (const [id, callArgs] of [
				["p3", ["get", "text", "inline-quote-heavy"]],
				["p4", ["--json", "false", "plain-quote-heavy"]],
				["p5", ["get", "text", "spilled-quote-heavy"]],
			] as const) {
				const heavyRes = await tool.execute(id, { args: [...callArgs] }, undefined, undefined, ctx);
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
				assert.equal(heavySc["data"], undefined);
				assert.equal(heavySc["text"], undefined);
				assert.ok(
					typeof heavySc["outputPath"] === "string" && existsSync(heavySc["outputPath"]),
					`Expected spill outputPath for ${id}`,
				);
				assert.equal(heavyRes.details.outputPath, heavySc["outputPath"]);
				createdSpills.push(heavySc["outputPath"]);
			}

			// 4. Deleted selected cwd fails explicitly instead of writing artifacts to the launch cwd.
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
			assert.equal(deadCwdRes.isError, true);
			assert.match(getFirstText(deadCwdRes.content), /Execution directory does not exist/u);
			assert.ok(getFirstText(deadCwdRes.content).includes(vanishingDir));
			assert.equal(deadCwdRes.structuredContent, undefined);
		} finally {
			for (const spillFile of createdSpills) {
				rmSync(spillFile, { force: true });
			}
		}
	});

	await it("reuses bounded redacted JSON output for data objects and explicit --json envelopes without calling doc.json(data) twice", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-spill-reuse-"));
		tempDirs.push(dir);
		const cases = [
			{
				name: "small-data-pretty-envelope",
				explicitJson: false,
				payload: JSON.stringify(
					{
						success: true,
						data: {
							token: "secret-should-redact",
							items: Array.from({ length: 40 }, (_, i) => ({
								id: i,
								label: `row-${i}`,
							})),
						},
						warning: "keep warning",
						padding: "P".repeat(DEFAULT_MAX_BYTES + 1024),
					},
					null,
					2,
				),
			},
			{
				name: "oversized-data-unwrapped-body",
				explicitJson: false,
				payload: JSON.stringify({
					success: true,
					data: {
						password: "pw-should-redact",
						body: "X".repeat(DEFAULT_MAX_BYTES + 8192),
						extra: 42,
					},
				}),
			},
			{
				name: "explicit-json-envelope",
				explicitJson: true,
				payload: JSON.stringify({
					success: true,
					data: {
						cookies: [{ name: "sid", value: "cookie-secret" }],
						note: "Z".repeat(DEFAULT_MAX_BYTES + 4096),
					},
				}),
			},
		];

		const originalDescriptor = Object.getOwnPropertyDescriptor(JsonDocument.prototype, "json");
		const originalJson: unknown = originalDescriptor?.value;
		assert.ok(originalDescriptor !== undefined && typeof originalJson === "function");
		for (const testCase of cases) {
			const file = join(dir, `${testCase.name}.json`);
			writeFileSync(file, testCase.payload);
			const fd = openSync(file, "r");
			const jsonCalls: Array<{ start: number; end: number }> = [];
			Object.defineProperty(JsonDocument.prototype, "json", {
				configurable: true,
				writable: true,
				value(
					this: JsonDocument,
					span: { start: number; end: number },
					cookieArray?: boolean,
					cookie?: boolean,
					preRendered?: {
						key: string;
						span: { start: number; end: number };
						chunks: Iterable<string>;
					},
					stripLifecycle?: (value: { start: number; end: number }) => boolean,
				): unknown {
					jsonCalls.push({ start: span.start, end: span.end });
					return Reflect.apply(originalJson, this, [
						span,
						cookieArray,
						cookie,
						preRendered,
						stripLifecycle,
					]);
				},
			});
			let spill: ReturnType<typeof renderOverflow>;
			try {
				spill = renderOverflow(
					{
						fd,
						bytes: Buffer.byteLength(testCase.payload),
						lines: testCase.payload.split("\n").length,
					},
					"",
					0,
					{
						json: true,
						explicitJson: testCase.explicitJson,
						cwd: dir,
						maxScreenshots: 0,
					},
				);
			} finally {
				Object.defineProperty(JsonDocument.prototype, "json", originalDescriptor);
				closeSync(fd);
			}
			assert.ok(spill !== undefined, testCase.name);
			const dataCallStarts = jsonCalls.filter((call) => call.start > 0);
			const uniqueDataStarts = new Set(dataCallStarts.map((c) => `${c.start}:${c.end}`));
			assert.equal(
				dataCallStarts.length,
				uniqueDataStarts.size,
				`${testCase.name}: expected no duplicate doc.json(data) call, saw ${JSON.stringify(jsonCalls)}`,
			);
			const rendered = spill.path !== undefined ? readFileSync(spill.path, "utf8") : spill.head;
			if (spill.path !== undefined) {
				rmSync(spill.path, { force: true });
			}
			assert.ok(!rendered.includes("secret-should-redact"), testCase.name);
			assert.ok(!rendered.includes("pw-should-redact"), testCase.name);
			assert.ok(!rendered.includes("cookie-secret"), testCase.name);
			if (testCase.name === "small-data-pretty-envelope") {
				assert.ok(rendered.startsWith("Warning: keep warning\n"), rendered.slice(0, 80));
				assert.equal(spill.hasStructuredData, true);
				assert.deepEqual(
					expectRecord(spill.structuredData, "structuredData")["token"],
					"[REDACTED]",
				);
			} else if (testCase.name === "explicit-json-envelope") {
				const parsed = parseJsonRecord(rendered);
				assert.equal(parsed["success"], true);
			} else {
				assert.equal(spill.hasStructuredData, undefined);
				const parsed = parseJsonRecord(rendered);
				assert.equal(parsed["password"], "[REDACTED]");
				assert.equal(parsed["extra"], 42);
			}
		}
	});

	await it("derives cumulative batch wait watchdogs for positional and stdin batches", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-batch-timeout-"));
		tempDirs.push(dir);
		const bin = makeFakeBinary(dir, join(dir, "calls.jsonl"));
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const ctx = await createTestToolContext(dir);
		const timeouts: number[] = [];
		const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
		t.mock.method(AbortSignal, "timeout", (ms: number) => {
			timeouts.push(ms);
			return originalTimeout(ms);
		});

		await tool.execute(
			"batch-stdin-timeout",
			{ args: ["batch"], stdin: '[["wait","40000"],["wait","40000"]]' },
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(timeouts, [95_000]);
		timeouts.length = 0;

		await tool.execute(
			"batch-positional-timeout",
			{ args: ["batch", "wait 40000", "wait 40000"] },
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(timeouts, [95_000]);
		timeouts.length = 0;

		await tool.execute(
			"batch-plus-timeout",
			{ args: ["batch", "wait +40000", "wait +40000"] },
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(timeouts, [95_000]);
		timeouts.length = 0;

		await tool.execute(
			"batch-mixed-timeout",
			{ args: ["batch", "wait 40000"], stdin: '[["wait","40000"]]' },
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(timeouts, [60_000]);
		timeouts.length = 0;

		await tool.execute(
			"batch-stdin-raw-session-timeout",
			{
				args: ["batch"],
				stdin: '[["wait","--text","--session","--timeout","120000"]]',
			},
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(timeouts, [135_000]);
	});

	await it("redacts inline --cdp-headers= and keeps wait metadata in JSON output", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-inline-cdp-headers-"));
		tempDirs.push(dir);
		const args = [
			'--cdp-headers={"Authorization":"Bearer inline-secret"}',
			"wait",
			"--text",
			"Ready",
		];
		const parsed = parseArgv(args);
		const result = buildJsonEnvelopeResult(
			{
				stdout: '{"success":true,"data":{"ok":true},"error":null}',
				stderr: "",
				exitCode: 0,
				timedOut: false,
				aborted: false,
			},
			{
				parsed,
				route: {
					kind: "shared",
					sessionName: "inline-cdp-headers",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
				cwd: dir,
				redactedArgs: redactArgv(args),
				timeoutMs: 60_000,
			},
		);
		const serialized = JSON.stringify(result);
		assert.ok(!serialized.includes("inline-secret"));
		assert.equal(result.details.command, "wait");
		assert.deepEqual(result.details.args[0], "--cdp-headers=[REDACTED]");
	});

	await it("promotes outcome_unknown after an earlier batch error for inline and >256 KiB spilled batches", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-batch-outcome-"));
		tempDirs.push(dir);
		const steps = [
			{
				command: ["click", "#first"],
				success: false,
				code: "ELEMENT_NOT_FOUND",
				error: "Earlier step failed",
				result: null,
			},
			{
				command: ["click", "#second"],
				success: false,
				code: "outcome_unknown",
				error: "WebSocket closed while reading daemon response",
				result: null,
			},
		];
		const parsed = parseArgv(["batch"]);
		const outputCtx = {
			parsed,
			route: {
				kind: "shared" as const,
				sessionName: "batch-outcome",
				isFresh: false,
				effectiveMode: "shared" as const,
				injectedFlags: [],
			},
			cwd: dir,
			redactedArgs: ["batch"],
			timeoutMs: 60_000,
		};
		const inline = buildJsonEnvelopeResult(
			{
				stdout: JSON.stringify(steps),
				stderr: "",
				exitCode: 1,
				timedOut: false,
				aborted: false,
			},
			outputCtx,
		);
		assert.equal(inline.isError, true);
		assert.equal(inline.details.errorCode, "outcome_unknown");

		const spilledPayload = JSON.stringify([
			{
				...steps[0],
				result: { snapshot: "X".repeat(270 * 1024) },
			},
			steps[1],
		]);
		assert.ok(Buffer.byteLength(spilledPayload, "utf8") > 256 * 1024);
		const file = join(dir, "batch-spill.json");
		writeFileSync(file, spilledPayload);
		const fd = openSync(file, "r");
		let spill: ReturnType<typeof renderOverflow>;
		try {
			spill = renderOverflow(
				{
					fd,
					bytes: Buffer.byteLength(spilledPayload, "utf8"),
					lines: spilledPayload.split("\n").length,
				},
				"",
				1,
				{ json: true, explicitJson: false, cwd: dir, maxScreenshots: 4 },
			);
		} finally {
			closeSync(fd);
		}
		assert.ok(spill !== undefined);
		if (spill.path !== undefined) {
			rmSync(spill.path, { force: true });
		}
		assert.equal(spill.ok, false);
		assert.equal(spill.errorCode, "outcome_unknown");

		const stderrText = `${"diagnostic stderr ".repeat(16_000)}\n`;
		const stderrFile = join(dir, "batch-stderr.txt");
		writeFileSync(stderrFile, stderrText);
		const stderrFd = openSync(stderrFile, "r");
		let displaced: ReturnType<typeof renderOverflow>;
		try {
			displaced = renderOverflow(
				JSON.stringify(steps),
				{
					fd: stderrFd,
					bytes: Buffer.byteLength(stderrText, "utf8"),
					lines: 1,
				},
				1,
				{ json: true, explicitJson: false, cwd: dir, maxScreenshots: 4 },
			);
		} finally {
			closeSync(stderrFd);
		}
		assert.equal(
			displaced,
			undefined,
			"intact batch stdout JSON must not be displaced by >256 KiB stderr",
		);
	});

	await it("only advertises regular screenshots from successful batch steps", () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-image-path-"));
		tempDirs.push(cwd);
		mkdirSync(join(cwd, "directory.png"));
		for (const name of ["fallback.png", "failed.png"]) {
			writeFileSync(join(cwd, name), TINY_PNG);
		}
		assert.deepEqual(collectScreenshotPaths("screenshot", "directory.png", undefined, cwd), []);
		assert.deepEqual(
			collectScreenshotPaths(
				"batch",
				undefined,
				{
					ok: true,
					isBatch: true,
					error: undefined,
					code: undefined,
					warning: undefined,
					data: [
						{ success: true, data: { path: "fallback.png" } },
						{ success: false, result: { path: "failed.png" } },
						{ success: true, result: { path: "directory.png" } },
					],
				},
				cwd,
			),
			[join(cwd, "fallback.png")],
		);
	});

	await it("resolves screenshot paths strictly against the selected working directory", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-screenshot-cwd-"));
		tempDirs.push(dir);
		const launchDir = join(dir, "launch");
		const selectedDir = join(dir, "selected");
		mkdirSync(launchDir);
		mkdirSync(selectedDir);
		writeFileSync(join(launchDir, "shot.png"), TINY_PNG);
		rmSync(selectedDir, { recursive: true, force: true });
		const originalCwd = process.cwd.bind(process);
		process.cwd = () => launchDir;
		try {
			assert.deepEqual(
				collectScreenshotPaths("screenshot", "shot.png", undefined, selectedDir),
				[],
			);
			assert.deepEqual(
				collectScreenshotPaths(
					"batch",
					undefined,
					{
						ok: true,
						data: [{ result: { path: "shot.png" } }],
						error: undefined,
						code: undefined,
						warning: undefined,
						isBatch: true,
					},
					selectedDir,
				),
				[],
			);
			assert.deepEqual(
				collectScreenshotPaths("screenshot", "missing/../shot.png", undefined, dir),
				[],
			);
			assert.deepEqual(
				collectScreenshotPaths(
					"batch",
					undefined,
					{
						ok: true,
						data: [{ result: { path: "missing/../shot.png" } }],
						error: undefined,
						code: undefined,
						warning: undefined,
						isBatch: true,
					},
					dir,
				),
				[],
			);
			assert.deepEqual(
				collectScreenshotPaths(
					"screenshot",
					undefined,
					{
						ok: true,
						data: { path: "missing/../shot.png" },
						error: undefined,
						code: undefined,
						warning: undefined,
						isBatch: false,
					},
					dir,
				),
				[],
			);
		} finally {
			process.cwd = originalCwd;
		}
	});
});
