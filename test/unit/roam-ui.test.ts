import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createHost } from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import type {
	CardCall,
	Label,
	NestedCall,
	ToolCall,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULTS, PROFILE_PATTERN, messages, webSearchEnabled } from "../../roam/contract.ts";
import * as ui from "../../roam/settings.tsx";
import { forTranscript } from "../../roam/worker.ts";
import { createEnvBrowserRuntime, isRecord } from "../../src/durable/index.js";
import { isValidProfileName } from "../../src/portable/config-shared.js";

const hooks = registerHooks({
	load(url, ctx, next) {
		if (url.endsWith("/tool-cards.module.css")) {
			return { format: "module", shortCircuit: true, source: "export default {};" };
		}
		return next(url, ctx);
	},
});
const { browserCard, searchCard } = await import("../../roam/tool-cards.tsx").finally(() =>
	hooks.deregister(),
);

const session = kit.ids.session("roam-ui-test");

function card(args: CardCall["args"], extra: Partial<ToolCall> = {}): ToolCall {
	return {
		name: "agent_browser",
		session,
		status: "done",
		toolCall: "call-1",
		args,
		output: "",
		images: [],
		diagnostics: [],
		...extra,
	};
}

function searchCall(args: CardCall["args"], extra: Partial<ToolCall> = {}): ToolCall {
	return card(args, { name: "agent_browser_web_search", ...extra });
}

function nestedSearch(args: CardCall["args"], extra: Partial<NestedCall> = {}): NestedCall {
	return {
		name: "agent_browser_web_search",
		session,
		status: "done",
		toolCall: "script/c1",
		depth: 1,
		args,
		...extra,
	};
}

function words(label: Label): string {
	const text = messages.render(label.verb);
	return label.object === undefined ? text : `${text} [${label.object}]`;
}

async function cardRenderer(t: TestContext) {
	const host = createHost({ onError: (error) => assert.fail(error.kind) });
	t.after(() => host.close(context));
	return (children: ReactNode) => renderToStaticMarkup(h(HostProvider, { host }, children));
}

await test("browser labels describe URLs, cookies, and network subcommands", () => {
	for (const [args, running, done] of [
		[
			["goto", "https://example.org/docs"],
			"Opening example.org [example.org]",
			"Opened example.org [example.org]",
		],
		[
			["--json", "read", "https://example.org"],
			"Reading example.org [example.org]",
			"Read example.org [example.org]",
		],
		[["click", "@e3"], "Clicking an element", "Clicked an element"],
		[["cookies"], "Reading cookies", "Read cookies"],
		[["cookies", "get"], "Reading cookies", "Read cookies"],
		[["cookies", "set", "sid", "value"], "Updating cookies", "Updated cookies"],
		[["cookies", "clear"], "Clearing cookies", "Cleared cookies"],
		[["network", "requests"], "Inspecting network traffic", "Inspected network traffic"],
		[
			["network", "route", "**/api/*"],
			"Changing rules for network requests",
			"Changed rules for network requests",
		],
		[
			["network", "unroute"],
			"Changing rules for network requests",
			"Changed rules for network requests",
		],
	] as const) {
		const call = card({ kind: "object", value: { args: [...args] } });
		assert.equal(words(browserCard.running(call)), running, JSON.stringify(args));
		assert.equal(words(browserCard.describe(call)), done, JSON.stringify(args));
	}
	const query = searchCall({ kind: "object", value: { query: " how   to browse " } });
	assert.equal(
		words(searchCard.running(query)),
		'Searching the web for "how to browse" [how to browse]',
	);
	assert.equal(
		words(searchCard.describe(query)),
		'Searched the web for "how to browse" [how to browse]',
	);
	const redirect = card({ kind: "object", value: { args: ["goto", "https://example.org/docs"] } });
	const rendered = renderToStaticMarkup(h(browserCard.result, { call: redirect }));
	assert.match(rendered, /href="https:\/\/example\.org\/docs"/u);
	assert.match(rendered, /aria-label="example\.org"/u);
	const credentialed = card({
		kind: "object",
		value: { args: ["goto", "https://user:secret@example.org/private"] },
	});
	assert.doesNotMatch(
		renderToStaticMarkup(h(browserCard.result, { call: credentialed })),
		/user:secret/u,
	);
});

await test("pending approvals use runtime prompts and ignore replayed call args", async (t) => {
	const render = await cardRenderer(t);
	const cwd = await mkdtemp(join(tmpdir(), "piab-replay-"));
	const api = { env: new NodeExecutionEnv({ cwd }), conversationId: 1 };
	const clicks: string[] = [];
	const runtime = createEnvBrowserRuntime({
		sessionId: session,
		mode: "ephemeral",
		profileRoot: cwd,
		homeDir: cwd,
		processRunner: {
			run: async (_env, { argv }) => {
				const name = argv[argv.indexOf("--session") + 1];
				assert.ok(name !== undefined);
				let data;
				if (argv.includes("click")) {
					clicks.push(argv[argv.indexOf("click") + 1] ?? "");
					await writeFile(join(cwd, name + ".pid"), "1234");
					data = { confirmation_required: true, confirmation_id: "approval-1", action: "click" };
				} else if (argv.includes("info")) {
					data = { active: true, pid: 1234, socketDir: cwd };
				} else {
					assert.ok(argv.includes("close"));
					data = { closed: true };
				}
				return {
					stdout: JSON.stringify({ success: true, data }),
					stderr: "",
					exitCode: 0,
					aborted: false,
					timedOut: false,
				};
			},
		},
	});
	t.after(async () => {
		await runtime.dispose();
		await rm(cwd, { recursive: true, force: true });
	});
	const parked = await runtime.executeBrowser({ args: ["click", "@e3"] }, { api, context });
	assert.equal(parked.isError, false);
	const args = ["click", "@e5"];
	const result = forTranscript(await runtime.executeBrowser({ args }, { api, context }));
	assert.deepEqual(clicks, ["@e3"]);
	assert.ok(isRecord(result.structuredOutput) && isRecord(result.structuredOutput.data));
	assert.ok(typeof result.structuredOutput.data.message === "string");
	assert.match(result.structuredOutput.data.message, /Previous command pending \(click @e3\)/u);
	assert.ok(isRecord(result.details));
	const replayed = card({ kind: "object", value: { args } }, { details: result.details });
	assert.equal(browserCard.hasResult(replayed), true);
	assert.equal(words(browserCard.describe(replayed)), "Waiting for approval to run “click”");
	const description = browserCard.description(replayed);
	assert.ok(description !== undefined);
	assert.equal(
		typeof description === "string" ? description : messages.render(description),
		"Action: click",
	);
	const html = render(h(browserCard.result, { call: replayed }));
	assert.equal(html.match(/Waiting for approval/gu)?.length, 1);
	assert.doesNotMatch(html, /Clicked an element/u);
	assert.match(html, /Action: click/u);
	assert.match(
		html,
		/Previous command pending \(click @e3\).*confirm approval-1.*deny approval-1/u,
	);
	assert.doesNotMatch(html, /@e5|href=/u);
	assert.match(
		html,
		/<div\b[^>]*data-semantic="warning"[^>]*><span\b[^>]*>(?:(?!<\/span>).)*<\/span><div\b[^>]*>Waiting for approval<\/div>/u,
	);
	assert.doesNotMatch(html, /role="alert"|data-live/u);
	const detail = render(h(browserCard.callDetail, { call: replayed }));
	assert.equal(detail.match(/click @e3/gu)?.length, 1);
	const noPrompt = card(
		{ kind: "object", value: { args: ["open", "https://example.org/guide"] } },
		{ details: { confirmationRequired: true, confirmationAction: "open" } },
	);
	const noPromptHtml = render(h(browserCard.result, { call: noPrompt }));
	assert.match(noPromptHtml, /Action: open/u);
	assert.doesNotMatch(noPromptHtml, /href=|example\.org/u);
});

await test("search cards render safe links, notes, and a note for finished scripts", async (t) => {
	const render = await cardRenderer(t);
	const failed = searchCall(
		{ kind: "object", value: { query: "broken" } },
		{ status: "error", output: "Search failed: HTTP 401" },
	);
	const failedHtml = render(h(searchCard.detail, { call: failed }));
	assert.match(failedHtml, /data-semantic="negative"/u);
	assert.match(failedHtml, /Search failed: HTTP 401/u);
	assert.doesNotMatch(failedHtml, /role="alert"/u);
	const running = render(
		h(searchCard.callDetail, {
			call: nestedSearch(
				{ kind: "object", value: { query: "still running" } },
				{ status: "running" },
			),
		}),
	);
	assert.doesNotMatch(running, /Search results from this script aren’t saved/u);
	const query = `how to browse with ${"agent-browser ".repeat(18).trimEnd()}`;
	const settled = nestedSearch(
		{ kind: "cut", text: JSON.stringify({ query }).slice(0, 200) },
		{ subject: { query, truncated: true, outputPath: "/tmp/search-output.txt" } },
	);
	assert.equal(searchCard.describe(settled).object, query);
	const settledHtml = render(h(searchCard.callDetail, { call: settled }));
	assert.ok(settledHtml.includes(`Query: &quot;${query}&quot;`));
	assert.match(settledHtml, /Search results from this script aren’t saved in the conversation\./u);
	assert.match(settledHtml, /Only part of the search response is shown\./u);
	assert.match(settledHtml, /The full search results were saved to \/tmp\/search-output\.txt\./u);
	const success = searchCall(
		{ kind: "object", value: { query: "guide" } },
		{
			details: {
				synthesis: "Summary first",
				notices: ["Exa notice"],
				outputPath: "/tmp/search-output.txt",
				truncated: true,
				results: [
					{ url: "https://example.org/page", title: "Guide", snippet: "<img>" },
					{ url: "https://user:secret@example.org/private", title: "Private" },
					{ url: "javascript:alert(1)", title: "Unsafe" },
				],
			},
		},
	);
	const html = render(h(searchCard.detail, { call: success }));
	assert.match(html, /role="list"/u);
	assert.match(html, /Exa notice/u);
	assert.match(html, /Only part of the search response is shown\./u);
	assert.match(html, /The full search results were saved to \/tmp\/search-output\.txt\./u);
	assert.match(html, /href="https:\/\/example\.org\/page"/u);
	assert.match(html, /&lt;img&gt;/u);
	assert.doesNotMatch(html, /user:secret|secret|javascript:|alert\(1\)/u);
});

await test("profile names match the shared permissive rule", () => {
	for (const valid of [
		"Work",
		"Work Account",
		"v1..2",
		"café",
		"work-profile",
		"staging_01",
		"🚀 launch",
		"  Work Account  ",
		"a..b",
	] as const) {
		assert.equal(isValidProfileName(valid), true, JSON.stringify(valid));
		assert.equal(PROFILE_PATTERN.test(valid), true, JSON.stringify(valid));
	}
	for (const invalid of [
		".",
		"..",
		"../escape",
		"work/account",
		"work\\account",
		"/absolute",
		"bad\0name",
		"line\nbreak",
		"\twork",
		"work\n",
		"\n",
	] as const) {
		assert.equal(isValidProfileName(invalid), false, JSON.stringify(invalid));
		assert.equal(PROFILE_PATTERN.test(invalid), false, JSON.stringify(invalid));
	}
	for (const empty of ["", "   "] as const) {
		assert.equal(isValidProfileName(empty), false);
		assert.equal(PROFILE_PATTERN.test(empty), true);
	}
});

await test("profile drafts preserve raw typing and legacy search enable resets to auto", () => {
	const owner = {};
	assert.deepEqual(ui.editProfileDraft(owner, "Work ", "Work", false), {
		owner,
		value: "Work ",
		base: "Work",
	});
	assert.equal(ui.editProfileDraft(owner, "Work", "Work", false), undefined);
	assert.equal(ui.editProfileDraft(owner, "Work", "Work Account", false)?.value, "Work");
	assert.deepEqual(ui.editProfileDraft(owner, "Work", "Work", true), {
		owner,
		value: "Work",
		base: "Work",
	});
	assert.equal(ui.visibleProfileValue(undefined, owner, "Work"), "Work");
	const legacy = { ...DEFAULTS, disabled: [], searchProvider: "off" as const };
	assert.equal(webSearchEnabled(legacy), false);
	const enabled = ui.applyChange(legacy, { tool: "web_search", on: true });
	assert.equal(enabled.searchProvider, "auto");
	assert.deepEqual(enabled.disabled, []);
});
