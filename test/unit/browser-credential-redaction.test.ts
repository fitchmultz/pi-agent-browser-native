import assert from "node:assert/strict";
import { it } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import { redactArgv, redactUrl, redactValue } from "../../src/portable/redact.js";

await it("redacts credentials and sensitive query values without removing ordinary parameters", () => {
	const url = redactUrl("https://alice:hunter2@example.com/cb?code=secret123&page=2&token=abc");
	assert.doesNotMatch(url, /hunter2|secret123|token=abc/u);
	assert.match(url, /page=2/u);
});

await it("redacts sensitive cookies, nested credentials, and URLs while keeping public fields", () => {
	assert.deepEqual(
		redactValue({
			title: "Dashboard",
			session: "pi-root-abc",
			password: "my-password",
			cookies: [
				{
					name: "sid",
					value: "raw-cookie",
					token: "private",
					url: "https://example.com/cb?access_token=tok123&ok=1",
					domain: "example.com",
				},
			],
		}),
		{
			title: "Dashboard",
			session: "pi-root-abc",
			password: "[REDACTED]",
			cookies: [
				{
					name: "sid",
					value: "[REDACTED]",
					token: "[REDACTED]",
					url: "https://example.com/cb?access_token=%5BREDACTED%5D&ok=1",
					domain: "example.com",
				},
			],
		},
	);
	assert.deepEqual(
		redactArgv(["cookies", "set", "sid", "raw-cookie", "--password", "my-password"]),
		["cookies", "set", "sid", "[REDACTED]", "--password", "[REDACTED]"],
	);
});

await it("routes WebDriver connections directly without leaking connection capabilities", () => {
	const capabilities = '{"browserName":"firefox","vendor:options":{"key":"private"}}';
	for (const flags of [["--capabilities", capabilities], [`--capabilities=${capabilities}`]]) {
		const args = [...flags, "connect", "http://localhost:4444"];
		const parsed = parseArgv(args);
		assert.equal(parsed.command, "connect");
		assert.equal(parsed.bypassesSharedHost, true);
		assert.doesNotMatch(redactArgv(args).join(" "), /private/u);
	}
});

await it("redacts CDP headers in inline and separate forms without disrupting the wait command", () => {
	const headers = '{"Authorization":"Bearer inline-secret"}';
	const wait = ["wait", "--text", "Ready", "--timeout", "120000"];
	for (const [flags, redacted] of [
		[[`--cdp-headers=${headers}`], ["--cdp-headers=[REDACTED]"]],
		[
			["--cdp-headers", headers],
			["--cdp-headers", "[REDACTED]"],
		],
	] as const) {
		const args = [...flags, ...wait];
		const parsed = parseArgv(args);
		assert.equal(parsed.command, "wait");
		assert.equal(parsed.bypassesSharedHost, true);
		assert.equal(parsed.evalTimeoutMs, 120_000);
		assert.deepEqual(redactArgv(args), [...redacted, ...wait]);
	}
});
