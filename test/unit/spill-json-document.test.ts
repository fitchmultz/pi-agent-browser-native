import assert from "node:assert/strict";
import {
	closeSync,
	mkdirSync,
	mkdtempDisposableSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { parseArgv } from "../../src/portable/argv.js";
import { redactArgv } from "../../src/portable/redact.js";
import { canReattach } from "../../src/portable/tab-sync.js";
import {
	JsonDocument,
	SPILL_BLOCK_BYTES,
	readRedactedCommandSummary,
} from "../../extensions/agent-browser/lib/json-document.js";
import { recordCommandApproval } from "../../extensions/agent-browser/lib/shared-session.js";
import { renderOverflow } from "../../extensions/agent-browser/lib/spill.js";
import { expectRecord, parseJsonRecord } from "../helpers.js";

function withDocument(
	input: string | Buffer,
	check: (doc: JsonDocument, cwd: string) => void,
): void {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-json-"));
	const file = join(dir.path, "response.json");
	writeFileSync(file, input);
	const fd = openSync(file, "r");
	try {
		const lines = typeof input === "string" ? input.split("\n").length : 1;
		check(new JsonDocument({ fd, bytes: Buffer.byteLength(input), lines }), dir.path);
	} finally {
		closeSync(fd);
	}
}

await describe("JsonDocument streaming windows, decoding, and indexing", async () => {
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
		withDocument(input, (doc, cwd) => {
			const root = doc.span(0);
			const members = t.mock.method(doc, "members");
			assert.equal(doc.field(root, "warning"), undefined);
			assert.equal(doc.field(root, "data")?.start, input.indexOf('{"title"'));
			assert.equal(doc.field(root, "success")?.start, input.indexOf("true"));
			assert.equal(members.mock.callCount(), 1);

			const spill = renderOverflow(doc.file, "", 0, {
				cwd,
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
			{ role: "button", token: `private-${i}`, lifecycle: { launched: false } },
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
							{ role: "button", token: "[REDACTED]", lifecycle: { launched: false } },
						]),
					),
				),
			);
		});
	});

	await it("redacts quoted and oversized nested batch arguments without reading the whole string", (t) => {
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

		const oversized = ["batch", `eval '${"x".repeat(270 * 1024)}'`, "get title"];
		withDocument(JSON.stringify({ command: oversized }), (doc) => {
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
});

await describe("renderOverflow JSON envelopes, batches, tabs, and approvals", async () => {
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
			assert.equal(readFileSync(spill.path, "utf8"), payload);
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
			let result: ReturnType<typeof renderOverflow>;
			withDocument(JSON.stringify({ success: false, error }), (doc, cwd) => {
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

	await it("reuses bounded redacted JSON output for data objects and explicit --json envelopes without scanning data twice", (t) => {
		const cases = [
			{
				name: "small-data-pretty-envelope",
				explicitJson: false,
				payload: JSON.stringify(
					{
						success: true,
						data: {
							token: "secret-should-redact",
							items: Array.from({ length: 40 }, (_, i) => ({ id: i, label: `row-${i}` })),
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

		const jsonSpy = t.mock.method(JsonDocument.prototype, "json");
		for (const testCase of cases) {
			jsonSpy.mock.resetCalls();
			withDocument(testCase.payload, (doc, cwd) => {
				const spill = renderOverflow(doc.file, "", 0, {
					json: true,
					explicitJson: testCase.explicitJson,
					cwd,
					maxScreenshots: 0,
				});
				assert.ok(spill !== undefined, testCase.name);
				const dataCalls = jsonSpy.mock.calls
					.map((call) => call.arguments[0])
					.filter((span) => span.start > 0);
				const uniqueSpans = new Set(dataCalls.map((span) => `${span.start}:${span.end}`));
				assert.equal(dataCalls.length, uniqueSpans.size, testCase.name);

				let rendered: string;
				try {
					rendered = spill.path !== undefined ? readFileSync(spill.path, "utf8") : spill.head;
				} finally {
					if (spill.path !== undefined) {
						rmSync(spill.path, { force: true });
					}
				}
				for (const secret of ["secret-should-redact", "pw-should-redact", "cookie-secret"]) {
					assert.ok(!rendered.includes(secret), testCase.name);
				}
				if (testCase.name === "small-data-pretty-envelope") {
					assert.ok(rendered.startsWith("Warning: keep warning\n"));
					assert.equal(spill.hasStructuredData, true);
					assert.equal(expectRecord(spill.structuredData)["token"], "[REDACTED]");
				} else if (testCase.name === "explicit-json-envelope") {
					assert.equal(parseJsonRecord(rendered)["success"], true);
				} else {
					assert.equal(spill.hasStructuredData, undefined);
					const parsed = parseJsonRecord(rendered);
					assert.equal(parsed["password"], "[REDACTED]");
					assert.equal(parsed["extra"], 42);
				}
			});
		}
	});

	await it("extracts spill.tabUpdates for >256 KiB single-command tab mutations and omits failed or read-only tab spills", () => {
		const pad = "S".repeat(270 * 1024);
		const cases: ReadonlyArray<{
			readonly args: readonly string[];
			readonly exitCode: number;
			readonly payload: Record<string, unknown>;
			readonly expectedOk: boolean;
			readonly expectedUpdates:
				| ReadonlyArray<{ readonly action: string; readonly targetId: string }>
				| undefined;
		}> = [
			{
				args: ["tab", "new", "https://example.com"],
				exitCode: 0,
				payload: { success: true, data: { snapshot: pad, targetId: "T_SPILL_NEW" }, error: null },
				expectedOk: true,
				expectedUpdates: [{ action: "new", targetId: "T_SPILL_NEW" }],
			},
			{
				args: ["tab", "switch", "t2"],
				exitCode: 0,
				payload: {
					success: true,
					data: { snapshot: pad, targetId: "T_SPILL_SWITCH" },
					error: null,
				},
				expectedOk: true,
				expectedUpdates: [{ action: "switch", targetId: "T_SPILL_SWITCH" }],
			},
			{
				args: ["tab", "close", "t2"],
				exitCode: 0,
				payload: {
					success: true,
					data: { snapshot: pad, closed: true, targetId: "T_SPILL_CLOSE" },
					error: null,
				},
				expectedOk: true,
				expectedUpdates: [{ action: "close", targetId: "T_SPILL_CLOSE" }],
			},
			{
				args: ["tab", "new", "fail-tab"],
				exitCode: 1,
				payload: {
					success: false,
					error: "Tab failed",
					data: { snapshot: pad, targetId: "T_SHOULD_IGNORE" },
				},
				expectedOk: false,
				expectedUpdates: undefined,
			},
			{
				args: ["tab", "list"],
				exitCode: 0,
				payload: {
					success: true,
					data: { tabs: [{ targetId: "T1", title: pad }], targetId: "T_LIST" },
					error: null,
				},
				expectedOk: true,
				expectedUpdates: undefined,
			},
		];

		for (const testCase of cases) {
			const parsed = parseArgv(testCase.args);
			withDocument(JSON.stringify(testCase.payload), (doc, cwd) => {
				const spill = renderOverflow(doc.file, "", testCase.exitCode, {
					json: true,
					explicitJson: parsed.explicitJson === true,
					cwd,
					...(parsed.command !== undefined ? { command: parsed.command } : {}),
					...(parsed.subcommand !== undefined ? { subcommand: parsed.subcommand } : {}),
					maxScreenshots: 4,
				});
				if (spill?.path !== undefined) {
					rmSync(spill.path, { force: true });
				}
				assert.ok(spill !== undefined);
				assert.equal(spill.ok, testCase.expectedOk);
				assert.deepEqual(spill.tabUpdates, testCase.expectedUpdates);
			});
		}
	});

	await it("only trusts stdout approvals if the spill was confined to stderr", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-approval-spill-"));
		const marker = join(dir.path, ".pi-tabs", "stderr-spill.json");
		mkdirSync(join(dir.path, ".pi-tabs"), { recursive: true });
		writeFileSync(marker, JSON.stringify({ port: 9222, owners: [process.pid] }));
		const stdout = JSON.stringify([
			{ command: ["tab", "new"], success: true, result: { targetId: "T_BATCH_NEW" } },
			{
				command: ["click", "#pay"],
				success: true,
				result: { confirmation_required: true, confirmation_id: "c-stderr", action: "click" },
			},
		]);
		const command = {
			path: marker,
			sessionName: "stderr-spill",
			cwd: dir.path,
			env: { AGENT_BROWSER_SOCKET_DIR: dir.path },
		};
		const output = {
			exitCode: 1,
			timedOut: false,
			aborted: false,
			stdout,
			stderr: "E".repeat(4096),
			spill: { ok: false, bytes: 300_000, lines: 1, head: "E".repeat(128) },
		};
		// Even a parseable prefix is not an authoritative command response.
		assert.equal(
			await recordCommandApproval({
				...command,
				proc: { ...output, stdoutSpilled: true },
			}),
			false,
		);
		assert.equal(await recordCommandApproval({ ...command, proc: output }), true);
		const saved = parseJsonRecord(readFileSync(marker, "utf8"));
		assert.equal(expectRecord(saved["pendingApproval"], "pendingApproval")["id"], "c-stderr");
	});
});
