import assert from "node:assert/strict";
import { it } from "node:test";
import { runAgentBrowser } from "../extensions/agent-browser/lib/process.js";

it(
	"reports how to configure the native executable when Windows PATH is empty",
	{ skip: process.platform !== "win32" },
	async () => {
		const result = await runAgentBrowser({ args: ["--version"], cwd: process.cwd(), env: {} });
		assert.equal(result.exitCode, 127);
		assert.match(result.spawnError ?? "", /agent-browser\.exe.*PI_AGENT_BROWSER_BIN/u);
	},
);
it("executes a native override with literal arguments and stdin", async () => {
	const args = ["", "a b", "a & b", 'a"b', "|", "%TEMP%"];
	const stdin = "line 1\nline 2";
	const script =
		"process.stdout.write(JSON.stringify([process.argv.slice(1), require('node:fs').readFileSync(0, 'utf8')]))";
	const result = await runAgentBrowser({
		args: ["-e", script, "--", ...args],
		cwd: process.cwd(),
		env: { ...process.env, PI_AGENT_BROWSER_BIN: process.execPath },
		stdin,
	});
	assert.equal(result.exitCode, 0, result.spawnError ?? result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), [args, stdin]);
});
