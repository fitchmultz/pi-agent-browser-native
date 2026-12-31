import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import {
	createWebSearchTool,
	type WebSearchParams,
	type WebSearchToolOptions,
	WebSearchParamsSchema,
} from "../../extensions/agent-browser/lib/web-search-tool.js";
import { createTestExtensionHarness, createTestToolContext, getFirstText } from "../helpers.js";

function searchFixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "piab-search-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = join(dir, "config.json");
	const env = { PI_AGENT_BROWSER_GLOBAL_CONFIG: config };
	return {
		dir,
		env,
		configure(webSearch: Record<string, unknown>) {
			writeFileSync(config, JSON.stringify({ webSearch }));
		},
		async tool(options: WebSearchToolOptions = {}) {
			const ctx = await createTestToolContext(dir);
			const tool = createWebSearchTool({
				braveRateLimitMs: 0,
				...options,
				env: { ...env, ...options.env },
			});
			return (params: WebSearchParams, signal?: AbortSignal) =>
				tool.execute("search", params, signal, undefined, ctx);
		},
	};
}

await it("validates web search arguments in TypeBox and Pi", () => {
	const tool = createWebSearchTool();
	const validate = (args: JsonObject): unknown =>
		validateToolArguments(tool, {
			type: "toolCall",
			id: "search",
			name: tool.name,
			arguments: args,
		});
	const valid = { query: "pi coding agent", searchType: "deep", provider: "exa" };
	assert.equal(Value.Check(WebSearchParamsSchema, valid), true);
	assert.deepEqual(validate(valid), valid);
	for (const invalid of [
		{ query: "x", searchType: "bogus" },
		{ query: "x", unknownExtra: true },
	]) {
		assert.equal(Value.Check(WebSearchParamsSchema, invalid), false);
		assert.throws(() => validate(invalid));
	}
});

await it("exposes search only when configured and runs only the selected provider's secret command", async (t) => {
	const fixture = searchFixture(t);
	const marker = join(fixture.dir, "resolved");
	const toolNames = () => {
		const harness = createTestExtensionHarness();
		agentBrowserExtension(harness.pi, { env: fixture.env });
		return harness.tools.map((tool) => tool.name);
	};
	assert.deepEqual(toolNames(), ["agent_browser"]);
	fixture.configure({
		preferredProvider: "brave",
		exaApiKey: `!printf E >> ${JSON.stringify(marker)}; printf exa-key`,
		braveApiKey: `!printf B >> ${JSON.stringify(marker)}; printf brave-key`,
	});
	assert.deepEqual(toolNames(), ["agent_browser", "agent_browser_web_search"]);
	assert.equal(existsSync(marker), false);

	const fetch = t.mock.fn<typeof globalThis.fetch>(async () =>
		Response.json({ web: { results: [] } }),
	);
	const search = await fixture.tool({ fetch });
	const aborted = await search({ query: "example" }, AbortSignal.abort());
	assert.match(getFirstText(aborted.content), /aborted/iu);
	assert.equal(existsSync(marker), false);
	assert.equal(fetch.mock.callCount(), 0);

	const result = await search({ query: "example" });
	assert.equal(result.isError, false);
	assert.equal(result.details.provider, "brave");
	assert.equal(fetch.mock.callCount(), 1);
	assert.equal(
		new Headers(fetch.mock.calls[0]?.arguments[1]?.headers).get("x-subscription-token"),
		"brave-key",
	);
	assert.equal(readFileSync(marker, "utf8"), "B");
});

await it("falls back to the configured Brave key and sends normalized search filters", async (t) => {
	const search = await searchFixture(t).tool({
		env: { BRAVE_API_KEY: "brave-key" },
		fetch: async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			assert.equal(url.origin, "https://api.search.brave.com");
			assert.equal(new Headers(init?.headers).get("x-subscription-token"), "brave-key");
			assert.deepEqual(Object.fromEntries(url.searchParams), {
				q: "brave search",
				count: "3",
				text_decorations: "false",
				freshness: "pw",
				country: "US",
				safesearch: "strict",
			});
			return Response.json({ web: { results: [] } });
		},
	});
	const result = await search({
		query: "  brave search ",
		count: 3,
		freshness: "pw",
		country: "us",
		safesearch: "strict",
	});
	assert.equal(result.isError, false, getFirstText(result.content));
	assert.equal(result.details.provider, "brave");
});

await it("rejects conflicting filters before requests, including after automatic provider selection", async (t) => {
	const fetch = t.mock.fn<typeof globalThis.fetch>(async () =>
		Response.json({ web: { results: [] } }),
	);
	const fixture = searchFixture(t);
	const braveOnly = await fixture.tool({ env: { BRAVE_API_KEY: "key" }, fetch });
	const exaOnly = await fixture.tool({ env: { EXA_API_KEY: "key" }, fetch });
	const cases = [
		[
			braveOnly,
			{ query: "x", searchType: "auto", provider: "brave" },
			/omit searchType.*provider: "exa"/u,
			"brave",
		],
		[
			braveOnly,
			{ query: "x", includeDomains: ["example.com"], synthesize: false, objective: " " },
			/omit includeDomains, synthesize.*EXA_API_KEY/u,
			"brave",
		],
		[
			exaOnly,
			{ query: "x", offset: 0, searchLang: "en" },
			/omit offset, searchLang.*BRAVE_API_KEY/u,
			"exa",
		],
		[
			exaOnly,
			{ query: "x", includeDomains: ["example.com"], offset: 0 },
			/Cannot combine Exa-only parameter.*Brave-only parameter/u,
		],
		[braveOnly, { query: " " }, /query must not be empty/u],
		[
			braveOnly,
			{ query: "x", searchLang: "\u001b]0;PWN\u0007xx-invalid" },
			/Unsupported Brave searchLang/u,
		],
	] satisfies readonly [typeof braveOnly, WebSearchParams, RegExp, ("exa" | "brave")?][];
	for (const [search, params, hint, provider] of cases) {
		const result = await search(params);
		assert.equal(result.isError, true);
		assert.equal(result.details.provider, provider);
		const text = getFirstText(result.content);
		assert.match(text, hint);
		assert.doesNotMatch(text, /PWN/u);
	}
	assert.equal(fetch.mock.callCount(), 0);
	assert.equal((await braveOnly({ query: "x", includeDomains: [" "] })).isError, false);
});

await it("reports malformed, empty, missing, and unresolved provider secrets without fetching", async (t) => {
	const fixture = searchFixture(t);
	const fetch = t.mock.fn<typeof globalThis.fetch>(async () => Response.json({}));
	const search = await fixture.tool({ fetch, env: { EMPTY_BRAVE: "   " } });
	fixture.configure({ exaApiKey: "!", braveApiKey: "$EMPTY_BRAVE" });
	const exa = await search({ query: "test", provider: "exa" });
	assert.equal(exa.isError, true);
	assert.equal(exa.details.provider, "exa");
	assert.match(
		getFirstText(exa.content),
		/Could not resolve EXA_API_KEY \(webSearch\.exaApiKey\): Malformed secret source:/u,
	);
	const brave = await search({ query: "test", provider: "brave" });
	assert.equal(brave.isError, true);
	assert.equal(brave.details.provider, "brave");
	assert.match(getFirstText(brave.content), /environment variable EMPTY_BRAVE is empty\./u);

	fixture.configure({ braveApiKey: "brave-key" });
	const missing = await search({ query: "test", provider: "exa" });
	assert.equal(missing.isError, true);
	assert.equal(missing.details.provider, "exa");
	assert.match(getFirstText(missing.content), /Exa search requested.*EXA_API_KEY.*not configured/u);

	fixture.configure({ exaApiKey: "$MISSING_EXA", braveApiKey: "$MISSING_BRAVE" });
	const both = await search({ query: "test" });
	assert.equal(both.isError, true);
	assert.match(
		getFirstText(both.content),
		/MISSING_EXA is not set[\s\S]*MISSING_BRAVE is not set/u,
	);
	assert.equal(fetch.mock.callCount(), 0);
});

await it("keeps a selected provider's HTTP failure source-free without retrying the other provider", async (t) => {
	const fetch = t.mock.fn<typeof globalThis.fetch>(
		async () => new Response("PRIVATE_UPSTREAM_BODY", { status: 500 }),
	);
	const search = await searchFixture(t).tool({
		fetch,
		env: { EXA_API_KEY: "exa-key", BRAVE_API_KEY: "brave-key" },
	});
	const result = await search({ query: "test" });
	assert.equal(result.isError, true);
	assert.equal(result.details.provider, "exa");
	assert.equal(result.structuredContent, undefined);
	assert.match(getFirstText(result.content), /HTTP 500/u);
	assert.doesNotMatch(getFirstText(result.content), /PRIVATE_UPSTREAM_BODY/u);
	assert.equal(fetch.mock.callCount(), 1);
});
