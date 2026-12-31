import assert from "node:assert/strict";
import { it } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import { resolveWatchdogTimeoutMs } from "../../src/portable/tab-sync.js";

await it("derives wait timeouts from duration or predicate and honors the first --timeout", () => {
	for (const [args, expected] of [
		[["+90000"], 90_000],
		[["90000", "--timeout", "30000"], 90_000],
		[["--url", "**/dashboard", "--timeout", "120000"], 120_000],
		[["--state", "visible", "--timeout", "90000"], 90_000],
		[["--timeout", "90000", "--timeout", "30000"], 90_000],
		[["--timeout", "nope", "--timeout", "90000"], undefined],
		[["90000", "--text", "Ready"], undefined],
		[["0"], undefined],
	] as const) {
		assert.equal(parseArgv(["wait", ...args]).evalTimeoutMs, expected, args.join(" "));
	}
});

await it("does not mistake numeric wait predicates for sleeps", () => {
	for (const flag of ["--text", "-t", "-u", "-l", "-f", "-d"]) {
		const parsed = parseArgv(["wait", flag, "999999"]);
		assert.equal(parsed.evalTimeoutMs, undefined, flag);
		assert.equal(parsed.waitPredicate, true, flag);
	}
});

await it("detects executable and download predicates after missing operands or --", () => {
	for (const args of [
		["--state", "--fn", "mutate()"],
		["--text", "--fn", "mutate()"],
		["--text", "Ready", "--fn", "mutate()"],
		["--", "-f", "mutate()"],
	]) {
		const parsed = parseArgv(["wait", ...args]);
		assert.equal(parsed.waitHasFn, true, args.join(" "));
		assert.equal(parsed.isReadOnly, false, args.join(" "));
	}
	for (const args of [
		["--text", "--download", "out.bin"],
		["--", "-d", "out.bin"],
	]) {
		const parsed = parseArgv(["wait", ...args]);
		assert.equal(parsed.waitHasDownload, true, args.join(" "));
		assert.equal(parsed.isReadOnly, false, args.join(" "));
	}
	assert.equal(parseArgv(["wait", "--text", "--timeout", "120000"]).evalTimeoutMs, 120_000);
	assert.equal(
		parseArgv(["wait", "--", "--text", "Ready", "--timeout", "120000"]).evalTimeoutMs,
		120_000,
	);
	assert.equal(parseArgv(["wait", "--text", "--session", "foo"]).explicitSession, "foo");
});

await it("rejects inline wait timeouts unless upstream consumes them as a predicate operand", () => {
	const timeout = "--timeout=90000";
	for (const [args, expected] of [
		[[timeout, "1"], timeout],
		[["--state", timeout], timeout],
		[["--text", timeout], undefined],
		[["--text", "--text", timeout], timeout],
		[[timeout, "--text", timeout], timeout],
		[["--text", timeout, "--fn", "mutate()"], timeout],
		[["--text", "--fn", timeout], undefined],
		[["--url", "example", "--text", timeout], timeout],
	] as const) {
		const parsed = parseArgv(["wait", ...args]);
		assert.equal(parsed.unsupportedWaitTimeout, expected, args.join(" "));
		assert.equal(parsed.evalTimeoutMs, undefined, args.join(" "));
	}
});

await it("ignores wait-like operands of global flags, but not after --", () => {
	const timeout = "--timeout=90000";
	for (const flags of [
		["--restore"],
		[`--restore=${timeout}`],
		[`--observe=${timeout}`],
		["--headers", timeout],
		["--config", "--fn"],
		["--background", "false"],
	]) {
		const parsed = parseArgv(["wait", ...flags, "12"]);
		assert.equal(parsed.waitHasFn, false, flags.join(" "));
		assert.equal(parsed.unsupportedWaitTimeout, undefined, flags.join(" "));
		assert.equal(parsed.evalTimeoutMs, 12, flags.join(" "));
	}
	assert.equal(parseArgv(["wait", "--", "--headers", timeout]).unsupportedWaitTimeout, timeout);
});

await it("only derives non-wait timeouts for commands that use the wrapper timeout", () => {
	for (const args of [
		["read", "--timeout", "5000", "example.com"],
		["read", "example.com", "--timeout=5000"],
		["flow", "save", "login", "--timeout", "5000"],
		["flow", "run", "login", "--timeout=5000"],
		["webmcp", "result", "id", "--timeout", "5000"],
		["webmcp", "invoke", "tool", "--timeout=5000"],
	]) {
		assert.equal(parseArgv(args).evalTimeoutMs, 5_000, args.join(" "));
	}
	for (const args of [
		["eval", "--timeout", "5000", "1+1"],
		["eval", "-b", "--timeout=5000", "MSsx"],
		["flow", "list", "--timeout", "5000"],
		["webmcp", "list", "--timeout=5000"],
		["read", "--timeout", "nope", "example.com"],
		["--timeout", "5000", "read", "example.com"],
	]) {
		assert.equal(parseArgv(args).evalTimeoutMs, undefined, args.join(" "));
	}
});

await it("rejects overflowing durations and preserves a valid sleep if --timeout overflows", () => {
	const max = String(Number.MAX_SAFE_INTEGER);
	const overflow = String(Number.MAX_SAFE_INTEGER + 1);
	assert.equal(parseArgv(["wait", `+${max}`]).evalTimeoutMs, Number.MAX_SAFE_INTEGER);
	assert.equal(parseArgv(["wait", overflow]).evalTimeoutMs, undefined);
	assert.equal(parseArgv(["wait", "--timeout", overflow]).evalTimeoutMs, undefined);
	assert.equal(parseArgv(["wait", "15", "--timeout", overflow]).evalTimeoutMs, 15);
});

await it("adds watchdog headroom within the default floor and 615-second ceiling", () => {
	assert.equal(resolveWatchdogTimeoutMs(undefined, undefined), 60_000);
	assert.equal(resolveWatchdogTimeoutMs(undefined, 40_000), 60_000);
	assert.equal(resolveWatchdogTimeoutMs(undefined, 90_000), 105_000);
	const longWait = parseArgv(["wait", "700000"]).evalTimeoutMs;
	assert.equal(resolveWatchdogTimeoutMs(undefined, longWait), 615_000);
	assert.equal(resolveWatchdogTimeoutMs(25_000, longWait), 25_000);
});
