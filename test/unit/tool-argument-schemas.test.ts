import assert from "node:assert/strict";
import { it } from "node:test";
import {
	EXA_MAX_RESULTS,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
} from "../../src/portable/config-keys.js";
import { parseBrowserToolArgs, parseWebSearchToolArgs } from "../../src/portable/schemas.js";

await it("validates browser parameters without normalizing literal operands", () => {
	const valid = {
		args: ["fill", "#field", "|", ""],
		stdin: "",
		profile: "Work Account",
		outputPath: "out.txt",
		sessionMode: "fresh",
		timeoutMs: 1000.5,
	};
	assert.deepEqual(parseBrowserToolArgs(valid), valid);
	assert.equal(parseBrowserToolArgs({ args: ["get"], sessionMode: "auto" }).sessionMode, "auto");
	assert.throws(() => parseBrowserToolArgs(null), /Expected a browser arguments object/u);
	assert.throws(() => parseBrowserToolArgs({}), /Missing required parameter: args/u);
	for (const [key, value] of [
		["args", []],
		["args", "get"],
		["args", ["get", 1]],
		["sessionMode", "shared"],
		["timeoutMs", 999],
		["timeoutMs", 600_001],
		["timeoutMs", Infinity],
		["profile", 1],
		["outputPath", null],
		["stdin", undefined],
	] as const) {
		assert.throws(() => parseBrowserToolArgs({ args: ["get"], [key]: value }), {
			message: `Invalid parameter: ${key}. Check the tool schema.`,
		});
	}
});

await it("rejects sparse, inherited, and method-shadowing arrays at both tool boundaries", () => {
	const sparse = ["get"];
	sparse.length = 2;
	const inherited = sparse.slice();
	Object.setPrototypeOf(inherited, { 1: "title" });
	const shadowed = Object.assign(["get", "title"], { every: () => true });
	for (const args of [sparse, inherited, shadowed]) {
		assert.throws(() => parseBrowserToolArgs({ args }), /Invalid parameter: args/u);
		assert.throws(
			() => parseWebSearchToolArgs({ query: "browser", additionalQueries: args }),
			/Invalid parameter: additionalQueries/u,
		);
	}
});

await it("rejects unknown and prototype keys from tool parameters", () => {
	for (const key of ["unknown", "__proto__", "constructor", "toString"]) {
		const error = { message: `Invalid parameter: ${key}. Check the tool schema.` };
		assert.throws(() => parseBrowserToolArgs({ args: ["get"], [key]: "bad" }), error);
		assert.throws(() => parseWebSearchToolArgs({ query: "browser", [key]: "bad" }), error);
	}
});

await it("accepts search parameters and every configured provider and search type", () => {
	const query = "browser testing";
	const valid = {
		query,
		searchType: "deep-lite",
		provider: "auto",
		objective: "",
		synthesize: false,
		count: EXA_MAX_RESULTS,
		additionalQueries: ["CLI"],
		includeDomains: ["example.com"],
		excludeDomains: ["example.org"],
		freshness: "pd",
		country: "Us",
		safesearch: "strict",
		offset: 9,
		searchLang: "en",
	};
	assert.deepEqual(parseWebSearchToolArgs(valid), valid);
	for (const searchType of VALID_SEARCH_TYPES) {
		assert.doesNotThrow(() => parseWebSearchToolArgs({ query, searchType }));
	}
	for (const provider of VALID_SEARCH_PROVIDERS) {
		assert.doesNotThrow(() => parseWebSearchToolArgs({ query, provider }));
	}
});

await it("rejects malformed search parameters while continuing to accept valid country codes", () => {
	assert.throws(() => parseWebSearchToolArgs([]), /Expected a web search arguments object/u);
	assert.throws(() => parseWebSearchToolArgs({}), /Missing required parameter: query/u);
	for (const [key, value] of [
		["query", ""],
		["country", "USA"],
		["country", "1S"],
		["searchType", "fast"],
		["provider", "other"],
		["freshness", "forever"],
		["safesearch", true],
		["synthesize", "true"],
		["count", 1.5],
		["count", 0],
		["count", EXA_MAX_RESULTS + 1],
		["offset", -1],
		["offset", 10],
		["additionalQueries", Array.from({ length: 11 }, () => "q")],
		["includeDomains", []],
		["excludeDomains", [7]],
	] as const) {
		assert.throws(() => parseWebSearchToolArgs({ query: "browser", [key]: value }), {
			message: `Invalid parameter: ${key}. Check the tool schema.`,
		});
	}
	assert.equal(parseWebSearchToolArgs({ query: "browser", country: "US" }).country, "US");
});
