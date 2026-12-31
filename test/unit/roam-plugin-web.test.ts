import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	memoryLinkPair,
	Translations,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";
import { createElement as h } from "react";
import { AgentBrowserKind as Kind, DEFAULTS, messages } from "../../roam/contract.ts";
import {
	heldStoreOf,
	paramsKey,
} from "../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/held-store.js";
import { browserCard, card, page, searchCard, words, world } from "../roam-plugin-fixtures.ts";

await test("malformed persisted card arguments fall back to generic labels", () => {
	const inputs: Parameters<typeof card>[0][] = [
		{ kind: "cut", text: "secret" },
		{ kind: "object", value: { args: ["open", null], query: 42 } },
		{ kind: "object", value: { args: ["constructor"] } },
	];
	for (const args of inputs) {
		const call = card(args);
		assert.equal(words(browserCard.describe(call)), "Used the browser");
		assert.equal(words(searchCard.describe(call)), "Searched the web");
	}
});

await test("search cards discard malformed entries and keep the first ranked result per URL", async (t) => {
	const { render } = await page(t);
	const call = card({ kind: "object", value: { query: "guide" } });
	const html = render(
		h(searchCard.callDetail, {
			call: {
				...call,
				details: {
					synthesis: "Summary first",
					results: [
						null,
						{ url: "https://example.org/page", title: "Guide" },
						{ url: "https://example.org/page", title: "Lower ranked" },
					],
				},
			},
		}),
	);
	assert.match(html, /Summary first.*Guide/u);
	assert.doesNotMatch(html, /Lower ranked/u);
});

await test("the web facet registers a complete German catalog", async (t) => {
	const { host } = await page(t);
	const { value } = await host.registry(Translations, context);
	const catalogs = value.catalogs.get(messages.namespace);
	const en = catalogs?.get("en")?.value.messages;
	const de = catalogs?.get("de")?.value.messages;
	assert.ok(en && de);
	assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
});

await test(
	"the registered settings render the saved values on the first ready hold",
	{ timeout: 5000 },
	async (t) => {
		const { n, workspace } = await world(t);
		const { host, render } = await page(t);
		const person = await n.person("Editor");
		const [client, serverLink] = memoryLinkPair();
		n.host.accept(serverLink, { principal: person }, context);
		host.connect(client, { principal: { kind: "server" } }, context);

		const { value: pages } = await host.registry(ThingPages, context);
		const Settings = pages.get(Kind.name)?.value.settings;
		assert.ok(Settings);
		const store = heldStoreOf(host);
		const other = await n.workspace(kit.ids.session("other-browser"));
		for (const [where, sharedProfile] of [
			[workspace, "work"],
			[other, "home"],
		] as const) {
			const thing = await n.thingIn(where, sharedProfile, {
				...DEFAULTS,
				disabled: ["browser"],
				sharedProfile,
				searchProvider: "brave",
			});
			const params = { workspace: where, thing };
			// Preload only the reference for SSR. The registered Settings part chooses which fields to read.
			const take = store.take(Kind.contract, params, paramsKey(params));
			assert.equal(take.kind, "held");
			try {
				await until(
					take.ref.state,
					(state) => state.kind !== "loading",
					withAbortSignal(t.signal, context),
				);
				assert.equal(take.ref.state.value.kind, "live");
				const readonly = render(h(Settings, { ...params, readOnly: true, kept: null }));
				assert.ok(readonly.includes(`data-value="true">Profile name: ${sharedProfile}`));
				assert.match(readonly, /data-checked="false" data-editable="false">Browser/u);
				assert.match(readonly, /data-current="true" data-editable="false">Reuse a saved profile/u);
				assert.match(readonly, /data-editable="false">Brave/u);
				const editable = render(h(Settings, { ...params, readOnly: false, kept: null }));
				assert.ok(editable.includes(`data-input="true">Profile name: ${sharedProfile}`));
				assert.match(editable, /data-editable="true">Brave/u);
			} finally {
				take.give();
				store.drain();
			}
		}
	},
);
