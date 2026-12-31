import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, describe, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as context,
	createContextKey,
	withAbortSignal,
	withContextValue,
} from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type * as adapter from "../../src/durable/index.js";
import {
	exec as execTarget,
	requireStdin,
	withContextSignal,
} from "../../src/env/browser-process.js";
import { createFixtures, ok, plain, runtime } from "../durable-adapter-fixtures.js";

const posixOnly = { skip: process.platform === "win32" };
const evalStdin = {
	args: ["--session", "custom", "eval", "--stdin"],
	stdin: "const title = document.title;\ntitle",
};
const probeCommand = process.platform === "win32" ? "findstr" : "cat";

function isChordContext(candidate: adapter.DurableContext): candidate is typeof context {
	return "value" in candidate && typeof candidate.value === "function" && "telemetry" in candidate;
}

// Keep the real process and cwd checks, but model a client that discards the caller's input.
function dropStdin(t: TestContext, env: NodeExecutionEnv) {
	const exec = env.exec.bind(env);
	return t.mock.method(env, "exec", (...args: Parameters<typeof exec>) => {
		const [command, options, ctx] = args;
		if (options && "stdin" in options) {
			const { stdin: _stdin, ...rest } = options;
			return exec(command, rest, ctx);
		}
		return exec(...args);
	});
}

await describe("durable adapter execution env and stdin", async () => {
	let fixtures: Awaited<ReturnType<typeof createFixtures>> | undefined;
	const temp = (t: TestContext): Promise<string> => {
		assert.ok(fixtures !== undefined);
		return fixtures.temp(t);
	};

	beforeAll(async () => {
		fixtures = await createFixtures();
	});

	after(async () => {
		await fixtures?.cleanup();
		fixtures = undefined;
	});

	async function pipingEnv(t: TestContext) {
		const cwd = await temp(t);
		await writeFile(
			join(cwd, "agent-browser"),
			"process.stdout.write('received: '); process.stdin.pipe(process.stdout);",
		);
		const pipe: NonNullable<adapter.DurableExecutionEnv["exec"]> = async (argv, options) => {
			const [command, ...args] = argv[0] === "agent-browser" ? [process.execPath, ...argv] : argv;
			assert.ok(command !== undefined);
			const stdout = execFileSync(command, args, {
				cwd: options.cwd,
				env: options.env,
				encoding: "utf8",
				input: options.stdin,
				timeout: options.timeout * 1000,
			});
			return { ok: true, value: { exitCode: 0, stdout } };
		};
		const exec = t.mock.fn(pipe);
		const env = Object.assign(new NodeExecutionEnv({ cwd }), { exec });
		const r = runtime(t, { env: { PATH: cwd } });
		const api = { env, conversationId: 1 };
		return {
			env,
			exec,
			pipe,
			commands: () => exec.mock.calls.map(({ arguments: [argv] }) => argv[0]),
			run: (args: unknown = evalStdin, ctx: adapter.DurableContext = context) =>
				r.executeBrowser(args, { api, context: ctx }),
		};
	}

	await test(
		"generic ExecutionEnv.exec receives argv, timeout in seconds, stdout, and stderr channels",
		posixOnly,
		async (t) => {
			const cwd = await temp(t);
			const env = new NodeExecutionEnv({ cwd });
			const binary = join(cwd, "agent-browser");
			await writeFile(binary, '#!/bin/sh\nprintf "%s" "$AGENT_BROWSER_BACKGROUND:$*"\n/bin/cat\n', {
				mode: 0o700,
			});
			const r = runtime(t, { env: { PATH: cwd } });
			const output = await r.executeBrowser(
				{ args: ["--session", "custom", "get", "title"], timeoutMs: 1500 },
				{ api: { conversationId: 1, env }, context },
			);
			assert.equal(plain(output), "1:--json --session custom get title");
			const piped = await r.executeBrowser(evalStdin, {
				api: { conversationId: 1, env },
				context,
			});
			// Official Pi 1.12 drops stdin. Fitch Pi delivers it, so verify the actual CLI input.
			if (piped.isError && process.env["PI_COMPAT_HOST"] !== "fork") {
				assert.match(plain(piped), /ShellExecOptions\.stdin.*supportsStdin/u);
			} else {
				assert.equal(piped.isError, false, plain(piped));
				assert.ok(plain(piped).endsWith(evalStdin.stdin));
			}
		},
	);

	for (const remote of [false, true]) {
		await test(`a client dropping stdin ${remote ? "with an execStdin daemon" : "locally"} rejects before locks or launch`, async (t) => {
			const cwd = await temp(t);
			const env = new NodeExecutionEnv({ cwd });
			const info = t.mock.fn(async () => ({ features: ["listFiles", "execStdin"] }));
			if (remote) {
				Object.assign(env, { connection: { info } });
			}
			const exec = dropStdin(t, env);
			const createDir = t.mock.method(env, "createDir");
			const r = runtime(t, { profileRoot: cwd, env: { PATH: cwd } });
			for (let i = 0; i < 2; i++) {
				const reply = await r.executeBrowser(
					{ args: ["batch"], stdin: '[["get","title"]]' },
					{ api: { conversationId: 1, env }, context },
				);
				assert.ok(reply.isError);
				assert.match(plain(reply), /ShellExecOptions\.stdin.*supportsStdin/u);
			}
			assert.deepEqual(
				exec.mock.calls.map((call) => call.arguments[0]),
				[process.platform === "win32" ? ["findstr", "^"] : ["cat"]],
			);
			assert.equal(createDir.mock.callCount(), 0);
			assert.equal(info.mock.callCount(), remote ? 2 : 0);
		});
	}

	await test("ExecutionEnv pipes batch and multiline eval to the CLI after one live stdin probe", async (t) => {
		const { run, commands } = await pipingEnv(t);
		const batch = { args: ["--session", "custom", "batch"], stdin: '[["get","title"]]' };
		for (const input of [batch, evalStdin]) {
			const reply = await run(input);
			assert.equal(reply.isError, false, plain(reply));
			assert.equal(plain(reply), "received: " + input.stdin);
		}
		assert.deepEqual(commands(), [probeCommand, "agent-browser", "agent-browser"]);
	});

	await test(
		"two runtimes share one probe while the initiating caller cancels independently",
		{ timeout: 5_000 },
		async (t) => {
			const { env, exec, pipe, run, commands } = await pipingEnv(t);
			const entered = Promise.withResolvers<adapter.DurableContext>();
			const resume = Promise.withResolvers<boolean>();
			exec.mock.mockImplementationOnce(async (...args) => {
				entered.resolve(args[2]);
				await resume.promise;
				return pipe(...args);
			});
			const caller = new AbortController();
			const other = new AbortController();
			const key = createContextKey<string>("request");
			const ctx = withAbortSignal(caller.signal, withContextValue(key, "shared", context));
			const first = run(evalStdin, ctx);
			const probeContext = await entered.promise;
			const second = runtime(t).executeBrowser(evalStdin, {
				api: { env, conversationId: 2 },
				context: { abortSignal: other.signal },
			});
			try {
				await setImmediate();
				assert.deepEqual(commands(), [probeCommand]);
				assert.ok(isChordContext(probeContext));
				assert.equal(probeContext.value(key), "shared");
				assert.equal(probeContext.telemetry, ctx.telemetry);
				assert.equal(String(probeContext), String(ctx));
				assert.equal(probeContext.abortSignal, undefined);
				caller.abort(new Error("cancelled first call"));
				assert.equal(plain(await first), "cancelled first call");
			} finally {
				resume.resolve(true);
			}
			assert.equal(plain(await second), "received: " + evalStdin.stdin);
			assert.deepEqual(commands(), [probeCommand, "agent-browser"]);
			assert.equal(getEventListeners(caller.signal, "abort").length, 0);
			assert.equal(getEventListeners(other.signal, "abort").length, 0);

			const frozenEnv = await pipingEnv(t);
			const frozenCaller = new AbortController();
			const frozenCtx = Object.freeze({ abortSignal: frozenCaller.signal });
			let seenProbeSignal: AbortSignal | undefined = frozenCaller.signal;
			frozenEnv.exec.mock.mockImplementationOnce(async (...args) => {
				seenProbeSignal = args[2].abortSignal;
				return frozenEnv.pipe(...args);
			});
			assert.equal(
				plain(await frozenEnv.run(evalStdin, frozenCtx)),
				"received: " + evalStdin.stdin,
			);
			assert.equal(seenProbeSignal, undefined);
			assert.equal(getEventListeners(frozenCaller.signal, "abort").length, 0);
		},
	);

	await test("daemon stdin rechecks the live connection and probes the client once across reconnects", async (t) => {
		const { env, run, commands } = await pipingEnv(t);
		let info: { protocol: number; features?: string[] } = { protocol: 1 };
		const connection = { info: t.mock.fn(async () => info) };
		Object.assign(env, { connection });
		await run({ args: ["--version"] });
		assert.equal(connection.info.mock.callCount(), 0);
		const legacy = async () => {
			const reply = await run();
			assert.ok(reply.isError);
			assert.match(plain(reply), /execStdin.*supportsStdin/u);
		};
		await legacy();
		assert.deepEqual(commands(), ["agent-browser"]);
		info = { protocol: 1, features: ["listFiles", "execStdin"] };
		assert.equal(plain(await run()), "received: " + evalStdin.stdin);
		const checks = connection.info.mock.callCount();
		assert.equal(plain(await run()), "received: " + evalStdin.stdin);
		assert.ok(connection.info.mock.callCount() > checks);
		info = { protocol: 1, features: ["listFiles"] };
		await legacy();
		assert.deepEqual(commands(), ["agent-browser", probeCommand, "agent-browser", "agent-browser"]);
	});

	await test("daemon info propagates connection failures and cancellation instead of reporting missing stdin", async (t) => {
		const { env, run, commands } = await pipingEnv(t);
		const controller = new AbortController();
		let infoCalls = 0;
		let forwarded: AbortSignal | undefined;
		Object.assign(env, {
			connection: {
				async info(ctx?: AbortSignal) {
					infoCalls++;
					forwarded = ctx;
					assert.ok(ctx !== undefined);
					if (infoCalls > 1) {
						assert.notEqual(ctx, controller.signal);
						let observedAbort = false;
						ctx.addEventListener(
							"abort",
							() => {
								observedAbort = true;
							},
							{ once: true },
						);
						controller.abort(new Error("cancelled discovery"));
						assert.equal(ctx.aborted, true);
						assert.equal(observedAbort, true);
					}
					throw new Error("connection lost");
				},
			},
		});
		assert.equal(plain(await run()), "connection lost");
		assert.equal(
			plain(await run(evalStdin, { abortSignal: controller.signal })),
			"cancelled discovery",
		);
		assert.equal(forwarded?.aborted, true);
		assert.deepEqual(commands(), []);
	});

	await test("explicit stdin capabilities bypass discovery and a selected runner takes precedence", async (t) => {
		const { env, run, commands } = await pipingEnv(t);
		const info = t.mock.fn(async () => ({ protocol: 1 }));
		const explicit = Object.assign(env, { supportsStdin: false, connection: { info } });
		assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
		explicit.supportsStdin = true;
		assert.equal(plain(await run()), "received: " + evalStdin.stdin);
		const runner = { supportsStdin: false, run: t.mock.fn(async () => ok(null)) };
		const blocked = await runtime(t, { processRunner: runner }).executeBrowser(evalStdin, {
			api: { env, conversationId: 1 },
			context,
		});
		assert.match(plain(blocked), /selected process runner.*supportsStdin/u);
		assert.equal(runner.run.mock.callCount(), 0);
		assert.equal(info.mock.callCount(), 0);
		assert.deepEqual(commands(), ["agent-browser"]);
	});

	await test("stdin probe inherits the caller watchdog timeout and isolates shorter caller deadlines", async (t) => {
		const defaultProbe = await pipingEnv(t);
		assert.equal(plain(await defaultProbe.run()), "received: " + evalStdin.stdin);
		assert.equal(defaultProbe.exec.mock.calls[0]?.arguments[1].timeout, 60);

		const longBatch = await pipingEnv(t);
		const waitBatch = {
			args: ["--session", "custom", "batch", "--bail"],
			stdin: '[["wait","120000"],["get","title"]]',
		};
		assert.equal(plain(await longBatch.run(waitBatch)), "received: " + waitBatch.stdin);
		assert.ok((longBatch.exec.mock.calls[0]?.arguments[1].timeout ?? 0) >= 135);

		const shared = await pipingEnv(t);
		const entered = Promise.withResolvers<boolean>();
		const resume = Promise.withResolvers<boolean>();
		shared.exec.mock.mockImplementationOnce(async (...args) => {
			entered.resolve(true);
			const activeExec = setTimeout(() => undefined, 5_000);
			try {
				await resume.promise;
			} finally {
				clearTimeout(activeExec);
			}
			return shared.pipe(...args);
		});
		const machine = { env: shared.env, cwd: shared.env.cwd, context };
		const abortController = new AbortController();
		const abortReason = new Error("caller aborted before deadline");
		const abortWithShortDeadline = requireStdin(
			{ ...machine, context: { abortSignal: abortController.signal } },
			"aborted-first",
			5_000,
		);
		await entered.promise;
		const shortWait = requireStdin(machine, "short", 25);
		const defaultWait = requireStdin(machine, "default");
		abortController.abort(abortReason);
		await assert.rejects(abortWithShortDeadline, (error) => error === abortReason);
		assert.equal(getEventListeners(abortController.signal, "abort").length, 0);
		await assert.rejects(shortWait, /timed out.*supportsStdin/u);
		resume.resolve(true);
		await defaultWait;
		assert.deepEqual(shared.commands(), [probeCommand]);

		// Different watchdog budgets (135s vs 60s) must stay isolated in both arrival orders.
		for (const budgets of [
			[135_000, 60_000],
			[60_000, 135_000],
		] as const) {
			const isolated = await pipingEnv(t);
			const seenTimeouts: number[] = [];
			const gates = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
			const enteredGates = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
			let callIndex = 0;
			isolated.exec.mock.mockImplementation(async (...args) => {
				const idx = callIndex++;
				seenTimeouts.push(args[1].timeout);
				enteredGates[idx]?.resolve(true);
				await gates[idx]?.promise;
				return args[1].timeout === 60
					? { ok: false, error: { code: "timeout", message: "timed out" } }
					: isolated.pipe(...args);
			});
			const m = { env: isolated.env, cwd: isolated.env.cwd, context };
			const first = requireStdin(m, "a", budgets[0]);
			await enteredGates[0]?.promise;
			const second = requireStdin(m, "b", budgets[1]);
			await enteredGates[1]?.promise;
			assert.deepEqual(
				seenTimeouts,
				budgets.map((ms) => ms / 1000),
			);
			// Resolve the 60s probe as timed out first; the 135s probe must still succeed independently.
			const shortIdx = budgets[0] === 60_000 ? 0 : 1;
			const longIdx = 1 - shortIdx;
			gates[shortIdx]?.resolve(true);
			await assert.rejects(shortIdx === 0 ? first : second, /timed out.*supportsStdin/u);
			gates[longIdx]?.resolve(true);
			await (longIdx === 0 ? first : second);
		}
	});

	await test("aborts, timeouts, and a daemon rejecting stdin leave the probe retryable", async (t) => {
		const { exec, run, commands } = await pipingEnv(t);
		for (const [code, message, expected] of [
			["aborted", "cancelled", /abort/iu],
			["timeout", "timed out", /supportsStdin/u],
			[
				"spawn_error",
				"The pi-env daemon does not support exec stdin; update it",
				/update it.*supportsStdin/u,
			],
		] as const) {
			exec.mock.mockImplementationOnce(async () => ({ ok: false, error: { code, message } }));
			assert.match(plain(await run()), expected);
		}
		assert.equal(plain(await run()), "received: " + evalStdin.stdin);
		assert.deepEqual(commands(), [
			probeCommand,
			probeCommand,
			probeCommand,
			probeCommand,
			"agent-browser",
		]);
	});

	await test(
		"a missing cat falls back to a shell and caches both stdin delivery and empty EOF",
		posixOnly,
		async (t) => {
			for (const drop of [false, true]) {
				const { exec, pipe, run, commands } = await pipingEnv(t);
				exec.mock.mockImplementationOnce(async () => ({
					ok: false,
					error: { code: "spawn_error", message: "spawn cat ENOENT" },
				}));
				if (drop) {
					exec.mock.mockImplementationOnce(
						(argv, options, ctx) => pipe(argv, { ...options, stdin: "" }, ctx),
						1,
					);
					assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
					assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
					assert.deepEqual(commands(), ["cat", "/bin/sh"]);
				} else {
					assert.equal(plain(await run()), "received: " + evalStdin.stdin);
					assert.deepEqual(commands(), ["cat", "/bin/sh", "agent-browser"]);
				}
			}
		},
	);

	await test("Windows findstr exit 1 with empty output caches unsupported stdin", async (t) => {
		const { env, exec, run } = await pipingEnv(t);
		Object.assign(env, { os: "win32" });
		exec.mock.mockImplementation(async () => ({
			ok: true,
			value: { exitCode: 1, stdout: "", stderr: "" },
		}));
		assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
		assert.match(plain(await run()), /ShellExecOptions\.stdin.*supportsStdin/u);
		assert.deepEqual(
			exec.mock.calls.map((call) => call.arguments[0]),
			[["findstr", "^"]],
		);
	});

	await test("stdin probes use the target OS or resolve relative paths on the target", async (t) => {
		for (const [os, cwd, absolute, expected] of [
			["linux", "//tmp", "//tmp", ["cat"]],
			["linux", "C:\\work", "C:\\work", ["cat"]],
			[undefined, "//tmp", "//tmp", ["cat"]],
			[undefined, ".", "C:\\work", ["findstr", "^"]],
			[undefined, ".", "\\\\server\\share", ["findstr", "^"]],
		] as const) {
			const { env, exec, run } = await pipingEnv(t);
			Object.assign(env, { os, cwd });
			const resolve = t.mock.method(env, "absolutePath", async () => ({
				ok: true,
				value: absolute,
			}));
			exec.mock.mockImplementation(async () => ({ ok: true, value: { exitCode: 0, stdout: "" } }));
			assert.match(plain(await run()), /ShellExecOptions\.stdin/u);
			assert.deepEqual(
				exec.mock.calls.map((call) => call.arguments[0]),
				[expected],
			);
			assert.equal(resolve.mock.callCount(), os === undefined ? 1 : 0);
		}
	});

	await test("a deleted cwd reports the working directory error without retrying in a shell or caching", async (t) => {
		const cwd = await temp(t);
		const env = new NodeExecutionEnv({ cwd });
		const exec = dropStdin(t, env);
		const r = runtime(t, { env: { PATH: cwd } });
		await rm(cwd, { recursive: true });
		const run = () => r.executeBrowser(evalStdin, { api: { env, conversationId: 1 }, context });
		const error = plain(await run());
		assert.match(error, /Working directory does not exist/u);
		assert.doesNotMatch(error, /supportsStdin|BrowserProcessRunner|stdin probe/u);
		assert.equal(exec.mock.callCount(), 1);
		await mkdir(cwd);
		assert.match(plain(await run()), /ShellExecOptions\.stdin/u);
		assert.equal(exec.mock.callCount(), 2);
	});

	await test("context signal proxies flatten to their frozen Chord context and bind methods once", () => {
		const key = createContextKey<string>("value");
		const original = Object.freeze(withContextValue(key, "retained", context));
		const a = withContextSignal(original, new AbortController().signal);
		const b = withContextSignal(a, new AbortController().signal);
		assert.equal(Object.getPrototypeOf(b), original);
		assert.equal(withContextSignal(b, original.abortSignal), original);
		assert.ok(isChordContext(b));
		const bound: { readonly value: (k: typeof key) => string | undefined } = b;
		const boundValue = bound.value;
		assert.equal(bound.value, boundValue);
		assert.equal(boundValue(key), "retained");
		assert.equal(b.value(key), "retained");
	});

	await test(
		"stdin probes isolate missing working directories and report null abort reasons as cancellation",
		{ timeout: 5_000 },
		async (t) => {
			const { env, exec: shellExec, pipe } = await pipingEnv(t);
			const missing = join(env.cwd, "missing");
			const entered = Promise.withResolvers<undefined>();
			const resume = Promise.withResolvers<undefined>();
			shellExec.mock.mockImplementation(async (...args) => {
				if (args[1].cwd !== missing) {
					return pipe(...args);
				}
				entered.resolve(undefined);
				await resume.promise;
				return { ok: false, error: { code: "spawn", message: "missing probe cwd" } };
			});
			const abort = new AbortController();
			const failed = requireStdin(
				{ env, cwd: missing, context: { abortSignal: abort.signal } },
				"input",
			);
			await entered.promise;
			const good = requireStdin({ env, cwd: env.cwd, context }, "input");
			try {
				abort.abort(null);
				await assert.rejects(failed, {
					message: "The browser operation was aborted.",
					cause: null,
				});
			} finally {
				resume.resolve(undefined);
				await good;
			}
			assert.deepEqual(
				shellExec.mock.calls.map((call) => call.arguments[1].cwd),
				[missing, env.cwd],
			);
		},
	);

	await test("target exec retains streaming-only output and distinguishes aborts, timeouts, and spawn failures", async (t) => {
		const cwd = await temp(t);
		const env = new NodeExecutionEnv({ cwd });
		const run = () =>
			execTarget({ env, cwd: env.cwd, context }, { argv: ["tool"], cwd: env.cwd, timeoutMs: 1000 });
		const streamed: NonNullable<adapter.DurableExecutionEnv["exec"]> = async (_argv, opts, ctx) => {
			opts.onOutput("out", ctx, { stream: "stdout" });
			opts.onOutput("err", ctx, { stream: "stderr" });
			return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
		};
		Object.assign(env, { exec: streamed });
		assert.deepEqual(await run(), {
			stdout: "out",
			stderr: "err",
			exitCode: 0,
			aborted: false,
			timedOut: false,
		});
		for (const [code, message, aborted, timedOut] of [
			["AbortError", "cancelled", true, false],
			[undefined, "Aborted by host", true, false],
			["timeout", "deadline", false, true],
			["spawn", "Aborted startup script", false, false],
		] as const) {
			const shellExec: NonNullable<adapter.DurableExecutionEnv["exec"]> = async () => ({
				ok: false,
				error: { ...(code === undefined ? {} : { code }), message },
			});
			Object.assign(env, { exec: shellExec });
			assert.deepEqual(await run(), {
				stdout: "",
				stderr: "",
				exitCode: null,
				aborted,
				timedOut,
				...(aborted || timedOut ? {} : { spawnError: message }),
			});
		}
	});
});
