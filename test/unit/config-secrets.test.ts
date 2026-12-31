import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";
import {
	clearSecretCache,
	getSecretSourceState,
	isUncachedCommandSecret,
	resolveSecretValueAsync,
	secretCommandTiming,
} from "../../extensions/agent-browser/lib/config.js";

function recordChildProcesses(t: TestContext): ChildProcess[] {
	const children: ChildProcess[] = [];
	const spawns = channel("child_process");
	const record = (event: unknown): void => {
		if (
			typeof event === "object" &&
			event !== null &&
			"process" in event &&
			event.process instanceof ChildProcess
		) {
			children.push(event.process);
		}
	};
	spawns.subscribe(record);
	t.after(() => {
		spawns.unsubscribe(record);
	});
	return children;
}

afterEach(() => {
	clearSecretCache();
});

await describe("async secret resolution, caching, and abort safety", async () => {
	await it("resolves literal, $ENV, ${ENV}, !command with custom env, fallback, and reports env diagnostics", async () => {
		assert.equal(await resolveSecretValueAsync("raw-key", "EXA_API_KEY", {}), "raw-key");
		assert.equal(
			await resolveSecretValueAsync("$MY_KEY", "EXA_API_KEY", { MY_KEY: "from-env" }),
			"from-env",
		);
		assert.equal(
			await resolveSecretValueAsync("${MY_KEY}", "EXA_API_KEY", { MY_KEY: "from-braced-env" }),
			"from-braced-env",
		);
		assert.equal(await resolveSecretValueAsync("$MISSING_KEY", "EXA_API_KEY", {}), undefined);
		assert.equal(
			await resolveSecretValueAsync('!printf "%s" "$CUSTOM_INPUT"', "EXA_API_KEY", {
				...process.env,
				CUSTOM_INPUT: "secret-from-cmd",
			}),
			"secret-from-cmd",
		);
		assert.equal(
			await resolveSecretValueAsync(undefined, "EXA_API_KEY", { EXA_API_KEY: "fallback-key" }),
			"fallback-key",
		);

		const unsetState = getSecretSourceState("$MISSING_SECRET", "EXA_API_KEY", {});
		assert.equal(unsetState.resolved, false);
		assert.equal(unsetState.problem, "environment variable MISSING_SECRET is not set");

		const emptyState = getSecretSourceState("$EMPTY_SECRET", "EXA_API_KEY", {
			EMPTY_SECRET: "   ",
		});
		assert.equal(emptyState.resolved, false);
		assert.equal(emptyState.problem, "environment variable EMPTY_SECRET is empty");
	});

	await it("retries failed commands without caching, caches successes, and resets on clearSecretCache", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-secret-cache-"));
		const countLog = join(dir.path, "count.log");
		const env = { RESULT: "", LOG: countLog };
		const command = '!printf x >> "$LOG"; test -n "$RESULT" && printf %s "$RESULT"';

		assert.equal(isUncachedCommandSecret(command, env), true);
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), undefined);
		assert.equal(isUncachedCommandSecret(command, env), true);
		assert.deepEqual(getSecretSourceState(command, "KEY", env), {
			configured: true,
			resolved: false,
			source: "command",
			problem: "secret command failed or returned empty output",
		});

		env.RESULT = "recovered";
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "recovered");
		assert.equal(isUncachedCommandSecret(command, env), false);
		assert.deepEqual(getSecretSourceState(command, "KEY", env), {
			configured: true,
			resolved: true,
			source: "command",
		});

		env.RESULT = "changed";
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "recovered");
		assert.equal(readFileSync(countLog, "utf8"), "xx");

		clearSecretCache();
		assert.equal(isUncachedCommandSecret(command, env), true);
		assert.equal(await resolveSecretValueAsync(command, "KEY", env), "changed");
	});

	await it("deduplicates concurrent callers sharing an env while isolating distinct envs", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-secret-flight-"));
		const sharedEnv = { LOG: join(dir.path, "attempts") };
		const runShared = () =>
			resolveSecretValueAsync('!printf x >> "$LOG"; printf ok', "KEY", sharedEnv);
		assert.deepEqual(await Promise.all([runShared(), runShared(), runShared(), runShared()]), [
			"ok",
			"ok",
			"ok",
			"ok",
		]);
		assert.equal(readFileSync(sharedEnv.LOG, "utf8"), "x");

		const empty = { RESULT: " " };
		const command = '!printf %s "$RESULT"';
		assert.deepEqual(
			await Promise.all([
				resolveSecretValueAsync(command, "KEY", empty),
				resolveSecretValueAsync(command, "KEY", { RESULT: "other" }),
			]),
			[undefined, "other"],
		);
		empty.RESULT = "retry";
		assert.equal(await resolveSecretValueAsync(command, "KEY", empty), "retry");
	});

	await it("rejects pre-aborted commands without spawning and closes stdin for immediate EOF", async (t) => {
		const children = recordChildProcesses(t);
		await assert.rejects(resolveSecretValueAsync("!printf ok", "KEY", {}, AbortSignal.abort()), {
			name: "AbortError",
		});
		assert.equal(children.length, 0);

		const started = performance.now();
		assert.equal(
			await resolveSecretValueAsync("!read -r ignored || printf eof-secret", "KEY", {}),
			"eof-secret",
		);
		assert.ok(performance.now() - started < 2_000);
	});

	await it("keeps a shared command alive when one waiter aborts and kills it on the last abort", async (t) => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-secret-abort-"));
		const env = { LOG: join(dir.path, "attempts") };
		const sharedCmd = '!printf x >> "$LOG"; printf ok';
		const oneAbort = new AbortController();
		const first = resolveSecretValueAsync(sharedCmd, "KEY", env, oneAbort.signal);
		const second = resolveSecretValueAsync(sharedCmd, "KEY", env);
		oneAbort.abort();
		await assert.rejects(first, /Secret resolution aborted/u);
		assert.equal(await second, "ok");
		assert.equal(await resolveSecretValueAsync(sharedCmd, "KEY", env), "ok");
		assert.equal(readFileSync(env.LOG, "utf8"), "x");

		const children = recordChildProcesses(t);
		const waitEnv = { WAIT: "yes" };
		const waitCmd = '!if [ "$WAIT" = yes ]; then exec sleep 5; else printf retry; fi';
		const c1 = new AbortController();
		const c2 = new AbortController();
		const a = resolveSecretValueAsync(waitCmd, "KEY", waitEnv, c1.signal);
		const b = resolveSecretValueAsync(waitCmd, "KEY", waitEnv, c2.signal);
		assert.equal(children.length, 1);
		const [child] = children;
		assert.ok(child);
		const exited = new Promise<NodeJS.Signals | null>((resolve) => {
			child.once("exit", (_code, signal) => resolve(signal));
		});
		c1.abort();
		assert.equal(child.killed, false);
		c2.abort();
		waitEnv.WAIT = "no";
		const retry = resolveSecretValueAsync(waitCmd, "KEY", waitEnv);
		await assert.rejects(a, /Secret resolution aborted/u);
		await assert.rejects(b, /Secret resolution aborted/u);
		assert.equal(await retry, "retry");
		assert.equal(await exited, "SIGTERM");
	});

	await it("tolerates >1 MiB stderr, aborts >1 MiB stdout, and settles unresponsive helpers at deadline", async (t) => {
		const noisyStderr = `!${JSON.stringify(process.execPath)} -e 'process.stderr.write("e".repeat(1_200_000)); process.stdout.write("noisy-secret")'`;
		assert.equal(await resolveSecretValueAsync(noisyStderr, "EXA_API_KEY", {}), "noisy-secret");

		const started = performance.now();
		const overflowStdout = `!${JSON.stringify(process.execPath)} -e 'const chunk = Buffer.alloc(65536, 97); for (let i = 0; i < 32; i++) process.stdout.write(chunk); setTimeout(() => {}, 5000);'`;
		assert.equal(await resolveSecretValueAsync(overflowStdout, "EXA_API_KEY", {}), undefined);
		assert.ok(
			performance.now() - started < 2_000,
			"stdout maxBuffer overflow must terminate promptly",
		);

		if (process.platform !== "win32") {
			t.mock.property(secretCommandTiming, "timeoutMs", 200);
			const termStarted = performance.now();
			const termIgnored = `!${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 1_500);'`;
			assert.equal(await resolveSecretValueAsync(termIgnored, "EXA_API_KEY", {}), undefined);
			assert.ok(performance.now() - termStarted < 1_000);

			const bgStarted = performance.now();
			assert.equal(
				await resolveSecretValueAsync("!sleep 1.5 & printf secret", "EXA_API_KEY", {}),
				undefined,
			);
			assert.ok(performance.now() - bgStarted < 1_000);
		}
	});
});
