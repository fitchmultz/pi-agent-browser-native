import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import {
	BACKGROUND_CONTEXT as context,
	awaitWithContext,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import * as durable from "../../dist/durable/index.js";
import { DEFAULTS } from "../../roam/contract.ts";
import { forTranscript } from "../../roam/worker.ts";
import { fixture, session } from "../roam-plugin-fixtures.ts";
import { invoke, loadedWorker, withBrowser } from "./roam-worker-test-support.ts";

await test("search rechecks settings after machine configuration and only reads secret stdout", async (t) => {
	await withBrowser(t, DEFAULTS, async ({ thing, store, held, objects, ctx }) => {
		const { start, dir, config, machine } = await loadedWorker(t);
		const sentKeys: (string | null)[] = [];
		const fetch = machine.fetches.fetch.bind(machine.fetches);
		t.mock.method(machine.fetches, "fetch", (...args: Parameters<typeof fetch>) => {
			const send = fetch(...args);
			return async (...[input, init]: Parameters<typeof send>) => {
				const headers = new Headers(
					init?.headers ?? (input instanceof Request ? input.headers : undefined),
				);
				sentKeys.push(headers.get("x-api-key"));
				return send(input, init);
			};
		});
		const worker = await start();
		const part = await worker.browser();
		const give = () => part([held], objects);
		await give().ready?.(ctx);
		const comparison = durable.createAgentBrowserDurableExtension({
			sessionId: session,
			webSearch: { enabled: true },
		});
		try {
			for (const tool of comparison.tools) {
				const actual = give().tools?.find((item) => item.name === tool.name);
				assert.ok(actual && typeof actual.subject === "function");
				assert.deepEqual(
					[
						actual.description,
						actual.parameters,
						actual.structuredOutputSchema,
						actual.executionMode,
					],
					[tool.description, tool.parameters, tool.structuredOutputSchema, tool.executionMode],
				);
				const sample =
					tool.name === "agent_browser"
						? { args: ["open", "https://example.org/guide"] }
						: { query: "pi roam", provider: "exa" };
				assert.deepEqual(actual.subject(sample), tool.subject(sample));
			}
		} finally {
			await comparison.dispose();
		}
		const read = withTicks(held.ref, "use");
		assert.ok(read);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const project = join(dir, "project");
		await mkdir(project);
		const query = { query: "fixture" };
		const run = () => invoke(give(), env, "agent_browser_web_search", query, project);
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const readTextFile = env.readTextFile.bind(env);
		const gating = t.mock.method(
			env,
			"readTextFile",
			async (...[path, callContext]: Parameters<typeof env.readTextFile>) => {
				if (path === config) {
					entered.resolve(undefined);
					await release.promise;
				}
				return readTextFile(path, callContext);
			},
		);
		await writeFile(config, JSON.stringify({ webSearch: { exaApiKey: "!fixture" } }));
		const inFlight = run();
		try {
			await awaitWithContext(entered.promise, kit.within("remote config setup", ctx));
			await store.setSettings({ thing, change: { searchProvider: "off" } }, ctx);
			await until(
				read.searchProvider,
				(provider) => provider === "off",
				kit.within("search disabled", ctx),
			);
		} finally {
			release.resolve(undefined);
		}
		assert.match((await inFlight).output, /tool is no longer available/u);
		assert.deepEqual(machine.requests, []);
		gating.mock.restore();
		await store.setSettings({ thing, change: { searchProvider: "auto" } }, ctx);
		await until(
			read.searchProvider,
			(provider) => provider === "auto",
			kit.within("search restored", ctx),
		);
		delete process.env["EXA_API_KEY"];
		await store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx);
		await give().ready?.(ctx);
		for (const outcome of ["timeout", "aborted", "empty", "exit", "stdout"] as const) {
			const command = t.mock.method(
				env,
				"exec",
				async (...[_command, options, callContext]: Parameters<typeof env.exec>) => {
					assert.equal(options?.cwd, project);
					assert.equal(options.timeout, 10);
					if (outcome === "timeout" || outcome === "aborted") {
						return {
							ok: false,
							error: new ExecutionError(outcome, "private command detail"),
						} as const;
					}
					assert.ok(options.onOutput);
					Reflect.apply(options.onOutput, undefined, ["unattributed", callContext]);
					options.onOutput("private stderr", callContext, { stream: "stderr" });
					if (outcome === "stdout" || outcome === "exit") {
						options.onOutput("  fixture\n", callContext, { stream: "stdout" });
					}
					return { ok: true, value: { exitCode: outcome === "exit" ? 7 : 0 } } as const;
				},
			);
			try {
				const result = await run();
				assert.equal(command.mock.callCount(), 1);
				assert.doesNotMatch(result.output, /unattributed|private stderr|private command detail/u);
				if (outcome === "stdout") {
					assert.match(result.output, /Search fixture/u);
					assert.match(result.prompt ?? "", /agent_browser_web_search/u);
					assert.doesNotMatch(result.prompt ?? "", /agent_browser\b/u);
					assert.equal(machine.requests.length, 1);
				} else {
					assert.match(result.output, /secret command/u);
					assert.deepEqual(machine.requests, []);
				}
			} finally {
				command.mock.restore();
			}
		}
		await writeFile(config, JSON.stringify({ webSearch: { enabled: false } }));
		assert.match((await run()).output, /isn’t set up/u);
		assert.deepEqual(sentKeys, ["fixture"]);
	});
});

await test("search transcript keeps usable notices and preserves the truncation flag only for spilled results", async (t) => {
	const dir = await fixture(t);
	const notices = ["Notice one", 7];
	const search = forTranscript({
		output: [],
		isError: false,
		structuredOutput: {
			synthesis: "Summary",
			results: [{ url: "https://example.org/page", title: "Guide" }],
			notices,
			outputPath: "/tmp/full.txt",
		},
	});
	assert.deepEqual(search.details, {
		synthesis: "Summary",
		notices: ["Notice one"],
		outputPath: "/tmp/full.txt",
		results: [{ url: "https://example.org/page", title: "Guide" }],
	});
	const searchEnv = new sdk.NodeExecutionEnv({ cwd: dir });
	const largeSearch = forTranscript(
		await durable.executeEnvWebSearch(
			{ query: "oversized" },
			{
				env: searchEnv,
				config: { exaApiKey: "fixture" },
				context,
				fetcher: async () =>
					Response.json({
						results: [
							{ url: "https://example.org/kept", title: "Kept", summary: "short" },
							{ url: "https://example.org/huge", title: "Huge", summary: "x".repeat(80_000) },
						],
					}),
			},
		),
	);
	assert.ok(durable.isRecord(largeSearch.details));
	assert.equal(largeSearch.details["truncated"], true);
	assert.ok(
		typeof largeSearch.details["outputPath"] === "string" &&
			largeSearch.details["outputPath"].length > 0,
	);
	const spilled = largeSearch.details["outputPath"];
	t.after(() => rm(spilled, { force: true }));
	const smallSearch = forTranscript(
		await durable.executeEnvWebSearch(
			{ query: "compact" },
			{
				env: searchEnv,
				config: { exaApiKey: "fixture" },
				context,
				fetcher: async () =>
					Response.json({
						results: [{ url: "https://example.org/kept", title: "Kept", summary: "short" }],
					}),
			},
		),
	);
	assert.ok(durable.isRecord(smallSearch.details));
	assert.equal(smallSearch.details["truncated"], undefined);
});
