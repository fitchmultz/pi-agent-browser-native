import assert from "node:assert/strict";
import { it } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import {
	isJson,
	renderBrowser,
	renderEnvelope,
	stringify,
} from "../../src/portable/browser-output.js";
import type { BrowserProcessResult } from "../../src/portable/env-types.js";
import { parseJsonRecord } from "../helpers.js";

function proc(stdout: string, stderr = ""): BrowserProcessResult {
	return { stdout, stderr, exitCode: 0, timedOut: false, aborted: false };
}

await it("strips lifecycle only at browser envelope boundaries", () => {
	const app = { lifecycle: "app-value" };
	const evalArgs = parseArgv(["eval", "x"]);
	const single = JSON.stringify({
		success: true,
		data: { result: app, lifecycle: { launched: true } },
	});
	assert.deepEqual(renderBrowser(proc(single), evalArgs).structured["data"], { result: app });

	const step = { command: ["eval", "x"], success: true };
	const batch = JSON.stringify({
		success: true,
		lifecycle: { launched: true },
		data: {
			lifecycle: { reused: true },
			results: [{ ...step, result: { result: app, lifecycle: { launched: true } } }],
		},
	});
	const rendered = renderEnvelope(proc(batch), parseArgv(["batch", "--json"]), {
		stripLifecycle: true,
	});
	assert.deepEqual(parseJsonRecord(rendered.full), {
		success: true,
		data: { results: [{ ...step, result: { result: app } }] },
	});
});

await it("preserves raw non-envelope JSON without rounding a large browser result ID", () => {
	const output = '{"title":"Only Title","id":12345678901234567890}';
	const rendered = renderBrowser(proc(output), parseArgv(["eval", "1", "--json", "false"]));
	assert.equal(rendered.full, output);
	assert.equal(rendered.structured["text"], output);
	assert.equal(Object.hasOwn(rendered.structured, "data"), false);
});

await it("serializes deeply nested browser data without losing its leaf or overflowing the stack", () => {
	const leaf = { text: 'keep "quoted" text', items: [false, null, 42] };
	let deep: unknown = leaf;
	const depth = 15_000;
	for (let i = 0; i < depth; i++) {
		deep = [deep];
	}
	const expected = "[".repeat(depth) + JSON.stringify(leaf) + "]".repeat(depth);
	assert.equal(stringify(deep), expected);
	assert.equal(stringify(deep, true), expected);
});

await it("accepts shared JSON references but rejects cycles, non-plain objects, and sparse arrays", () => {
	let dag: unknown = { leaf: 1 };
	for (let i = 0; i < 60; i++) {
		dag = [dag, dag];
	}
	const cycle: unknown[] = [];
	cycle.push(cycle);
	const sparse: unknown[] = [];
	sparse[1] = "only-second";
	const nullProto: unknown = Object.create(null);
	Object.defineProperty(nullProto, "ok", { value: [true, null], enumerable: true });
	assert.equal(isJson(dag), true);
	assert.equal(isJson(nullProto), true);
	assert.equal(isJson(cycle), false);
	assert.equal(isJson(new Date()), false);
	assert.equal(isJson(sparse), false);
});

await it("uses stderr when stdout contains only whitespace in text and JSON modes", () => {
	const result = proc("  \n\t ", "  stderr diagnostic  ");
	for (const args of [
		["eval", "1"],
		["eval", "1", "--json"],
	]) {
		assert.equal(renderBrowser(result, parseArgv(args)).full, "stderr diagnostic");
	}
});

await it("surfaces failed batch steps and redacts an optional top-level error", () => {
	const data = { results: [{ command: ["click"], success: false, error: "Element missing" }] };
	const args = parseArgv(["batch"]);
	const withError = renderBrowser(
		proc(
			JSON.stringify({
				success: false,
				error: "Batch aborted with Bearer secret-token-1234",
				data,
			}),
		),
		args,
	);
	assert.match(
		withError.full,
		/^Error: Batch aborted with Bearer \[REDACTED\]\n\nOne or more batch steps failed:\n- Step 1 \(click\): Element missing/u,
	);
	const withoutError = renderBrowser(proc(JSON.stringify({ success: false, data })), args);
	assert.match(
		withoutError.full,
		/^One or more batch steps failed:\n- Step 1 \(click\): Element missing/u,
	);
});

await it("leaves snapshot duplicates intact for an explicitly JSON batch step", () => {
	const result = {
		snapshot: '- button "Go" [ref=e1]',
		refs: { e1: { role: "button", name: "Go" } },
	};
	const step = { command: ["snapshot", "--json=true"], success: true, result };
	const batch = JSON.stringify({ success: true, data: { count: 1, results: [step] } });
	assert.deepEqual(parseJsonRecord(renderBrowser(proc(batch), parseArgv(["batch"])).full), {
		count: 1,
		results: [step],
	});
});
