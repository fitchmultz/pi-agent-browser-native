import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { compile } from "@earendil-works/pi-schema";
import * as adapter from "../../src/durable/index.js";
import { resetBraveRateLimiter } from "../../src/portable/brave.js";
import { createFixtures, plain, Remote, runtime, success } from "../durable-adapter-fixtures.js";
import { Local } from "./durable-adapter-local-fixture.js";

await describe("Durable web search", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

	await test("nested search subjects keep the truncation flag and only whole spill paths that fit", () => {
		const args = { query: 'browser "docs" '.repeat(100), provider: "exa" };
		const outputPath = `/tmp/${"x".repeat(241)}.txt`;
		const subject = adapter.searchSubject(args, {
			structuredOutput: undefined,
			details: { truncated: true, outputPath },
		});
		assert.equal(subject["truncated"], true);
		assert.equal(subject["outputPath"], outputPath);
		assert.ok(typeof subject["query"] === "string");
		assert.match(subject["query"], /^browser "docs"/u);
		assert.ok(JSON.stringify(subject).length <= 950);

		const longPath = adapter.searchSubject(args, {
			structuredOutput: undefined,
			details: { truncated: true, outputPath: "/tmp/" + "x".repeat(1000) },
		});
		assert.equal(longPath["truncated"], true);
		assert.equal(longPath["outputPath"], undefined);
	});

	await test("live search checks only the trusted directory, validates parameters, and never resolves the wrong command", async (t) => {
		const env = new Local(await temp(t));
		const home = join(env.cwd, "home");
		const suffix = ".pi/config/pi-agent-browser-native";
		const project = join(env.cwd, suffix);
		await mkdir(project, { recursive: true });
		const file = join(project, "config.json");
		await writeFile(
			file,
			JSON.stringify({ webSearch: { exaApiKey: "!get-exa", braveApiKey: "!get-brave" } }),
		);
		const commands: string[] = [];
		let requests = 0;
		const fetcher: adapter.BrowserFetcher = async (_input, init) => {
			requests++;
			assert.equal(new Headers(init?.headers).get("x-api-key"), "test-exa");
			return Response.json({
				output: { content: "answer", grounding: [{ url: "https://example.org" }] },
				results: [
					{ title: "\u001b[31mTitle\u001b[0m", url: "https://example.org", highlights: ["result"] },
				],
			});
		};
		const options = {
			sessionId: "search",
			homeDir: home,
			trust: (cwd: string) => cwd === env.cwd,
			fetcher,
			runSecretCommand: async (command: string) => {
				commands.push(command);
				return "test-exa";
			},
		};
		const ext = await adapter.createAgentBrowserDurableExtensionForEnv(
			env,
			env.cwd,
			options,
			context,
		);
		t.after(() => ext.dispose());
		assert.equal(ext.tools.length, 2);
		assert.deepEqual(commands, []);
		assert.equal(await ext.runtime.hasWebSearchProvider(env, home, {}, context), false);
		const untrusted = await adapter.createAgentBrowserDurableExtensionForEnv(
			env,
			env.cwd,
			{ ...options, trust: false },
			context,
		);
		t.after(() => untrusted.dispose());
		assert.equal(untrusted.tools.length, 1);
		const tool = ext.tools[1];
		assert.ok(tool);
		const search = await tool.execute(
			{ query: "question", searchType: "deep" },
			env.context.api,
			context,
		);
		assert.equal(success(search)["provider"], "exa");
		assert.equal(
			compile(adapter.WEB_SEARCH_TOOL_OUTPUT_SCHEMA).validate(search.structuredOutput).ok,
			true,
		);
		assert.doesNotMatch(plain(search), /\x1b/u);
		assert.deepEqual(commands, ["get-exa"]);
		const mixed = await tool.execute(
			{ query: "question", provider: "brave", searchType: "deep" },
			env.context.api,
			context,
		);
		assert.ok(mixed.isError);
		assert.equal(requests, 1);
		await writeFile(file, JSON.stringify({ webSearch: { enabled: false, exaApiKey: "test" } }));
		assert.match(
			plain(await tool.execute({ query: "question" }, env.context.api, context)),
			/disabled/u,
		);
		assert.deepEqual(commands, ["get-exa"]);
		assert.equal(ext.getLogicalState()?.surfaceGating?.searchVisible, false);
		await mkdir(join(home, suffix), { recursive: true });
		await writeFile(
			join(home, suffix, "config.json"),
			JSON.stringify({ webSearch: { exaApiKey: "$SECRET" } }),
		);
		const override = join(env.cwd, "override.json");
		await writeFile(
			override,
			JSON.stringify({ webSearch: { preferredProvider: "brave", braveApiKey: "$BRAVE" } }),
		);
		const configured = await adapter.createAgentBrowserDurableExtensionForEnv(
			env,
			env.cwd,
			{
				...options,
				trust: false,
				env: { SECRET: "test-exa", BRAVE: "brave", PI_AGENT_BROWSER_CONFIG: override },
			},
			context,
		);
		t.after(() => configured.dispose());
		assert.equal(configured.tools.length, 2);
		assert.equal(
			await configured.runtime.hasWebSearchProvider(
				env,
				env.cwd,
				{ envVars: { SECRET: "test-exa", BRAVE: undefined, PI_AGENT_BROWSER_CONFIG: undefined } },
				context,
			),
			true,
		);
	});

	await test("only Brave waits for the next request slot", async (t) => {
		resetBraveRateLimiter();
		t.after(resetBraveRateLimiter);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		t.mock.method(performance, "now", () => 0);
		const calls: string[] = [];
		const search = (provider: "brave" | "exa") =>
			adapter.executeEnvWebSearch(
				{ query: "q", provider },
				{
					config: { braveApiKey: "b", exaApiKey: "e" },
					fetcher: async (input) => {
						calls.push(new URL(input instanceof Request ? input.url : input).hostname);
						return Response.json({ web: { results: [] }, results: [] });
					},
				},
			);
		assert.equal(success(await search("brave"))["provider"], "brave");
		const queued = search("brave");
		await setImmediate();
		assert.equal(success(await search("exa"))["provider"], "exa");
		t.mock.timers.tick(1099);
		await setImmediate();
		assert.deepEqual(calls, ["api.search.brave.com", "api.exa.ai"]);
		t.mock.timers.tick(1);
		assert.equal(success(await queued)["provider"], "brave");
	});

	await test("HTTP errors after dispatch do not retry another provider or expose response bodies", async () => {
		const calls: string[] = [];
		const reply = await adapter.executeEnvWebSearch(
			{ query: "question" },
			{
				config: { preferredProvider: "exa", braveApiKey: "b", exaApiKey: "e" },
				fetcher: async (input) => {
					calls.push(new URL(input instanceof Request ? input.url : input).hostname);
					return new Response("private error body", { status: 429 });
				},
			},
		);
		assert.equal(reply.isError, true);
		assert.match(plain(reply), /429/u);
		assert.doesNotMatch(plain(reply), /private/u);
		assert.deepEqual(calls, ["api.exa.ai"]);
	});

	await test("bounded search spills preserve successful structured results even on unwritable targets", async (t) => {
		const env = new NodeExecutionEnv({ cwd: await temp(t) });
		const fetcher: adapter.BrowserFetcher = async () =>
			Response.json({
				results: [
					{ url: "https://example.org", title: "first", summary: "kept" },
					{ url: "https://example.com", summary: "x".repeat(80000) },
				],
			});
		const config = { exaApiKey: "test" };
		const call = () =>
			adapter.executeEnvWebSearch({ query: "test" }, { env, config, fetcher, context });
		const response = await call();
		const data = success(response);
		const outputPath = data["outputPath"];
		assert.ok(typeof outputPath === "string");
		t.after(() => rm(outputPath, { force: true }));
		assert.ok((await readFile(outputPath, "utf8")).length > 80000);
		assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 51200);
		assert.equal(compile(adapter.WEB_SEARCH_TOOL_OUTPUT_SCHEMA).validate(data).ok, true);
		t.mock.method(env, "createTempFile", async () => ({
			ok: false,
			error: { message: "not writable" },
		}));
		const fallback = await call();
		assert.equal(success(fallback)["outputPath"], undefined);
		assert.match(plain(fallback), /Could not save/u);
		assert.match(JSON.stringify(fallback.structuredOutput), /kept/u);
	});

	await test("provider visibility honors both pre-aborted calls and cancellation during config resolution", async (t) => {
		const env = new Local(await temp(t));
		const reason = new Error("provider discovery cancelled");
		await assert.rejects(
			adapter.hasEnvWebSearchProvider(
				env,
				env.cwd,
				{ sessionId: "store", webSearch: false },
				{},
				{ abortSignal: AbortSignal.abort(reason) },
			),
			{ message: reason.message },
		);
		const abort = new AbortController();
		t.mock.method(env, "readTextFile", async () => {
			abort.abort(reason);
			return { ok: true as const, value: '{"webSearch":{"exaApiKey":"fixture"}}' };
		});
		await assert.rejects(
			adapter.hasEnvWebSearchProvider(
				env,
				env.cwd,
				{ sessionId: "store" },
				{},
				{ abortSignal: abort.signal },
			),
			{ message: reason.message },
		);
	});

	await test("dispose waits for in-flight web search to settle", { timeout: 5_000 }, async (t) => {
		const env = new Local(await temp(t));
		const entered = Promise.withResolvers<undefined>();
		const finish = Promise.withResolvers<undefined>();
		const r = runtime(t, {
			homeDir: env.cwd,
			webSearch: { enabled: true, exaApiKey: "test-exa" },
			fetcher: async () => {
				entered.resolve(undefined);
				await finish.promise;
				return Response.json({ results: [] });
			},
		});
		const search = r.executeWebSearch({ query: "question" }, env.context);
		await Promise.race([
			entered.promise,
			search.then((reply) => {
				throw new Error(`Search settled before fetch: ${plain(reply)}`);
			}),
		]);
		let disposed = false;
		const disposal = r.dispose().then(() => {
			disposed = true;
			return disposed;
		});
		try {
			await setImmediate();
			assert.equal(disposed, false);
		} finally {
			finish.resolve(undefined);
		}
		assert.equal(success(await search)["provider"], "exa");
		await disposal;
		assert.equal(disposed, true);
	});

	await test("config reads each path once at its highest precedence", async (t) => {
		const env = new Remote(await temp(t));
		const home = join(env.cwd, "home");
		const suffix = [".pi", "config", "pi-agent-browser-native"];
		for (const [dir, preferredProvider] of [
			[home, "exa"],
			[env.cwd, "brave"],
		] as const) {
			const directory = join(dir, ...suffix);
			await mkdir(directory, { recursive: true });
			await writeFile(
				join(directory, "config.json"),
				JSON.stringify({ webSearch: { preferredProvider } }),
			);
		}
		const global = join(home, ...suffix, "config.json");
		const project = join(env.cwd, ...suffix, "config.json");
		const reads: string[] = [];
		const read = env.readTextFile.bind(env);
		t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) => {
			reads.push(args[0]);
			return read(...args);
		});
		const config = await adapter.loadEnvConfig({
			env,
			homeDir: home,
			trust: true,
			envVars: { PI_AGENT_BROWSER_CONFIG: global },
		});
		assert.deepEqual(config.sources, [project, global]);
		assert.deepEqual(reads, [project, global]);
		assert.equal(config.webSearch.preferredProvider, "exa");
		reads.length = 0;
		assert.deepEqual(
			(await adapter.loadEnvConfig({ env, homeDir: env.cwd, trust: true })).sources,
			[project],
		);
		assert.deepEqual(reads, [project]);
	});

	await test("config loading propagates caller cancellation and host aborts", async (t) => {
		const env = new Remote(await temp(t));
		const read = t.mock.method(env, "readTextFile", async () => ({
			ok: false,
			error: { code: "aborted", message: "host cancelled config read" },
		}));
		const reason = new Error("caller cancelled config read");
		await assert.rejects(
			adapter.loadEnvConfig({
				env,
				homeDir: env.cwd,
				context: { ...context, abortSignal: AbortSignal.abort(reason) },
			}),
			reason,
		);
		assert.equal(read.mock.callCount(), 0);
		await assert.rejects(
			adapter.loadEnvConfig({ env, homeDir: env.cwd }),
			/host cancelled config read/u,
		);
	});

	await test("search reports malformed secrets and falls back only during automatic key resolution", async () => {
		const config = {
			exaApiKey: "!get-exa",
			braveApiKey: "test-brave",
			preferredProvider: "exa",
		} as const;
		const fetcher: adapter.BrowserFetcher = async (input, init) => {
			assert.equal(
				new URL(input instanceof Request ? input.url : input).hostname,
				"api.search.brave.com",
			);
			assert.equal(new Headers(init?.headers).get("x-subscription-token"), "test-brave");
			return Response.json({ web: { results: [] } });
		};
		const blank = await adapter.executeEnvWebSearch(
			{ query: "test" },
			{ config, fetcher, runSecretCommand: async () => "  \n" },
		);
		assert.equal(success(blank)["provider"], "brave");
		const runSecretCommand = async () => {
			throw new Error("secret command failed privately");
		};
		assert.equal(
			success(
				await adapter.executeEnvWebSearch(
					{ query: "test" },
					{
						config,
						fetcher,
						runSecretCommand,
					},
				),
			)["provider"],
			"brave",
		);
		const bothFail = await adapter.executeEnvWebSearch(
			{ query: "test" },
			{
				config: { ...config, braveApiKey: "!get-brave" },
				fetcher,
				runSecretCommand,
			},
		);
		assert.match(plain(bothFail), /Could not resolve EXA_API_KEY/u);
		assert.deepEqual(bothFail.details, { provider: "exa", resultCount: 0 });
		for (const exaApiKey of ["${BROKEN", "!"]) {
			const malformed = await adapter.executeEnvWebSearch(
				{ query: "test", provider: "exa" },
				{
					config: { ...config, exaApiKey },
					fetcher,
				},
			);
			assert.match(plain(malformed), /Malformed secret source/u);
		}
	});

	await test("search spill storage aborts retain inline results, while caller aborts cancel", async (t) => {
		const env = new Remote(await temp(t));
		const controller = new AbortController();
		let callerAborts = false;
		t.mock.method(env, "createTempFile", async () => {
			if (callerAborts) {
				controller.abort();
			}
			return { ok: false, error: { code: "aborted", message: "aborted while writing host file" } };
		});
		const fetcher: adapter.BrowserFetcher = async () =>
			Response.json({
				results: [{ url: "https://example.org", summary: "x".repeat(80_000) }],
			});
		const search = () =>
			adapter.executeEnvWebSearch(
				{ query: "test" },
				{
					env,
					config: { exaApiKey: "test" },
					fetcher,
					context: { ...context, abortSignal: controller.signal },
				},
			);
		const inline = await search();
		assert.equal(success(inline)["outputPath"], undefined);
		assert.match(plain(inline), /Could not save the full search output/u);
		callerAborts = true;
		assert.match(plain(await search()), /Search aborted/u);
	});
});
