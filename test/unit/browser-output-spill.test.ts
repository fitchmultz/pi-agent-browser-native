import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";

const STANDARD_FAKE_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes("cookies")) {
	console.log(JSON.stringify({
		success: true,
		data: {
			cookies: [{ name: "auth", value: "super-secret-token", domain: "example.com" }],
			lifecycle: { reused: true },
		},
		error: null,
	}));
} else if (args.includes("huge")) {
	console.log(JSON.stringify({ success: true, data: { text: "X".repeat(60000) }, error: null }));
} else if (args.includes("empty-title")) {
	console.log(JSON.stringify({ success: true, data: { title: "" }, error: null }));
} else {
	console.log(JSON.stringify({
		success: true,
		data: { title: "Example Domain", lifecycle: { reused: true } },
		error: null,
	}));
}
`;

async function createFakeTool(dir: string, scriptBody: string) {
	const bin = join(dir, "fake-ab.cjs");
	writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}`, { mode: 0o755 });
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_BIN: bin,
		PI_AGENT_BROWSER_MODE: "ephemeral",
	});
	const tool = createBrowserTool(createTestEventsPi(), {}, { env });
	const ctx = await createTestToolContext(dir);
	return { tool, ctx };
}

await describe("browser output through the CLI", async () => {
	await it("redacts cookies, writes outputPath, spills >DEFAULT_MAX_BYTES, and never emits empty text", async (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-tool-out-"));
		const { tool, ctx } = await createFakeTool(dir.path, STANDARD_FAKE_SCRIPT);

		const cookiesText = getFirstText(
			(await tool.execute("c1", { args: ["cookies"] }, undefined, undefined, ctx)).content,
		);
		assert.ok(!cookiesText.includes("super-secret-token"));
		assert.ok(cookiesText.includes("[REDACTED]"));

		const outFile = join(dir.path, "saved", "out.txt");
		const savedRes = await tool.execute(
			"c2",
			{ args: ["huge"], outputPath: ` ${outFile} \t` },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(existsSync(outFile), true);
		assert.equal(readFileSync(outFile, "utf8").length, 60_000);
		assert.equal(savedRes.details.outputPath, outFile);

		const spilledRes = await tool.execute("c3", { args: ["huge"] }, undefined, undefined, ctx);
		assert.ok(getFirstText(spilledRes.content).includes("Output truncated"));
		const spilledPath = spilledRes.details.outputPath;
		assert.ok(spilledPath !== undefined && existsSync(spilledPath));
		t.after(() => rmSync(spilledPath, { force: true }));

		const emptyRes = await tool.execute("c4", { args: ["empty-title"] }, undefined, undefined, ctx);
		assert.equal(emptyRes.isError, false);
		assert.equal(getFirstText(emptyRes.content), "(empty)");
	});

	await it("honors --json false, avoids orphan spill files on small unwrapped envelopes, and preserves UTF-8 boundaries", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-tool-json-utf8-"));
		const logPath = join(dir.path, "calls.jsonl");
		const { tool, ctx } = await createFakeTool(
			dir.path,
			`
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
	const emojis = "A" + "😀".repeat(70_000);
	console.log(JSON.stringify({ success: true, data: { text: emojis }, error: null }));
}
`,
		);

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
		assert.equal(firstCall["bg"], "1");
		assert.ok(
			Array.isArray(firstCall["args"]) &&
				firstCall["args"].filter((a) => a === "--json").length === 1,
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
		assert.deepEqual(expectRecord(smallRes.structuredContent)["data"], { text: "tiny payload" });

		const smallErrRes = await tool.execute(
			"j3",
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
			"j4",
			{ args: ["get", "text", "utf8-boundary"], outputPath: "  emoji.txt \t" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(utf8Res.isError, false);
		assert.equal(utf8Res.details.outputPath, join(dir.path, "emoji.txt"));
		assert.equal(readFileSync(join(dir.path, "emoji.txt"), "utf8"), `A${"😀".repeat(70_000)}`);
		assert.ok(!getFirstText(utf8Res.content).includes("\uFFFD"));
	});

	await it("preserves <=50 KiB structured payloads on >256 KiB spills, enforces JSON-escaped 50 KiB caps, and fails explicitly on deleted cwd", async (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-spill-json-cwd-"));
		const { tool, ctx } = await createFakeTool(
			dir.path,
			`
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
	console.log(JSON.stringify({ success: true, data: { text: "\\"\\\\n".repeat(24_000) }, error: null }));
	return;
}
if (args.includes("plain-quote-heavy")) {
	process.stdout.write("\\"".repeat(30_000));
	return;
}
if (args.includes("spilled-quote-heavy")) {
	console.log(JSON.stringify({ success: true, data: { text: "\\"".repeat(30_000), lifecycle: hugeLifecycle }, error: null }));
}
`,
		);

		const objRes = await tool.execute(
			"p1",
			{ args: ["get", "spilled-object-small-data"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(objRes.isError, false);
		assert.equal(objRes.details.outputPath, undefined);
		assert.deepEqual(expectRecord(objRes.structuredContent)["data"], {
			title: "Spilled But Compact",
			items: [1, 2, 3],
			cookies: [{ name: "sid", value: "[REDACTED]" }],
		});

		const batchRes = await tool.execute(
			"p2",
			{ args: ["batch", "spilled-batch-small-data"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(batchRes.isError, false);
		assert.equal(batchRes.details.outputPath, undefined);
		const batchData = expectRecord(batchRes.structuredContent)["data"];
		assert.ok(Array.isArray(batchData) && batchData.length === 2);
		assert.equal(JSON.stringify(batchData).includes("BATCH_SECRET"), false);

		for (const [id, callArgs] of [
			["p3", ["get", "text", "inline-quote-heavy"]],
			["p4", ["--json", "false", "plain-quote-heavy"]],
			["p5", ["get", "text", "spilled-quote-heavy"]],
		] as const) {
			const heavyRes = await tool.execute(id, { args: [...callArgs] }, undefined, undefined, ctx);
			assert.equal(heavyRes.isError, false);
			assert.ok(
				Buffer.byteLength(JSON.stringify(heavyRes.structuredContent), "utf8") <= DEFAULT_MAX_BYTES,
			);
			const heavySc = expectRecord(heavyRes.structuredContent, `${id}.structuredContent`);
			assert.equal(heavySc["data"], undefined);
			assert.equal(heavySc["text"], undefined);
			const spillFile = heavySc["outputPath"];
			assert.ok(typeof spillFile === "string" && existsSync(spillFile));
			assert.equal(heavyRes.details.outputPath, spillFile);
			t.after(() => rmSync(spillFile, { force: true }));
		}

		const vanishingDir = join(dir.path, "vanished-worktree");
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
	});

	await it("preserves failing batch step errors/results inline and in >256 KiB spills, plus mixed-type and URL userinfo redaction", async (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-tool-batch-err-"));
		const { tool, ctx } = await createFakeTool(
			dir.path,
			`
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
		assert.ok(!inlineText.includes("inline-cookie-secret"));
		assert.ok(!inlineText.includes("inline-mixed-secret"));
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
		assert.ok(spilledText.includes("https://%5BREDACTED"));

		const spillFile = spilledErr.details.outputPath;
		assert.ok(typeof spillFile === "string" && existsSync(spillFile));
		t.after(() => rmSync(spillFile, { force: true }));
		const spillRaw = readFileSync(spillFile, "utf8");
		for (const secret of [
			"LONG-COOKIE-SECRET",
			"hunter2",
			"https://admin:",
			"errse",
			"errsecret42",
		]) {
			assert.ok(!spilledText.includes(secret), `leaked ${secret} in spill head`);
			assert.ok(!spillRaw.includes(secret), `leaked ${secret} in spill file`);
		}
		assert.ok(!spillRaw.includes("mixed-type-secret"));
		assert.match(spillRaw, /\["cookies","set",123,"\[REDACTED\]"\]/u);
	});
});
