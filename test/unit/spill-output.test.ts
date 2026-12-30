import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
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
import { afterEach, describe, it } from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { parseArgv } from "../../src/portable/argv.js";
import { canReattach } from "../../src/portable/tab-sync.js";
import { writeAllSync } from "../../extensions/agent-browser/lib/atomic-write.js";
import {
	applyOutputPathOrTruncate,
	writeSpillFile,
} from "../../extensions/agent-browser/lib/output-save.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	JsonDocument,
	SPILL_BLOCK_BYTES,
	readRedactedCommandSummary,
} from "../../extensions/agent-browser/lib/json-document.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import { redactArgv } from "../../src/portable/redact.js";
import { recordCommandApproval } from "../../extensions/agent-browser/lib/shared-session.js";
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

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d !== undefined) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

function withDocument(
	input: string | Buffer,
	check: (doc: JsonDocument, cwd: string) => void,
): void {
	const dir = mkdtempSync(join(tmpdir(), "piab-json-"));
	tempDirs.push(dir);
	const file = join(dir, "response.json");
	writeFileSync(file, input);
	const fd = openSync(file, "r");
	try {
		check(new JsonDocument({ fd, bytes: Buffer.byteLength(input), lines: 1 }), dir);
	} finally {
		closeSync(fd);
	}
}

await describe("spill JSON windows and envelope metadata", async () => {
	await it("does not open a temp spill until the rendered stream exceeds a preview limit", (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-temp-spill-"));
		tempDirs.push(cwd);
		const spillDir = join(cwd, "pi-agent-browser-output");
		t.mock.method(os, "tmpdir", () => cwd);
		syncBuiltinESMExports();
		try {
			const first = "x".repeat(DEFAULT_MAX_BYTES);
			assert.equal(writeSpillStream([first], cwd, undefined).path, undefined);
			assert.equal(
				writeSpillStream(["x\n".repeat(DEFAULT_MAX_LINES)], cwd, undefined).path,
				undefined,
			);
			assert.equal(existsSync(spillDir), false, "small results must not touch the destination");
			for (const chunks of [
				[first, "😀"],
				["x\n".repeat(DEFAULT_MAX_LINES), "last"],
			]) {
				const result = writeSpillStream(chunks, cwd, undefined);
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
		const cwd = mkdtempSync(join(tmpdir(), "piab-zero-write-"));
		tempDirs.push(cwd);
		const fd = openSync(join(cwd, "file.txt"), "wx");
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

	await it("falls back atomically on early and late malformed JSON while retaining failure markers", () => {
		for (const input of [
			'{"success":false,"error":"Bearer secret123 outcome_unknown tab_gone","token":"json-secret","bad":[}]}',
			`{"success":false,"error":"Bearer secret123","command":["cookies","set","sid","nested-secret"],"data":"${"x".repeat(270 * 1024)}\\q outcome_unknown tab_gone"}`,
		]) {
			withDocument(input, (doc, cwd) => {
				const spill = renderOverflow(doc.file, "", 1, {
					cwd,
					outputPath: "saved.txt",
					json: true,
					explicitJson: true,
					maxScreenshots: 0,
				});
				assert.equal(spill?.ok, false);
				assert.equal(spill.errorCode, "outcome_unknown");
				assert.equal(spill.tabGone, true);
				assert.equal(spill.path, join(cwd, "saved.txt"));
				assert.equal(
					readFileSync(spill.path, "utf8"),
					input
						.replace("secret123", "[REDACTED]")
						.replace("json-secret", "[REDACTED]")
						.replace('["cookies","set","sid","nested-secret"]', '"[REDACTED]"'),
				);
				assert.deepEqual(readdirSync(cwd).sort(), ["response.json", "saved.txt"]);
			});
		}
	});

	await it("does not replay a partial read-only batch after a late JSON decode failure", () => {
		const payload = `[{"success":true,"result":{"text":"${"x".repeat(270 * 1024)}\\q"}},{"success":false,"code":"tab_gone"}]`;
		const parsed = parseArgv(["batch", "get title", "get url"]);
		assert.equal(parsed.isReadOnly, true);
		withDocument(payload, (doc, cwd) => {
			const spill = renderOverflow(doc.file, "", 1, {
				cwd,
				command: "batch",
				outputPath: "batch.txt",
				json: true,
				explicitJson: false,
				maxScreenshots: 0,
			});
			assert.equal(spill?.ok, false);
			assert.equal(spill.errorCode, "tab_gone");
			assert.equal(spill.tabGone, true);
			assert.ok(spill.path !== undefined);
			assert.equal(readFileSync(spill.path, "utf8"), payload, "expected malformed JSON fallback");
			assert.equal(
				canReattach(
					parsed,
					{ stdout: "", stderr: "", exitCode: 1, aborted: false, timedOut: false, spill },
					"pre-dispatch",
				),
				false,
			);
			assert.equal(spill.partialBatch, true);
		});
	});

	await it("does not recognize failure markers until a complete word has been read", () => {
		function renderError(error: string) {
			const payload = JSON.stringify({ success: false, error });
			let result: ReturnType<typeof renderOverflow>;
			withDocument(payload, (doc, cwd) => {
				result = renderOverflow(doc.file, "", 1, {
					cwd,
					outputPath: "error.txt",
					json: true,
					explicitJson: false,
					maxScreenshots: 0,
				});
			});
			return result;
		}
		for (const marker of ["outcome_unknown", "tab_gone"]) {
			const atBoundary = `${" ".repeat(SPILL_BLOCK_BYTES - marker.length)}${marker}`;
			const miss = renderError(`${atBoundary}x`);
			assert.equal(miss?.errorCode, undefined, marker);
			assert.equal(miss?.tabGone, undefined, marker);
			const hit = renderError(
				`${atBoundary} ${marker === "tab_gone" ? "outcome_unknown" : "TAB_GONE"}`,
			);
			assert.equal(hit?.errorCode, "outcome_unknown");
			assert.equal(hit.tabGone, true);
		}
	});

	await it("unwraps bounded batch data, preserves warning text, and strips only lifecycle boundaries", () => {
		const lifecycle = { debug: "x".repeat(270 * 1024) };
		const steps = [
			{
				success: true,
				lifecycle,
				result: { lifecycle, data: { lifecycle, nested: { lifecycle: "user value" } } },
				data: { lifecycle, text: "step data" },
			},
		];
		const cleanSteps = [
			{
				success: true,
				result: { data: { nested: { lifecycle: "user value" } } },
				data: { text: "step data" },
			},
		];
		const raw = JSON.stringify({
			success: true,
			warning: "partial",
			lifecycle,
			data: { results: steps, lifecycle },
		});
		withDocument(raw, (doc, cwd) => {
			for (const explicitJson of [true, false]) {
				const spill = renderOverflow(doc.file, "", 0, {
					command: "batch",
					cwd,
					json: true,
					explicitJson,
					maxScreenshots: 0,
				});
				assert.equal(spill?.ok, true);
				assert.equal(spill.path, undefined);
				assert.deepEqual(spill.structuredData, { results: cleanSteps });
				if (explicitJson) {
					assert.deepEqual(parseJsonRecord(spill.head), {
						success: true,
						warning: "partial",
						data: { results: cleanSteps },
					});
				} else {
					assert.match(spill.head, /^Warning: partial\n/u);
					assert.deepEqual(parseJsonRecord(spill.head.slice("Warning: partial\n".length)), {
						results: cleanSteps,
					});
				}
			}
		});
		withDocument(JSON.stringify(steps), (doc, cwd) => {
			const spill = renderOverflow(doc.file, "", 0, {
				cwd,
				json: true,
				explicitJson: false,
				maxScreenshots: 0,
			});
			assert.equal(spill?.path, undefined);
			assert.deepEqual(spill?.structuredData, cleanSteps);
		});
	});

	await it("retains the first failing batch code and tab loss from either envelope level", () => {
		for (const [stepCode, outerError] of [
			["outcome_unknown", "tab_gone"],
			["FIRST_STEP_FAILED", "generic envelope failure"],
		] as const) {
			const payload = JSON.stringify({
				success: false,
				error: outerError,
				code: "OUTER_CODE",
				data: {
					results: [
						{ success: false, code: stepCode },
						{ success: false, error: outerError === "tab_gone" ? "another failure" : "tab_gone" },
					],
				},
			});
			withDocument(payload, (doc, cwd) => {
				const spill = renderOverflow(doc.file, "", 1, {
					command: "batch",
					cwd,
					json: true,
					explicitJson: false,
					maxScreenshots: 0,
				});
				assert.equal(spill?.errorCode, stepCode);
				assert.equal(spill.tabGone, true);
				assert.equal(spill.partialBatch, true);
			});
		}
	});

	await it("bounds block reads, rejects malformed delimiters and commas, and keeps UTF-16 pairs intact", () => {
		withDocument("x".repeat(SPILL_BLOCK_BYTES + 1), (doc) => {
			assert.equal(doc.readBlock({ start: 0, end: SPILL_BLOCK_BYTES }).length, SPILL_BLOCK_BYTES);
			assert.throws(() => doc.readBlock({ start: 0, end: SPILL_BLOCK_BYTES + 1 }), RangeError);
		});
		withDocument('{"data":[1}}', (doc) => assert.throws(() => doc.span(0), SyntaxError));
		for (const malformed of ["[1, ]", '{"x":1, }']) {
			withDocument(malformed, (doc) =>
				assert.throws(() => [...doc.members(doc.span(0))], SyntaxError),
			);
		}
		for (const value of ["a😀z", `a😀${"x".repeat(SPILL_BLOCK_BYTES)}`]) {
			withDocument(JSON.stringify(value), (doc) => {
				const span = doc.span(0);
				assert.deepEqual(doc.readStringPrefix(span, 2), { prefix: "a", isComplete: false });
				assert.deepEqual(doc.readStringPrefix(span, 3), { prefix: "a😀", isComplete: false });
			});
		}
	});

	await it("redacts quoted nested batch arguments in saved JSON and failure summaries", () => {
		for (const flags of [["--namespace", "scope"], Array.from({ length: 34 }, () => "--debug")]) {
			const command = [
				...flags,
				"batch",
				"cookies set sid 'nested hidden token'",
				'open "https://example.com/"',
			];
			withDocument(JSON.stringify({ command }), (doc) => {
				const root = doc.span(0);
				const expected = redactArgv(command);
				assert.deepEqual(parseJsonRecord([...doc.json(root)].join(""))["command"], expected);
				const summary = readRedactedCommandSummary(doc, doc.field(root, "command"), 40);
				assert.equal(summary, expected.join(" "));
				assert.doesNotMatch(summary, /nested hidden token/u);
			});
		}
	});

	await it("redacts oversized nested batch arguments without reading the whole string", (t) => {
		const command = ["batch", `eval '${"x".repeat(270 * 1024)}'`, "get title"];
		withDocument(JSON.stringify({ command }), (doc) => {
			const readString = t.mock.method(doc, "readString");
			const root = doc.span(0);
			const summary = readRedactedCommandSummary(doc, doc.field(root, "command"));
			const saved = parseJsonRecord([...doc.json(root)].join(""));
			assert.equal(
				readString.mock.calls.some(
					({ arguments: [span] }) => span.end - span.start > SPILL_BLOCK_BYTES,
				),
				false,
			);
			assert.equal(summary, "batch [REDACTED] get title");
			assert.deepEqual(saved["command"], ["batch", "[REDACTED]", "get title"]);
		});
	});

	await it("decodes and redacts small values split at the 32 KiB boundary", () => {
		for (const [raw, split, expected] of [
			['"Save changes"', 5, "Save changes"],
			['"\\uD83D\\uDE00"', 4, "😀"],
			['"😀日本語"', 3, "😀日本語"],
			['"Bearer split-secret-credential"', 5, "Bearer [REDACTED]"],
			['"Bea\\u0072er split-secret-credential"', 8, "Bearer [REDACTED]"],
			['"Cookie:   "', 6, "Cookie:   "],
			['"a\\/b\\n"', 2, "a/b\n"],
			['"\uFEFFtitle"', 2, "title"],
			['"\\uFEFFtitle"', 2, "\uFEFFtitle"],
			['"\\uD800"', 3, "\uD800"],
		] as const) {
			const start = SPILL_BLOCK_BYTES - split;
			const prefix = '{"name":'.padEnd(start);
			withDocument(`${prefix}${raw},"count":42,"ok":true,"empty":null}`, (doc) => {
				const root = doc.span(0);
				const value = doc.field(root, "name");
				assert.equal(value?.start, start);
				assert.equal(
					[...doc.json(root)].join(""),
					JSON.stringify({ name: expected, count: 42, ok: true, empty: null }),
				);
			});
		}
	});

	await it("keeps streaming replacement bytes and invalid escape errors", () => {
		const input = Buffer.concat([Buffer.from('["'), Buffer.from([0xf0, 0x9f]), Buffer.from('"]')]);
		withDocument(input, (doc) => {
			assert.equal([...doc.json(doc.span(0))].join(""), '["\uFFFD"]');
		});
		for (const invalid of ['["\\q"]', '["line\nbreak"]', '["unterminated]']) {
			withDocument(invalid, (doc) => {
				assert.throws(() => [...doc.json(doc.span(0))], SyntaxError);
			});
		}
	});

	await it("indexes once and keeps the first match, including escaped duplicate keys", (t) => {
		const input =
			'{"success":true,"data":{"title":"first"},"d\\u0061ta":{"title":"last"},"success":false}';
		withDocument(input, (doc) => {
			const root = doc.span(0);
			const members = t.mock.method(doc, "members");
			assert.equal(doc.field(root, "warning"), undefined);
			assert.equal(doc.field(root, "data")?.start, input.indexOf('{"title"'));
			assert.equal(doc.field(root, "success")?.start, input.indexOf("true"));
			assert.equal(members.mock.callCount(), 1);

			const spill = renderOverflow(doc.file, "", 0, {
				cwd: tmpdir(),
				json: true,
				explicitJson: false,
				maxScreenshots: 0,
			});
			assert.equal(spill?.ok, true);
			assert.equal(spill.head, "first");
			assert.deepEqual(spill.structuredData, { title: "first" });
		});
		withDocument('{"title":"first" "bad":true}', (doc) => {
			const root = doc.span(0);
			assert.ok(doc.field(root, "title"));
			assert.throws(() => doc.field(root, "missing"), SyntaxError);
		});
	});

	await it("streams wide ref maps while preserving late fields and redacting nested values", () => {
		const refs = Array.from({ length: 200 }, (_, i) => [
			`e${i}`,
			{
				role: "button",
				token: `private-${i}`,
				lifecycle: { launched: false },
			},
		]);
		withDocument(JSON.stringify(Object.fromEntries(refs)), (doc) => {
			const root = doc.span(0);
			assert.equal(doc.field(root, "missing"), undefined);
			for (const key of ["e0", "e64", "e199"]) {
				const ref = doc.field(root, key);
				assert.ok(ref);
				assert.equal(
					[...doc.json(ref)].join(""),
					'{"role":"button","token":"[REDACTED]","lifecycle":{"launched":false}}',
				);
			}
			assert.equal(
				[...doc.json(root)].join(""),
				JSON.stringify(
					Object.fromEntries(
						refs.map(([key]) => [
							key,
							{
								role: "button",
								token: "[REDACTED]",
								lifecycle: { launched: false },
							},
						]),
					),
				),
			);
		});
	});

	await it("does not parse a truncated shared response in search of an approval", async (t) => {
		const stdout = '{"success":true,"data":{"snapshot":"'.padEnd(4096, "x");
		const parse = t.mock.method(JSON, "parse");
		const parked = await recordCommandApproval({
			path: join(tmpdir(), "unused"),
			sessionName: "spill",
			cwd: tmpdir(),
			env: {},
			proc: {
				exitCode: 0,
				timedOut: false,
				aborted: false,
				stdout,
				stderr: "",
				stdoutSpilled: true,
				spill: { ok: true, bytes: 300000, lines: 1, head: "snapshot" },
			},
		});
		assert.equal(parked, false);
		assert.equal(parse.mock.callCount(), 0);
	});

	await it("preserves intact JSON stdout approvals and tab updates when only stderr spilled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-stderr-spill-"));
		tempDirs.push(dir);
		const marker = join(dir, ".pi-tabs", "stderr-spill.json");
		mkdirSync(join(dir, ".pi-tabs"), { recursive: true });
		writeFileSync(marker, JSON.stringify({ port: 9222, owners: [process.pid] }));
		const stdout = JSON.stringify([
			{ command: ["tab", "new"], success: true, result: { targetId: "T_BATCH_NEW" } },
			{
				command: ["click", "#pay"],
				success: true,
				result: { confirmation_required: true, confirmation_id: "c-stderr", action: "click" },
			},
		]);
		const parked = await recordCommandApproval({
			path: marker,
			sessionName: "stderr-spill",
			cwd: dir,
			env: { AGENT_BROWSER_SOCKET_DIR: dir },
			proc: {
				exitCode: 1,
				timedOut: false,
				aborted: false,
				stdout,
				stderr: "E".repeat(4096),
				spill: { ok: false, bytes: 300000, lines: 1, head: "E".repeat(128) },
			},
		});
		assert.equal(parked, true);
		const saved = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(expectRecord(saved["pendingApproval"], "pendingApproval")["id"], "c-stderr");
	});
});

await describe("spill save, outputPath, and overflow contracts", async () => {
	await it("extracts spill.tabUpdates for >256 KiB single-command tab new/switch/close and omits failed or read-only tab spills", async () => {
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
		const env = createIsolatedTestEnv({ PI_AGENT_BROWSER_BIN: bin });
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
		assert.deepEqual(closeProc.spill?.tabUpdates, [{ action: "close", targetId: "T_SPILL_CLOSE" }]);

		const failedProc = await runSpill(["tab", "new", "fail-tab"]);
		assert.equal(failedProc.exitCode, 1);
		assert.ok(failedProc.spill !== undefined);
		assert.equal(failedProc.spill.ok, false);
		assert.equal(failedProc.spill.tabUpdates, undefined);

		const listProc = await runSpill(["tab", "list"]);
		assert.ok(listProc.spill !== undefined);
		assert.ok(listProc.spill.bytes > 256 * 1024);
		assert.equal(listProc.spill.tabUpdates, undefined);
	});

	await it("preserves command outcome and errorCode when overflow outputPath saving fails", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-spill-save-fail-"));
		tempDirs.push(dir);
		const workDir = join(dir, "work");
		mkdirSync(workDir);
		const bin = join(dir, "fake-spill-save-fail.cjs");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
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
console.log(JSON.stringify({
	success: true,
	data: { text: "PREVIEW-MARKER " + huge },
	error: null,
}));
`,
			{ mode: 0o755 },
		);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const ctx = await createTestToolContext(workDir);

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
		assert.match(
			okText,
			/Warning: Failed to save output to .*blocked[\\/]out\.json after command execution/u,
		);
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
		assert.match(
			failText,
			/Warning: Failed to save output to .*blocked[\\/]out\.json after command execution/u,
		);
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
		assert.match(
			linesText,
			/Warning: Failed to save output to .*blocked[\\/]out\.json after command execution/u,
		);
		assert.match(
			linesText,
			/Output truncated: showing 2000 of 150000 lines \(3\.9KB of 293\.0KB\)/u,
		);
		assert.ok(Buffer.byteLength(linesText, "utf8") < 10_000);
	});

	await it("reports save failures without redirecting relative output or spill writes after cwd vanishes", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-output-cwd-"));
		tempDirs.push(dir);
		const launchDir = join(dir, "launch");
		const vanishedDir = join(dir, "vanished");
		mkdirSync(launchDir);
		mkdirSync(vanishedDir);
		rmSync(vanishedDir, { recursive: true, force: true });
		const payload = JSON.stringify({ success: true, data: { ok: true } });
		const file = join(dir, "output.json");
		writeFileSync(file, payload);
		const originalCwd = process.cwd.bind(process);
		process.cwd = () => launchDir;
		try {
			const applied = applyOutputPathOrTruncate("saved text", "artifact.txt", vanishedDir);
			assert.equal(applied.visibleText, "saved text");
			assert.equal(applied.savedPath, undefined);
			assert.match(applied.saveWarning ?? "", /Working directory does not exist/u);
			const fd = openSync(file, "r");
			let spill: ReturnType<typeof renderOverflow>;
			try {
				spill = renderOverflow(
					{
						fd,
						bytes: Buffer.byteLength(payload, "utf8"),
						lines: payload.split("\n").length,
					},
					"",
					0,
					{
						json: true,
						explicitJson: false,
						cwd: vanishedDir,
						outputPath: "spill.txt",
						maxScreenshots: 0,
					},
				);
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
		} finally {
			process.cwd = originalCwd;
		}
	});

	await it("treats a deferred closeSync failure as a save failure during overflow spill", (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-spill-close-"));
		tempDirs.push(dir);
		const file = join(dir, "response.json");
		const payload = JSON.stringify({ success: true, data: { text: "close failure preview" } });
		writeFileSync(file, payload);
		const savedPath = join(dir, "saved.txt");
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
			spill = renderOverflow(
				{
					fd,
					bytes: Buffer.byteLength(payload, "utf8"),
					lines: payload.split("\n").length,
				},
				"",
				0,
				{
					json: true,
					explicitJson: false,
					cwd: dir,
					outputPath: "saved.txt",
					maxScreenshots: 0,
				},
			);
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
		assert.equal(existsSync(savedPath), true);
		assert.equal(readFileSync(savedPath, "utf8"), "existing caller artifact");
		assert.equal(closedFds.length, 1, "failed closeSync must not be retried");
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".tmp")),
			[],
		);
	});

	await it("writes NAME_MAX targets and rejects existing non-regular output targets", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-atomic-edge-"));
		tempDirs.push(dir);
		const longTarget = join(dir, "a".repeat(255));
		const applied = applyOutputPathOrTruncate("long target output", longTarget, dir);
		assert.equal(applied.saveWarning, undefined);
		assert.equal(applied.savedPath, longTarget);
		assert.equal(readFileSync(longTarget, "utf8"), "long target output");

		const victim = join(dir, "victim.txt");
		writeFileSync(victim, "victim bytes");
		const link = join(dir, "link.txt");
		symlinkSync(victim, link);
		const symlinkResult = applyOutputPathOrTruncate("replacement", link, dir);
		assert.equal(symlinkResult.savedPath, undefined);
		assert.match(symlinkResult.saveWarning ?? "", /not a regular file/u);
		assert.equal(lstatSync(link).isSymbolicLink(), true);
		assert.equal(readFileSync(victim, "utf8"), "victim bytes");

		if (process.platform !== "win32") {
			const fifo = join(dir, "pipe");
			execFileSync("mkfifo", [fifo]);
			const fifoResult = applyOutputPathOrTruncate("replacement", fifo, dir);
			assert.equal(fifoResult.savedPath, undefined);
			assert.match(fifoResult.saveWarning ?? "", /not a regular file/u);
			assert.equal(lstatSync(fifo).isFIFO(), true);
		}
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".agent-browser-")),
			[],
		);
	});

	await it("atomically replaces outputPath so write or rename failures leave existing artifacts byte-identical", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-atomic-output-"));
		tempDirs.push(dir);
		const bin = join(dir, "fake-atomic.cjs");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("large")) {
	console.log(JSON.stringify({ success: true, data: { text: "LARGE-ATOMIC " + "Z".repeat(270 * 1024) }, error: null }));
	return;
}
console.log(JSON.stringify({ success: true, data: { text: "INLINE-ATOMIC" }, error: null }));
`,
			{ mode: 0o755 },
		);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const ctx = await createTestToolContext(dir);
		const target = join(dir, "artifact.txt");
		const sentinel = "PRE-EXISTING ARTIFACT BYTES\n\0binary-ish";
		writeFileSync(target, sentinel);
		const tempFiles = () => readdirSync(dir).filter((name) => name.includes(".tmp"));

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
			const inline = await tool.execute(
				"atomic-inline-rename",
				{ args: ["get", "text"], outputPath: target },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(inline.isError, false);
			assert.equal(inline.details.exitCode, 0);
			assert.equal(inline.details.outputPath, undefined);
			assert.match(
				getFirstText(inline.content),
				/Failed to save output to .*artifact\.txt after command execution: simulated rename failure/u,
			);
			assert.ok(getFirstText(inline.content).includes("INLINE-ATOMIC"));
			assert.equal(readFileSync(target, "utf8"), sentinel);
			assert.deepEqual(tempFiles(), []);

			const overflow = await tool.execute(
				"atomic-spill-rename",
				{ args: ["large"], outputPath: target },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(overflow.isError, false);
			assert.equal(overflow.details.exitCode, 0);
			assert.equal(overflow.details.outputPath, undefined);
			assert.match(
				getFirstText(overflow.content),
				/Failed to save output to .*artifact\.txt after command execution: simulated rename failure/u,
			);
			assert.match(getFirstText(overflow.content), /Output truncated: showing 1 of 1 lines/u);
			assert.equal(readFileSync(target, "utf8"), sentinel);
			assert.deepEqual(tempFiles(), []);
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
