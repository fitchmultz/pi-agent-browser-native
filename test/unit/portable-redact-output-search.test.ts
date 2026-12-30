import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import { resetBraveRateLimiter, searchBrave } from "../../src/portable/brave.js";
import {
	inlineSnapshotText,
	isJson,
	renderBrowser,
	renderEnvelope,
	stringify,
} from "../../src/portable/browser-output.js";
import type { BrowserFetcher, BrowserProcessResult } from "../../src/portable/env-types.js";
import {
	buildExaPayload,
	formatSearchHttpError,
	normalizeSearchTimeoutMs,
	readSearchHttpErrorCode,
	searchExa,
} from "../../src/portable/exa.js";
import {
	ArgvRedactor,
	redactArgv,
	redactArgvItems,
	redactChunks,
	redactText,
	redactUrl,
	redactValue,
} from "../../src/portable/redact.js";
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

	nodeIt("matches JSON.stringify semantics in stringify iterative RangeError fallback", () => {
		const sparse: unknown[] = [];
		sparse[0] = 1;
		sparse[2] = undefined;
		sparse[3] = () => "fn";
		sparse[4] = Symbol("sym");
		sparse[5] = { toJSON: () => undefined };
		sparse[6] = { toJSON: () => "custom" };
		const leaf = {
			keep: "ok",
			undef: undefined,
			fn: () => 1,
			sym: Symbol("k"),
			onlyOmitted: { a: undefined, b: Symbol("b") },
			date: new Date("2026-01-02T03:04:05.000Z"),
			nested: { toJSON: () => ({ inside: true, drop: undefined }) },
			sparse,
		};
		let deep: unknown = leaf;
		for (let i = 0; i < 15_000; i++) {
			deep = [deep];
		}
		const serialized = stringify(deep, false);
		let inner = serialized;
		for (let i = 0; i < 15_000; i++) {
			assert.ok(inner.startsWith("[") && inner.endsWith("]"));
			inner = inner.slice(1, -1);
		}
		assert.deepEqual(JSON.parse(inner), {
			keep: "ok",
			onlyOmitted: {},
			date: "2026-01-02T03:04:05.000Z",
			nested: { inside: true },
			sparse: [1, null, null, null, null, null, "custom"],
		});

		let deepPretty: unknown = { ok: true, omit: undefined };
		for (let i = 0; i < 20_000; i++) {
			deepPretty = [deepPretty];
		}
		const deepPrettyResult = stringify(deepPretty, true);
		assert.equal(deepPrettyResult.length, 40_000 + '{"ok":true}'.length);
		let deepInner = deepPrettyResult;
		for (let i = 0; i < 20_000; i++) {
			assert.ok(deepInner.startsWith("[") && deepInner.endsWith("]"));
			deepInner = deepInner.slice(1, -1);
		}
		assert.deepEqual(JSON.parse(deepInner), { ok: true });
		assert.equal(
			stringify({ a: 1, arr: [1, 2] }, true),
			JSON.stringify({ a: 1, arr: [1, 2] }, null, 2),
		);
	});

	nodeIt(
		"validates JSON values iteratively with cycle, DAG, prototype, and sparse-hole checks",
		() => {
			const cycle: unknown[] = [];
			cycle.push(cycle);
			assert.equal(isJson(cycle), false);

			const objA: Record<string, unknown> = {};
			const objB: Record<string, unknown> = { a: objA };
			objA.b = objB;
			assert.equal(isJson(objA), false);

			let dag: unknown = { leaf: 1 };
			for (let i = 0; i < 60; i++) {
				dag = [dag, dag];
			}
			assert.equal(isJson(dag), true);

			const nullProto: unknown = Object.create(null);
			Object.defineProperty(nullProto, "ok", {
				value: [true, null, "text", 42],
				enumerable: true,
			});
			assert.equal(isJson(nullProto), true);

			assert.equal(isJson(new Date()), false);
			assert.equal(isJson(new Map()), false);
			assert.equal(isJson(/abc/u), false);
			assert.equal(isJson(new Number(1)), false);
			const sparse: unknown[] = [];
			sparse[1] = "only-second";
			assert.equal(isJson(sparse), false);
		},
	);

	nodeIt(
		"trims stdout before stderr fallback and aligns failed batch error/lifecycle parity",
		() => {
			const whitespaceStdout: BrowserProcessResult = {
				stdout: "   \n\t ",
				stderr: "  stderr diagnostic  ",
				exitCode: 0,
				timedOut: false,
				aborted: false,
			};
			assert.equal(
				renderBrowser(whitespaceStdout, parseArgv(["eval", "1", "--json"])).full,
				"stderr diagnostic",
			);
			assert.equal(
				renderBrowser(whitespaceStdout, parseArgv(["eval", "1"])).full,
				"stderr diagnostic",
			);

			const failedWithTopError = JSON.stringify({
				success: false,
				error: "Batch aborted with Bearer secret-token-1234",
				data: {
					results: [{ command: ["click"], success: false, error: "Element missing" }],
				},
			});
			const failedRendered = renderBrowser(proc(failedWithTopError), parseArgv(["batch"]));
			assert.match(
				failedRendered.full,
				/^Error: Batch aborted with Bearer \[REDACTED\]\n\nOne or more batch steps failed:\n- Step 1 \(click\): Element missing\n\n/u,
			);

			const failedWithoutTopError = JSON.stringify({
				success: false,
				data: {
					results: [{ command: ["click"], success: false, error: "Element missing" }],
				},
			});
			const noTopRendered = renderBrowser(proc(failedWithoutTopError), parseArgv(["batch"]));
			assert.match(noTopRendered.full, /^One or more batch steps failed:\n- Step 1 \(click\):/u);

			const wrappedWithRootLifecycle = JSON.stringify({
				success: true,
				lifecycle: { launched: true },
				data: {
					count: 1,
					lifecycle: { inner: true },
					results: [{ command: ["open"], success: true, result: { url: "https://example.com" } }],
				},
			});
			const wrappedRendered = renderEnvelope(
				proc(wrappedWithRootLifecycle),
				parseArgv(["batch", "--json"]),
				{ stripLifecycle: true },
			);
			const parsedWrapped = parseJsonRecord(wrappedRendered.full);
			assert.equal(Object.hasOwn(parsedWrapped, "lifecycle"), false);
			assert.equal(Object.hasOwn(expectRecord(parsedWrapped.data), "lifecycle"), false);
		},
	);

	nodeIt("guards batch snapshot --json=true and skips re-stringifying unchanged batches", () => {
		const snapshotData = {
			snapshot: '- button "Go" [ref=e1]',
			refs: { e1: { role: "button", name: "Go" } },
		};
		const batchData = {
			count: 2,
			results: [
				{ command: ["snapshot", "--json=true"], success: true, result: snapshotData },
				{ command: ["open", "https://example.com"], success: true, result: { ok: true } },
			],
		};
		const sentinel = "ORIGINAL_UNTOUCHED_TEXT";
		const out = inlineSnapshotText(
			{
				ok: true,
				data: batchData,
				error: undefined,
				code: undefined,
				warning: undefined,
				isBatch: true,
			},
			batchData,
			sentinel,
		);
		assert.equal(out, sentinel);
	});
});

nodeDescribe("portable redaction hardening", () => {
	nodeIt("redacts OAuth fragments, normalized keys, and malformed URLs", () => {
		const oauth = redactUrl(
			"https://app.example.com/cb#access_token=tok123&state=keep&id-token=jwt999",
		);
		assert.ok(!oauth.includes("tok123"));
		assert.ok(!oauth.includes("jwt999"));
		assert.ok(oauth.includes("state=keep"));

		const anchor = "https://docs.example.com/guide#getting-started";
		assert.equal(redactUrl(anchor), anchor);

		const normalized = redactUrl(
			"https://api.example.com/v1?X-Api-Key=k1&x-auth-token=k2&session-key=k3&csrf-token=k4&xsrf-token=k5&private-key=k6&page=2",
		);
		for (const leaked of ["k1", "k2", "k3", "k4", "k5", "k6"]) {
			assert.ok(!normalized.includes(leaked));
		}
		assert.ok(normalized.includes("page=2"));

		const badPort = redactUrl(
			"https://alice:hunter2@example.com:99999/cb?access_token=secretval99&page=1#csrf-token=cs1",
		);
		assert.ok(!badPort.includes("hunter2"));
		assert.ok(!badPort.includes("secretval99"));
		assert.ok(!badPort.includes("cs1"));
		assert.ok(badPort.includes("page=1"));

		const badIpv6 = redactUrl("https://u:p@[::1::bad]/cb?x-api-key=secret");
		assert.ok(!badIpv6.includes(":p@"));
		assert.ok(!badIpv6.includes("secret"));
	});

	nodeIt(
		"matches schemes, bearer casing, headers, sensitive keys, and horizontal whitespace consistently",
		() => {
			const sample = [
				"bearer abcdefgh12345678 and BEARER zzzzzzzz99999999",
				"basic settings stay visible while Basic dXNlcjpwYXNz is hidden",
				"WS://u:p@socket.test/feed?token=t1",
				"wss://socket.test/feed#access_token=t2",
				"SOCKS5://proxyuser:proxypass@127.0.0.1:1080",
				"socks5h://proxyuser:proxypass@127.0.0.1:1080",
				"X-Subscription-Token: sub-secret-99",
				"Api-Key: api-secret-88",
				"Proxy-Authorization: proxy-secret-77",
				"Cookie:\nTitle: Public page",
				"Cookie:   \nAnother: Visible",
				"Cookie:   ",
			].join("\n");
			const textOut = redactText(sample);
			for (const secret of [
				"abcdefgh12345678",
				"zzzzzzzz99999999",
				"dXNlcjpwYXNz",
				"t1",
				"t2",
				"proxypass",
				"sub-secret-99",
				"api-secret-88",
				"proxy-secret-77",
			]) {
				assert.ok(!textOut.includes(secret), `leaked ${secret}`);
			}
			assert.ok(textOut.includes("basic settings stay visible"));
			assert.ok(textOut.includes("Cookie:\nTitle: Public page"));
			assert.ok(textOut.includes("Cookie:   \nAnother: Visible"));
			assert.ok(textOut.endsWith("Cookie:   "));

			const streamingLine =
				"prefix X-Subscription-Token: sub-secret-99 Proxy-Authorization: proxy-secret-77 Cookie:\nTitle: Public";
			const expectedStream = redactText(streamingLine);
			for (let cut = 1; cut < streamingLine.length; cut++) {
				const chunked = [
					...redactChunks([streamingLine.slice(0, cut), streamingLine.slice(cut)]),
				].join("");
				assert.equal(chunked, expectedStream);
			}

			const safeObj = expectRecord(
				redactValue({
					auth_token: "s1",
					"auth-token": "s2",
					session_token: "s3",
					secret_key: "s4",
					"x-subscription-token": "s5",
					publicField: "visible",
				}),
			);
			assert.equal(safeObj.auth_token, "[REDACTED]");
			assert.equal(safeObj["auth-token"], "[REDACTED]");
			assert.equal(safeObj.session_token, "[REDACTED]");
			assert.equal(safeObj.secret_key, "[REDACTED]");
			assert.equal(safeObj["x-subscription-token"], "[REDACTED]");
			assert.equal(safeObj.publicField, "visible");
		},
	);

	nodeIt("uses explicit command/positional-slot state in ArgvRedactor", () => {
		assert.deepEqual(
			redactArgv([
				"--session",
				"my-sess",
				"cookies",
				"set",
				"--url",
				"https://example.com",
				"--domain",
				"example.com",
				"--path",
				"/",
				"--expires",
				"1700000000",
				"--same-site",
				"Strict",
				"--http-only",
				"--secure",
				"sid",
				"-dash-secret-value",
			]),
			[
				"--session",
				"my-sess",
				"cookies",
				"set",
				"--url",
				"https://example.com",
				"--domain",
				"example.com",
				"--path",
				"/",
				"--expires",
				"1700000000",
				"--same-site",
				"Strict",
				"--http-only",
				"--secure",
				"sid",
				"[REDACTED]",
			],
		);
		assert.deepEqual(redactArgv(["cookies", "set", "--curl", "/tmp/request.curl"]), [
			"cookies",
			"set",
			"--curl",
			"/tmp/request.curl",
		]);
		assert.deepEqual(redactArgv(["storage", "local", "set", "k", "-secret"]), [
			"storage",
			"local",
			"set",
			"k",
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgv(["storage", "session", "set", "--json", "k", "-secret"]), [
			"storage",
			"session",
			"set",
			"--json",
			"k",
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgv(["set", "credentials", "alice", "-hunter2"]), [
			"set",
			"credentials",
			"alice",
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgv(["set", "headers", '{"Authorization":"Bearer abc"}']), [
			"set",
			"headers",
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgvItems(["cookies", "set", 123, "-mixed-secret"]), [
			"cookies",
			"set",
			123,
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgv(["cookies", "set", "--json", "true", "sid", "hunter2"]), [
			"cookies",
			"set",
			"--json",
			"true",
			"sid",
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgvItems(["cookies", "set", "--json", "true", 123, "hunter2"]), [
			"cookies",
			"set",
			"--json",
			"true",
			123,
			"[REDACTED]",
		]);
		const streamingRedactor = new ArgvRedactor();
		const streamTokens = ["cookies", "set", "--json", "true", "sid", "hunter2"];
		const streamDecisions = streamTokens.map((token) => streamingRedactor.stepString(token, true));
		assert.deepEqual(streamDecisions, [
			{ kind: "stream" },
			{ kind: "stream" },
			{ kind: "stream" },
			{ kind: "stream" },
			{ kind: "stream" },
			{ kind: "replace", value: "[REDACTED]" },
		]);
		assert.deepEqual(redactArgv(["--restore", "my-profile", "cookies", "set", "sid", "hunter2"]), [
			"--restore",
			"my-profile",
			"cookies",
			"set",
			"sid",
			"[REDACTED]",
		]);
		assert.deepEqual(redactArgv(["--restore", "cookies", "set", "sid", "hunter2"]), [
			"--restore",
			"cookies",
			"set",
			"sid",
			"[REDACTED]",
		]);
		assert.deepEqual(
			redactArgvItems(["--restore", "my-profile", "cookies", "set", 123, "hunter2"]),
			["--restore", "my-profile", "cookies", "set", 123, "[REDACTED]"],
		);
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
		assert.equal(sliceUtf8Head("abc", Number.NaN), "");
		assert.equal(sliceUtf8Head("abc", Number.POSITIVE_INFINITY), "abc");
		assert.equal(sliceUtf8Head("abc", -5), "");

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

		const shortFirstLine = `Short heading\n${"x".repeat(60_000)}`;
		const multiBuilt = buildStructured(
			{ provider: "exa", searchType: "deep", synthesis: shortFirstLine, results: [] },
			undefined,
		);
		const multiSynthesis = expectRecord(multiBuilt.structured).synthesis;
		assert.ok(typeof multiSynthesis === "string");
		assert.ok(multiSynthesis.startsWith("Short heading\n"));
		assert.ok(multiSynthesis.length > 40_000);
		assert.ok(
			Buffer.byteLength(JSON.stringify(multiBuilt.structured), "utf8") <= DEFAULT_MAX_BYTES,
		);

		const manyNotices = Array.from({ length: 400 }, (_, i) => `notice-${i}-😀-${"n".repeat(120)}`);
		const manyGrounding = Array.from({ length: 400 }, (_, i) => ({
			url: `https://example.com/${i}`,
			title: `Title ${i} ${"g".repeat(120)}`,
		}));
		const manyResults = Array.from({ length: 200 }, (_, i) => ({
			title: `Result ${i}`,
			url: `https://example.com/r/${i}`,
			snippet: `Snippet ${i} 😀 ${"s".repeat(400)}`,
		}));
		const budgeted = buildStructured(
			{
				provider: "exa",
				searchType: "deep",
				notices: manyNotices,
				grounding: manyGrounding,
				results: manyResults,
			},
			"/tmp/spill.json",
		);
		assert.equal(budgeted.truncated, true);
		const budgetedBytes = Buffer.byteLength(JSON.stringify(budgeted.structured), "utf8");
		assert.ok(budgetedBytes <= DEFAULT_MAX_BYTES);
		assert.ok(budgetedBytes > DEFAULT_MAX_BYTES - 1_000);
	});

	nodeIt(
		"decodes Brave HTML entities in one pass, validates before rate limit, and rejects error shapes",
		async () => {
			resetBraveRateLimiter();
			await assert.rejects(
				() =>
					searchBrave({
						apiKey: "k",
						fetcher: async () => Response.json({ web: { results: [] } }),
						query: "q",
						count: 1,
						endpoint: "not-a-valid-url",
						rateLimitMs: 10_000,
					}),
				TypeError,
			);
			const start = performance.now();
			const decoded = await searchBrave({
				apiKey: "k",
				fetcher: async () =>
					Response.json({
						web: {
							results: [
								{
									title: "&#38;lt;tag&#x26;quot; &#xD800; &#57343; &#x1F600; &quot;ok&quot;",
									url: "https://example.com/entities",
									description: "&amp;lt;script&amp;gt;",
								},
							],
						},
					}),
				query: "q",
				count: 1,
				endpoint: "https://brave.test/web/search",
				rateLimitMs: 10_000,
			});
			assert.ok(performance.now() - start < 2_000);
			const firstDecoded = decoded.results[0];
			assert.ok(firstDecoded !== undefined);
			assert.equal(firstDecoded.title, '&lt;tag&quot; &#xD800; &#57343; 😀 "ok"');
			assert.equal(firstDecoded.snippet, "&lt;script&gt;");

			for (const payload of [
				{ type: "ErrorResponse", web: { results: [] } },
				{ error: { code: "BAD" } },
			]) {
				await assert.rejects(
					() =>
						searchBrave({
							apiKey: "k",
							fetcher: async () => Response.json(payload),
							query: "q",
							count: 1,
							endpoint: "https://brave.test/web/search",
							rateLimitMs: 0,
						}),
					/unexpected response shape/u,
				);
			}
		},
	);

	nodeIt(
		"handles nullable Exa fields, surrogate-safe highlight slicing, locked bodies, aborts, and NaN guards",
		async () => {
			const emojiText = `${"a".repeat(1999)}😀tail`;
			const exa = await searchExa({
				apiKey: "k",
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
						results: [{ url: "https://example.com/doc", title: "Doc", text: emojiText }],
					}),
				query: "q",
				searchType: "deep",
				count: 1,
				endpoint: "https://exa.test/search",
			});
			assert.deepEqual(exa.grounding, [{ url: "https://example.com/cite", title: "Cite" }]);
			assert.deepEqual(exa.notices, ["Notice ok"]);
			assert.equal(exa.costUsd, undefined);
			const firstExaResult = exa.results[0];
			assert.ok(firstExaResult !== undefined);
			const snippet = firstExaResult.snippet;
			assert.equal(snippet.length, 1999);
			assert.equal(snippet.isWellFormed(), true);

			const lockedResponse = new Response('{"code":"ERR"}', { status: 400 });
			const lockedReader = lockedResponse.body?.getReader();
			assert.equal(await readSearchHttpErrorCode(lockedResponse), undefined);
			await lockedReader?.cancel();

			const preAborted = new AbortController();
			preAborted.abort("stop");
			let fetcherCalled = false;
			await assert.rejects(
				() =>
					searchExa({
						apiKey: "k",
						fetcher: async () => {
							fetcherCalled = true;
							return Response.json({ results: [] });
						},
						query: "q",
						searchType: "auto",
						count: 1,
						signal: preAborted.signal,
					}),
				/Exa search aborted/u,
			);
			assert.equal(fetcherCalled, false);

			for (const provider of ["exa", "brave"] as const) {
				const ac = new AbortController();
				const abortingErrorResponse = (): Response =>
					new Response(
						new ReadableStream({
							start(controller) {
								ac.abort("cancelled");
								controller.error(new Error("aborted"));
							},
						}),
						{ status: 500 },
					);
				await assert.rejects(
					() =>
						provider === "exa"
							? searchExa({
									apiKey: "k",
									fetcher: async () => abortingErrorResponse(),
									query: "q",
									searchType: "auto",
									count: 1,
									signal: ac.signal,
									endpoint: "https://exa.test/search",
								})
							: searchBrave({
									apiKey: "k",
									fetcher: async () => abortingErrorResponse(),
									query: "q",
									count: 1,
									signal: ac.signal,
									endpoint: "https://brave.test/web/search",
									rateLimitMs: 0,
								}),
					provider === "exa" ? /Exa search aborted/u : /Brave search aborted/u,
				);
			}

			assert.equal(normalizeSearchTimeoutMs(undefined, 15_000), 15_000);
			assert.equal(normalizeSearchTimeoutMs(Number.NaN, 15_000), 15_000);
			assert.equal(normalizeSearchTimeoutMs(Number.POSITIVE_INFINITY, 15_000), 15_000);
			assert.equal(normalizeSearchTimeoutMs(0, 15_000), 1);
			assert.equal(normalizeSearchTimeoutMs(9_999_999_999, 15_000), 2_147_483_647);
			assert.equal(normalizeSearchTimeoutMs(1234.9, 15_000), 1234);

			const nanPayload = buildExaPayload({
				apiKey: "k",
				query: "q",
				searchType: "auto",
				count: Number.NaN,
			});
			assert.equal(nanPayload.numResults, 1);
		},
	);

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

		const exaWithInvalidBraveLang = parseSearchInputs({
			query: "q",
			provider: "exa",
			searchLang: "xx-invalid",
		});
		assert.ok(!exaWithInvalidBraveLang.ok);
		assert.match(exaWithInvalidBraveLang.error.message, /Brave-only.*searchLang/u);

		const whitespaceItems = parseSearchInputs({
			query: "q",
			provider: "brave",
			includeDomains: ["  ", "\t"],
		});
		assert.ok(whitespaceItems.ok);
		assert.deepEqual(whitespaceItems.inputs.exaOnlyParams, []);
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

		const fallbackUrls: string[] = [];
		await dispatchProviderSearch({
			provider: "brave",
			apiKey: "k",
			fetcher: async (input) => {
				fallbackUrls.push(requestUrl(input));
				return Response.json({ web: { results: [] } });
			},
			query: "q",
			count: 1,
			params: { query: "q", country: "   ", searchLang: "en-US" },
			defaultSearchType: "auto",
			braveEndpoint: "   ",
			braveRateLimitMs: 0,
		});
		const fallbackUrl = new URL(fallbackUrls[0] ?? "");
		assert.equal(fallbackUrl.origin, "https://api.search.brave.com");
		assert.equal(fallbackUrl.searchParams.get("country"), null);
		assert.equal(fallbackUrl.searchParams.get("search_lang"), "en");
	});
});
