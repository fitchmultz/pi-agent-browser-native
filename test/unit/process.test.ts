import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	runAgentBrowser,
	type RunProcessResult,
} from "../../extensions/agent-browser/lib/process.js";
import { createIsolatedTestEnv } from "../helpers.js";

await it("passes literal arguments and stdin directly to a native executable", async () => {
	const args = ["", "a b", "a & b", 'a"b', "|", "%TEMP%"];
	const stdin = "line 1\nline 2";
	const script =
		"process.stdout.write(JSON.stringify([process.argv.slice(1), require('node:fs').readFileSync(0, 'utf8')]))";
	const result = await runAgentBrowser({
		args: ["-e", script, "--", ...args],
		cwd: process.cwd(),
		env: createIsolatedTestEnv({ PI_AGENT_BROWSER_BIN: process.execPath }),
		stdin,
	});
	assert.equal(result.exitCode, 0, result.spawnError ?? result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), [args, stdin]);
});

for (const { scenario, abort, timeout, captureFails, exitCode } of [
	{ scenario: "cancellation", abort: true, timeout: false, captureFails: false, exitCode: 130 },
	{ scenario: "timeout", abort: false, timeout: true, captureFails: false, exitCode: 124 },
	{ scenario: "capture failure", abort: false, timeout: false, captureFails: true, exitCode: 1 },
	{
		scenario: "capture failure during cancellation",
		abort: true,
		timeout: false,
		captureFails: true,
		exitCode: 130,
	},
]) {
	await it(
		`waits for a SIGTERM-resistant CLI to exit on ${scenario}`,
		{ skip: process.platform === "win32" },
		async (t) => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-process-exit-"));
			const env = createIsolatedTestEnv({ PI_AGENT_BROWSER_BIN: process.execPath });
			if (captureFails) {
				const original = process.env["TMPDIR"];
				process.env["TMPDIR"] = join(dir.path, "missing");
				t.after(() => {
					if (original === undefined) {
						delete process.env["TMPDIR"];
					} else {
						process.env["TMPDIR"] = original;
					}
				});
			}
			const controller = new AbortController();
			const script = `
const fs = require("node:fs");
const writeOutput = (done) => process.stdout.write(Buffer.alloc(300 * 1024, "a"), done);
process.on("SIGTERM", () => {
	fs.writeFileSync("terminated", "yes");
	${captureFails && abort ? "writeOutput();" : ""}
});
const ready = () => {
	fs.writeFileSync("pid", String(process.pid));
	fs.renameSync("pid", "ready");
};
${abort && !captureFails ? "writeOutput(ready);" : "ready();"}
${!abort ? "writeOutput();" : ""}
setTimeout(() => process.exit(1), 10_000);
`;
			const pending = runAgentBrowser({
				args: ["-e", script],
				cwd: dir.path,
				env,
				signal: controller.signal,
				timeoutMs: timeout ? 2_000 : 0,
				renderOverflow: () => assert.fail("must not render incomplete CLI output"),
			});
			const ready = join(dir.path, "ready");
			let result: RunProcessResult;
			if (abort) {
				const deadline = AbortSignal.timeout(5_000);
				try {
					while (!existsSync(ready)) {
						await sleep(10, undefined, { signal: deadline });
					}
				} finally {
					controller.abort();
					result = await pending;
				}
			} else {
				result = await pending;
			}
			const pid = Number(readFileSync(ready, "utf8"));
			assert.equal(readFileSync(join(dir.path, "terminated"), "utf8"), "yes");
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			assert.equal(result.exitCode, exitCode, result.spawnError);
			assert.equal(result.aborted, abort);
			assert.equal(result.timedOut, timeout);
			if (captureFails) {
				assert.match(result.spawnError ?? "", /ENOENT.*missing/u);
			} else {
				assert.equal(result.stdoutSpilled, true);
			}
		},
	);
}

await it("reports invalid launch inputs without starting the CLI and accepts a disabled timeout", async () => {
	const options = {
		args: ["-e", "process.stdout.write('ok')"],
		cwd: process.cwd(),
		env: createIsolatedTestEnv({ PI_AGENT_BROWSER_BIN: process.execPath }),
	};
	const nulResult = await runAgentBrowser({ ...options, args: [...options.args, "bad\0arg"] });
	assert.equal(nulResult.exitCode, 1);
	assert.equal(nulResult.timedOut, false);
	assert.equal(nulResult.aborted, false);
	assert.match(nulResult.spawnError ?? "", /null bytes/u);

	for (const timeoutMs of [-1, Number.NaN, 2_147_483_648]) {
		const result = await runAgentBrowser({ ...options, timeoutMs });
		assert.equal(result.exitCode, 1, `timeoutMs=${String(timeoutMs)}`);
		assert.match(result.spawnError ?? "", /Invalid timeoutMs/u);
	}

	const noWatchdog = await runAgentBrowser({ ...options, timeoutMs: 0 });
	assert.equal(noWatchdog.exitCode, 0);
	assert.equal(noWatchdog.stdout, "ok");
});

await it(
	"fails closed with no absolute agent-browser executable on Windows",
	{ skip: process.platform !== "win32" },
	async () => {
		const result = await runAgentBrowser({ args: ["--version"], cwd: process.cwd(), env: {} });
		assert.equal(result.exitCode, 127);
		assert.match(result.spawnError ?? "", /agent-browser\.exe.*PI_AGENT_BROWSER_BIN/u);
	},
);
