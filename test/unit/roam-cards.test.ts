import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type {
	CardCall,
	Label,
	NestedCall,
	ToolCall,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { createElement as h, type ComponentType } from "react";
import { messages } from "../../roam/contract.ts";
import { forTranscript } from "../../roam/worker.ts";
import { createEnvBrowserRuntime, isRecord } from "../../src/durable/index.js";
import { browserCard, fixture, page, searchCard, session, words } from "../roam-plugin-fixtures.ts";

function browser(args: readonly string[], extra: Partial<ToolCall> = {}): ToolCall {
	return {
		name: "agent_browser",
		session,
		status: "done",
		toolCall: "call-1",
		args: { kind: "object", value: { args: [...args] } },
		output: "",
		images: [],
		diagnostics: [],
		...extra,
	};
}

function search(query: string, extra: Partial<ToolCall> = {}): ToolCall {
	return {
		name: "agent_browser_web_search",
		session,
		status: "done",
		toolCall: "call-1",
		args: { kind: "object", value: { query } },
		output: "",
		images: [],
		diagnostics: [],
		...extra,
	};
}

function nested(
	name: "agent_browser" | "agent_browser_web_search",
	args: CardCall["args"],
	extra: Partial<NestedCall> = {},
): NestedCall {
	return { name, session, status: "done", toolCall: "script/1", depth: 1, args, ...extra };
}

function labelText(label: Label): string {
	const text = words(label);
	return label.object === undefined ? text : `${text} [${label.object}]`;
}

async function cardRenderer(t: Parameters<typeof page>[0]) {
	const { render } = await page(t);
	return <C extends ToolCall | NestedCall>(view: ComponentType<{ call: C }>, call: C) =>
		render(h(view, { call }));
}

await test("browser and search labels handle URLs, options, restore keys, subcommands, cut subjects, and safe URL chips", async (t) => {
	const render = await cardRenderer(t);
	const opening = [
		"Opening example.org [example.org]",
		"Opened example.org [example.org]",
	] as const;
	const reading = ["Reading example.org [example.org]", "Read example.org [example.org]"] as const;
	const routes = [
		"Changing rules for network requests",
		"Changed rules for network requests",
	] as const;
	const cases: ReadonlyArray<readonly [readonly string[], readonly [string, string]]> = [
		[["--json", "read", "https://example.org"], reading],
		[["open", "--json", "https://example.org/docs"], opening],
		[["read", "--filter", "main", "https://example.org/guide"], reading],
		[["open", "--", "https://example.org/path"], opening],
		[["--", "goto", "https://example.org/path"], opening],
		[["--restore", "my-session", "open", "https://example.org/restored"], opening],
		[["--restore", "open", "https://example.org/direct"], opening],
		[
			["click", "@e3"],
			["Clicking an element", "Clicked an element"],
		],
		[["quit"], ["Closing a browser tab", "Closed a browser tab"]],
		[["cookies"], ["Reading cookies", "Read cookies"]],
		[
			["cookies", "get"],
			["Reading cookies", "Read cookies"],
		],
		[
			["cookies", "--json", "set", "sid", "value"],
			["Updating cookies", "Updated cookies"],
		],
		[
			["cookies", "clear"],
			["Clearing cookies", "Cleared cookies"],
		],
		[
			["network", "requests"],
			["Inspecting network traffic", "Inspected network traffic"],
		],
		[["network", "--headed", "true", "route", "**/api/*"], routes],
		[["network", "unroute"], routes],
	];
	for (const [args, [running, done]] of cases) {
		const call = browser(args);
		assert.equal(labelText(browserCard.running(call)), running, JSON.stringify(args));
		assert.equal(labelText(browserCard.describe(call)), done, JSON.stringify(args));
	}
	const cutCall = nested(
		"agent_browser",
		{ kind: "cut", text: '{"args":["screenshot","very-long...' },
		{ subject: { command: "screenshot" } },
	);
	assert.equal(labelText(browserCard.running(cutCall)), "Taking a screenshot");
	assert.equal(labelText(browserCard.describe(cutCall)), "Took a screenshot");

	const query = search(" how   to browse ");
	assert.equal(
		labelText(searchCard.running(query)),
		'Searching the web for "how to browse" [how to browse]',
	);
	assert.equal(
		labelText(searchCard.describe(query)),
		'Searched the web for "how to browse" [how to browse]',
	);

	const rendered = render(
		browserCard.result,
		browser(["goto", "https://example.org/docs?token=secret"]),
	);
	assert.match(rendered, /href="https:\/\/example\.org\/docs\?token=secret"/u);
	assert.match(rendered, /aria-label="example\.org\/docs"/u);
	assert.doesNotMatch(rendered, /aria-label="[^"]*secret/u);
	assert.match(
		render(browserCard.result, browser(["open", "https://example.org/"])),
		/aria-label="example\.org"/u,
	);
	for (const unsafe of ["https://user:secret@example.org/private", "javascript:alert(1)"]) {
		assert.doesNotMatch(
			render(browserCard.result, browser(["goto", unsafe])),
			/href=|user:secret|javascript:/u,
		);
	}
});

await test("pending approvals surface runtime replay details, distinguish detailed vs bare notices, and keep output only without prompt", async (t) => {
	const render = await cardRenderer(t);
	const cwd = await fixture(t);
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
					await writeFile(join(cwd, `${name}.pid`), "1234");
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
	t.after(() => runtime.dispose());
	assert.equal(
		(await runtime.executeBrowser({ args: ["click", "@e3"] }, { api, context })).isError,
		false,
	);
	const result = forTranscript(
		await runtime.executeBrowser({ args: ["click", "@e5"] }, { api, context }),
	);
	assert.deepEqual(clicks, ["@e3"]);
	assert.ok(isRecord(result.details));

	const replayed = browser(["click", "@e5"], { details: result.details });
	assert.equal(browserCard.hasResult(replayed), true);
	assert.equal(labelText(browserCard.describe(replayed)), "Waiting for approval to run “click”");
	const description = browserCard.description(replayed);
	assert.ok(description !== undefined);
	assert.equal(
		typeof description === "string" ? description : messages.render(description),
		"Action: click",
	);

	const html = render(browserCard.result, replayed);
	assert.equal(html.match(/Waiting for approval/gu)?.length, 1);
	assert.match(html, /data-semantic="warning"/u);
	assert.match(html, /<button\b[^>]*aria-expanded="true"[^>]*>Waiting for approval/u);
	assert.match(html, /Action: click/u);
	assert.match(
		html,
		/Previous command pending \(click @e3\).*confirm approval-1.*deny approval-1/u,
	);
	assert.doesNotMatch(html, /Clicked an element|@e5|href=|role="alert"|data-live/u);
	assert.equal(render(browserCard.callDetail, replayed).match(/click @e3/gu)?.length, 1);

	const bareHtml = render(
		browserCard.callDetail,
		browser(["click", "@e3"], {
			details: { confirmationRequired: true },
			output: "Confirm action id-2",
		}),
	);
	assert.match(bareHtml, /data-semantic="warning"/u);
	assert.match(bareHtml, /Waiting for approval.*Confirm action id-2/su);
	assert.doesNotMatch(bareHtml, /<button\b/u);

	const noPrompt = browser(["open", "https://example.org/guide"], {
		details: { confirmationRequired: true, confirmationAction: "open" },
		output: "Confirm action id-open",
	});
	const noPromptHtml = render(browserCard.result, noPrompt);
	assert.match(noPromptHtml, /Action: open/u);
	assert.doesNotMatch(noPromptHtml, /href=|example\.org/u);
	assert.match(render(browserCard.callDetail, noPrompt), /Confirm action id-open/u);
});

await test("browser cards surface diagnostics across statuses, deduplicate error output, and note unkept nested output", async (t) => {
	const render = await cardRenderer(t);
	const doneWithDiag = browser(["click", "@e1"], {
		diagnostics: [
			{ severity: "error", message: "First failure" },
			{ severity: "error", message: "Second failure" },
		],
	});
	assert.equal(browserCard.hasResult(doneWithDiag), true);
	assert.match(render(browserCard.result, doneWithDiag), /First failure\nSecond failure/u);

	for (const status of ["cancelled", "interrupted"] as const) {
		const call = browser(["snapshot"], {
			status,
			diagnostics: [{ severity: "error", message: `${status} error` }],
		});
		assert.equal(browserCard.hasResult(call), true);
		assert.match(render(browserCard.result, call), new RegExp(`${status} error`, "u"));
	}
	assert.match(
		render(browserCard.result, browser(["snapshot"], { status: "interrupted" })),
		/Interrupted/u,
	);
	assert.equal(browserCard.hasResult(browser(["click", "@e1"])), false);
	assert.equal(render(browserCard.callDetail, browser(["click", "@e1"], { output: " \n\t " })), "");

	const duplicateHtml = render(
		browserCard.callDetail,
		browser(["click", "@e1"], {
			status: "error",
			output: "  Element not found\n",
			diagnostics: [{ severity: "error", message: "Element not found" }],
		}),
	);
	assert.equal(duplicateHtml.match(/Element not found/gu)?.length, 1);
	assert.doesNotMatch(duplicateHtml, /<code\b/u);

	const distinctHtml = render(
		browserCard.callDetail,
		browser(["click", "@e1"], {
			status: "error",
			output: "Partial output",
			diagnostics: [{ severity: "error", message: "Timed out" }],
		}),
	);
	assert.match(distinctHtml, /Timed out.*Partial output/su);

	const clickArgs: CardCall["args"] = { kind: "object", value: { args: ["click", "@e1"] } };
	for (const status of ["done", "cancelled"] as const) {
		assert.match(
			render(
				browserCard.callDetail,
				nested("agent_browser", clickArgs, { status, output: " \n " }),
			),
			/Browser output from this script isn’t saved in the conversation\./u,
		);
	}
	assert.doesNotMatch(
		render(browserCard.callDetail, nested("agent_browser", clickArgs, { status: "running" })),
		/Browser output from this script/u,
	);
	const urlNestedHtml = render(
		browserCard.callDetail,
		nested("agent_browser", {
			kind: "object",
			value: { args: ["open", "https://example.org/page"] },
		}),
	);
	assert.match(urlNestedHtml, /href="https:\/\/example\.org\/page"/u);
	assert.doesNotMatch(urlNestedHtml, /Browser output from this script/u);
});

await test("search cards sanitize links, surface diagnostics and notes, and handle nested or empty results", async (t) => {
	const render = await cardRenderer(t);
	const failedHtml = render(
		searchCard.detail,
		search("broken", { status: "error", output: "Search failed: HTTP 401" }),
	);
	assert.match(failedHtml, /data-semantic="negative"/u);
	assert.match(failedHtml, /Search failed: HTTP 401/u);
	assert.doesNotMatch(failedHtml, /role="alert"/u);

	assert.match(
		render(
			searchCard.detail,
			search("stopped", {
				status: "interrupted",
				diagnostics: [{ severity: "error", message: "Worker stopped" }],
			}),
		),
		/Worker stopped/u,
	);
	assert.doesNotMatch(
		render(
			searchCard.callDetail,
			nested(
				"agent_browser_web_search",
				{ kind: "object", value: { query: "running" } },
				{ status: "running" },
			),
		),
		/Search results from this script aren’t saved/u,
	);

	const query = `how to browse with ${"agent-browser ".repeat(18).trimEnd()}`;
	const settled = nested(
		"agent_browser_web_search",
		{ kind: "cut", text: JSON.stringify({ query }).slice(0, 200) },
		{ subject: { query, truncated: true, outputPath: "/tmp/search-output.txt" } },
	);
	assert.equal(searchCard.describe(settled).object, query);
	const settledHtml = render(searchCard.callDetail, settled);
	assert.ok(settledHtml.includes(`Query: &quot;${query}&quot;`));
	assert.match(
		settledHtml,
		/Search results from this script aren’t saved in the conversation\..*Only part of the search response is shown\..*\/tmp\/search-output\.txt/su,
	);

	assert.match(
		render(
			searchCard.callDetail,
			nested(
				"agent_browser_web_search",
				{ kind: "object", value: { query: "cancelled" } },
				{ status: "cancelled", output: " \n " },
			),
		),
		/Search results from this script aren’t saved in the conversation\./u,
	);

	const emptyExplicit = search("none", { details: { results: [] } });
	assert.equal(render(searchCard.callDetail, emptyExplicit), "");
	assert.match(
		render(searchCard.callDetail, { ...emptyExplicit, output: "No matches found." }),
		/No matches found\./u,
	);

	const html = render(
		searchCard.detail,
		search("guide", {
			details: {
				synthesis: "Summary first",
				notices: ["Exa notice"],
				outputPath: "/tmp/search-output.txt",
				truncated: true,
				results: [
					{ url: "https://example.org/page", title: "Guide", snippet: "<img>" },
					{ url: "http://example.org/plain", title: "HTTP" },
					{ url: "https://user:secret@example.org/private", title: "Private" },
					{ url: "javascript:alert(1)", title: "Unsafe" },
					{ url: "data:text/html,foo", title: "Data" },
				],
			},
		}),
	);
	assert.match(html, /role="list"/u);
	assert.match(
		html,
		/Summary first.*Exa notice.*Only part of the search response is shown\..*\/tmp\/search-output\.txt/su,
	);
	assert.match(html, /href="https:\/\/example\.org\/page"/u);
	assert.match(html, /href="http:\/\/example\.org\/plain"/u);
	assert.match(html, /&lt;img&gt;/u);
	assert.doesNotMatch(html, /user:secret|secret|javascript:|data:text|alert\(1\)|Unsafe/u);
});
