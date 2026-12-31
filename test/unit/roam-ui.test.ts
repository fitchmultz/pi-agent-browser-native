import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHost, defineFacet as hostFacet } from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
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
import { createElement as h, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	AgentBrowserKind,
	type BrowserInput,
	DEFAULTS,
	PROFILE_LIMIT,
	PROFILE_PATTERN,
	messages,
	webSearchEnabled,
} from "../../roam/contract.ts";
import * as ui from "../../roam/settings.tsx";
import { isValidProfileName } from "../../src/portable/config-shared.js";
import { page } from "../roam-plugin-fixtures.ts";

async function settingsPage(t: TestContext) {
	type Server = Extract<PiRoamPrincipal, { kind: "server" }>;
	const host = createHost<Server>({ onError: (error) => assert.fail(error.kind) });
	t.after(() => host.close(context));
	const captured: {
		choices: Array<{ current: boolean; onChoose: (() => void) | undefined }>;
		submits: Array<() => void>;
	} = { choices: [], submits: [] };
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
		captured,
		render: (children: ReactNode) => {
			captured.choices.length = 0;
			captured.submits.length = 0;
			return renderToStaticMarkup(h(HostProvider<Server>, { host }, children));
		},
	};
}

function makeAction(error?: string): web.Action {
	return {
		pending: false,
		error,
		run: async (call) => ({ kind: "done", value: await call(context) }),
		overlap: async (call) => ({ kind: "done", value: await call(context) }),
	};
}

await test("profile names match the shared permissive rule", () => {
	for (const valid of ["  Work Account  ", "v1..2", "work-profile_01", "café 🚀"]) {
		assert.equal(isValidProfileName(valid), true, JSON.stringify(valid));
		assert.equal(PROFILE_PATTERN.test(valid), true, JSON.stringify(valid));
	}
	for (const invalid of [
		".",
		"..",
		"../escape",
		"work\\account",
		"bad\0name",
		"line\nbreak",
		"\twork",
	]) {
		assert.equal(isValidProfileName(invalid), false, JSON.stringify(invalid));
		assert.equal(PROFILE_PATTERN.test(invalid), false, JSON.stringify(invalid));
	}
	for (const empty of ["", "   "]) {
		assert.equal(isValidProfileName(empty), false);
		assert.equal(PROFILE_PATTERN.test(empty), true);
	}
});

await test("profile drafts preserve raw typing, isolate owners, and handle in-flight saves", () => {
	const owner = {};
	const other = {};
	assert.deepEqual(ui.editProfileDraft(owner, "Work ", "Work", false), {
		owner,
		value: "Work ",
		base: "Work",
	});
	assert.equal(ui.editProfileDraft(owner, "Work", "Work", false), undefined);
	assert.deepEqual(ui.editProfileDraft(owner, "Work", "Work", true), {
		owner,
		value: "Work",
		base: "Work",
		fromPending: true,
	});

	const paddedDraft = ui.editProfileDraft(owner, "  Work Draft  ", "Work", false);
	assert.equal(ui.visibleProfileValue(undefined, owner, "Work"), "Work");
	assert.equal(ui.visibleProfileValue(paddedDraft, owner, "Work"), "  Work Draft  ");
	assert.equal(ui.visibleProfileValue(paddedDraft, other, "Home"), "Home");

	assert.equal(ui.settleProfileDraft(paddedDraft, other, true, "Work Draft", "Work"), paddedDraft);
	assert.equal(ui.settleProfileDraft(paddedDraft, owner, true, "Work Draft", "Work"), undefined);
	assert.equal(ui.settleProfileDraft(paddedDraft, owner, false, "Work Draft", "Work"), paddedDraft);
	const editedWhileSaving = ui.editProfileDraft(owner, "Next Draft", "Work", true);
	assert.equal(
		ui.settleProfileDraft(editedWhileSaving, owner, true, "Work Draft", "Work"),
		editedWhileSaving,
	);
	assert.equal(
		ui.settleProfileDraft(editedWhileSaving, owner, false, "Work Draft", "Next Draft"),
		undefined,
	);

	assert.equal(ui.staleProfileDraft(paddedDraft, other, "Work", false), true);
	assert.equal(ui.staleProfileDraft(paddedDraft, owner, "Work", false), false);
	assert.equal(
		ui.staleProfileDraft(ui.editProfileDraft(owner, "Work ", "Work", false), owner, "Home", false),
		true,
	);
	assert.equal(ui.staleProfileDraft(paddedDraft, owner, "Home", false), false);

	// Work -> save Home -> type Work while pending -> Home settles: preserve newer edit back to Work.
	const reverted = ui.editProfileDraft(owner, "Work", "Work", true);
	const afterHomeSaved = ui.settleProfileDraft(reverted, owner, true, "Home", "Home");
	assert.equal(afterHomeSaved, reverted);
	assert.equal(ui.staleProfileDraft(afterHomeSaved, owner, "Home", false), false);
	assert.equal(ui.visibleProfileValue(afterHomeSaved, owner, "Home"), "Work");

	const legacy = { ...DEFAULTS, disabled: [], searchProvider: "off" as const };
	assert.equal(webSearchEnabled(legacy), false);
	const enabled = ui.applyChange(legacy, { tool: "web_search", on: true });
	assert.equal(enabled.searchProvider, "auto");
	assert.deepEqual(enabled.disabled, []);
});

await test("BrowserMake and settings enforce validation, blocked/read-only normalization, async errors, and no-op guards", async (t) => {
	const { render, captured } = await settingsPage(t);
	const workspace = kit.ids.workspace("test-ws");
	const makeProps = { workspace, blocked: false, onState: () => {} };
	const thingA = kit.ids.thing("browser-a", AgentBrowserKind);
	const thingB = kit.ids.thing("browser-b", AgentBrowserKind);
	const elemA = ui.BrowserMake({ ...makeProps, overrides: thingA });
	const elemB = ui.BrowserMake({ ...makeProps, overrides: thingB });
	assert.ok(isValidElement(elemA) && isValidElement(elemB));
	assert.equal(elemA.key, thingA);
	assert.equal(elemB.key, thingB);

	const renderMake = (prefill?: Partial<BrowserInput>, blocked = false) =>
		render(
			h(ui.BrowserMake, {
				...makeProps,
				blocked,
				...(prefill === undefined ? {} : { prefill }),
			}),
		);
	assert.match(
		renderMake({ defaultMode: "shared", sharedProfile: "../bad" }),
		/data-error="true".*Slashes \(\/ and \\\)/u,
	);
	assert.match(
		renderMake({ defaultMode: "shared", sharedProfile: "a".repeat(PROFILE_LIMIT + 1) }),
		new RegExp(`data-error="true".*Use up to ${PROFILE_LIMIT} characters`, "u"),
	);
	assert.match(
		renderMake({ defaultMode: "shared", sharedProfile: "  team  " }, true),
		/data-value="true">Profile name: team<\/li>/u,
	);
	assert.match(
		renderMake({ defaultMode: "shared", sharedProfile: "../bad" }, true),
		/data-value="true">Profile name: Default<\/li>/u,
	);
	const blockedEphemeral = renderMake(
		{ defaultMode: "ephemeral", disabled: ["web_search"], searchProvider: "brave" },
		true,
	);
	assert.match(blockedEphemeral, /aria-busy="true"/u);
	assert.match(blockedEphemeral, /data-checked="false" data-editable="false">Web search/u);
	assert.doesNotMatch(blockedEphemeral, /Profile name|Brave|data-editable="true"/u);

	assert.match(
		render(h(ui.Profile, { input: { sharedProfile: "   " }, update: undefined })),
		/data-value="true">Profile name: Default<\/li>/u,
	);
	assert.match(
		render(h(ui.Profile, { input: { sharedProfile: "  work  " }, update: undefined })),
		/data-value="true">Profile name: work<\/li>/u,
	);
	const renderEditableProfile = (pending: boolean) =>
		render(
			h(ui.Profile, {
				input: { sharedProfile: "work" },
				update: () => {},
				actions: { sharedProfile: { pending, error: undefined } },
				draft: { value: "work", edit: () => {} },
			}),
		);
	assert.match(renderEditableProfile(true), /aria-busy="true".*Save/u);
	assert.doesNotMatch(renderEditableProfile(false), /Save/u);

	const hiddenControlsHtml = render(
		h(ui.BrowserRows, {
			input: { ...DEFAULTS, disabled: ["web_search"], defaultMode: "ephemeral" },
			busy: false,
			actions: {
				browser: makeAction(),
				web_search: makeAction(),
				manage: makeAction(),
				defaultMode: makeAction(),
				sharedProfile: makeAction("Profile write failed"),
				searchProvider: makeAction("Provider write failed"),
			},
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

await test("German localization formats plural counts and interpolates dynamic arguments", async (t) => {
	const { host } = await page(t);
	const { value } = await host.registry(Translations, context);
	const de = messages.in(createLanguage("de", value, (report) => assert.fail(report.kind)));

	assert.equal(
		messages.render(messages.message("profileLength", 64)),
		"Use up to 64 characters for the profile name.",
	);
	assert.match(de("profileLength", 64), /\b64\b/u);
	assert.equal(de("browserRuns", 1, "first"), "Browser einmal verwendet");
	assert.equal(de("browserRuns", 3, "later"), "Browser 3-mal verwendet");
	assert.equal(de("searchRuns", 1, "first"), "Einmal im Web gesucht");
	assert.equal(de("searchRuns", 1, "later"), "einmal im Web gesucht");
	assert.equal(de("searchRuns", 4, "first"), "4-mal im Web gesucht");

	const interpolated: ReadonlyArray<readonly [string, string]> = [
		[de("approvalFor", "click"), "click"],
		[de("approvalAction", "click"), "click"],
		[de("opening", "example.org"), "example.org"],
		[de("opened", "example.org"), "example.org"],
		[de("reading", "example.org"), "example.org"],
		[de("read", "example.org"), "example.org"],
		[de("searchingFor", "Pi Roam"), "Pi Roam"],
		[de("searchedFor", "Pi Roam"), "Pi Roam"],
		[de("searchQuery", "Pi Roam"), "Pi Roam"],
		[de("searchSaved", "/tmp/out.txt"), "/tmp/out.txt"],
	];
	for (const [text, token] of interpolated) {
		assert.ok(text.includes(token), text);
	}
});
