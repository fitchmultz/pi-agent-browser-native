import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { resetBraveRateLimiter } from "../../src/portable/brave.js";
import { buildExaPayload } from "../../src/portable/exa.js";
import { dedupeResults, normalizeResultUrl } from "../../src/portable/web-search-format.js";
import {
	createWebSearchTool,
	WebSearchParamsSchema,
	type WebSearchToolOptions,
} from "../../extensions/agent-browser/lib/web-search-tool.js";
import {
	closeServer,
	createTestExtensionHarness,
	createTestToolContext,
	expectRecord,
	getFirstText,
	listenOnLoopback,
	parseJsonRecord,
} from "../helpers.js";

const ISOLATED_GLOBAL_CONFIG = join(tmpdir(), "piab-missing-web-search-test-config.json");

function isolatedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		PI_AGENT_BROWSER_GLOBAL_CONFIG: ISOLATED_GLOBAL_CONFIG,
		PI_AGENT_BROWSER_CONFIG: "",
		...extra,
	};
}

nodeDescribe("Exa payload & URL deduplication", () => {
	nodeIt(
		"builds modern deep payload with free text synthesis, full highlights, and objective",
		() => {
			const payload = buildExaPayload({
				apiKey: "test-key",
				query: "Node 24 native TypeScript stripping",
				searchType: "deep",
				count: 5,
				objective: "focus on CLI flags and limitations",
				additionalQueries: ["node 24 type stripping flags"],
				includeDomains: ["nodejs.org"],
				freshness: "pm",
				country: "us",
				safesearch: "moderate",
			});

			assert.equal(payload.type, "deep");
			assert.deepEqual(payload.outputSchema, { type: "text" });
			assert.deepEqual(payload.additionalQueries, ["node 24 type stripping flags"]);
			assert.deepEqual(payload.includeDomains, ["nodejs.org"]);
			assert.equal(payload.userLocation, "US");
			assert.equal(payload.moderation, true);
			assert.equal(typeof payload.startPublishedDate, "string");
			assert.deepEqual(payload.contents, {
				highlights: {
					maxCharacters: 2000,
					query: "focus on CLI flags and limitations",
				},
			});
		},
	);

	nodeIt("omits outputSchema for auto/lite and when synthesize=false", () => {
		const autoPayload = buildExaPayload({
			apiKey: "k",
			query: "test",
			searchType: "auto",
			count: 3,
		});
		assert.equal(autoPayload.outputSchema, undefined);

		const noSynthDeep = buildExaPayload({
			apiKey: "k",
			query: "test",
			searchType: "deep",
			count: 3,
			synthesize: false,
		});
		assert.equal(noSynthDeep.outputSchema, undefined);
	});

	nodeIt("deduplicates URLs with normalized host, trailing slash, hash, and utm params", () => {
		assert.equal(
			normalizeResultUrl("https://DOCS.Example.com/guide/?utm_source=x&b=2&a=1#top"),
			"https://docs.example.com/guide?a=1&b=2",
		);
		const deduped = dedupeResults([
			{ title: "First", url: "https://example.com/a/", snippet: "one" },
			{ title: "Dup", url: "https://EXAMPLE.com/a?utm_medium=email#sec", snippet: "two" },
			{ title: "Distinct", url: "https://example.com/b", snippet: "three" },
		]);
		assert.deepEqual(
			deduped.map((d) => d.title),
			["First", "Distinct"],
		);
	});

	nodeIt(
		"uses compact string enum JSON Schema on WebSearchParamsSchema while preserving TypeBox + AJV validation and deep guidance",
		() => {
			const serialized = JSON.stringify(WebSearchParamsSchema);
			const bytes = Buffer.byteLength(serialized, "utf8");
			assert.ok(
				bytes < 1_650,
				`Expected compact WebSearchParamsSchema < 1650 bytes, got ${bytes} bytes`,
			);
			assert.equal(
				serialized.includes('"anyOf"'),
				false,
				"WebSearchParamsSchema must use compact string enum instead of verbose anyOf literal unions",
			);
			const parsedSchema = parseJsonRecord(serialized);
			const props = expectRecord(parsedSchema.properties, "schema.properties");
			assert.deepEqual(
				Object.keys(props).toSorted((a, b) => a.localeCompare(b)),
				[
					"additionalQueries",
					"count",
					"country",
					"excludeDomains",
					"freshness",
					"includeDomains",
					"objective",
					"offset",
					"provider",
					"query",
					"safesearch",
					"searchLang",
					"searchType",
					"synthesize",
				],
			);
			const searchTypeProp = expectRecord(props.searchType, "properties.searchType");
			assert.deepEqual(searchTypeProp.enum, ["deep", "deep-lite", "auto", "lite"]);
			const providerProp = expectRecord(props.provider, "properties.provider");
			assert.deepEqual(providerProp.enum, ["auto", "exa", "brave"]);
			assert.match(
				String(searchTypeProp.description),
				/configured defaultSearchType, else deep.*cited synthesis/u,
			);

			// TypeBox Value.Check and Pi AJV validateToolArguments both validate enum values.
			assert.equal(
				Value.Check(WebSearchParamsSchema, {
					query: "pi coding agent",
					searchType: "deep",
					freshness: "pw",
					safesearch: "moderate",
					provider: "exa",
				}),
				true,
			);
			for (const bad of [
				{ query: "x", searchType: "bogus" },
				{ query: "x", freshness: "px" },
				{ query: "x", safesearch: "high" },
				{ query: "x", provider: "google" },
				{ query: "x", unknownExtra: true },
			]) {
				assert.equal(Value.Check(WebSearchParamsSchema, bad), false);
				assert.throws(() =>
					validateToolArguments(
						{
							name: "agent_browser_web_search",
							description: "test",
							parameters: WebSearchParamsSchema,
						},
						{
							type: "toolCall",
							id: "tc-bad",
							name: "agent_browser_web_search",
							arguments: bad,
						},
					),
				);
			}
		},
	);
});

nodeDescribe("agent_browser_web_search tool", () => {
	nodeIt(
		"preconnects only the selected cold HTTPS search before its command completes",
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-preconnect-"));
			t.after(() => rmSync(dir, { recursive: true, force: true }));
			const config = join(dir, "config.json");
			const log = join(dir, "commands");
			const env = isolatedEnv({ PI_AGENT_BROWSER_GLOBAL_CONFIG: config, LOG: log });
			writeFileSync(
				config,
				JSON.stringify({
					webSearch: {
						exaApiKey: '!printf E >> "$LOG"; printf ok',
						braveApiKey: '!printf B >> "$LOG"; printf ok',
					},
				}),
			);
			const ctx = await createTestToolContext(dir);
			const requests = t.mock.method(globalThis, "fetch", async () =>
				Response.json({ results: [], web: { results: [] } }),
			);
			const connections: string[] = [];
			const dispatcher: {
				preconnected?: object | undefined;
				preconnect: (url: URL) => Promise<never>;
			} = {
				preconnect(url: URL) {
					connections.push(url.href);
					if (connections.length === 1) {
						throw new Error("Preconnect unavailable");
					}
					return Promise.reject(new Error("Preconnect failed"));
				},
			};
			const install = (symbol: symbol, value: object): void => {
				const previous = Object.getOwnPropertyDescriptor(globalThis, symbol);
				Reflect.set(globalThis, symbol, value);
				t.after(() => {
					if (previous) {
						Object.defineProperty(globalThis, symbol, previous);
					} else {
						Reflect.deleteProperty(globalThis, symbol);
					}
				});
			};
			const current = Symbol.for("undici.globalDispatcher.2");
			install(current, dispatcher);
			install(Symbol.for("undici.globalDispatcher.1"), {
				preconnect: () => connections.push("legacy"),
			});
			const run = async (options: WebSearchToolOptions): Promise<void> => {
				const tool = createWebSearchTool(options);
				const result = await tool.execute("search", { query: "x" }, undefined, undefined, ctx);
				assert.equal(result.isError, false);
			};

			const options = { env, braveRateLimitMs: 0, braveEndpoint: "https://brave.test/search" };
			const search = createWebSearchTool(options);
			for (const searchType of ["deep", "auto"] as const) {
				const invalid = await search.execute(
					"invalid",
					{ query: "x", provider: "brave", searchType },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(invalid.isError, true);
				const message = getFirstText(invalid.content);
				assert.match(message, /omit searchType.*Brave/u);
				assert.match(message, /provider: "exa"/u);
				assert.doesNotMatch(message, /key/iu);
			}
			await search.execute("aborted", { query: "x" }, AbortSignal.abort(), undefined, ctx);
			assert.equal(requests.mock.callCount(), 0);
			assert.equal(existsSync(log), false);
			assert.equal(connections.length, 0);

			const cold = search.execute("cold", { query: "x" }, undefined, undefined, ctx);
			const started = [...connections];
			assert.equal((await cold).isError, false);
			assert.deepEqual(started, ["https://api.exa.ai/search"]);
			assert.equal(readFileSync(log, "utf8"), "E");
			await search.execute("warm", { query: "x" }, undefined, undefined, ctx);
			assert.equal(connections.length, 1);
			const brave = await search.execute(
				"brave",
				{ query: "x", offset: 0 },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(brave.isError, false);
			assert.equal(readFileSync(log, "utf8"), "EB");
			assert.deepEqual(connections, ["https://api.exa.ai/search", "https://brave.test/search"]);

			await run({ env: { ...env }, exaEndpoint: "http://example.test" });
			const injected = { env: { ...env }, fetch: requests };
			await run(injected);
			dispatcher.preconnected = {};
			await run({ env: { ...env } });
			dispatcher.preconnected = undefined;
			await run({ env: isolatedEnv({ EXA_API_KEY: "literal" }) });
			assert.equal(connections.length, 2);

			Reflect.set(globalThis, current, {});
			await run({ env: { ...env } });
			assert.equal(connections.at(-1), "legacy");
		},
	);

	nodeIt("shows each fallback URL and identical snippet once without losing sources", async () => {
		const snippet = "An identical excerpt from two distinct web pages.\nSecond line.";
		const url = "https://example.com/original";
		const results = [
			{ url, highlights: [snippet] },
			{ title: "Mirror", url: `${url}/mirror`, highlights: [snippet] },
			{ title: "Edited", url: `${url}/edit`, highlights: [`${snippet}!`] },
			{ title: "Another", url: `${url}/other`, highlights: [snippet] },
		];
		const server = createServer((_req, res) => {
			res.end(JSON.stringify({ results }));
		});
		const port = await listenOnLoopback(server);
		try {
			const tool = createWebSearchTool({
				exaEndpoint: `http://127.0.0.1:${port}/search`,
				env: isolatedEnv({ EXA_API_KEY: "test-key" }),
			});
			const ctx = await createTestToolContext(process.cwd());
			const response = await tool.execute(
				"search",
				{ query: "example", searchType: "auto" },
				undefined,
				undefined,
				ctx,
			);
			const rendered = snippet.replace("\n", "\n   ");
			assert.equal(
				getFirstText(response.content),
				[
					"Exa web search (auto) for: example",
					"",
					"## Results",
					`1. ${url}`,
					`   ${rendered}`,
					"2. Mirror",
					`   URL: ${url}/mirror`,
					"   [Same snippet as Result 1]",
					"3. Edited",
					`   URL: ${url}/edit`,
					`   ${rendered}!`,
					"4. Another",
					`   URL: ${url}/other`,
					"   [Same snippet as Result 1]",
				].join("\n"),
			);
			assert.deepEqual(
				expectRecord(response.structuredContent).results,
				results.map((item) => ({
					title: item.title ?? item.url,
					url: item.url,
					snippet: item.highlights[0],
				})),
			);
		} finally {
			await closeServer(server);
		}
	});

	nodeIt(
		"calls Exa deep by default, renders synthesis + grounding + notices, and does not throttle parallel calls",
		async () => {
			const seenBodies: Record<string, unknown>[] = [];
			const server = createServer((req, res) => {
				let body = "";
				req.on("data", (chunk: Buffer) => {
					body += chunk.toString("utf8");
				});
				req.on("end", () => {
					seenBodies.push(parseJsonRecord(body));
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							results: [
								{
									title: "Exa Deep Guide",
									url: "https://exa.ai/docs/deep/",
									publishedDate: "2026-10-01",
									highlights: ["Exa deep runs multi-step iterative search with cited synthesis."],
								},
								{
									title: "Duplicate Exa Link",
									url: "https://exa.ai/docs/deep?utm_source=test",
									highlights: ["Duplicate should be removed"],
								},
							],
							output: {
								content: "Exa deep synthesizes multi-source answers directly [1].",
								grounding: [
									{
										citations: [
											{ title: "Extra", url: "https://example.com/extra" },
											{ title: "Exa Deep Guide", url: "https://exa.ai/docs/deep/" },
											{ title: "Exa Deep Guide", url: "https://exa.ai/docs/deep/#section" },
										],
									},
								],
							},
							notices: [
								{
									code: "RESTRICTIONS_RELAXED",
									path: "query",
									message: "Exact-phrase restriction matched nothing and was relaxed.",
								},
							],
							costDollars: { total: 0.012 },
						}),
					);
				});
			});

			const port = await listenOnLoopback(server);
			const ctx = await createTestToolContext(process.cwd(), "ws-session-1");

			try {
				const tool = createWebSearchTool({
					exaEndpoint: `http://127.0.0.1:${port}/search`,
					env: isolatedEnv({ EXA_API_KEY: "test-exa-key" }),
				});

				const started = Date.now();
				const [r1, r2] = await Promise.all([
					tool.execute("c1", { query: "exa deep search" }, undefined, undefined, ctx),
					tool.execute(
						"c2",
						{ query: "exa lite search", searchType: "lite" },
						undefined,
						undefined,
						ctx,
					),
				]);
				const elapsed = Date.now() - started;

				assert.ok(
					elapsed < 900,
					`Exa calls must not suffer Brave 1.1s throttle (took ${elapsed}ms)`,
				);
				assert.equal(r1.isError, false);
				const text = getFirstText(r1.content);
				assert.match(text, /## Synthesis/);
				assert.match(text, /Exa deep synthesizes multi-source answers/);
				assert.match(
					text,
					/Notices: \[RESTRICTIONS_RELAXED\] Exact-phrase restriction matched nothing/,
				);
				assert.ok(
					text.includes(
						"Grounding sources:\n- Extra: https://example.com/extra\n- Result 1\n- Exa Deep Guide: https://exa.ai/docs/deep/#section",
					),
				);
				assert.ok(text.includes("1. Exa Deep Guide\n   URL: https://exa.ai/docs/deep/"));
				assert.deepEqual(expectRecord(r1.structuredContent).grounding, [
					{ title: "Extra", url: "https://example.com/extra" },
					{ title: "Exa Deep Guide", url: "https://exa.ai/docs/deep/" },
					{ title: "Exa Deep Guide", url: "https://exa.ai/docs/deep/#section" },
				]);
				assert.equal(r1.details.provider, "exa");
				assert.equal(r1.details.searchType, "deep");
				assert.equal(r1.details.resultCount, 1);
				assert.equal(r1.details.costUsd, 0.012);

				const types = seenBodies.map((b) => String(b.type)).toSorted((a, b) => a.localeCompare(b));
				assert.deepEqual(types, ["deep", "lite"]);
				assert.equal(r2.details.searchType, "lite");
			} finally {
				await closeServer(server);
			}
		},
	);

	nodeIt(
		"falls back to Brave when only BRAVE_API_KEY is configured and honors Brave params",
		async () => {
			resetBraveRateLimiter();
			let seenUrl = "";
			let seenToken = "";
			const server = createServer((req, res) => {
				seenUrl = req.url ?? "";
				seenToken = String(req.headers["x-subscription-token"] ?? "");
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						web: {
							results: [
								{
									title: "Brave &amp; Result",
									url: "https://brave.com/search",
									page_age: "2026-11-01",
									description: "Brave&#x27;s independent search &amp; index — UTF-8.",
									extra_snippets: ["Fast &quot;API&quot; fallback."],
								},
							],
						},
					}),
				);
			});

			const port = await listenOnLoopback(server);
			const ctx = await createTestToolContext(process.cwd(), "ws-session-1");

			try {
				const tool = createWebSearchTool({
					braveEndpoint: `http://127.0.0.1:${port}/web/search`,
					braveRateLimitMs: 0,
					env: isolatedEnv({ BRAVE_API_KEY: "test-brave-key" }),
				});

				const res = await tool.execute(
					"c3",
					{
						query: "brave search api",
						count: 3,
						freshness: "pw",
						country: "us",
						offset: 1,
						searchLang: "en-US",
					},
					undefined,
					undefined,
					ctx,
				);
				assert.equal(res.isError, false);
				assert.equal(seenToken, "test-brave-key");
				assert.match(seenUrl, /q=brave\+search\+api/);
				assert.match(seenUrl, /text_decorations=false/);
				assert.match(seenUrl, /search_lang=en(&|$)/);
				assert.match(seenUrl, /freshness=pw/);
				assert.match(seenUrl, /country=US/);
				assert.match(seenUrl, /offset=1/);

				const badLang = await tool.execute(
					"c3b",
					{ query: "brave search api", searchLang: "\u001b]0;PWN\u0007xx-invalid" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(badLang.isError, true);
				const badLangText = getFirstText(badLang.content);
				assert.match(badLangText, /Unsupported Brave searchLang/);
				assert.ok(
					!badLangText.includes("\u001b"),
					"ESC sequences must be stripped from error echo",
				);
				assert.ok(!badLangText.includes("PWN"), "OSC payload must be stripped from error echo");
				assert.equal(res.details.provider, "brave");
				assert.equal(res.details.resultCount, 1);
				const braveText = getFirstText(res.content);
				assert.ok(braveText.includes("Brave & Result"), "HTML entities must be decoded");
				assert.ok(
					braveText.includes("Brave's independent search & index — UTF-8."),
					"Brave HTML entities must decode cleanly while preserving UTF-8 punctuation",
				);
				const structured = expectRecord(res.structuredContent, "structuredContent");
				assert.ok(Array.isArray(structured.results));
				const firstResult = expectRecord(structured.results[0], "first result");
				assert.equal(firstResult.title, "Brave & Result");
				assert.equal(
					firstResult.snippet,
					'Brave\'s independent search & index — UTF-8.\nFast "API" fallback.',
				);
			} finally {
				await closeServer(server);
			}
		},
	);

	nodeIt(
		"conditionally registers agent_browser_web_search without executing !command secrets at load time",
		() => {
			const withoutKey = createTestExtensionHarness();
			agentBrowserExtension(withoutKey.pi, { env: isolatedEnv() });
			assert.deepEqual(
				withoutKey.tools.map((t) => t.name),
				["agent_browser"],
			);

			const withKey = createTestExtensionHarness();
			agentBrowserExtension(withKey.pi, { env: isolatedEnv({ EXA_API_KEY: "live-key" }) });
			assert.deepEqual(
				withKey.tools.map((t) => t.name),
				["agent_browser", "agent_browser_web_search"],
			);

			const tempDir = mkdtempSync(join(tmpdir(), "piab-lazy-cmd-"));
			const markerFile = join(tempDir, "ran.txt");
			const cfgFile = join(tempDir, "config.json");
			writeFileSync(
				cfgFile,
				JSON.stringify({
					webSearch: { exaApiKey: `!touch ${JSON.stringify(markerFile)} && echo lazy-key` },
				}),
			);
			try {
				const withCommand = createTestExtensionHarness();
				agentBrowserExtension(withCommand.pi, {
					env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgFile, PI_AGENT_BROWSER_CONFIG: "" },
				});
				assert.deepEqual(
					withCommand.tools.map((t) => t.name),
					["agent_browser", "agent_browser_web_search"],
				);
				assert.equal(
					existsSync(markerFile),
					false,
					"!command secret must not run during extension load",
				);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	);

	nodeIt(
		"returns source-free fixed hints on 401/429/500 and invalid-JSON bodies without echoing raw payloads",
		async () => {
			resetBraveRateLimiter();
			let mode: "401" | "429" | "500" | "html" = "401";
			const server = createServer((_req, res) => {
				if (mode === "html") {
					res.writeHead(200, { "content-type": "text/html" });
					res.end("<html><body>SECRET_CAPTIVE_PORTAL_LEAK</body></html>");
					return;
				}
				const status = Number(mode);
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "SECRET_PROVIDER_BODY_LEAK" }));
			});

			const port = await listenOnLoopback(server);
			const ctx = await createTestToolContext(process.cwd(), "ws-session-1");

			try {
				const exaTool = createWebSearchTool({
					exaEndpoint: `http://127.0.0.1:${port}/search`,
					env: isolatedEnv({ EXA_API_KEY: "test-key" }),
				});
				const braveTool = createWebSearchTool({
					braveEndpoint: `http://127.0.0.1:${port}/web/search`,
					braveRateLimitMs: 0,
					env: isolatedEnv({ BRAVE_API_KEY: "test-key" }),
				});

				const cases: readonly (readonly [
					string,
					ReturnType<typeof createWebSearchTool>,
					"401" | "429" | "500" | "html",
				])[] = [
					["Exa", exaTool, "401"],
					["Exa", exaTool, "429"],
					["Exa", exaTool, "500"],
					["Exa", exaTool, "html"],
					["Brave", braveTool, "401"],
					["Brave", braveTool, "429"],
					["Brave", braveTool, "500"],
					["Brave", braveTool, "html"],
				];

				await cases.reduce(async (prev, [label, tool, status]) => {
					await prev;
					mode = status;
					const res = await tool.execute("err", { query: "test" }, undefined, undefined, ctx);
					assert.equal(res.isError, true, `${label} ${status} should error`);
					const text = getFirstText(res.content);
					assert.ok(!text.includes("SECRET_PROVIDER_BODY_LEAK"), `${label} ${status} leaked body`);
					assert.ok(!text.includes("SECRET_CAPTIVE_PORTAL_LEAK"), `${label} ${status} leaked HTML`);
					if (status === "html") {
						assert.match(text, /returned invalid JSON/);
					} else {
						assert.ok(text.includes(`HTTP ${status}`));
					}
				}, Promise.resolve());
			} finally {
				await closeServer(server);
			}
		},
	);

	nodeIt(
		"strips terminal escape sequences and bidi overrides, enforces fetch timeouts, and spaces Brave monotonically",
		async () => {
			resetBraveRateLimiter();
			const oscServer = createServer((_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						results: [
							{
								title: "\u001b]0;PWN_TITLE\u0007Safe \u202ETitle",
								url: "https://example.com/safe",
								highlights: ["\u001b[31mRed\u001b[0m snippet"],
							},
						],
						output: {
							content: "\u001b]52;c;ZGF0YQ==\u0007Clean synthesis",
							grounding: [
								{ citations: [{ title: "\u001b]0;G\u0007Cite", url: "https://example.com/safe" }] },
							],
						},
						notices: [{ code: "NOTICE", message: "\u001b[2JHeads up" }],
					}),
				);
			});
			const stallServer = createServer((_req, _res) => {
				// Intentionally never respond to exercise request timeout.
			});

			const [oscPort, stallPort] = await Promise.all([
				listenOnLoopback(oscServer),
				listenOnLoopback(stallServer),
			]);
			const ctx = await createTestToolContext(process.cwd(), "ws-session-1");

			try {
				const exaTool = createWebSearchTool({
					exaEndpoint: `http://127.0.0.1:${oscPort}/search`,
					env: isolatedEnv({ EXA_API_KEY: "test-key" }),
				});
				const res = await exaTool.execute(
					"san1",
					{ query: "\u001b]0;Q\u0007query" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(res.isError, false);
				const text = getFirstText(res.content);
				assert.ok(!text.includes("\u001b"), "ESC sequences must be stripped");
				assert.ok(!text.includes("PWN_TITLE"), "OSC title payload must be stripped");
				assert.ok(!text.includes("\u202E"), "Bidi override must be stripped");
				assert.ok(text.includes("Clean synthesis"));
				assert.ok(text.includes("- Cite: https://example.com/safe"));

				const stalledExa = createWebSearchTool({
					exaEndpoint: `http://127.0.0.1:${stallPort}/search`,
					timeoutMs: 120,
					env: isolatedEnv({ EXA_API_KEY: "test-key" }),
				});
				const timeoutRes = await stalledExa.execute(
					"to1",
					{ query: "stall" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(timeoutRes.isError, true);
				assert.match(getFirstText(timeoutRes.content), /Exa search timed out/);

				// Verify Brave rate limiter uses monotonic performance.now() even if Date.now() steps backwards.
				const origDateNow = Date.now;
				let nowOffset = 0;
				Date.now = () => origDateNow() + nowOffset;
				try {
					const braveTool = createWebSearchTool({
						braveEndpoint: `http://127.0.0.1:${oscPort}/web/search`,
						braveRateLimitMs: 80,
						env: isolatedEnv({ BRAVE_API_KEY: "test-key" }),
					});
					const t0 = performance.now();
					await braveTool.execute("b1", { query: "one" }, undefined, undefined, ctx);
					// Step wall clock backward by 120s — monotonic spacing must still finish in ~80ms, not 120s.
					nowOffset = -120_000;
					await braveTool.execute("b2", { query: "two" }, undefined, undefined, ctx);
					const elapsed = performance.now() - t0;
					assert.ok(
						elapsed >= 70 && elapsed < 1_000,
						`Expected ~80ms monotonic gap, got ${elapsed}ms`,
					);
				} finally {
					Date.now = origDateNow;
				}
			} finally {
				await Promise.all([closeServer(oscServer), closeServer(stallServer)]);
			}
		},
	);

	nodeIt(
		"rejects Exa-only filters on Brave fallback and bounds count=100 output via Pi truncateHead",
		async () => {
			resetBraveRateLimiter();
			let braveHits = 0;
			const server = createServer((req, res) => {
				if (req.url !== undefined && req.url.startsWith("/web/search")) {
					braveHits += 1;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ web: { results: [] } }));
					return;
				}
				const results = Array.from({ length: 100 }, (_, i) => ({
					title: `Result ${i + 1}`,
					url: `https://example.com/item-${i + 1}`,
					highlights: ["A".repeat(1_000), "B".repeat(1_000)],
				}));
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						results,
						output: {
							content: "See the final result.",
							grounding: [
								{ citations: [{ title: "Result 100", url: "https://example.com/item-100" }] },
							],
						},
					}),
				);
			});
			const port = await listenOnLoopback(server);
			const ctx = await createTestToolContext(process.cwd(), "ws-session-1");

			let spillPath: string | undefined;
			try {
				const braveOnly = createWebSearchTool({
					braveEndpoint: `http://127.0.0.1:${port}/web/search`,
					braveRateLimitMs: 0,
					env: isolatedEnv({ BRAVE_API_KEY: "test-brave" }),
				});
				const rejected = await braveOnly.execute(
					"bf1",
					{ query: "nodejs", includeDomains: ["nodejs.org"] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(rejected.isError, true);
				assert.equal(
					braveHits,
					0,
					"Brave endpoint must not be hit when Exa-only filters are rejected",
				);
				const errText = getFirstText(rejected.content);
				assert.match(errText, /includeDomains/);
				assert.match(errText, /brave/i);

				const exaBig = createWebSearchTool({
					exaEndpoint: `http://127.0.0.1:${port}/search`,
					env: isolatedEnv({ EXA_API_KEY: "test-exa" }),
				});
				const big = await exaBig.execute(
					"big1",
					{ query: "huge result set", count: 100 },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(big.isError, false);
				const text = getFirstText(big.content);
				assert.ok(
					Buffer.byteLength(text, "utf8") <= DEFAULT_MAX_BYTES + 1_024,
					`Text output exceeded Pi budget: ${Buffer.byteLength(text, "utf8")} bytes`,
				);
				assert.match(text, /Full search output saved to:/);
				assert.ok(text.includes("- Result 100: https://example.com/item-100"));
				assert.ok(!text.includes("[Same snippet as"));
				spillPath = big.details.outputPath;
				assert.ok(
					spillPath !== undefined && existsSync(spillPath),
					"full search output must be spilled to disk",
				);
				const saved = readFileSync(spillPath, "utf8");
				assert.ok(saved.includes("100. Result 100\n   URL: https://example.com/item-100"));
				assert.equal(saved.split("A".repeat(1_000)).length - 1, 100);
				assert.ok(
					Buffer.byteLength(JSON.stringify(big.structuredContent), "utf8") <= DEFAULT_MAX_BYTES,
					"structuredContent must stay within DEFAULT_MAX_BYTES",
				);

				let exaHits = 0;
				const server2 = createServer((_req, res) => {
					exaHits += 1;
					// Plain text < 50 KiB (~46 KB), but JSON-escaped quotes push structuredContent over 50 KiB!
					const results = Array.from({ length: 45 }, (_, i) => ({
						title: `Item ${i + 1}`,
						url: `https://example.com/q-${i + 1}`,
						highlights: ['"'.repeat(950)],
					}));
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ results }));
				});
				const port2 = await listenOnLoopback(server2);
				let structSpillPath: string | undefined;
				try {
					const exaOnly = createWebSearchTool({
						exaEndpoint: `http://127.0.0.1:${port2}/search`,
						env: isolatedEnv({ EXA_API_KEY: "test-exa" }),
					});
					const rejectedBraveParam = await exaOnly.execute(
						"ef1",
						{ query: "nodejs", offset: 2, searchLang: "en" },
						undefined,
						undefined,
						ctx,
					);
					assert.equal(rejectedBraveParam.isError, true);
					assert.equal(
						exaHits,
						0,
						"Exa endpoint must not be hit when Brave-only params are rejected",
					);
					const exaErr = getFirstText(rejectedBraveParam.content);
					assert.match(exaErr, /offset/);
					assert.match(exaErr, /searchLang/);

					const structOnlySpill = await exaOnly.execute(
						"sos1",
						{ query: "escaped quotes", count: 45 },
						undefined,
						undefined,
						ctx,
					);
					assert.equal(structOnlySpill.isError, false);
					structSpillPath = structOnlySpill.details.outputPath;
					assert.ok(
						structSpillPath !== undefined && existsSync(structSpillPath),
						"structuredContent-only truncation must still write outputPath spill file",
					);
					const structText = getFirstText(structOnlySpill.content);
					assert.match(structText, /Full search output saved to:/);
					assert.equal(structText.split('"'.repeat(950)).length - 1, 45);
					const sc = expectRecord(structOnlySpill.structuredContent, "structuredContent");
					assert.equal(sc.outputPath, structSpillPath);
				} finally {
					if (structSpillPath !== undefined) {
						rmSync(structSpillPath, { force: true });
					}
					await closeServer(server2);
				}

				// Lazy provider secret resolution: a Brave call must never execute an unselected Exa `!command`,
				// and an already-aborted signal must skip `!command` execution altogether.
				const lazyDir = mkdtempSync(join(tmpdir(), "piab-lazy-secret-"));
				const exaSentinel = join(lazyDir, "exa-ran.txt");
				const abortSentinel = join(lazyDir, "abort-ran.txt");
				const cfgPath = join(lazyDir, "config.json");
				writeFileSync(
					cfgPath,
					JSON.stringify({
						webSearch: {
							preferredProvider: "brave",
							exaApiKey: `!touch ${JSON.stringify(exaSentinel)} && echo exa-secret`,
							braveApiKey: "direct-brave-key",
						},
					}),
				);
				try {
					const lazyTool = createWebSearchTool({
						braveEndpoint: `http://127.0.0.1:${port}/web/search`,
						braveRateLimitMs: 0,
						env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath, PI_AGENT_BROWSER_CONFIG: "" },
					});
					const braveRes = await lazyTool.execute(
						"lazy1",
						{ query: "brave preferred" },
						undefined,
						undefined,
						ctx,
					);
					assert.equal(braveRes.isError, false);
					assert.equal(
						existsSync(exaSentinel),
						false,
						"unselected Exa !command secret must not execute when Brave resolves first",
					);

					const abortCfgPath = join(lazyDir, "abort-config.json");
					writeFileSync(
						abortCfgPath,
						JSON.stringify({
							webSearch: {
								exaApiKey: `!touch ${JSON.stringify(abortSentinel)} && echo exa-secret`,
							},
						}),
					);
					const abortTool = createWebSearchTool({
						exaEndpoint: `http://127.0.0.1:${port}/search`,
						env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: abortCfgPath, PI_AGENT_BROWSER_CONFIG: "" },
					});
					const ac = new AbortController();
					ac.abort();
					const abortedRes = await abortTool.execute(
						"ab1",
						{ query: "aborted" },
						ac.signal,
						undefined,
						ctx,
					);
					assert.equal(abortedRes.isError, true);
					assert.equal(
						existsSync(abortSentinel),
						false,
						"pre-aborted signal must prevent !command secret execution",
					);
				} finally {
					rmSync(lazyDir, { recursive: true, force: true });
				}

				// Aborting a queued Brave call during rate-limit wait rejects promptly without stalling later callers.
				resetBraveRateLimiter();
				const queuedTool = createWebSearchTool({
					braveEndpoint: `http://127.0.0.1:${port}/web/search`,
					braveRateLimitMs: 1_000,
					env: isolatedEnv({ BRAVE_API_KEY: "test-brave-key" }),
				});
				const first = await queuedTool.execute(
					"br1",
					{ query: "first" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(first.isError, false);
				const abortCtrl = new AbortController();
				setTimeout(() => {
					abortCtrl.abort();
				}, 30);
				const started = performance.now();
				const abortedCall = await queuedTool.execute(
					"br2",
					{ query: "second-aborted" },
					abortCtrl.signal,
					undefined,
					ctx,
				);
				const elapsedMs = performance.now() - started;
				assert.equal(abortedCall.isError, true);
				assert.ok(
					elapsedMs < 400,
					`Expected prompt abort during Brave queue wait, took ${elapsedMs}ms`,
				);
			} finally {
				if (spillPath !== undefined) {
					rmSync(spillPath, { force: true });
				}
				await closeServer(server);
			}
		},
	);

	nodeIt(
		"proportionally truncates quote/newline-heavy synthesis within JSON 50 KiB budget instead of dropping synthesis, and handles deleted cwd",
		async () => {
			// 46,250 raw UTF-8 bytes (< 50 KiB raw = 51,200 B), 57,500+ JSON-escaped bytes (> 50 KiB).
			const quoteHeavySynthesis = 'Cited "alpha" "beta" "gamma" "delta"\n'.repeat(1_250);
			const server = createServer((_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						output: {
							content: quoteHeavySynthesis,
							grounding: [
								{
									field: "synthesis",
									citations: [{ url: "https://example.com/a", title: 'Result "One"' }],
								},
							],
						},
						results: [
							{
								title: 'Result "One"',
								url: "https://example.com/a",
								highlights: ['Highlight "one" line 1\nline 2'],
							},
						],
					}),
				);
			});
			const port = await listenOnLoopback(server);
			const parentDir = mkdtempSync(join(tmpdir(), "piab-ws-synth-cwd-"));
			const vanishingDir = join(parentDir, "deleted-cwd");
			mkdirSync(vanishingDir);
			const deadCtx = await createTestToolContext(vanishingDir, "ws-dead-cwd");
			rmSync(vanishingDir, { recursive: true, force: true });
			let spillPath: string | undefined;

			try {
				const tool = createWebSearchTool({
					exaEndpoint: `http://127.0.0.1:${port}/search`,
					env: isolatedEnv({ EXA_API_KEY: "test-exa" }),
				});
				const res = await tool.execute(
					"qhs1",
					{ query: "quote heavy synthesis" },
					undefined,
					undefined,
					deadCtx,
				);
				assert.equal(res.isError, false);
				const serializedBytes = Buffer.byteLength(JSON.stringify(res.structuredContent), "utf8");
				assert.ok(
					serializedBytes <= DEFAULT_MAX_BYTES,
					`Expected structuredContent <= ${DEFAULT_MAX_BYTES} bytes, got ${serializedBytes}`,
				);
				const sc = expectRecord(res.structuredContent, "structuredContent");
				assert.equal(
					typeof sc.synthesis,
					"string",
					"synthesis must be proportionally truncated, not wiped to undefined",
				);
				assert.ok(
					typeof sc.synthesis === "string" && sc.synthesis.length > 25_000,
					`Expected substantial retained synthesis (>25k chars), got ${typeof sc.synthesis === "string" ? sc.synthesis.length : 0}`,
				);
				spillPath = res.details.outputPath;
				assert.ok(
					typeof spillPath === "string" && existsSync(spillPath),
					"Full search output must spill to outputPath when quote-heavy synthesis is truncated",
				);
				assert.equal(sc.outputPath, spillPath);
				const fullSaved = readFileSync(spillPath, "utf8");
				assert.ok(fullSaved.includes('- Result "One": https://example.com/a'));
				assert.ok(fullSaved.includes('1. Result "One"'));
			} finally {
				if (spillPath !== undefined) {
					rmSync(spillPath, { force: true });
				}
				rmSync(parentDir, { recursive: true, force: true });
				await closeServer(server);
			}
		},
	);

	nodeIt("renders a non-empty bounded preview when line 1 exceeds DEFAULT_MAX_BYTES", async () => {
		const server = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					results: [
						{ title: "Single", url: "https://example.com/1", highlights: ["short snippet"] },
					],
				}),
			);
		});
		const port = await listenOnLoopback(server);
		const ctx = await createTestToolContext(process.cwd(), "ws-first-line-limit");
		let spillPath: string | undefined;
		try {
			const tool = createWebSearchTool({
				exaEndpoint: `http://127.0.0.1:${port}/search`,
				env: isolatedEnv({ EXA_API_KEY: "test-exa" }),
			});
			const hugeQuery = "q".repeat(DEFAULT_MAX_BYTES + 2_048);
			const res = await tool.execute("fl1", { query: hugeQuery }, undefined, undefined, ctx);
			assert.equal(res.isError, false);
			spillPath = res.details.outputPath;
			const text = getFirstText(res.content);
			assert.match(text, /^Exa web search \(deep\) for: q+/u);
			assert.match(text, /\[Truncated to 1\/\d+ lines/u);
			assert.ok(spillPath !== undefined && existsSync(spillPath));
		} finally {
			if (spillPath !== undefined) {
				rmSync(spillPath, { force: true });
			}
			await closeServer(server);
		}
	});

	nodeIt(
		"formats malformed/empty secret errors cleanly, preserves details.provider, reports double-provider failures, and short-circuits pre-abort before loadConfig",
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-ws-errors-"));
			t.after(() => rmSync(dir, { recursive: true, force: true }));
			const cfgPath = join(dir, "config.json");
			const ctx = await createTestToolContext(dir, "ws-errors");
			const runWithConfig = async (
				webSearch: Record<string, unknown>,
				params: Parameters<ReturnType<typeof createWebSearchTool>["execute"]>[1],
				extraEnv: NodeJS.ProcessEnv = {},
			) => {
				writeFileSync(cfgPath, JSON.stringify({ webSearch }));
				const tool = createWebSearchTool({
					env: isolatedEnv({ PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath, ...extraEnv }),
				});
				return await tool.execute("err", params, undefined, undefined, ctx);
			};

			const badCmd = await runWithConfig({ exaApiKey: "!" }, { query: "test", provider: "exa" });
			assert.equal(badCmd.isError, true);
			assert.equal(badCmd.details.provider, "exa");
			const badCmdText = getFirstText(badCmd.content);
			assert.match(
				badCmdText,
				/Could not resolve EXA_API_KEY \(webSearch\.exaApiKey\): Malformed secret source:/u,
			);
			assert.equal(badCmdText.includes(".."), false);
			assert.equal(badCmdText.includes("with the configured secret command"), false);

			const badEnv = await runWithConfig({ exaApiKey: "$" }, { query: "test", provider: "exa" });
			assert.equal(badEnv.isError, true);
			assert.equal(badEnv.details.provider, "exa");
			const badEnvText = getFirstText(badEnv.content);
			assert.match(
				badEnvText,
				/Could not resolve EXA_API_KEY \(webSearch\.exaApiKey\): Malformed secret source:/u,
			);
			assert.equal(badEnvText.includes(".."), false);

			const emptyEnv = await runWithConfig(
				{ braveApiKey: "$EMPTY_BRAVE" },
				{ query: "test", provider: "brave" },
				{ EMPTY_BRAVE: "   " },
			);
			assert.equal(emptyEnv.isError, true);
			assert.equal(emptyEnv.details.provider, "brave");
			assert.match(getFirstText(emptyEnv.content), /environment variable EMPTY_BRAVE is empty\./u);

			const missingExplicit = await runWithConfig({}, { query: "test", provider: "exa" });
			assert.equal(missingExplicit.isError, true);
			assert.equal(missingExplicit.details.provider, "exa");

			const incompatFallback = await runWithConfig(
				{ braveApiKey: "brave-ok" },
				{ query: "test", includeDomains: ["example.com"] },
			);
			assert.equal(incompatFallback.isError, true);
			assert.equal(incompatFallback.details.provider, "brave");

			const bothFailed = await runWithConfig(
				{ exaApiKey: "$MISSING_EXA", braveApiKey: "$MISSING_BRAVE" },
				{ query: "test" },
			);
			assert.equal(bothFailed.isError, true);
			const bothText = getFirstText(bothFailed.content);
			assert.match(bothText, /MISSING_EXA is not set/u);
			assert.match(bothText, /MISSING_BRAVE is not set/u);

			// Pre-aborted signal short-circuits before loadConfig / ctx.isProjectTrusted().
			let trustChecked = false;
			const abortCtx = await createTestToolContext(dir, "ws-pre-abort");
			Object.defineProperty(abortCtx, "isProjectTrusted", {
				value: () => {
					trustChecked = true;
					throw new Error("should not call isProjectTrusted when pre-aborted");
				},
				configurable: true,
			});
			const abortTool = createWebSearchTool({ env: isolatedEnv({ EXA_API_KEY: "ok" }) });
			const aborted = await abortTool.execute(
				"pre-abort",
				{ query: "test" },
				AbortSignal.abort(),
				undefined,
				abortCtx,
			);
			assert.equal(aborted.isError, true);
			assert.equal(trustChecked, false);
		},
	);
});
