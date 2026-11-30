import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { resetBraveRateLimiter } from "../extensions/agent-browser/lib/brave.js";
import { buildExaPayload } from "../extensions/agent-browser/lib/exa.js";
import {
	createWebSearchTool,
	dedupeResults,
	normalizeResultUrl,
} from "../extensions/agent-browser/lib/web-search-tool.js";

function makeMockPi(bucket: string[]) {
	return {
		registerTool: (def: { name: string }) => bucket.push(def.name),
		registerCommand: () => undefined,
		on: () => undefined,
	};
}

function makeToolCtx(): ExtensionToolContext {
	return {
		cwd: process.cwd(),
		isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => "ws-session-1",
		},
	} as unknown as ExtensionToolContext;
}

describe("Exa payload & URL deduplication", () => {
	it("builds modern deep payload with free text synthesis, full highlights, and objective", () => {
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
	});

	it("omits outputSchema for auto/lite and when synthesize=false", () => {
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

	it("deduplicates URLs with normalized host, trailing slash, hash, and utm params", () => {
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
});

describe("agent_browser_web_search tool", () => {
	it("calls Exa deep by default, renders synthesis + grounding + notices, and does not throttle parallel calls", async () => {
		const seenBodies: Record<string, unknown>[] = [];
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk: Buffer) => {
				body += chunk.toString("utf8");
			});
			req.on("end", () => {
				seenBodies.push(JSON.parse(body) as Record<string, unknown>);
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
									citations: [{ title: "Exa Deep Guide", url: "https://exa.ai/docs/deep/" }],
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

		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const { port } = server.address() as AddressInfo;

		try {
			const tool = createWebSearchTool({
				exaEndpoint: `http://127.0.0.1:${port}/search`,
				env: { EXA_API_KEY: "test-exa-key", HOME: "/nonexistent-home-for-test" },
			});

			const started = Date.now();
			const [r1, r2] = await Promise.all([
				tool.execute("c1", { query: "exa deep search" }, undefined, undefined, makeToolCtx()),
				tool.execute(
					"c2",
					{ query: "exa lite search", searchType: "lite" },
					undefined,
					undefined,
					makeToolCtx(),
				),
			]);
			const elapsed = Date.now() - started;

			assert.ok(elapsed < 900, `Exa calls must not suffer Brave 1.1s throttle (took ${elapsed}ms)`);
			assert.equal(r1.isError, false);
			const text = r1.content[0]?.type === "text" ? r1.content[0].text : "";
			assert.match(text, /## Synthesis/);
			assert.match(text, /Exa deep synthesizes multi-source answers/);
			assert.match(
				text,
				/Notices: \[RESTRICTIONS_RELAXED\] Exact-phrase restriction matched nothing/,
			);
			assert.match(text, /Grounding sources:/);
			assert.equal(r1.details?.provider, "exa");
			assert.equal(r1.details?.searchType, "deep");
			assert.equal(r1.details?.resultCount, 1);
			assert.equal(r1.details?.costUsd, 0.012);

			const types = seenBodies.map((b) => String(b.type)).toSorted((a, b) => a.localeCompare(b));
			assert.deepEqual(types, ["deep", "lite"]);
			assert.equal(r2.details?.searchType, "lite");
		} finally {
			server.close();
		}
	});

	it("falls back to Brave when only BRAVE_API_KEY is configured and honors Brave params", async () => {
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
								title: "Brave Result",
								url: "https://brave.com/search",
								page_age: "2026-11-01",
								description: "Independent search index.",
								extra_snippets: ["Fast API fallback."],
							},
						],
					},
				}),
			);
		});

		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const { port } = server.address() as AddressInfo;

		try {
			const tool = createWebSearchTool({
				braveEndpoint: `http://127.0.0.1:${port}/web/search`,
				braveRateLimitMs: 0,
				env: { BRAVE_API_KEY: "test-brave-key", HOME: "/nonexistent-home-for-test" },
			});

			const res = await tool.execute(
				"c3",
				{ query: "brave search api", count: 3, freshness: "pw", country: "us", offset: 1 },
				undefined,
				undefined,
				makeToolCtx(),
			);
			assert.equal(res.isError, false);
			assert.equal(seenToken, "test-brave-key");
			assert.match(seenUrl, /q=brave\+search\+api/);
			assert.match(seenUrl, /freshness=pw/);
			assert.match(seenUrl, /country=US/);
			assert.match(seenUrl, /offset=1/);
			assert.equal(res.details?.provider, "brave");
			assert.equal(res.details?.resultCount, 1);
		} finally {
			server.close();
		}
	});

	it("conditionally registers agent_browser_web_search only when a search provider key exists", () => {
		const toolsWithoutKey: string[] = [];
		const toolsWithKey: string[] = [];

		agentBrowserExtension(makeMockPi(toolsWithoutKey) as never, {
			env: { HOME: "/nonexistent-home-for-test" },
		});
		assert.deepEqual(toolsWithoutKey, ["agent_browser"]);

		agentBrowserExtension(makeMockPi(toolsWithKey) as never, {
			env: { HOME: "/nonexistent-home-for-test", EXA_API_KEY: "live-key" },
		});
		assert.deepEqual(toolsWithKey, ["agent_browser", "agent_browser_web_search"]);
	});

	it("returns source-free fixed hints on 401/429/500 and invalid-JSON bodies without echoing raw payloads", async () => {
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

		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const { port } = server.address() as AddressInfo;

		try {
			const exaTool = createWebSearchTool({
				exaEndpoint: `http://127.0.0.1:${port}/search`,
				env: { EXA_API_KEY: "test-key", HOME: "/nonexistent-home-for-test" },
			});
			const braveTool = createWebSearchTool({
				braveEndpoint: `http://127.0.0.1:${port}/web/search`,
				braveRateLimitMs: 0,
				env: { BRAVE_API_KEY: "test-key", HOME: "/nonexistent-home-for-test" },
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
				const res = await tool.execute(
					"err",
					{ query: "test" },
					undefined,
					undefined,
					makeToolCtx(),
				);
				assert.equal(res.isError, true, `${label} ${status} should error`);
				const text = res.content[0]?.type === "text" ? res.content[0].text : "";
				assert.ok(!text.includes("SECRET_PROVIDER_BODY_LEAK"), `${label} ${status} leaked body`);
				assert.ok(!text.includes("SECRET_CAPTIVE_PORTAL_LEAK"), `${label} ${status} leaked HTML`);
				if (status === "html") {
					assert.match(text, /returned invalid JSON/);
				} else {
					assert.ok(text.includes(`HTTP ${status}`));
				}
			}, Promise.resolve());
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});
