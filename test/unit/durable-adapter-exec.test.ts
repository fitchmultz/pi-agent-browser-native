import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type * as adapter from "../../src/durable/index.js";
import { exec as execTarget } from "../../src/env/browser-process.js";
import {
	argument,
	createFixtures,
	ok,
	plain,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";
import { Local } from "./durable-adapter-local-fixture.js";

await describe("Durable browser process execution", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

	const posixOnly = { skip: process.platform === "win32" };
	const evalStdin = {
		args: ["--session", "custom", "eval", "--stdin"],
		stdin: "const title = document.title;\ntitle",
	};

	await test(
		"generic ExecutionEnv.exec launches the CLI and honors the host’s stdin support",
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

	await test("fresh sessions reuse batch settings and isolate bypass namespaces while stateless args stay raw", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		const stdin = '[["wait","120000"],["get","title"]]';
		const batch = { args: ["batch", "--bail"], sessionMode: "fresh", stdin };
		const missing = await r.executeBrowser(batch, { api: { conversationId: 1 }, context });
		assert.match(plain(missing), /ExecutionEnv/u);
		success(await r.executeBrowser(batch, env.context));
		const call = env.calls[0];
		assert.equal(call?.stdin, stdin);
		assert.ok(call.timeoutMs >= 135000);
		assert.equal(call.env?.["AGENT_BROWSER_BACKGROUND"], "1");
		assert.equal(call.env["AGENT_BROWSER_IDLE_TIMEOUT_MS"], "300000");
		assert.ok(call.argv.includes("--json"));
		const session = argument(call.argv, "--session");
		env.response = () => ok({ active: true });
		success(await r.executeBrowser({ args: ["snapshot"], sessionMode: "fresh" }, env.context));
		assert.equal(argument(env.calls.at(-1)?.argv ?? [], "--session"), session);
		const namespaces = ["private", "work"];
		const sessions = new Set([session]);
		for (const namespace of namespaces) {
			const args = ["--namespace", namespace, "batch", "cookies set sid 'private value'"];
			const reply = await r.executeBrowser({ args, sessionMode: "fresh" }, env.context);
			success(reply);
			assert.match(JSON.stringify(reply.details), /cookies set sid \[REDACTED\]/u);
			const name = argument(env.calls.at(-1)?.argv ?? [], "--session");
			assert.match(name, /^pi-bypass-/u);
			sessions.add(name);
		}
		assert.equal(sessions.size, 3);
		for (const args of [["--version"], ["session", "list"]]) {
			success(await r.executeBrowser({ args }, env.context));
			assert.deepEqual(env.calls.at(-1)?.argv, ["agent-browser", ...args]);
		}
		await r.dispose();
		assert.deepEqual(
			env.calls
				.filter(({ argv }) => argv.includes("close") && argv.includes("--namespace"))
				.map(({ argv }) => argument(argv, "--namespace")),
			namespaces,
		);
	});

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
