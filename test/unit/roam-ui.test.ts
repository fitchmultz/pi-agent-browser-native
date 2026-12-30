import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createHost, defineFacet as hostFacet } from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	BACKGROUND_CONTEXT as context,
	collectedByKey,
	createLanguage,
	type PiRoamPrincipal,
	Translations,
	translationsFacet,
} from "@earendil-works/pi-roam/v1";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as web from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	Label,
	NestedCall,
	ToolCall,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { createElement as h, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	AgentBrowserKind,
	DEFAULTS,
	PROFILE_LIMIT,
	PROFILE_PATTERN,
	messages,
	webSearchEnabled,
} from "../../roam/contract.ts";
import * as ui from "../../roam/settings.tsx";
import { forTranscript } from "../../roam/worker.ts";
import { createEnvBrowserRuntime, isRecord } from "../../src/durable/index.js";
import { isValidProfileName } from "../../src/portable/config-shared.js";

const hooks = registerHooks({
	load(url, ctx, next) {
		if (url.endsWith("/tool-cards.module.css")) {
			return {
				format: "module",
				shortCircuit: true,
				source:
					"export default new Proxy({}, { get: (_target, prop) => (typeof prop === 'string' ? prop : undefined) });",
			};
		}
		return next(url, ctx);
	},
});
const { browserCard, searchCard } = await import("../../roam/tool-cards.tsx").finally(() =>
	hooks.deregister(),
);
const { default: browserWeb } = await import("../../roam/web.tsx");

const session = kit.ids.session("roam-ui-test");
const cssPath = fileURLToPath(new URL("../../roam/tool-cards.module.css", import.meta.url));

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

function nestedBrowser(args: CardCall["args"], extra: Partial<NestedCall> = {}): NestedCall {
	return {
		name: "agent_browser",
		session,
		status: "done",
		toolCall: "script/b1",
		depth: 1,
		args,
		...extra,
	};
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

type CapturedHandlers = {
	choices: Array<{ current: boolean; onChoose: (() => void) | undefined }>;
	submits: Array<() => void>;
};

async function settingsPage(t: TestContext) {
	type Server = Extract<PiRoamPrincipal, { kind: "server" }>;
	const host = createHost<Server>({ onError: (error) => assert.fail(error.kind) });
	t.after(() => host.close(context));
	const captured: CapturedHandlers = { choices: [], submits: [] };
	const rows = hostFacet<Server>((target, self) => {
		target.serve(web.Components, {
			compose: (table, ctx) =>
				collectedByKey(table, (item) => item.token.name, ctx.report.bind(ctx)),
		});
		self.contribute(web.Components, [
			web.componentOf(web.RowHeading, ({ children }) => h("h3", null, children)),
			web.componentOf(web.RowList, ({ children }) => h("ul", null, children)),
			web.componentOf(web.RowNote, ({ children }) => h("p", null, children)),
			web.componentOf(web.ErrorLine, ({ text }) => h("p", { "data-error": "true" }, text)),
			web.componentOf(web.CheckRow, ({ label, checked, onChange }) =>
				h("li", { "data-checked": checked, "data-editable": onChange !== undefined }, label),
			),
			web.componentOf(web.SwitchRow, ({ label, checked, onChange }) =>
				h("li", { "data-checked": checked, "data-editable": onChange !== undefined }, label),
			),
			web.componentOf(web.ChoiceRow, ({ name: label, current, onChoose }) => {
				captured.choices.push({ current: current === true, onChoose });
				return h("li", { "data-current": current, "data-editable": onChoose !== undefined }, label);
			}),
			web.componentOf(web.InputRow, ({ label, value, placeholder, onSubmit, end }) => {
				if (onSubmit !== undefined) {
					captured.submits.push(onSubmit);
				}
				return h(
					"li",
					{ "data-input": true },
					label,
					": ",
					value === "" ? placeholder : value,
					end,
				);
			}),
			web.componentOf(web.PickRow, ({ options, value, onPick }) =>
				h(
					"li",
					{ "data-editable": onPick !== undefined },
					options.find((item) => item.value === value)?.label,
				),
			),
			web.componentOf(web.ValueRow, ({ label, value }) =>
				h("li", { "data-value": true }, label, ": ", value),
			),
		]);
	});
	const { failed } = await host.load(
		[
			{ name: "test.rows", facet: rows },
			{ name: "chord.translations", facet: translationsFacet() },
			{
				name: "fitchmultz.agent-browser.translations",
				facet: hostFacet<Server>((_host, self) => {
					self.contribute(Translations, messages.translations);
				}),
			},
		],
		context,
	);
	assert.deepEqual(failed, []);
	return {
		host,
		captured,
		render: (children: ReactNode) => {
			captured.choices.length = 0;
			captured.submits.length = 0;
			return renderToStaticMarkup(h(HostProvider<Server>, { host }, children));
		},
	};
}

function makeAction(overrides: Partial<web.Action> = {}): web.Action {
	return {
		pending: false,
		error: undefined,
		run: async (call) => ({ kind: "done", value: await call(context) }),
		overlap: async (call) => ({ kind: "done", value: await call(context) }),
		...overrides,
	};
}

await test("browser labels describe URLs, post-command options, restore keys, cut subjects, quit/exit, cookies, and network subcommands", async (t) => {
	const render = await cardRenderer(t);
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
		[
			["open", "--json", "https://example.org/docs"],
			"Opening example.org [example.org]",
			"Opened example.org [example.org]",
		],
		[
			["read", "--filter", "main", "https://example.org/guide"],
			"Reading example.org [example.org]",
			"Read example.org [example.org]",
		],
		[
			["open", "--", "https://example.org/path"],
			"Opening example.org [example.org]",
			"Opened example.org [example.org]",
		],
		[
			["--", "open", "https://example.org/path"],
			"Opening example.org [example.org]",
			"Opened example.org [example.org]",
		],
		[
			["--restore", "my-session", "open", "https://example.org/restored"],
			"Opening example.org [example.org]",
			"Opened example.org [example.org]",
		],
		[
			["--restore", "open", "https://example.org/direct"],
			"Opening example.org [example.org]",
			"Opened example.org [example.org]",
		],
		[["click", "@e3"], "Clicking an element", "Clicked an element"],
		[["quit"], "Closing a browser tab", "Closed a browser tab"],
		[["exit"], "Closing a browser tab", "Closed a browser tab"],
		[["cookies"], "Reading cookies", "Read cookies"],
		[["cookies", "get"], "Reading cookies", "Read cookies"],
		[["cookies", "set", "sid", "value"], "Updating cookies", "Updated cookies"],
		[["cookies", "--json", "set", "sid", "value"], "Updating cookies", "Updated cookies"],
		[["cookies", "clear"], "Clearing cookies", "Cleared cookies"],
		[["network", "requests"], "Inspecting network traffic", "Inspected network traffic"],
		[
			["network", "route", "**/api/*"],
			"Changing rules for network requests",
			"Changed rules for network requests",
		],
		[
			["network", "--headed", "true", "route", "**/api/*"],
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
	const cutCall = nestedBrowser(
		{ kind: "cut", text: '{"args":["screenshot","very-long...' },
		{ subject: { command: "screenshot" } },
	);
	assert.equal(words(browserCard.running(cutCall)), "Taking a screenshot");
	assert.equal(words(browserCard.describe(cutCall)), "Took a screenshot");

	const query = searchCall({ kind: "object", value: { query: " how   to browse " } });
	assert.equal(
		words(searchCard.running(query)),
		'Searching the web for "how to browse" [how to browse]',
	);
	assert.equal(
		words(searchCard.describe(query)),
		'Searched the web for "how to browse" [how to browse]',
	);
	const redirect = card({
		kind: "object",
		value: { args: ["goto", "https://example.org/docs?token=secret"] },
	});
	const rendered = render(h(browserCard.result, { call: redirect }));
	assert.match(rendered, /href="https:\/\/example\.org\/docs\?token=secret"/u);
	assert.match(rendered, /aria-label="example\.org\/docs"/u);
	assert.doesNotMatch(rendered, /aria-label="[^"]*secret/u);

	const rootUrl = card({ kind: "object", value: { args: ["open", "https://example.org/"] } });
	const rootRendered = render(h(browserCard.result, { call: rootUrl }));
	assert.match(rootRendered, /aria-label="example\.org"/u);

	const credentialed = card({
		kind: "object",
		value: { args: ["goto", "https://user:secret@example.org/private"] },
	});
	assert.doesNotMatch(render(h(browserCard.result, { call: credentialed })), /user:secret/u);
});

await test("pending approvals use Notice.Trigger when detailed, Notice.Title when bare, and preserve output only without prompt", async (t) => {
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
	assert.ok(isRecord(result.structuredOutput) && isRecord(result.structuredOutput["data"]));
	assert.ok(typeof result.structuredOutput["data"]["message"] === "string");
	assert.match(
		result.structuredOutput["data"]["message"],
		/Previous command pending \(click @e3\)/u,
	);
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
		/<div\b[^>]*data-semantic="warning"[^>]*><span\b[^>]*>(?:(?!<\/span>).)*<\/span><div\b[^>]*><button\b[^>]*aria-expanded="true"[^>]*>Waiting for approval/u,
	);
	assert.doesNotMatch(html, /role="alert"|data-live/u);
	const detail = render(h(browserCard.callDetail, { call: replayed }));
	assert.equal(detail.match(/click @e3/gu)?.length, 1);

	const bareApproval = card(
		{ kind: "object", value: { args: ["click", "@e3"] } },
		{ details: { confirmationRequired: true }, output: "Confirm action id-2" },
	);
	const bareHtml = render(h(browserCard.callDetail, { call: bareApproval }));
	assert.match(
		bareHtml,
		/<div\b[^>]*data-semantic="warning"[^>]*><span\b[^>]*>(?:(?!<\/span>).)*<\/span><div\b[^>]*>Waiting for approval<\/div>/u,
	);
	assert.doesNotMatch(bareHtml, /<button\b/u);
	assert.match(bareHtml, /Confirm action id-2/u);

	const noPrompt = card(
		{ kind: "object", value: { args: ["open", "https://example.org/guide"] } },
		{
			details: { confirmationRequired: true, confirmationAction: "open" },
			output: "Confirm action id-open",
		},
	);
	const noPromptHtml = render(h(browserCard.result, { call: noPrompt }));
	assert.match(noPromptHtml, /Action: open/u);
	assert.doesNotMatch(noPromptHtml, /href=|example\.org/u);
	const noPromptDetail = render(h(browserCard.callDetail, { call: noPrompt }));
	assert.match(noPromptDetail, /Confirm action id-open/u);
});

await test("browser cards surface error diagnostics, suppress empty/duplicate output, and note unkept nested output", async (t) => {
	const render = await cardRenderer(t);
	const doneWithDiag = card(
		{ kind: "object", value: { args: ["click", "@e1"] } },
		{
			status: "done",
			diagnostics: [
				{ severity: "error", message: "First failure" },
				{ severity: "error", message: "Second failure" },
			],
		},
	);
	assert.equal(browserCard.hasResult(doneWithDiag), true);
	const diagHtml = render(h(browserCard.result, { call: doneWithDiag }));
	assert.match(diagHtml, /class="[^"]*\bnoticeTitle\b[^"]*"/u);
	assert.match(diagHtml, /First failure\nSecond failure/u);

	const cancelledWithDiag = card(
		{ kind: "object", value: { args: ["snapshot"] } },
		{ status: "cancelled", diagnostics: [{ severity: "error", message: "Cancelled by host" }] },
	);
	assert.equal(browserCard.hasResult(cancelledWithDiag), true);

	const cleanDone = card({ kind: "object", value: { args: ["click", "@e1"] } }, { status: "done" });
	assert.equal(browserCard.hasResult(cleanDone), false);

	const whitespaceOutput = card(
		{ kind: "object", value: { args: ["click", "@e1"] } },
		{ status: "done", output: "   \n\t  " },
	);
	assert.equal(render(h(browserCard.callDetail, { call: whitespaceOutput })), "");

	const duplicateError = card(
		{ kind: "object", value: { args: ["click", "@e1"] } },
		{
			status: "error",
			output: "  Element not found\n",
			diagnostics: [{ severity: "error", message: "Element not found" }],
		},
	);
	const duplicateHtml = render(h(browserCard.callDetail, { call: duplicateError }));
	assert.equal(duplicateHtml.match(/Element not found/gu)?.length, 1);
	assert.doesNotMatch(duplicateHtml, /<code\b/u);

	const distinctError = card(
		{ kind: "object", value: { args: ["click", "@e1"] } },
		{
			status: "error",
			output: "Partial output",
			diagnostics: [{ severity: "error", message: "Timed out" }],
		},
	);
	const distinctHtml = render(h(browserCard.callDetail, { call: distinctError }));
	assert.match(distinctHtml, /Timed out/u);
	assert.match(distinctHtml, /Partial output/u);

	for (const status of ["done", "cancelled"] as const) {
		const settledNested = nestedBrowser(
			{ kind: "object", value: { args: ["click", "@e1"] } },
			{ status, output: "  \n " },
		);
		const html = render(h(browserCard.callDetail, { call: settledNested }));
		assert.match(html, /Browser output from this script isn’t saved in the conversation\./u);
		assert.match(html, /class="[^"]*\bdetail\b[^"]*"/u);
	}
	const runningNested = nestedBrowser(
		{ kind: "object", value: { args: ["click", "@e1"] } },
		{ status: "running" },
	);
	assert.doesNotMatch(
		render(h(browserCard.callDetail, { call: runningNested })),
		/Browser output from this script/u,
	);
	const urlNested = nestedBrowser(
		{ kind: "object", value: { args: ["open", "https://example.org/page"] } },
		{ status: "done" },
	);
	const urlNestedHtml = render(h(browserCard.callDetail, { call: urlNested }));
	assert.match(urlNestedHtml, /href="https:\/\/example\.org\/page"/u);
	assert.doesNotMatch(urlNestedHtml, /Browser output from this script/u);
});

await test("search cards render stretched detail containers, safe links, notes, and cancelled/whitespace settled scripts", async (t) => {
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
	assert.match(settledHtml, /class="[^"]*\bdetail\b[^"]*"/u);
	assert.ok(settledHtml.includes(`Query: &quot;${query}&quot;`));
	assert.match(settledHtml, /Search results from this script aren’t saved in the conversation\./u);
	assert.match(settledHtml, /Only part of the search response is shown\./u);
	assert.match(settledHtml, /The full search results were saved to \/tmp\/search-output\.txt\./u);

	const cancelledNested = nestedSearch(
		{ kind: "object", value: { query: "cancelled query" } },
		{ status: "cancelled", output: "  \n " },
	);
	assert.match(
		render(h(searchCard.callDetail, { call: cancelledNested })),
		/Search results from this script aren’t saved in the conversation\./u,
	);
	const emptyExplicit = searchCall(
		{ kind: "object", value: { query: "none" } },
		{ details: { results: [] } },
	);
	assert.equal(render(h(searchCard.callDetail, { call: emptyExplicit })), "");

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
	assert.match(html, /class="[^"]*\bdetail\b[^"]*"/u);
	assert.match(html, /role="list"/u);
	assert.match(html, /Exa notice/u);
	assert.match(html, /Only part of the search response is shown\./u);
	assert.match(html, /The full search results were saved to \/tmp\/search-output\.txt\./u);
	assert.match(html, /href="https:\/\/example\.org\/page"/u);
	assert.match(html, /&lt;img&gt;/u);
	assert.doesNotMatch(html, /user:secret|secret|javascript:|alert\(1\)/u);

	const css = await readFile(cssPath, "utf8");
	assert.match(css, /\.detail\s*\{[^}]*align-self:\s*stretch;[^}]*width:\s*100%;/su);
	assert.match(css, /\.noticeTitle\s*\{[^}]*white-space:\s*pre-wrap;/su);
	const coarseBlock = css.match(
		/@media\s*\(width < 48rem\),\s*\(pointer: coarse\)\s*\{([\s\S]*)\}\s*$/u,
	);
	assert.ok(coarseBlock?.[1] !== undefined);
	assert.match(coarseBlock[1], /\.target\s*\{[^}]*min-block-size:/su);
	assert.doesNotMatch(coarseBlock[1], /\.target::after/u);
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

await test("profile drafts preserve raw typing, clear stale owners/trimmed matches, and settle padded saves", () => {
	const owner = {};
	const other = {};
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
		fromPending: true,
	});
	assert.equal(ui.visibleProfileValue(undefined, owner, "Work"), "Work");

	const paddedDraft = ui.editProfileDraft(owner, "  Work Draft  ", "Work", false);
	assert.equal(ui.settleProfileDraft(paddedDraft, owner, true, "Work Draft", "Work"), undefined);
	const editedWhileSaving = ui.editProfileDraft(owner, "Next Draft", "Work", true);
	assert.equal(
		ui.settleProfileDraft(editedWhileSaving, owner, true, "Work Draft", "Work"),
		editedWhileSaving,
	);
	assert.equal(ui.staleProfileDraft(paddedDraft, other, "Work", false), true);
	assert.equal(ui.staleProfileDraft(paddedDraft, owner, "Work", false), false);
	const trailingDraft = ui.editProfileDraft(owner, "Work ", "Work", false);
	assert.equal(ui.staleProfileDraft(trailingDraft, owner, "Home", false), true);
	assert.equal(ui.staleProfileDraft(paddedDraft, owner, "Home", false), false);

	// Work -> save Home -> type Work while pending -> Home settles and reaches held.data:
	// preserve the user's newer edit back to Work instead of discarding it as a stale base draft.
	const revertedWhileSaving = ui.editProfileDraft(owner, "Work", "Work", true);
	const afterHomeSaved = ui.settleProfileDraft(revertedWhileSaving, owner, true, "Home", "Home");
	assert.equal(afterHomeSaved, revertedWhileSaving);
	assert.equal(ui.staleProfileDraft(afterHomeSaved, owner, "Home", false), false);
	assert.equal(ui.visibleProfileValue(afterHomeSaved, owner, "Home"), "Work");

	const legacy = { ...DEFAULTS, disabled: [], searchProvider: "off" as const };
	assert.equal(webSearchEnabled(legacy), false);
	const enabled = ui.applyChange(legacy, { tool: "web_search", on: true });
	assert.equal(enabled.searchProvider, "auto");
	assert.deepEqual(enabled.disabled, []);
});

await test("BrowserMake keys overrides, surfaces profile validation issues, and normalizes blocked/read-only profiles", async (t) => {
	const { render } = await settingsPage(t);
	const workspace = kit.ids.workspace("test-ws");
	const thingA = kit.ids.thing("browser-a", AgentBrowserKind);
	const thingB = kit.ids.thing("browser-b", AgentBrowserKind);
	const elemA = ui.BrowserMake({ workspace, overrides: thingA, blocked: false, onState: () => {} });
	const elemB = ui.BrowserMake({ workspace, overrides: thingB, blocked: false, onState: () => {} });
	assert.ok(isValidElement(elemA) && isValidElement(elemB));
	assert.equal(elemA.key, thingA);
	assert.equal(elemB.key, thingB);
	assert.notEqual(elemA.key, elemB.key);

	const invalidCharsHtml = render(
		h(ui.BrowserMake, {
			workspace,
			blocked: false,
			onState: () => {},
			prefill: { defaultMode: "shared", sharedProfile: "../bad" },
		}),
	);
	assert.match(invalidCharsHtml, /data-error="true".*Slashes \(\/ and \\\)/u);

	const invalidLengthHtml = render(
		h(ui.BrowserMake, {
			workspace,
			blocked: false,
			onState: () => {},
			prefill: { defaultMode: "shared", sharedProfile: "a".repeat(PROFILE_LIMIT + 1) },
		}),
	);
	assert.match(
		invalidLengthHtml,
		new RegExp(`data-error="true".*Use up to ${PROFILE_LIMIT} characters`, "u"),
	);

	const blockedTrimmed = render(
		h(ui.BrowserMake, {
			workspace,
			blocked: true,
			onState: () => {},
			prefill: { defaultMode: "shared", sharedProfile: "  team  " },
		}),
	);
	assert.match(blockedTrimmed, /data-value="true">Profile name: team<\/li>/u);

	const blockedInvalid = render(
		h(ui.BrowserMake, {
			workspace,
			blocked: true,
			onState: () => {},
			prefill: { defaultMode: "shared", sharedProfile: "../bad" },
		}),
	);
	assert.match(blockedInvalid, /data-value="true">Profile name: Default<\/li>/u);

	const readOnlySpaces = render(
		h(ui.Profile, { input: { sharedProfile: "   " }, update: undefined }),
	);
	assert.match(readOnlySpaces, /data-value="true">Profile name: Default<\/li>/u);

	const readOnlyPadded = render(
		h(ui.Profile, { input: { sharedProfile: "  work  " }, update: undefined }),
	);
	assert.match(readOnlyPadded, /data-value="true">Profile name: work<\/li>/u);
});

await test("settings keep async errors mounted, guard redundant mode writes, and clear trailing-whitespace drafts on submit", async (t) => {
	const { render, captured } = await settingsPage(t);
	const actions = {
		browser: makeAction(),
		web_search: makeAction(),
		manage: makeAction(),
		defaultMode: makeAction(),
		sharedProfile: makeAction({ error: "Profile write failed" }),
		searchProvider: makeAction({ error: "Provider write failed" }),
	};
	const hiddenControlsHtml = render(
		h(ui.BrowserRows, {
			input: { ...DEFAULTS, disabled: ["web_search"], defaultMode: "ephemeral" },
			busy: false,
			actions,
			update: () => {},
		}),
	);
	assert.match(hiddenControlsHtml, /aria-busy="false"/u);
	assert.match(hiddenControlsHtml, /Provider write failed/u);
	assert.match(hiddenControlsHtml, /Profile write failed/u);

	const updates: unknown[] = [];
	render(
		h(ui.BrowserRows, {
			input: { ...DEFAULTS, defaultMode: "shared" },
			busy: false,
			update: (change) => updates.push(change),
		}),
	);
	const currentChoice = captured.choices.find((choice) => choice.current);
	const otherChoice = captured.choices.find((choice) => !choice.current);
	assert.ok(currentChoice?.onChoose && otherChoice?.onChoose);
	currentChoice.onChoose();
	assert.deepEqual(updates, []);
	otherChoice.onChoose();
	assert.deepEqual(updates, [{ defaultMode: "ephemeral" }]);

	const edits: string[] = [];
	const profileUpdates: unknown[] = [];
	render(
		h(ui.Profile, {
			input: { sharedProfile: "Work" },
			update: (change) => profileUpdates.push(change),
			actions: { sharedProfile: { pending: false, error: undefined } },
			draft: { value: "Work ", edit: (next) => edits.push(next) },
		}),
	);
	assert.equal(captured.submits.length, 1);
	captured.submits[0]?.();
	assert.deepEqual(edits, ["Work"]);
	assert.deepEqual(profileUpdates, []);
});

await test("German localization interpolates every parameterized message and browserOutputNotKept", async (t) => {
	type Server = Extract<PiRoamPrincipal, { kind: "server" }>;
	const host = createHost<Server>({ onError: (error) => assert.fail(error.kind) });
	t.after(() => host.close(context));
	const { failed } = await host.load(
		[
			{ name: "chord.translations", facet: translationsFacet() },
			{
				name: "fitchmultz.agent-browser.i18n",
				facet: hostFacet<Server>(browserWeb.setup),
			},
		],
		context,
	);
	assert.deepEqual(failed, []);
	const { value } = await host.registry(Translations, context);
	const de = messages.in(createLanguage("de", value, (report) => assert.fail(report.kind)));

	assert.equal(
		messages.render(messages.message("profileLength", 64)),
		"Use up to 64 characters for the profile name.",
	);
	assert.equal(
		de("profileLength", PROFILE_LIMIT),
		"Der Profilname darf höchstens 128 Zeichen lang sein.",
	);
	assert.equal(de("profileLength", 64), "Der Profilname darf höchstens 64 Zeichen lang sein.");
	assert.equal(
		de("browserOutputNotKept"),
		"Die Browserausgabe dieses Skripts wird nicht im Gesprächsverlauf gespeichert.",
	);
	assert.equal(de("approvalFor", "click"), "Wartet auf Freigabe für „click“");
	assert.equal(de("approvalAction", "click"), "Aktion: click");
	assert.equal(de("browserRuns", 1, "first"), "Browser einmal verwendet");
	assert.equal(de("browserRuns", 3, "later"), "Browser 3-mal verwendet");
	assert.equal(de("searchRuns", 1, "first"), "Einmal im Web gesucht");
	assert.equal(de("searchRuns", 1, "later"), "einmal im Web gesucht");
	assert.equal(de("searchRuns", 4, "first"), "4-mal im Web gesucht");
	assert.equal(de("opening", "example.org"), "example.org wird geöffnet");
	assert.equal(de("opened", "example.org"), "example.org geöffnet");
	assert.equal(de("reading", "example.org"), "Seite auf example.org wird gelesen");
	assert.equal(de("read", "example.org"), "Seite auf example.org gelesen");
	assert.equal(de("searchingFor", "Pi Roam"), "Sucht im Web nach „Pi Roam“");
	assert.equal(de("searchedFor", "Pi Roam"), "Im Web nach „Pi Roam“ gesucht");
	assert.equal(de("searchQuery", "Pi Roam"), "Suchanfrage: „Pi Roam“");
	assert.equal(
		de("searchSaved", "/tmp/out.txt"),
		"Die vollständigen Suchergebnisse wurden unter /tmp/out.txt gespeichert.",
	);
});
