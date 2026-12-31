import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	int,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import { AgentBrowserId, AgentBrowserKind as Kind, DEFAULTS } from "../../roam/contract.ts";
import { agentBrowserPlugin } from "../../roam/plugin.ts";
import server, { AgentBrowserStore } from "../../roam/server.ts";
import { name, root, session, world } from "../roam-plugin-fixtures.ts";

await test("Roam CLI accepts the plugin repository", async () => {
	const cli = fileURLToPath(
		new URL("../../../pi-roam.js", import.meta.resolve("@earendil-works/pi-roam/v1")),
	);
	await promisify(execFile)(process.execPath, [cli, "plugin", "check", root]);
});

await test("cancelled settings removal leaves the row for the thing's deleted hook", async (t) => {
	const Rows = agentBrowserPlugin.local("test-count", {
		version: 1,
		params: { thing: AgentBrowserId },
		members: { count: int() },
	});
	const watcher = defineFacet((host) => {
		host.serve(Rows, ({ thing }, self) => ({
			count: self.count(self.get(AgentBrowserStore, {}).settings.ofBrowser, { thing }),
		}));
	});
	const n = await kit.kindServer({ name, root, server }, Kind, context, [
		{ name: "test.count", facet: watcher },
	]);
	t.after(() => n.close());
	const workspace = await n.workspace(session);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	await n.host.root(async (ctx) => {
		const rows = await ctx.get(Rows, { thing });
		const store = await ctx.get(AgentBrowserStore, {});
		await until(rows.count, (count) => count === 1, kit.within("initial settings row", ctx));
		const abort = withAbortSignal(AbortSignal.abort(), ctx);
		await assert.rejects(store.remove({ thing }, abort));
		assert.equal(rows.count.value, 1);
		const deleted = until(
			rows.count,
			(count) => count === 0,
			kit.within("deleted settings row", ctx),
		);
		await n.things.remove({ workspace, thing }, ctx);
		await deleted;
	}, context);
});

await test("one SQLite row per browser, concurrent edits merge, and viewers cannot change settings", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", {
		...DEFAULTS,
		disabled: ["manage", "web_search", "manage"],
	});
	const read = async () => (await store.settings.ofBrowser.page({ thing }, 2, context)).items;
	assert.deepEqual((await read())[0]?.disabled, ["web_search", "manage"]);
	const editor = await n.person("Editor");
	await n.holding(editor, workspace, thing, async (ref, ctx) => {
		const edit = withTicks(ref, "edit");
		assert.ok(edit);
		await kit.refused(edit.setSettings({ sharedProfile: "../escape" }, ctx), "invalid");
		await Promise.all([
			edit.switchTool({ tool: "browser", on: false }, ctx),
			edit.switchTool({ tool: "web_search", on: true }, ctx),
			edit.setSettings({ sharedProfile: "work" }, ctx),
			edit.setSettings({ defaultMode: "ephemeral", searchProvider: "brave" }, ctx),
		]);
		await kit.refused(edit.setSettings({ sharedProfile: "x".repeat(129) }, ctx), "invalid");
	});
	const expected = {
		disabled: ["browser", "manage"],
		defaultMode: "ephemeral",
		sharedProfile: "work",
		searchProvider: "brave",
	};
	assert.deepEqual(await read(), [expected]);
	const viewer = await n.person("Reader");
	await n.role(n.pi, n.pi, { kind: "person", person: viewer.person }, "viewer");
	await n.holding(viewer, workspace, thing, async (ref) => {
		assert.equal(withTicks(ref, "read")?.sharedProfile.value, "work");
		assert.equal(withTicks(ref, "edit"), undefined);
	});
	await store.remove({ thing }, context);
	assert.deepEqual(await read(), []);
});

await test("the commit checks current policy before initial writes, switch changes, and settings edits", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	const policy = await n.host.registry(kit.PolicySnapshots, context);
	const locks = policy.value?.locked;
	assert.ok(locks instanceof Map);
	// Freeze this fixture’s fields on the real test host. Refusals must come from checkLocks at commit.
	locks.set(Kind.name, {
		by: "device",
		seed: thing,
		fields: new Map([
			["disabled", { kind: "frozen" }],
			["sharedProfile", { kind: "frozen" }],
		]),
	});
	try {
		const locked = (write: Promise<unknown>) => kit.refused(write, "forbidden", "policyLocked");
		const change = { sharedProfile: "second" };
		await locked(store.set({ thing, input: { ...DEFAULTS, ...change } }, context));
		await locked(store.switchTool({ thing, change: { tool: "web_search", on: false } }, context));
		await locked(store.setSettings({ thing, change }, context));
		const data = await store.settings.ofBrowser.page({ thing }, 1, context);
		assert.deepEqual(data.items, [DEFAULTS]);
	} finally {
		locks.delete(Kind.name);
	}
});

await test("normalized no-ops and unspecified settings leave the saved row untouched", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	const read = async () => (await store.settings.ofBrowser.page({ thing }, 2, context)).items;
	assert.deepEqual(await read(), [DEFAULTS]);
	const change = { sharedProfile: "Team", searchProvider: "off" } as const;
	const commits = n.count("chord.store.commits");
	await store.setSettings({ thing, change }, context);
	assert.equal(n.count("chord.store.commits"), commits + 1);
	const before = n.count("chord.store.statements");
	await store.setSettings(
		{ thing, change: { sharedProfile: " Team ", searchProvider: "off" } },
		context,
	);
	await Reflect.apply(store.setSettings, store, [
		{
			thing,
			change: { defaultMode: undefined, sharedProfile: undefined, searchProvider: undefined },
		},
		context,
	]);
	await store.set({ thing, input: { ...DEFAULTS, ...change } }, context);
	assert.equal(n.count("chord.store.statements"), before);
	assert.deepEqual(await read(), [{ ...DEFAULTS, ...change }]);
});
