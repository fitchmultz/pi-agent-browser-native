import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempDisposableSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { redactChunks, redactText } from "../../src/portable/redact.js";
import { writeAllSync } from "../../extensions/agent-browser/lib/atomic-write.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	applyOutputPathOrTruncate,
	writeSpillFile,
} from "../../extensions/agent-browser/lib/output-save.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import { renderOverflow } from "../../extensions/agent-browser/lib/spill.js";
import { writeSpillStream } from "../../extensions/agent-browser/lib/spill-write.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";

async function createFakeTool(dir: string, scriptBody: string, workDir = dir) {
	const bin = join(dir, "fake-spill.cjs");
	writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}`, { mode: 0o755 });
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_BIN: bin,
		PI_AGENT_BROWSER_MODE: "ephemeral",
	});
	const tool = createBrowserTool(createTestEventsPi(), {}, { env });
	const ctx = await createTestToolContext(workDir);
	return { tool, ctx, env };
}

await describe("spill stream writes, retention, and atomic output replacement", async () => {
	await it("does not open a temp spill until the rendered stream exceeds a preview limit and prunes stale spills safely", (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-temp-spill-"));
		const spillDir = join(dir.path, "pi-agent-browser-output");
		t.mock.method(os, "tmpdir", () => dir.path);
		syncBuiltinESMExports();
		try {
			const first = "x".repeat(DEFAULT_MAX_BYTES);
			assert.equal(writeSpillStream([first], dir.path, undefined).path, undefined);
			assert.equal(
				writeSpillStream(["x\n".repeat(DEFAULT_MAX_LINES)], dir.path, undefined).path,
				undefined,
			);
			assert.equal(existsSync(spillDir), false);
			for (const chunks of [
				[first, "😀"],
				["x\n".repeat(DEFAULT_MAX_LINES), "last"],
			]) {
				const result = writeSpillStream(chunks, dir.path, undefined);
				assert.ok(result.path !== undefined);
				assert.equal(readFileSync(result.path, "utf8"), chunks.join(""));
				assert.match(result.path, /output-[0-9a-f-]{36}\.txt$/u);
			}
			const stale = join(spillDir, "output-stale.txt");
			const unrelated = join(spillDir, "unrelated.txt");
			for (const file of [stale, unrelated]) {
				writeFileSync(file, "stale");
				utimesSync(file, new Date(0), new Date(0));
			}
			symlinkSync(unrelated, join(spillDir, "output-link.txt"));
			const fresh = writeSpillFile("fresh");
			assert.match(fresh, /output-[0-9a-f-]{36}\.txt$/u);
			assert.equal(readFileSync(fresh, "utf8"), "fresh");
			assert.equal(existsSync(stale), false);
			assert.equal(readFileSync(unrelated, "utf8"), "stale");
			assert.equal(lstatSync(join(spillDir, "output-link.txt")).isSymbolicLink(), true);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	await it("fails an atomic write immediately when writeSync makes no progress", (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-zero-write-"));
		const fd = openSync(join(dir.path, "file.txt"), "wx");
		let calls = 0;
		t.mock.method(fs, "writeSync", () => calls++);
		syncBuiltinESMExports();
		try {
			assert.throws(() => writeAllSync(fd, Buffer.from("x")), /write made no progress/u);
			assert.equal(calls, 1);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			closeSync(fd);
		}
	});

	await it("writes NAME_MAX targets and rejects existing non-regular output targets", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-atomic-edge-"));
		const longTarget = join(dir.path, "a".repeat(255));
		const applied = applyOutputPathOrTruncate("long target output", longTarget, dir.path);
		assert.equal(applied.saveWarning, undefined);
		assert.equal(applied.savedPath, longTarget);
		assert.equal(readFileSync(longTarget, "utf8"), "long target output");

		const victim = join(dir.path, "victim.txt");
		writeFileSync(victim, "victim bytes");
		const link = join(dir.path, "link.txt");
		symlinkSync(victim, link);
		const symlinkResult = applyOutputPathOrTruncate("replacement", link, dir.path);
		assert.equal(symlinkResult.savedPath, undefined);
		assert.match(symlinkResult.saveWarning ?? "", /not a regular file/u);
		assert.equal(lstatSync(link).isSymbolicLink(), true);
		assert.equal(readFileSync(victim, "utf8"), "victim bytes");

		if (process.platform !== "win32") {
			const fifo = join(dir.path, "pipe");
			execFileSync("mkfifo", [fifo]);
			const fifoResult = applyOutputPathOrTruncate("replacement", fifo, dir.path);
			assert.equal(fifoResult.savedPath, undefined);
			assert.match(fifoResult.saveWarning ?? "", /not a regular file/u);
			assert.equal(lstatSync(fifo).isFIFO(), true);
		}
		assert.deepEqual(
			readdirSync(dir.path).filter((name) => name.includes(".agent-browser-")),
			[],
		);
	});

	await it("reports save failures without redirecting relative output or spill writes after cwd vanishes", (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-output-cwd-"));
		const launchDir = join(dir.path, "launch");
		const vanishedDir = join(dir.path, "vanished");
		mkdirSync(launchDir);
		mkdirSync(vanishedDir);
		rmSync(vanishedDir, { recursive: true, force: true });
		const payload = JSON.stringify({ success: true, data: { ok: true } });
		const file = join(dir.path, "output.json");
		writeFileSync(file, payload);

		t.mock.method(process, "cwd", () => launchDir);
		const applied = applyOutputPathOrTruncate("saved text", "artifact.txt", vanishedDir);
		assert.equal(applied.visibleText, "saved text");
		assert.equal(applied.savedPath, undefined);
		assert.match(applied.saveWarning ?? "", /Working directory does not exist/u);

		const fd = openSync(file, "r");
		let spill: ReturnType<typeof renderOverflow>;
		try {
			spill = renderOverflow({ fd, bytes: Buffer.byteLength(payload, "utf8"), lines: 1 }, "", 0, {
				json: true,
				explicitJson: false,
				cwd: vanishedDir,
				outputPath: "spill.txt",
				maxScreenshots: 0,
			});
		} finally {
			closeSync(fd);
		}
		assert.ok(spill !== undefined);
		assert.equal(spill.ok, true);
		assert.equal(spill.path, undefined);
		assert.equal(spill.saveTarget, "spill.txt");
		assert.match(spill.saveError ?? "", /Working directory does not exist/u);
		assert.equal(existsSync(join(launchDir, "artifact.txt")), false);
		assert.equal(existsSync(join(launchDir, "spill.txt")), false);
	});

	await it("treats a deferred closeSync failure as a save failure during overflow spill", (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-spill-close-"));
		const file = join(dir.path, "response.json");
		const payload = JSON.stringify({ success: true, data: { text: "close failure preview" } });
		writeFileSync(file, payload);
		const savedPath = join(dir.path, "saved.txt");
		writeFileSync(savedPath, "existing caller artifact");
		const fd = openSync(file, "r");
		const originalClose = fs.closeSync;
		const closedFds: number[] = [];
		t.mock.method(fs, "closeSync", (targetFd: number) => {
			closedFds.push(targetFd);
			originalClose(targetFd);
			throw new Error("deferred close failure");
		});
		syncBuiltinESMExports();
		let spill: ReturnType<typeof renderOverflow>;
		try {
			spill = renderOverflow({ fd, bytes: Buffer.byteLength(payload, "utf8"), lines: 1 }, "", 0, {
				json: true,
				explicitJson: false,
				cwd: dir.path,
				outputPath: "saved.txt",
				maxScreenshots: 0,
			});
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			closeSync(fd);
		}
		assert.ok(spill !== undefined);
		assert.equal(spill.ok, true);
		assert.equal(spill.path, undefined);
		assert.match(spill.saveError ?? "", /deferred close failure/u);
		assert.ok(spill.saveTarget !== undefined && spill.saveTarget.endsWith("saved.txt"));
		assert.equal(spill.head, "close failure preview");
		assert.equal(readFileSync(savedPath, "utf8"), "existing caller artifact");
		assert.equal(closedFds.length, 1);
		assert.deepEqual(
			readdirSync(dir.path).filter((name) => name.includes(".tmp")),
			[],
		);
	});
});

await describe("end-to-end streaming spills and save-failure preservation", async () => {
	await it("streams large stdout and stderr, redacts split credentials, and keeps results bounded", async (t) => {
		const credentials = `${"a".repeat(41)} Bearer split-credential 😀 https://user:pw@example.com/?token=private Cookie: value=hidden\nend`;
		for (let cut = 1; cut < credentials.length; cut++) {
			assert.equal(
				[...redactChunks([credentials.slice(0, cut), credentials.slice(cut)])].join(""),
				redactText(credentials),
			);
		}

		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-stream-"));
		const { tool, ctx, env } = await createFakeTool(
			dir.path,
			`
const fs = require("node:fs");
const args = process.argv.slice(2);
const fd = args.includes("fail") ? 2 : 1;
const write = (text) => fs.writeSync(fd, text);
if (fd === 1) write('{"success":true,"data":{"token":"field-secret","text":"');
for (let i = 0; i < 32; i++) write("x".repeat(32764) + " ");
write("Bea");
write("rer split-secret-credential");
if (fd === 1) write('","lifecycle":{"unused":true}}}');
else write("\\nCookie: session=private-value\\nlast line\\n");
process.exit(fd === 1 ? 0 : 1);
`,
		);

		const outPath = join(dir.path, "out.json");
		const res = await tool.execute(
			"big",
			{ args: ["--json", "streamed"], outputPath: outPath },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(res.isError, false);
		assert.ok(JSON.stringify(res).length < 8192);
		assert.equal(parseJsonRecord(getFirstText(res.content))["outputPath"], outPath);
		const data = expectRecord(
			parseJsonRecord(readFileSync(outPath, "utf8"))["data"],
			"streamed data",
		);
		assert.equal(data["token"], "[REDACTED]");
		assert.equal(data["lifecycle"], undefined);
		assert.equal(data["text"], `${"x".repeat(32764)} `.repeat(32) + "Bearer [REDACTED]");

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
		t.after(() => rmSync(failPath, { force: true }));
		assert.match(getFirstText(fail.content), /of 3 lines/u);
		const saved = readFileSync(failPath, "utf8");
		assert.ok(saved.endsWith("Bearer [REDACTED]\nCookie: [REDACTED]\nlast line\n"));
		assert.doesNotMatch(saved, /split-secret|private-value/u);

		const preview = await runAgentBrowser({ args: ["streamed"], cwd: dir.path, env });
		assert.match(preview.stdout, /^\{"success":true/u);
		assert.ok(Buffer.byteLength(preview.stdout) < 8192);
	});

	await it("preserves command outcome and errorCode when overflow outputPath saving fails", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-spill-save-fail-"));
		const workDir = join(dir.path, "work");
		mkdirSync(workDir);
		const { tool, ctx } = await createFakeTool(
			dir.path,
			`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.writeFileSync(path.join(process.cwd(), "blocked"), "not a directory");
const huge = "X".repeat(270 * 1024);
if (args.includes("large-outcome")) {
	console.log(JSON.stringify([
		{ command: ["click", "#buy"], success: false, code: "outcome_unknown", error: "Lost daemon response", result: { snapshot: huge } },
	]));
	process.exitCode = 2;
	return;
}
if (args.includes("many-lines")) {
	process.stdout.write("x\\n".repeat(150_000));
	return;
}
console.log(JSON.stringify({ success: true, data: { text: "PREVIEW-MARKER " + huge }, error: null }));
`,
			workDir,
		);

		const saveFailPattern =
			/Warning: Failed to save output to .*blocked[\\/]out\.json after command execution/u;

		const ok = await tool.execute(
			"spill-save-ok",
			{ args: ["get", "text"], outputPath: "blocked/out.json" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(ok.isError, false);
		assert.equal(ok.details.exitCode, 0);
		assert.equal(ok.details.outputPath, undefined);
		const okText = getFirstText(ok.content);
		assert.match(okText, saveFailPattern);
		assert.ok(okText.includes("PREVIEW-MARKER"));
		assert.match(okText, /Output truncated: showing 1 of 1 lines \(50\.0KB of 270\.0KB\)/u);
		assert.ok(Buffer.byteLength(okText, "utf8") < 60_000);
		const okStructured = expectRecord(ok.structuredContent, "ok.structuredContent");
		assert.equal(okStructured["outputPath"], undefined);
		assert.equal(okStructured["data"], undefined);
		assert.equal(okStructured["text"], undefined);
		assert.equal(existsSync(join(workDir, "blocked", "out.json")), false);

		const failed = await tool.execute(
			"spill-save-fail",
			{ args: ["batch", "large-outcome"], outputPath: "blocked/out.json" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(failed.isError, true);
		assert.equal(failed.details.exitCode, 2);
		assert.equal(failed.details.errorCode, "outcome_unknown");
		assert.equal(failed.details.outputPath, undefined);
		const failText = getFirstText(failed.content);
		assert.match(failText, saveFailPattern);
		assert.match(failText, /Lost daemon response/u);
		assert.match(failText, /Output truncated: showing \d+ of \d+ lines/u);
		assert.ok(Buffer.byteLength(failText, "utf8") < 60_000);

		const manyLines = await tool.execute(
			"spill-save-many-lines",
			{ args: ["many-lines"], outputPath: "blocked/out.json" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(manyLines.isError, false);
		assert.equal(manyLines.details.exitCode, 0);
		assert.equal(manyLines.details.outputPath, undefined);
		const linesText = getFirstText(manyLines.content);
		assert.match(linesText, saveFailPattern);
		assert.match(
			linesText,
			/Output truncated: showing 2000 of 150000 lines \(3\.9KB of 293\.0KB\)/u,
		);
		assert.ok(Buffer.byteLength(linesText, "utf8") < 10_000);
	});

	await it("atomically replaces outputPath so write or rename failures leave existing artifacts byte-identical", async (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-atomic-output-"));
		const { tool, ctx } = await createFakeTool(
			dir.path,
			`
const args = process.argv.slice(2);
if (args.includes("large")) {
	console.log(JSON.stringify({ success: true, data: { text: "LARGE-ATOMIC " + "Z".repeat(270 * 1024) }, error: null }));
	return;
}
console.log(JSON.stringify({ success: true, data: { text: "INLINE-ATOMIC" }, error: null }));
`,
		);
		const target = join(dir.path, "artifact.txt");
		const sentinel = "PRE-EXISTING ARTIFACT BYTES\n\0binary-ish";
		writeFileSync(target, sentinel);
		const tempFiles = () => readdirSync(dir.path).filter((name) => name.includes(".tmp"));

		const originalRename = fs.renameSync;
		let renameCalls = 0;
		t.mock.method(fs, "renameSync", (from: string, to: string): void => {
			if (to !== target) {
				originalRename(from, to);
				return;
			}
			renameCalls += 1;
			throw new Error("simulated rename failure");
		});
		syncBuiltinESMExports();
		try {
			for (const [id, args, snippet] of [
				["atomic-inline-rename", ["get", "text"], /INLINE-ATOMIC/u],
				["atomic-spill-rename", ["large"], /Output truncated: showing 1 of 1 lines/u],
			] as const) {
				const res = await tool.execute(
					id,
					{ args: [...args], outputPath: target },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(res.isError, false);
				assert.equal(res.details.exitCode, 0);
				assert.equal(res.details.outputPath, undefined);
				const text = getFirstText(res.content);
				assert.match(
					text,
					/Failed to save output to .*artifact\.txt after command execution: simulated rename failure/u,
				);
				assert.match(text, snippet);
				assert.equal(readFileSync(target, "utf8"), sentinel);
				assert.deepEqual(tempFiles(), []);
			}
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert.equal(renameCalls, 2);

		const originalWriteSync = fs.writeSync;
		t.mock.method(
			fs,
			"writeSync",
			(
				fd: number,
				buffer: NodeJS.ArrayBufferView,
				offset?: number | null,
				length?: number | null,
				position?: number | null,
			): number => {
				const chunk = Buffer.isBuffer(buffer)
					? buffer
					: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
				if (chunk.includes("INLINE-ATOMIC")) {
					throw new Error("simulated write failure");
				}
				if (position !== undefined) {
					return originalWriteSync(fd, buffer, offset, length, position);
				}
				if (length !== undefined) {
					return originalWriteSync(fd, buffer, offset, length);
				}
				if (offset !== undefined) {
					return originalWriteSync(fd, buffer, offset);
				}
				return originalWriteSync(fd, buffer);
			},
		);
		syncBuiltinESMExports();
		try {
			const failedWrite = await tool.execute(
				"atomic-inline-write",
				{ args: ["get", "text"], outputPath: target },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(failedWrite.isError, false);
			assert.equal(failedWrite.details.exitCode, 0);
			assert.equal(failedWrite.details.outputPath, undefined);
			assert.match(
				getFirstText(failedWrite.content),
				/Failed to save output to .*artifact\.txt after command execution: simulated write failure/u,
			);
			assert.equal(readFileSync(target, "utf8"), sentinel);
			assert.deepEqual(tempFiles(), []);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});
});
