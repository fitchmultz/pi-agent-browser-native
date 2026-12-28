import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import { resetBraveRateLimiter, searchBrave } from "../../src/portable/brave.js";
import { renderBrowser, renderEnvelope } from "../../src/portable/browser-output.js";
import type { BrowserFetcher, BrowserProcessResult } from "../../src/portable/env-types.js";
import {
	formatSearchHttpError,
	readSearchHttpErrorCode,
	searchExa,
} from "../../src/portable/exa.js";
import {
	dispatchProviderSearch,
	parseSearchInputs,
	validateProviderParams,
} from "../../src/portable/search-common.js";
import { DEFAULT_MAX_BYTES, sliceUtf8Head } from "../../src/portable/text.js";
import { buildStructured, formatWebSearchText } from "../../src/portable/web-search-format.js";
import { expectRecord, parseJsonRecord } from "../helpers.js";

function proc(stdout: string): BrowserProcessResult {
	return { stdout, stderr: "", exitCode: 0, timedOut: false, aborted: false };
}

function requestUrl(input: string | URL | Request): string {
	return input instanceof Request ? input.url : String(input);
}

nodeDescribe("portable browser output", () => {
	nodeIt("strips lifecycle only at envelope boundaries", () => {
		const single = JSON.stringify({
			success: true,
			data: {
				result: { lifecycle: "app-value" },
				title: "Nested",
				lifecycle: { launched: true },
			},
			error: null,
		});
		const singleRendered = renderBrowser(proc(single), parseArgv(["eval", "x"]));
		const singleData = expectRecord(singleRendered.structured.data);
		assert.deepEqual(singleData.result, { lifecycle: "app-value" });
		assert.equal(singleData.lifecycle, undefined);

		const batchStdout = JSON.stringify({
			success: true,
			data: {
				count: 2,
				lifecycle: { wrapper: true },
				results: [
					{
						command: ["open"],
						success: true,
						result: { url: "https://example.com", lifecycle: { launched: true } },
					},
					{
						command: ["eval", "x"],
						success: true,
						result: {
							result: { lifecycle: "app-value" },
							lifecycle: { launched: true },
						},
					},
				],
			},
		});
		const batchRendered = renderEnvelope(proc(batchStdout), parseArgv(["batch", "--json"]), {
			stripLifecycle: true,
		});
		const payload = parseJsonRecord(batchRendered.full);
		const batchData = expectRecord(payload.data);
		assert.equal(batchData.lifecycle, undefined);
		const results = batchData.results;
		assert.ok(Array.isArray(results));
		const step0Result = expectRecord(expectRecord(results[0]).result);
		assert.equal(step0Result.lifecycle, undefined);
		assert.equal(step0Result.url, "https://example.com");
		const step1Result = expectRecord(expectRecord(results[1]).result);
		assert.equal(step1Result.lifecycle, undefined);
		assert.deepEqual(step1Result.result, { lifecycle: "app-value" });
	});

	nodeIt("preserves raw non-envelope JSON output", () => {
		const parsed = parseArgv(["eval", "1", "--json", "false"]);
		const titleText = '{"title":"Only Title"}';
		const title = renderBrowser(proc(titleText), parsed);
		assert.equal(title.full, titleText);
		assert.equal(title.structured.text, titleText);
		assert.equal(Object.hasOwn(title.structured, "data"), false);

		const largeId = '{"id":12345678901234567890}';
		const idRendered = renderBrowser(proc(largeId), parsed);
		assert.equal(idRendered.full, largeId);
		assert.equal(idRendered.structured.text, largeId);
	});
});

nodeDescribe("portable web search core", () => {
	nodeIt("maps top-level Exa error type values", async () => {
		const code = await readSearchHttpErrorCode(
			Response.json({ type: "invalid_request_error" }, { status: 400 }),
		);
		assert.equal(code, "INVALID_REQUEST_ERROR");
	});

	nodeIt("retains Brave results whose extra_snippets is null", async () => {
		resetBraveRateLimiter();
		const fetcher: BrowserFetcher = async () =>
			Response.json({
				web: {
					results: [
						{
							title: "Null snippets",
							url: "https://example.com/null",
							description: "Description stays",
							extra_snippets: null,
						},
					],
				},
			});
		const response = await searchBrave({
			apiKey: "k",
			fetcher,
			query: "q",
			count: 3,
			endpoint: "https://brave.test/web/search",
			rateLimitMs: 0,
		});
		assert.deepEqual(response.results, [
			{
				title: "Null snippets",
				url: "https://example.com/null",
				snippet: "Description stays",
			},
		]);
		assert.match(formatWebSearchText("q", response), /Null snippets[\s\S]*Description stays/u);
	});

	nodeIt("maps provider error codes without leaking raw bodies", async () => {
		const braveInvalid = formatSearchHttpError("Brave", 422, "SUBSCRIPTION_TOKEN_INVALID");
		const braveParams = formatSearchHttpError("Brave", 422, "VALIDATION");
		assert.match(braveInvalid, /API key was rejected/u);
		assert.match(braveParams, /parameters were rejected/u);
		assert.match(formatSearchHttpError("Brave", 400, "OPTION_NOT_IN_PLAN"), /plan/u);
		assert.match(formatSearchHttpError("Brave", 429, "QUOTA_LIMITED"), /quota/u);
		assert.match(formatSearchHttpError("Brave", 429, "RATE_LIMITED"), /rate limit/u);
		assert.match(formatSearchHttpError("Exa", 402, "NO_MORE_CREDITS"), /insufficient Exa credits/u);
		assert.match(formatSearchHttpError("Exa", 402, "X402_PAYMENT_REQUIRED"), /EXA_API_KEY/u);
		assert.match(formatSearchHttpError("Exa", 403, "FEATURE_DISABLED"), /search type/u);
		assert.match(formatSearchHttpError("Exa", 403, "REGION_UNAVAILABLE"), /region/u);
		assert.match(formatSearchHttpError("Exa", 403, "PROHIBITED_CONTENT"), /content policy/u);
		assert.match(formatSearchHttpError("Exa", 429, "CONCURRENCY_LIMIT_REACHED"), /concurrency/u);

		const braveFetcher: BrowserFetcher = async () =>
			Response.json(
				{
					type: "ErrorResponse",
					error: { code: "SUBSCRIPTION_TOKEN_INVALID", detail: "SECRET_DETAIL_BODY" },
				},
				{ status: 422 },
			);
		await assert.rejects(
			() =>
				searchBrave({
					apiKey: "k",
					fetcher: braveFetcher,
					query: "q",
					count: 1,
					endpoint: "https://brave.test/web/search",
					rateLimitMs: 0,
				}),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : "";
				assert.match(message, /API key was rejected/u);
				assert.ok(!message.includes("SECRET_DETAIL_BODY"));
				return true;
			},
		);

		const exaFetcher: BrowserFetcher = async () =>
			Response.json(
				{ requestId: "rid", error: "SECRET_DETAIL_BODY", tag: "NO_MORE_CREDITS" },
				{ status: 402 },
			);
		await assert.rejects(
			() =>
				searchExa({
					apiKey: "k",
					fetcher: exaFetcher,
					query: "q",
					searchType: "auto",
					count: 1,
					endpoint: "https://exa.test/search",
				}),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : "";
				assert.match(message, /insufficient Exa credits/u);
				assert.ok(!message.includes("SECRET_DETAIL_BODY"));
				return true;
			},
		);
	});

	nodeIt("slices UTF-8 heads safely and clamps single-line synthesis within budget", () => {
		assert.equal(sliceUtf8Head("hello", 10), "hello");
		assert.equal(sliceUtf8Head("hello", 3), "hel");
		assert.equal(sliceUtf8Head("éé", 3), "é");
		assert.equal(sliceUtf8Head("😀😀", 4), "😀");
		assert.equal(sliceUtf8Head("😀", 3), "");
		assert.equal(sliceUtf8Head("abc", 0), "");

		const singleLine = "x".repeat(60_000);
		const built = buildStructured(
			{ provider: "exa", searchType: "auto", synthesis: singleLine, results: [] },
			undefined,
		);
		assert.equal(built.truncated, true);
		const structured = expectRecord(built.structured);
		const synthesis = structured.synthesis;
		assert.ok(typeof synthesis === "string");
		assert.ok(synthesis.length > 40_000);
		assert.ok(Buffer.byteLength(JSON.stringify(built.structured), "utf8") <= DEFAULT_MAX_BYTES);
	});

	nodeIt("validates provider-specific options before and after automatic selection", () => {
		const exa = parseSearchInputs({
			query: "q",
			includeDomains: ["a.com"],
			objective: " ",
			searchType: "deep",
			synthesize: false,
		});
		assert.ok(exa.ok);
		const mismatch = validateProviderParams(
			"brave",
			exa.inputs.exaOnlyParams,
			exa.inputs.braveOnlyParams,
			false,
		);
		assert.ok(mismatch);
		assert.match(mismatch.message, /includeDomains, searchType, synthesize.*EXA_API_KEY/u);
		assert.doesNotMatch(mismatch.message, /objective/u);

		const empty = parseSearchInputs({ query: "  " });
		assert.equal(empty.ok, false);
		const mixed = parseSearchInputs({ query: "q", includeDomains: ["a"], offset: 1 });
		assert.equal(mixed.ok, false);
		const badLang = parseSearchInputs({ query: "q", searchLang: "xx-invalid" });
		assert.ok(!badLang.ok);
		assert.match(badLang.error.message, /Unsupported Brave searchLang/u);
		const valid = parseSearchInputs({ query: "  hello ", searchLang: "en-US", offset: 0 });
		assert.ok(valid.ok);
		assert.deepEqual(valid.inputs.braveOnlyParams, ["offset", "searchLang"]);
		assert.equal(valid.inputs.query, "hello");
		assert.equal(valid.inputs.normalizedSearchLang, "en");
		const invalidProvider = parseSearchInputs({
			query: "q",
			provider: "brave",
			searchType: "deep",
		});
		assert.ok(!invalidProvider.ok);
		assert.match(invalidProvider.error.message, /searchType.*provider: "exa"/u);
	});

	nodeIt("dispatches provider options and shared search filters", async () => {
		const exaCalls: Record<string, unknown>[] = [];
		const exaFetcher: BrowserFetcher = async (input, init) => {
			assert.equal(requestUrl(input), "https://exa.test/search");
			assert.ok(typeof init?.body === "string");
			exaCalls.push(parseJsonRecord(init.body));
			return Response.json({ results: [] });
		};
		const exa = await dispatchProviderSearch({
			provider: "exa",
			apiKey: "k",
			fetcher: exaFetcher,
			query: "q",
			count: 2,
			params: { query: "q", searchType: "deep", includeDomains: ["example.com"] },
			defaultSearchType: "auto",
			exaEndpoint: "https://exa.test/search",
		});
		assert.equal(exa.provider, "exa");
		assert.equal(exaCalls.length, 1);
		const [body] = exaCalls;
		assert.ok(body);
		assert.equal(body.type, "deep");
		assert.deepEqual(body.includeDomains, ["example.com"]);

		resetBraveRateLimiter();
		const braveCalls: string[] = [];
		const braveFetcher: BrowserFetcher = async (input) => {
			braveCalls.push(requestUrl(input));
			return Response.json({ web: { results: [] } });
		};
		const brave = await dispatchProviderSearch({
			provider: "brave",
			apiKey: "k",
			fetcher: braveFetcher,
			query: "q",
			count: 2,
			params: { query: "q", offset: 1, country: "us", freshness: "pw", safesearch: "strict" },
			defaultSearchType: "deep",
			normalizedSearchLang: "en",
			braveEndpoint: "https://brave.test/web/search",
			braveRateLimitMs: 0,
		});
		assert.equal(brave.provider, "brave");
		assert.equal(braveCalls.length, 1);
		const filters = new URL(braveCalls[0] ?? "").searchParams;
		assert.equal(filters.get("offset"), "1");
		assert.equal(filters.get("search_lang"), "en");
		assert.equal(filters.get("country"), "US");
		assert.equal(filters.get("freshness"), "pw");
		assert.equal(filters.get("safesearch"), "strict");
	});
});
