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
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { parseArgv } from "../../src/portable/argv.js";
import { canReattach } from "../../src/portable/tab-sync.js";
import {
	buildJsonEnvelopeResult,
	collectScreenshotPaths,
} from "../../extensions/agent-browser/lib/browser-output.js";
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
import { redactArgv, redactChunks, redactText } from "../../src/portable/redact.js";
import { recordCommandApproval } from "../../extensions/agent-browser/lib/shared-session.js";
import { renderOverflow } from "../../extensions/agent-browser/lib/spill.js";
import { writeSpillStream } from "../../extensions/agent-browser/lib/spill-write.js";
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

nodeDescribe("spill JSON windows and envelope metadata", () => {
	nodeIt("does not open a temp spill until the rendered stream exceeds a preview limit", (t) => {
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

	nodeIt("fails an atomic write immediately when writeSync makes no progress", (t) => {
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

	nodeIt("keeps deep JSON, own __proto__ data, repeated references, and finite cycles", () => {
		const shared = { nested: true };
		const root: Record<string, unknown> = { first: shared, second: shared };
		Object.defineProperty(root, "__proto__", { value: { browserData: true }, enumerable: true });
		root.self = root;
		let deep: unknown = root;
		for (let i = 0; i < 7000; i++) {
			deep = [deep];
		}
		const payload = buildInlineStructuredPayload(deep, "");
		const result = finalizeBoundedStructured({}, payload, undefined, undefined);
		let value: unknown = expectRecord(result.structured).data;
		for (let i = 0; i < 7000; i++) {
			assert.ok(Array.isArray(value));
			const items: readonly unknown[] = value;
			value = items[0];
		}
		const data = expectRecord(value);
		assert.equal(Object.getPrototypeOf(data), Object.prototype);
		assert.equal(Object.hasOwn(data, "__proto__"), true);
		assert.deepEqual(data.__proto__, { browserData: true });
		assert.deepEqual(data.first, shared);
		assert.deepEqual(data.second, shared);
		assert.equal(data.self, null);
	});

	nodeIt(
		"counts UTF-8, escapes, keys, and array punctuation at the exact structured budget",
		() => {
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
		},
	);

	nodeIt(
		"falls back atomically on early and late malformed JSON while retaining failure markers",
		() => {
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
		},
	);

	nodeIt("does not replay a partial read-only batch after a late JSON decode failure", () => {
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

	nodeIt("does not recognize failure markers until a complete word has been read", () => {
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

	nodeIt(
		"unwraps bounded batch data, preserves warning text, and strips only lifecycle boundaries",
		() => {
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
		},
	);

	nodeIt("retains the first failing batch code and tab loss from either envelope level", () => {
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

	nodeIt(
		"bounds block reads, rejects malformed delimiters and commas, and keeps UTF-16 pairs intact",
		() => {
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
		},
	);

	nodeIt("redacts quoted nested batch arguments in saved JSON and failure summaries", () => {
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
				assert.deepEqual(parseJsonRecord([...doc.json(root)].join("")).command, expected);
				const summary = readRedactedCommandSummary(doc, doc.field(root, "command"), 40);
				assert.equal(summary, expected.join(" "));
				assert.doesNotMatch(summary, /nested hidden token/u);
			});
		}
	});

	nodeIt("redacts oversized nested batch arguments without reading the whole string", (t) => {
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
			assert.deepEqual(saved.command, ["batch", "[REDACTED]", "get title"]);
		});
	});

	nodeIt("decodes and redacts small values split at the 32 KiB boundary", () => {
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

	nodeIt("keeps streaming replacement bytes and invalid escape errors", () => {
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

	nodeIt("indexes once and keeps the first match, including escaped duplicate keys", (t) => {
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

	nodeIt("streams wide ref maps while preserving late fields and redacting nested values", () => {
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

	nodeIt("does not parse a truncated shared response in search of an approval", async (t) => {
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

	nodeIt(
		"preserves intact JSON stdout approvals and tab updates when only stderr spilled",
		async () => {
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
			assert.equal(expectRecord(saved.pendingApproval, "pendingApproval").id, "c-stderr");
		},
	);
});

nodeDescribe("agent_browser output formatting, redaction & spill contracts", () => {
	nodeIt("compacts only inline batch snapshot steps, within their own trees", async () => {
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
		assert.deepEqual(expectRecord(inline.structuredContent).data, steps);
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
		assert.deepEqual(expectRecord(explicit.structuredContent).data, expected.data);
		const implicit = await run(JSON.stringify(input));
		assert.deepEqual(expectRecord(implicit.structuredContent).data, expected.data);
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

	nodeIt(
		"omits only exact snapshot duplicates from inline text, never from JSON or saved data",
		async () => {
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
			assert.deepEqual(expectRecord(inline.structuredContent).data, data);
			const explicit = await run(["snapshot", "--json"]);
			assert.deepEqual(parseJsonRecord(getFirstText(explicit.content)).data, data);
			const path = join(dir, "saved.json");
			await run(["snapshot"], path);
			assert.deepEqual(parseJsonRecord(readFileSync(path, "utf8")), data);
		},
	);

	nodeIt(
		"redacts cookies, writes outputPath, spills >DEFAULT_MAX_BYTES via Pi truncateHead, and never emits empty text",
		async (t) => {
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
			const preview = await runAgentBrowser({ args: ["streamed"], cwd: dir, env });
			assert.match(preview.stdout, /^\{"success":true/);
			assert.ok(Buffer.byteLength(preview.stdout) < 8192);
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
				{ args: ["get", "text", "small-in-large-envelope"], outputPath: " \t " },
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
				{ args: ["get", "text", "utf8-boundary"], outputPath: "  emoji.txt \t" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(utf8Res.isError, false);
			assert.equal(utf8Res.details.outputPath, join(dir, "emoji.txt"));
			assert.equal(readFileSync(join(dir, "emoji.txt"), "utf8"), `A${"😀".repeat(70_000)}`);
			const utf8Text = getFirstText(utf8Res.content);
			assert.ok(
				!utf8Text.includes("\uFFFD"),
				"spill head must never split a multi-byte UTF-8 rune",
			);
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
		"preserves <=50 KiB structured payloads on >256 KiB spills, enforces JSON-escaped 50 KiB caps, and fails explicitly on deleted cwd",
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
		},
	);

	nodeIt(
		"reuses bounded redacted JSON output for data objects and explicit --json envelopes without calling doc.json(data) twice",
		() => {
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
						expectRecord(spill.structuredData, "structuredData").token,
						"[REDACTED]",
					);
				} else if (testCase.name === "explicit-json-envelope") {
					const parsed = parseJsonRecord(rendered);
					assert.equal(parsed.success, true);
				} else {
					assert.equal(spill.hasStructuredData, undefined);
					const parsed = parseJsonRecord(rendered);
					assert.equal(parsed.password, "[REDACTED]");
					assert.equal(parsed.extra, 42);
				}
			}
		},
	);

	nodeIt("derives cumulative batch wait watchdogs for positional and stdin batches", async (t) => {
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

	nodeIt(
		"preserves command outcome and errorCode when overflow outputPath saving fails",
		async () => {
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
			assert.equal(okStructured.outputPath, undefined);
			assert.equal(okStructured.data, undefined);
			assert.equal(okStructured.text, undefined);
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
		},
	);

	nodeIt("redacts inline --cdp-headers= and keeps wait metadata in JSON output", () => {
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

	nodeIt(
		"promotes outcome_unknown after an earlier batch error for inline and >256 KiB spilled batches",
		() => {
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
		},
	);

	nodeIt("only advertises regular screenshots from successful batch steps", () => {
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

	nodeIt("resolves screenshot paths strictly against the selected working directory", () => {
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

	nodeIt(
		"reports save failures without redirecting relative output or spill writes after cwd vanishes",
		() => {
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
		},
	);

	nodeIt("treats a deferred closeSync failure as a save failure during overflow spill", (t) => {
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

	nodeIt("writes NAME_MAX targets and rejects existing non-regular output targets", () => {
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

	nodeIt(
		"atomically replaces outputPath so write or rename failures leave existing artifacts byte-identical",
		async (t) => {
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
		},
	);
});
