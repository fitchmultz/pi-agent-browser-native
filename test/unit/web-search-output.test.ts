import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import {
	createWebSearchTool,
	type WebSearchParams,
} from "../../extensions/agent-browser/lib/web-search-tool.js";
import { sliceUtf8Head } from "../../src/portable/text.js";
import { buildStructured, normalizeResultUrl } from "../../src/portable/web-search-format.js";
import { createTestToolContext, expectRecord, getFirstText, parseJsonRecord } from "../helpers.js";

async function exaOutput(t: TestContext, fetch: typeof globalThis.fetch, deleteCwd = false) {
	const dir = mkdtempSync(join(tmpdir(), "piab-search-output-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctx = await createTestToolContext(dir);
	if (deleteCwd) {
		rmSync(dir, { recursive: true, force: true });
	}
	const tool = createWebSearchTool({
		fetch,
		env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "config.json"), EXA_API_KEY: "key" },
	});
	return async (params: WebSearchParams) => {
		const result = await tool.execute("search", params, undefined, undefined, ctx);
		const { outputPath } = result.details;
		if (outputPath !== undefined) {
			t.after(() => rmSync(outputPath, { force: true }));
		}
		const text = getFirstText(result.content);
		assert.equal(result.isError, false, text);
		assert.ok(
			Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8") <= DEFAULT_MAX_BYTES,
		);
		return {
			text,
			details: result.details,
			structured: expectRecord(result.structuredContent),
			outputPath,
		};
	};
}

await it("renders default Exa synthesis, citations, notices, and distinct sources with repeated snippets", async (t) => {
	const url = "https://example.com/guide/";
	const snippet = "A shared excerpt.\nSecond line.";
	const search = await exaOutput(t, async (_input, init) => {
		assert.ok(typeof init?.body === "string");
		assert.equal(parseJsonRecord(init.body)["type"], "deep");
		return Response.json({
			results: [
				{ url, highlights: [snippet] },
				{
					title: "Duplicate URL",
					url: "https://EXAMPLE.com/guide?utm_source=x#top",
					highlights: ["Discarded"],
				},
				{ title: "Mirror", url: "https://example.com/mirror", highlights: [snippet] },
			],
			output: {
				content: "The guide explains the topic [1].",
				grounding: [
					{
						citations: [
							{ url, title: url },
							{ url: `${url}#chapter`, title: "Chapter" },
						],
					},
				],
			},
			notices: [{ code: "RESTRICTIONS_RELAXED", message: "Exact match was relaxed." }],
			costDollars: { total: 0.012 },
		});
	});
	const { text, details, structured } = await search({ query: "example" });
	assert.match(text, /## Synthesis\nThe guide explains the topic \[1\]\./u);
	assert.ok(text.includes(`Grounding sources:\n- Result 1\n- Chapter: ${url}#chapter`));
	assert.ok(text.includes(`1. ${url}\n   A shared excerpt.\n   Second line.`));
	assert.match(
		text,
		/2\. Mirror\n   URL: https:\/\/example\.com\/mirror\n   \[Same snippet as Result 1\]/u,
	);
	assert.match(text, /Notices: \[RESTRICTIONS_RELAXED\] Exact match was relaxed\./u);
	assert.deepEqual(structured["results"], [
		{ title: url, url, snippet },
		{ title: "Mirror", url: "https://example.com/mirror", snippet },
	]);
	assert.deepEqual(structured["grounding"], [
		{ url, title: url },
		{ url: `${url}#chapter`, title: "Chapter" },
	]);
	assert.deepEqual(details, {
		provider: "exa",
		searchType: "deep",
		resultCount: 2,
		costUsd: 0.012,
	});
});

await it("strips terminal controls and bidi overrides from rendered and structured search output", async (t) => {
	const url = "https://example.com/guide";
	const search = await exaOutput(t, async () =>
		Response.json({
			results: [
				{
					title: "\u001b]0;PWN_TITLE\u0007Safe \u202ETitle",
					url,
					highlights: ["\u001b[31mRed\u001b[0m snippet"],
				},
			],
			output: {
				content: "\u001b]52;c;ZGF0YQ==\u0007Clean synthesis",
				grounding: [{ citations: [{ title: "\u001b]0;PWN_CITE\u0007Cite", url: `${url}/cite` }] }],
			},
			notices: [{ code: "NOTICE", message: "\u001b[2JHeads up" }],
		}),
	);
	const { text, structured } = await search({ query: "\u001b]0;PWN_QUERY\u0007query" });
	assert.doesNotMatch(JSON.stringify({ text, structured }), /\\u001b|\u202E|PWN_|ZGF0YQ/u);
	assert.match(text, /for: query/u);
	assert.match(text, /Clean synthesis[\s\S]*Cite[\s\S]*Safe Title[\s\S]*Red snippet/u);
	assert.match(text, /Heads up/u);
});

await it("spills full results while bounding the inline preview and keeping off-preview grounding useful", async (t) => {
	const snippet = "A".repeat(1_800);
	const url = "https://example.com/item-100";
	const search = await exaOutput(t, async () =>
		Response.json({
			results: Array.from({ length: 100 }, (_, i) => ({
				title: `Result ${i + 1}`,
				url: `https://example.com/item-${i + 1}`,
				highlights: [snippet],
			})),
			output: {
				content: "See the final result.",
				grounding: [{ citations: [{ title: "Result 100", url }] }],
			},
		}),
	);
	const { text, outputPath, structured } = await search({ query: "huge result set", count: 100 });
	assert.ok(Buffer.byteLength(text, "utf8") <= DEFAULT_MAX_BYTES + 1_024);
	assert.ok(text.includes(`- Result 100: ${url}`));
	assert.doesNotMatch(text, /^100\. Result 100/mu);
	assert.ok(outputPath !== undefined);
	assert.equal(structured["outputPath"], outputPath);
	assert.ok(text.includes(`Full search output saved to: ${outputPath}`));
	const saved = readFileSync(outputPath, "utf8");
	assert.ok(saved.includes(`100. Result 100\n   URL: ${url}`));
	assert.equal(saved.split(snippet).length - 1, 100);
});

await it("spills quote-heavy synthesis when only structured output overflows, even after cwd disappears", async (t) => {
	const synthesis = 'Cited "alpha" "beta" "gamma" "delta"\n'.repeat(1_250).trimEnd();
	const search = await exaOutput(
		t,
		async () => Response.json({ results: [], output: { content: synthesis } }),
		true,
	);
	const { text, outputPath, structured } = await search({ query: "quote-heavy synthesis" });
	assert.match(text, /Structured output truncated to fit context budget/u);
	assert.ok(text.includes(synthesis));
	const preview = structured["synthesis"];
	assert.ok(
		typeof preview === "string" && preview.length > 25_000 && preview.length < synthesis.length,
	);
	assert.ok(outputPath !== undefined);
	assert.equal(structured["outputPath"], outputPath);
	assert.ok(readFileSync(outputPath, "utf8").includes(synthesis));
});

await it("keeps the text preview nonempty and bounded when its first line exceeds the context budget", async (t) => {
	const search = await exaOutput(t, async () => Response.json({ results: [] }));
	const query = "q".repeat(DEFAULT_MAX_BYTES + 2_048);
	const { text, outputPath } = await search({ query });
	assert.match(text, /^Exa web search \(deep\) for: q+/u);
	assert.match(text, /\[Truncated to 1\/\d+ lines/u);
	assert.ok(Buffer.byteLength(text, "utf8") <= DEFAULT_MAX_BYTES + 1_024);
	assert.ok(outputPath !== undefined);
	assert.ok(readFileSync(outputPath, "utf8").includes(query));
});

await it("keeps significant URL parameters and never cuts through a UTF-8 character", () => {
	assert.equal(
		normalizeResultUrl("https://DOCS.Example.com/guide/?utm_source=x&b=2&a=1#top"),
		"https://docs.example.com/guide?a=1&b=2",
	);
	assert.equal(sliceUtf8Head("é😀x", 5), "é");
	assert.equal(sliceUtf8Head("é😀x", 6), "é😀");
});

await it("fits single-line synthesis and large source lists into the structured context budget", () => {
	const synthesis = "😀".repeat(DEFAULT_MAX_BYTES / 2);
	const content = buildStructured(
		{ provider: "exa", searchType: "deep", synthesis, results: [] },
		undefined,
	);
	assert.equal(content.truncated, true);
	const preview = expectRecord(content.structured)["synthesis"];
	assert.ok(typeof preview === "string" && preview.length > 20_000 && preview.isWellFormed());
	assert.ok(Buffer.byteLength(JSON.stringify(content.structured), "utf8") <= DEFAULT_MAX_BYTES);
	const results = Array.from({ length: 100 }, (_, i) => ({
		url: `https://example.com/item/${i}`,
		title: `Result ${i}`,
		snippet: "😀 ".repeat(220),
	}));
	const manySources = buildStructured(
		{
			provider: "exa",
			searchType: "deep",
			results,
			grounding: results.map(({ url, title }) => ({ url, title })),
			notices: results.map(({ title }) => `Notice for ${title}`),
		},
		"/tmp/spill.json",
	);
	assert.equal(manySources.truncated, true);
	assert.ok(Buffer.byteLength(JSON.stringify(manySources.structured), "utf8") <= DEFAULT_MAX_BYTES);
});
