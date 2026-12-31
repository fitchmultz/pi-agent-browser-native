import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resetBraveRateLimiter, searchBrave } from "../../src/portable/brave.js";
import { buildExaPayload, readSearchHttpErrorCode, searchExa } from "../../src/portable/exa.js";
import { dispatchProviderSearch } from "../../src/portable/search-common.js";

const request = { apiKey: "key", query: "node version", count: 3 };
const exa = { ...request, searchType: "deep" } as const;
const brave = { ...request, rateLimitMs: 0 };

function isolateBraveQueue(t: TestContext): void {
	resetBraveRateLimiter();
	t.after(resetBraveRateLimiter);
}

await it("builds Exa research requests and only asks for synthesis in enabled deep modes", () => {
	const payload = buildExaPayload({
		...exa,
		objective: "CLI flags and limitations",
		additionalQueries: ["node CLI flags"],
		includeDomains: ["nodejs.org"],
		freshness: "pm",
		country: "us",
		safesearch: "moderate",
	});
	assert.deepEqual(payload["outputSchema"], { type: "text" });
	assert.deepEqual(payload["additionalQueries"], ["node CLI flags"]);
	assert.deepEqual(payload["includeDomains"], ["nodejs.org"]);
	assert.equal(payload["userLocation"], "US");
	assert.equal(payload["moderation"], true);
	assert.match(String(payload["startPublishedDate"]), /^\d{4}-\d{2}-\d{2}T/u);
	assert.deepEqual(payload["contents"], {
		highlights: { maxCharacters: 2000, query: "CLI flags and limitations" },
	});
	assert.equal(buildExaPayload({ ...exa, searchType: "lite" })["outputSchema"], undefined);
	assert.equal(buildExaPayload({ ...exa, synthesize: false })["outputSchema"], undefined);
});

await it("parses nullable Exa response fields and keeps the truncated snippet well-formed", async () => {
	const snippet = "a".repeat(1_999);
	const result = await searchExa({
		...exa,
		fetcher: async () =>
			Response.json({
				output: {
					content: "Summary",
					grounding: [
						{
							url: null,
							title: null,
							citations: [{ url: "https://example.com/cite", title: "Cite" }],
						},
					],
				},
				notices: [{ code: null, path: null, message: "Notice ok" }],
				costDollars: { total: null },
				results: [{ url: "https://example.com/doc", title: "Doc", text: `${snippet}😀tail` }],
			}),
	});
	assert.deepEqual(result.grounding, [{ url: "https://example.com/cite", title: "Cite" }]);
	assert.deepEqual(result.notices, ["Notice ok"]);
	assert.equal(result.costUsd, undefined);
	assert.equal(result.results[0]?.snippet, snippet);
});

await it("decodes Brave entities once and keeps descriptions when extra snippets are null", async () => {
	const url = "https://example.com/entities";
	const result = await searchBrave({
		...brave,
		fetcher: async () =>
			Response.json({
				web: {
					results: [
						{
							title: "&#38;lt;tag&#x26;quot; &#xD800; &#57343; &#x1F600; &quot;ok&quot;",
							url,
							description: "&amp;lt;script&amp;gt;",
							extra_snippets: null,
						},
					],
				},
			}),
	});
	assert.deepEqual(result.results, [
		{ title: '&lt;tag&quot; &#xD800; &#57343; 😀 "ok"', url, snippet: "&lt;script&gt;" },
	]);
});

await it("maps provider-specific failure codes to actionable hints without revealing response bodies", async () => {
	const hidden = "PRIVATE_DETAIL_BODY";
	for (const [status, tag, hint] of [
		[402, "NO_MORE_CREDITS", /insufficient Exa credits/u],
		[403, "REGION_UNAVAILABLE", /endpoint for your region/u],
		[429, "CONCURRENCY_LIMIT_REACHED", /in-flight searches/u],
	] as const) {
		await assert.rejects(
			searchExa({ ...exa, fetcher: async () => Response.json({ error: hidden, tag }, { status }) }),
			{ message: new RegExp(`^(?!.*${hidden}).*${hint.source}`, "u") },
		);
	}
	for (const [status, code, hint] of [
		[422, "SUBSCRIPTION_TOKEN_INVALID", /API key was rejected/u],
		[429, "QUOTA_LIMITED", /Monthly quota/u],
		[429, "RATE_LIMITED", /rate limit was exceeded/u],
	] as const) {
		await assert.rejects(
			searchBrave({
				...brave,
				fetcher: async () =>
					Response.json({ type: "ErrorResponse", error: { code, detail: hidden } }, { status }),
			}),
			{ message: new RegExp(`^(?!.*${hidden}).*${hint.source}`, "u") },
		);
	}
	assert.equal(
		await readSearchHttpErrorCode(
			Response.json({ type: "invalid_request_error" }, { status: 400 }),
		),
		"INVALID_REQUEST_ERROR",
	);
});

await it("rejects malformed upstream success bodies without echoing their contents", async () => {
	const html = "<html>PRIVATE_PORTAL_BODY</html>";
	await assert.rejects(searchExa({ ...exa, fetcher: async () => new Response(html) }), {
		message: /^(?!.*PRIVATE_PORTAL_BODY).*invalid JSON/u,
	});
	await assert.rejects(
		searchBrave({
			...brave,
			fetcher: async () => Response.json({ type: "ErrorResponse", web: { results: [] } }),
		}),
		/unexpected response shape/u,
	);
	const locked = new Response('{"code":"ERR"}', { status: 400 });
	assert.ok(locked.body);
	const reader = locked.body.getReader();
	try {
		assert.equal(await readSearchHttpErrorCode(locked), undefined);
	} finally {
		await reader.cancel();
		reader.releaseLock();
	}
});

await it("applies the Exa fetch deadline and reports cancellation during an HTTP error body", async (t) => {
	const fetcher = t.mock.fn<typeof fetch>(async () => Response.json({ results: [] }));
	await assert.rejects(
		searchExa({ ...exa, fetcher, signal: AbortSignal.abort() }),
		/Exa search aborted/u,
	);
	assert.equal(fetcher.mock.callCount(), 0);
	await assert.rejects(
		searchExa({
			...exa,
			timeoutMs: 5,
			signal: t.signal,
			fetcher: async (_input, init) => {
				assert.ok(init?.signal);
				await delay(100, undefined, { signal: init.signal });
				return Response.json({ results: [] });
			},
		}),
		/Exa search timed out/u,
	);
	const controller = new AbortController();
	await assert.rejects(
		searchExa({
			...exa,
			signal: controller.signal,
			fetcher: async () =>
				new Response(
					new ReadableStream({
						pull(stream) {
							controller.abort("cancelled");
							stream.error(new Error("body cancelled"));
						},
					}),
					{ status: 500 },
				),
		}),
		/Exa search aborted/u,
	);
});

await it(
	"keeps Brave requests spaced across wall-clock jumps and skips a cancelled queued request",
	{ timeout: 2_000 },
	async (t) => {
		isolateBraveQueue(t);
		t.mock.timers.enable({ apis: ["Date"], now: 120_000 });
		const seen: { query: string | null; at: number }[] = [];
		const fetcher: typeof fetch = async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			seen.push({ query: url.searchParams.get("q"), at: performance.now() });
			return Response.json({ web: { results: [] } });
		};
		const options = { ...brave, fetcher, rateLimitMs: 100 };
		await searchBrave({ ...options, query: "first", signal: t.signal });
		t.mock.timers.setTime(1);
		const cancel = new AbortController();
		const queued = searchBrave({ ...options, query: "cancelled", signal: cancel.signal });
		await Promise.resolve();
		cancel.abort();
		await assert.rejects(queued, /Brave search aborted/u);
		await searchBrave({ ...options, query: "last", signal: t.signal });
		assert.deepEqual(
			seen.map(({ query }) => query),
			["first", "last"],
		);
		const [first, last] = seen;
		assert.ok(first !== undefined && last !== undefined && last.at - first.at >= 90);
	},
);

await it("normalizes default Brave endpoint and language without sending a blank country", async () => {
	await dispatchProviderSearch({
		...request,
		provider: "brave",
		params: { query: request.query, country: " ", searchLang: "en-US", offset: 1 },
		defaultSearchType: "auto",
		braveEndpoint: " ",
		braveRateLimitMs: 0,
		fetcher: async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			assert.equal(url.origin, "https://api.search.brave.com");
			assert.equal(url.searchParams.get("country"), null);
			assert.equal(url.searchParams.get("search_lang"), "en");
			assert.equal(url.searchParams.get("offset"), "1");
			return Response.json({ web: { results: [] } });
		},
	});
});
