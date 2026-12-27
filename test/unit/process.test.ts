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

await it("passes literal arguments and stdin directly to a native executable", async () => {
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

for (const { scenario, cancel, spill } of [
	{ scenario: "cancellation", cancel: true, spill: false },
	{ scenario: "spill failure during cancellation", cancel: true, spill: true },
	{ scenario: "spill failure", cancel: false, spill: true },
]) {
	await it(
		`waits for a CLI that ignores SIGTERM to exit before reporting ${scenario}`,
		{
			skip: process.platform === "win32",
		},
		async (t) => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-abort-"));
			const env = { ...process.env, PI_AGENT_BROWSER_BIN: process.execPath };
			if (spill) {
				const original = process.env.TMPDIR;
				process.env.TMPDIR = join(dir.path, "missing");
				t.after(() => {
					if (original === undefined) {
						delete process.env.TMPDIR;
					} else {
						process.env.TMPDIR = original;
					}
				});
			}
			const controller = new AbortController();
			const script = `
				const fs = require("node:fs");
				const write = () => process.stdout.write(${spill ? "Buffer.alloc(512 * 1024)" : '"SIGTERM"'});
				process.on("SIGTERM", write);
				setTimeout(() => process.exit(1), 10_000);
				fs.writeFileSync("pid", String(process.pid));
				fs.renameSync("pid", "ready");
				${cancel ? "" : "write();"}
			`;
			const pending = runAgentBrowser({
				args: ["-e", script],
				cwd: dir.path,
				env,
				signal: controller.signal,
			});
			const ready = join(dir.path, "ready");
			const deadline = AbortSignal.timeout(5_000);
			let result: RunProcessResult;
			try {
				while (!existsSync(ready)) {
					await sleep(10, undefined, { signal: deadline });
				}
			} finally {
				if (cancel) {
					controller.abort();
				}
				result = await pending;
			}
			const pid = Number(readFileSync(ready, "utf8"));
			try {
				assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			} catch (error) {
				process.kill(pid, "SIGKILL");
				throw error;
			}
			deadline.throwIfAborted();
			if (spill) {
				assert.match(result.spawnError ?? "", /ENOENT.*missing/u);
			} else {
				assert.equal(result.stdout, "SIGTERM");
			}
			assert.equal(result.exitCode, cancel ? 130 : 1);
			assert.equal(result.aborted, cancel);
			assert.equal(result.timedOut, false);
		},
	);
}

await it(
	"fails closed with no absolute agent-browser executable on Windows",
	{
		skip: process.platform !== "win32",
	},
	async () => {
		const result = await runAgentBrowser({ args: ["--version"], cwd: process.cwd(), env: {} });
		assert.equal(result.exitCode, 127);
		assert.match(result.spawnError ?? "", /agent-browser\.exe.*PI_AGENT_BROWSER_BIN/u);
	},
);
