import assert from "node:assert/strict";
import { it } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import { batchPositionalCommands, splitBatchCommand } from "../../src/portable/argv-tables.js";

await it("tokenizes the CLI's batch quoting, escapes, and space separators", () => {
	for (const [command, expected] of [
		[String.raw`wait --text "a\"" --"fn" "mutate()"`, ["wait", "--text", 'a"', "--fn", "mutate()"]],
		[`wait "unterminated`, ["wait", "unterminated"]],
		[`wait --text 'a\\b' a\\ b`, ["wait", "--text", "a\\b", "a b"]],
		[`wait\t--text\tfoo`, ["wait\t--text\tfoo"]],
		[`  get "a'🚀" 'b"🚀' \\🚀 "" '' end\\`, ["get", "a'🚀", 'b"🚀', "🚀", "end"]],
	] as const) {
		assert.deepEqual(splitBatchCommand(command), expected, command);
	}
});

await it("skips global flag operands between positional items and preserves unmatched tokens", () => {
	const args = [
		"batch",
		"--bail",
		"--omit-command",
		"--restore",
		"--headers",
		"wait --timeout=90000",
		"--background",
		"false",
		"--state",
		"auth.json",
		"-p",
		"default",
		"-q",
		"true",
		"get title",
		"-x",
		"--unknown",
		"--timeout",
		"snapshot",
		"--",
		"--json",
		"wait +2",
	];
	assert.deepEqual(batchPositionalCommands(args, 0), [
		"get title",
		"-x",
		"--unknown",
		"--timeout",
		"snapshot",
		"--",
		"--json",
		"wait +2",
	]);
	const parsed = parseArgv(args);
	assert.equal(parsed.batchCommands?.[4]?.command, "snapshot");
	assert.equal(parsed.batchCommands[7]?.command, "wait");
	assert.equal(parsed.evalTimeoutMs, 2);
	assert.equal(parsed.unsupportedWaitTimeout, undefined);
	assert.equal(parsed.isReadOnly, false);
});

await it("sums direct step timeouts for each input form without double-counting stdin and argv", () => {
	const args = [
		"batch",
		"wait +40000",
		"read --timeout 3000 example.com",
		"flow save login --timeout 4000",
	];
	const batchStdin = '[["wait","50000"],["webmcp","result","id","--timeout","2000"]]';
	assert.equal(parseArgv(args).evalTimeoutMs, 47_000);
	assert.equal(parseArgv(["batch"], { batchStdin }).evalTimeoutMs, 52_000);
	assert.equal(parseArgv(args, { batchStdin }).evalTimeoutMs, 52_000);
	assert.equal(parseArgv(["batch", "wait 60000"], { batchStdin }).evalTimeoutMs, 60_000);
	assert.equal(
		parseArgv(["batch", `wait ${Number.MAX_SAFE_INTEGER}`, "wait 30"]).evalTimeoutMs,
		Number.MAX_SAFE_INTEGER,
	);
});

await it("keeps wait steps literal instead of stripping global-looking flags or accepting unsupported timeouts", () => {
	const fn = parseArgv(["batch", "wait --text --session --fn mutate()"]);
	assert.equal(fn.waitHasFn, true);
	assert.equal(fn.isReadOnly, false);
	assert.equal(
		parseArgv(["batch", "wait --text --session --timeout 120000", "wait 10"]).evalTimeoutMs,
		120_010,
	);
	assert.equal(
		parseArgv(["batch", "wait --timeout=90000"]).unsupportedWaitTimeout,
		"--timeout=90000",
	);
	assert.equal(
		parseArgv(["batch", "get title"], { batchStdin: '[["wait","--timeout=90000"]]' })
			.unsupportedWaitTimeout,
		"--timeout=90000",
	);
});

await it("does not replay malformed stdin, even when positional steps are read-only", () => {
	for (const batchStdin of ["not json", '{"steps":[]}', '[["get",1]]', "[null]"]) {
		assert.equal(parseArgv(["batch", "get title"], { batchStdin }).isReadOnly, false, batchStdin);
	}
	assert.equal(parseArgv(["batch"]).isReadOnly, false);
	assert.equal(parseArgv(["batch"], { batchStdin: "   " }).isReadOnly, false);
	assert.equal(parseArgv(["batch"], { batchStdin: "[]" }).isReadOnly, true);
});

await it("classifies replay safety across both input forms, treating nested batches as opaque", () => {
	assert.equal(
		parseArgv(["batch", "wait 30000", "cookies get"], { batchStdin: '[["get","title"]]' })
			.isReadOnly,
		true,
	);
	for (const command of [
		"wait --fn mutate()",
		"wait --download out.bin",
		"snapshot --delta",
		"install foo",
		"keyboard inserttext --help",
	]) {
		assert.equal(parseArgv(["batch", command]).isReadOnly, false, command);
	}
	for (const batchStdin of ['[["get","title"],["click","#buy"]]', '[["wait","--fn","mutate()"]]']) {
		assert.equal(parseArgv(["batch"], { batchStdin }).isReadOnly, false, batchStdin);
	}
	const nested = parseArgv(["batch"], {
		batchStdin: '[["wait","10"],["batch","wait 40000","wait --fn mutate()"]]',
	});
	assert.equal(nested.evalTimeoutMs, 10);
	assert.equal(nested.waitHasFn, false);
	assert.equal(nested.isReadOnly, false);
});
