import assert from "node:assert/strict";
import {
	closeSync,
	mkdirSync,
	mkdtempDisposableSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { parseArgv } from "../../src/portable/argv.js";
import type { ParsedEnvelope } from "../../src/portable/browser-output.js";
import {
	buildJsonEnvelopeResult,
	collectScreenshotPaths,
} from "../../extensions/agent-browser/lib/browser-output.js";
import { renderOverflow } from "../../extensions/agent-browser/lib/spill.js";
import {
	buildInlineStructuredPayload,
	finalizeBoundedStructured,
} from "../../extensions/agent-browser/lib/structured-output.js";
import { expectRecord, getFirstText, parseJsonRecord } from "../helpers.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function renderJson(
	stdout: string,
	args: readonly string[],
	cwd: string,
	options?: { readonly outputPath?: string; readonly exitCode?: number },
) {
	return buildJsonEnvelopeResult(
		{
			stdout,
			stderr: "",
			exitCode: options?.exitCode ?? 0,
			timedOut: false,
			aborted: false,
		},
		{
			parsed: parseArgv(args),
			route: {
				kind: "shared",
				sessionName: "structured-output-test",
				isFresh: false,
				effectiveMode: "shared",
				injectedFlags: [],
			},
			cwd,
			...(options?.outputPath === undefined ? {} : { outputPath: options.outputPath }),
			redactedArgs: args,
			timeoutMs: 60_000,
		},
	);
}

function makeEnvelope(data: unknown, isBatch: boolean): ParsedEnvelope {
	return { ok: true, isBatch, data, error: undefined, code: undefined, warning: undefined };
}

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

await describe("inline output, snapshot compaction, and screenshot paths", async () => {
	await it("compacts only inline batch snapshot steps, within their own trees", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-batch-snapshot-"));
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
		const run = (stdout: string, args: readonly string[] = ["batch"], outputPath?: string) =>
			renderJson(stdout, args, dir.path, outputPath === undefined ? undefined : { outputPath });

		const full = JSON.stringify(steps, null, 2);
		const inline = run(full);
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
		assert.equal(getFirstText(run(full, ["batch", "--json"]).content), full);

		const wrapped = (secret: string) => ({
			success: true,
			warning: "partial",
			token: secret,
			data: { count: 2, results: [first, { command: ["cookies", "set", "sid", secret], result }] },
		});
		const raw = wrapped("hidden");
		const input = { ...raw, data: { ...raw.data, lifecycle: { launched: false } } };
		const explicit = run(JSON.stringify(input), ["batch", "--json"]);
		const expected = wrapped("[REDACTED]");
		assert.deepEqual(parseJsonRecord(getFirstText(explicit.content)), expected);
		assert.deepEqual(expectRecord(explicit.structuredContent)["data"], expected.data);

		const implicit = run(JSON.stringify(input));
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
		assert.match(getFirstText(run(JSON.stringify(failure)).content), /Step 1 \(click\): Failed/u);
		const rejected = { success: false, error: "Rejected Bearer secret123", data: { results: [] } };
		assert.match(
			getFirstText(run(JSON.stringify(rejected)).content),
			/^Rejected Bearer \[REDACTED\]/u,
		);

		const savedPath = join(dir.path, "batch.json");
		run(full, ["batch"], savedPath);
		assert.equal(readFileSync(savedPath, "utf8"), full);

		const failed = JSON.stringify([first, { command: ["click"], error: "Failed" }], null, 2);
		assert.ok(getFirstText(run(failed).content).endsWith(failed));
	});

	await it("omits only exact snapshot duplicates from inline text, never from JSON or saved data", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-snapshot-"));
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
		const stdout = JSON.stringify({ success: true, data });
		const run = (args: readonly string[], outputPath?: string) =>
			renderJson(stdout, args, dir.path, outputPath === undefined ? undefined : { outputPath });

		const inline = run(["snapshot", "-i"]);
		const { e3, e4, e5, e6, e8 } = data.refs;
		assert.deepEqual(parseJsonRecord(getFirstText(inline.content)), {
			...data,
			refs: { e3, e4, e5, e6, e8 },
		});
		assert.deepEqual(expectRecord(inline.structuredContent)["data"], data);
		assert.deepEqual(
			parseJsonRecord(getFirstText(run(["snapshot", "--json"]).content))["data"],
			data,
		);
		const savedPath = join(dir.path, "saved.json");
		run(["snapshot"], savedPath);
		assert.deepEqual(parseJsonRecord(readFileSync(savedPath, "utf8")), data);
	});

	await it("promotes outcome_unknown after an earlier batch error for inline and >256 KiB spilled batches", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-batch-outcome-"));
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
		const inline = renderJson(JSON.stringify(steps), ["batch"], dir.path, { exitCode: 1 });
		assert.equal(inline.isError, true);
		assert.equal(inline.details.errorCode, "outcome_unknown");

		const spilledPayload = JSON.stringify([
			{ ...steps[0], result: { snapshot: "X".repeat(270 * 1024) } },
			steps[1],
		]);
		const spillInput = join(dir.path, "batch-spill.json");
		writeFileSync(spillInput, spilledPayload);
		const fd = openSync(spillInput, "r");
		let spill: ReturnType<typeof renderOverflow>;
		try {
			spill = renderOverflow(
				{ fd, bytes: Buffer.byteLength(spilledPayload, "utf8"), lines: 1 },
				"",
				1,
				{ json: true, explicitJson: false, cwd: dir.path, maxScreenshots: 4 },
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
		const stderrFile = join(dir.path, "batch-stderr.txt");
		writeFileSync(stderrFile, stderrText);
		const stderrFd = openSync(stderrFile, "r");
		let displaced: ReturnType<typeof renderOverflow>;
		try {
			displaced = renderOverflow(
				JSON.stringify(steps),
				{ fd: stderrFd, bytes: Buffer.byteLength(stderrText, "utf8"), lines: 1 },
				1,
				{ json: true, explicitJson: false, cwd: dir.path, maxScreenshots: 4 },
			);
		} finally {
			closeSync(stderrFd);
		}
		assert.equal(displaced, undefined);
	});

	await it("only advertises regular screenshots from successful batch steps and resolves strictly against selected cwd", (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-screenshot-cwd-"));
		const launchDir = join(dir.path, "launch");
		const selectedDir = join(dir.path, "selected");
		mkdirSync(launchDir);
		mkdirSync(selectedDir);
		mkdirSync(join(dir.path, "directory.png"));
		writeFileSync(join(dir.path, "fallback.png"), TINY_PNG);
		writeFileSync(join(dir.path, "failed.png"), TINY_PNG);
		writeFileSync(join(launchDir, "shot.png"), TINY_PNG);

		assert.deepEqual(
			collectScreenshotPaths("screenshot", "directory.png", undefined, dir.path),
			[],
		);
		assert.deepEqual(
			collectScreenshotPaths(
				"batch",
				undefined,
				makeEnvelope(
					[
						{ success: true, data: { path: "fallback.png" } },
						{ success: false, result: { path: "failed.png" } },
						{ success: true, result: { path: "directory.png" } },
					],
					true,
				),
				dir.path,
			),
			[join(dir.path, "fallback.png")],
		);

		rmSync(selectedDir, { recursive: true, force: true });
		t.mock.method(process, "cwd", () => launchDir);
		assert.deepEqual(collectScreenshotPaths("screenshot", "shot.png", undefined, selectedDir), []);
		assert.deepEqual(
			collectScreenshotPaths(
				"batch",
				undefined,
				makeEnvelope([{ result: { path: "shot.png" } }], true),
				selectedDir,
			),
			[],
		);
		assert.deepEqual(
			collectScreenshotPaths("screenshot", "missing/../shot.png", undefined, dir.path),
			[],
		);
		assert.deepEqual(
			collectScreenshotPaths(
				"batch",
				undefined,
				makeEnvelope([{ result: { path: "missing/../shot.png" } }], true),
				dir.path,
			),
			[],
		);
		assert.deepEqual(
			collectScreenshotPaths(
				"screenshot",
				undefined,
				makeEnvelope({ path: "missing/../shot.png" }, false),
				dir.path,
			),
			[],
		);
	});
});
