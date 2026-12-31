import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as context,
	awaitWithContext,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import type {
	MachineProcess,
	MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { machineCapabilities } from "../../roam/machine.ts";
import { fixture, machines, Remote } from "../roam-plugin-fixtures.ts";

await test("the machine bridge decodes split output, closes stdin, and binds cleanup separately", async (t) => {
	const dir = await fixture(t);
	const env = new sdk.NodeExecutionEnv({ cwd: dir });
	const sent: string[] = [];
	const commands: string[][] = [];
	const signal = new AbortController();
	const caller = withAbortSignal(signal.signal, context);
	const starter: MachineProcessStarter = {
		start: async (target, options) => {
			assert.equal(target, env);
			commands.push([...options.argv]);
			const bytes = new TextEncoder().encode("héllo");
			options.onStdout(bytes.subarray(0, 2));
			options.onStdout(bytes.subarray(2));
			options.onStderr?.(new TextEncoder().encode("note"));
			return {
				write: (value) => sent.push(String(value)),
				closeStdin: () => sent.push("EOF"),
				close: () => sent.push("closed"),
				exited: Promise.resolve(4),
			};
		},
	};
	const caps = await machineCapabilities(env, caller, starter, {
		fetch: (target, ctx) => async (input) => {
			assert.equal(target, env);
			ctx.abortSignal?.throwIfAborted();
			return Response.json({ url: input instanceof Request ? input.url : String(input) });
		},
	});
	assert.ok(caps.processRunner?.supportsStdin === true && caps.fetcher && caps.cleanupFetcher);
	const options = {
		argv: ["agent-browser", "batch"],
		cwd: "",
		stdin: "[]",
		timeoutMs: 1000,
		signal: signal.signal,
	};
	assert.deepEqual(await caps.processRunner.run(env, options, caller), {
		stdout: "héllo",
		stderr: "note",
		exitCode: 4,
		timedOut: false,
		aborted: false,
	});
	assert.deepEqual(sent, ["[]", "EOF"]);
	assert.deepEqual(commands[0], options.argv);
	const cwd = join(dir, "spaces; $HOME 'quoted'");
	await caps.processRunner.run(env, { ...options, cwd }, caller);
	assert.deepEqual(commands[1]?.slice(-3), [cwd, ...options.argv]);
	await assert.rejects(
		caps.processRunner.run(env, { ...options, cwd: "C:\\some & %where%" }, caller),
		/working folder on Windows/u,
	);
	assert.equal(commands.length, 2);
	await caps.processRunner.run(env, { ...options, cwd: "-" }, caller);
	assert.equal(commands[2]?.[4], "./-");
	const url = "http://127.0.0.1:9222/json/version";
	assert.deepEqual(await (await caps.fetcher(url)).json(), { url });
	signal.abort();
	const cleanup = { argv: ["agent-browser", "close"], cwd: dir, timeoutMs: 1000 };
	assert.equal((await caps.processRunner.run(env, cleanup, caller)).aborted, true);
	assert.equal(commands.length, 3);
	assert.ok(caps.cleanupRunner);
	assert.equal((await caps.cleanupRunner.run(env, cleanup, context)).aborted, false);
	assert.deepEqual(commands[3], cleanup.argv);
	await assert.rejects(caps.fetcher(url), { name: "AbortError" });
	assert.equal((await caps.cleanupFetcher(url)).ok, true);
});

await test("the machine bridge tolerates missing home and reports startup, write, and connection failures", async (t) => {
	const dir = await fixture(t);
	const env = new Remote({ cwd: dir });
	t.mock.method(env, "absolutePath", async () => ({ ok: false, error: new Error("no home") }));
	const options = { argv: ["agent-browser", "snapshot"], cwd: dir, stdin: "[]", timeoutMs: 1000 };
	const exited = Promise.withResolvers<number>();
	let closed = 0;
	const normal = {
		write: () => {},
		closeStdin: () => {},
		close: () => {
			closed++;
		},
		exited: Promise.resolve(0),
	};
	const failures: readonly [string, MachineProcessStarter["start"]][] = [
		[
			"could not spawn",
			async () => {
				throw new Error("could not spawn");
			},
		],
		[
			"stdin was closed",
			async () => ({
				...normal,
				exited: exited.promise,
				write: () => {
					throw new Error("stdin was closed");
				},
				close: () => {
					closed++;
					exited.reject(new Error("connection closed"));
				},
			}),
		],
		[
			"The browser process connection was lost.",
			async () => ({
				...normal,
				// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercise a non-Error transport rejection
				exited: Promise.reject("transport gone"),
			}),
		],
	];
	for (const [spawnError, start] of failures) {
		const { homeDir, processRunner } = await machineCapabilities(
			env,
			context,
			{ start },
			machines().fetches,
		);
		assert.equal(homeDir, undefined);
		assert.ok(processRunner);
		const result = await processRunner.run(env, options, context);
		assert.equal(result.spawnError, spawnError);
		assert.equal(result.exitCode, null);
	}
	assert.equal(closed, 2);
});

for (const reason of ["abort", "context cancellation", "timeout"] as const) {
	await test("machine process closes on " + reason, async (t) => {
		const dir = await fixture(t);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const abort = new AbortController();
		const caller =
			reason === "context cancellation" ? withAbortSignal(abort.signal, context) : context;
		let closed = 0;
		const caps = await machineCapabilities(
			env,
			caller,
			{
				start: async () => {
					// A real running process keeps the event loop alive; AbortSignal.timeout does not.
					const running = new AbortController();
					return {
						write: () => {},
						closeStdin: () => {
							if (reason !== "timeout") {
								abort.abort();
							}
						},
						close: () => {
							closed++;
							running.abort();
						},
						exited: delay(1000, 0, { signal: running.signal }),
					};
				},
			},
			machines().fetches,
		);
		assert.ok(caps.processRunner);
		const options = {
			argv: ["agent-browser", "snapshot"],
			cwd: dir,
			timeoutMs: reason === "timeout" ? 20 : 1000,
		};
		const run = reason === "context cancellation" ? options : { ...options, signal: abort.signal };
		const result = await caps.processRunner.run(env, run, caller);
		assert.equal(closed, 1);
		assert.equal(result.timedOut, reason === "timeout");
		assert.equal(result.aborted, reason !== "timeout");
		assert.equal(result.exitCode, null);
	});
}

await test(
	"a machine process that starts after cancellation is closed",
	{ timeout: 1000 },
	async (t) => {
		const dir = await fixture(t);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const abort = new AbortController();
		const starting = Promise.withResolvers<MachineProcess>();
		const closed = Promise.withResolvers<undefined>();
		const { processRunner } = await machineCapabilities(
			env,
			context,
			{ start: () => starting.promise },
			machines().fetches,
		);
		assert.ok(processRunner);
		const run = processRunner.run(
			env,
			{ argv: ["agent-browser", "snapshot"], cwd: dir, timeoutMs: 1000, signal: abort.signal },
			context,
		);
		abort.abort();
		const result = await run;
		assert.equal(result.aborted, true);
		assert.equal(result.exitCode, null);
		starting.resolve({
			write: () => assert.fail("late process received input"),
			closeStdin: () => assert.fail("late process closed stdin"),
			close: () => closed.resolve(undefined),
			exited: Promise.resolve(0),
		});
		await awaitWithContext(closed.promise, withAbortSignal(t.signal, context));
	},
);
