import assert from "node:assert/strict";
import { mkdir, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createHost as createChordHost,
	defineFacet as chordFacet,
	type Principal,
} from "@earendil-works/chord";
import {
	arr,
	BACKGROUND_CONTEXT as context,
	json,
	method,
	obj,
	oneOf,
	openStore,
	Server,
	sqliteBackend,
	str,
	type ChordStore,
} from "@earendil-works/pi-roam/v1";
import { openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import {
	AgentBrowserId,
	AgentBrowserKind,
	type BrowserInput,
	DEFAULTS,
	type SettingsChange,
} from "../../roam/contract.ts";
import { agentBrowserPlugin } from "../../roam/plugin.ts";
import { AgentBrowserStore } from "../../roam/server.ts";

const ROAM_ROOT = fileURLToPath(new URL("../../roam/", import.meta.url));
const LEGACY_PATTERN = /^\s*(?:[\w-][\w.-]*)?\s*$/u;
const WIDE_PATTERN = /^(?!\s*\.{1,2}\s*$)(?![\s\S]*[\p{Cc}\\/])[\s\S]*$/u;
const LEGACY_FINGERPRINT = "584d8c04341f5477";
const WIDE_FINGERPRINT = "0f5f1106eb37fb21";
const MIGRATED_FINGERPRINT = "764e645c86af6c0f";
const TABLE_SQL = "fitchmultz.agent-browser.store:fitchmultz.agent-browser.settings";
const seededThing = kit.ids.thing("seeded-browser", AgentBrowserKind);

function oldSettings(pattern: RegExp) {
	const Input = obj({
		disabled: arr(oneOf("browser", "web_search", "manage")),
		defaultMode: oneOf("shared", "ephemeral"),
		sharedProfile: str({ max: 128, pattern: pattern.source }),
		searchProvider: oneOf("auto", "exa", "brave", "off"),
	});
	const Rows = agentBrowserPlugin.table("settings", {
		version: 1,
		columns: { thing: AgentBrowserId, input: json(Input, { version: 1 }) },
		key: ["thing"],
	});
	const OldStore = agentBrowserPlugin.local("store", {
		version: 1,
		params: {},
		members: {
			set: method(obj({ thing: AgentBrowserId, input: Input })),
			get: method(obj({ thing: AgentBrowserId }), Input),
		},
	});
	const facet = chordFacet<Principal>((host) => {
		host.serve(OldStore, (_params, self) => {
			const rows = self.table(Rows);
			return {
				set: ({ thing, input }, ctx) =>
					self.tx(async (tx) => {
						tx.put(rows, { thing, input });
						return null;
					}, ctx),
				get: ({ thing }, ctx) =>
					self.tx(async (tx) => {
						const row = await tx.get(rows, { thing });
						assert.ok(row);
						return row.input;
					}, ctx),
			};
		});
	});
	return { facet, OldStore, Rows };
}

async function withOldStore<T>(
	path: string,
	pattern: RegExp,
	run: (
		old: {
			set: (
				args: { thing: typeof seededThing; input: BrowserInput },
				ctx: typeof context,
			) => Promise<unknown>;
			get: (args: { thing: typeof seededThing }, ctx: typeof context) => Promise<BrowserInput>;
		},
		store: ChordStore,
		fingerprint: string,
	) => Promise<T>,
): Promise<T> {
	const { facet, OldStore, Rows } = oldSettings(pattern);
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createChordHost({
		address: Server(),
		principal: { kind: "server" },
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		assert.deepEqual((await host.load([{ name: "old-settings", facet }], context)).failed, []);
		const old = await host.get(OldStore, {}, context);
		try {
			return await run(old, store, Rows.fingerprint);
		} finally {
			old.release();
		}
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

async function seedOldStore(
	path: string,
	pattern: RegExp,
	expectedFingerprint: string,
	input: BrowserInput,
): Promise<void> {
	await withOldStore(path, pattern, async (old, store, fingerprint) => {
		assert.equal(fingerprint, expectedFingerprint);
		await old.set({ thing: seededThing, input }, context);
		const recorded = store.table(TABLE_SQL);
		assert.ok(recorded);
		assert.equal(recorded.version, 1);
		assert.equal(recorded.fingerprint, expectedFingerprint);
	});
}

async function tempDataDir(t: TestContext) {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const root = cleanup.use(await mkdtempDisposable(join(tmpdir(), "roam-settings-migration-")));
	const dataDir = join(root.path, "data");
	await mkdir(join(dataDir, "server"), { recursive: true });
	async function openServer() {
		const server = await kit.testServer(
			{ plugins: [ROAM_ROOT], dataDir, recording: "none" },
			context,
		);
		cleanup.defer(() => server.close(context));
		return server;
	}
	return { openServer, sqlitePath: join(dataDir, "server", "store.sqlite") };
}

async function seededServer(
	t: TestContext,
	pattern: RegExp,
	expectedFingerprint: string,
	input: BrowserInput,
) {
	const { openServer, sqlitePath } = await tempDataDir(t);
	await seedOldStore(sqlitePath, pattern, expectedFingerprint, input);
	return { server: await openServer(), sqlitePath, openServer };
}

async function recordedTable(path: string) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	try {
		const recorded = store.table(TABLE_SQL);
		assert.ok(recorded);
		return recorded;
	} finally {
		await store.close(context);
	}
}

async function assertMigratedTable(sqlitePath: string): Promise<void> {
	const recorded = await recordedTable(sqlitePath);
	assert.equal(recorded.version, 2);
	assert.equal(recorded.state, "ready");
	assert.equal(recorded.fingerprint, MIGRATED_FINGERPRINT);
}

type ServerHost = Awaited<ReturnType<typeof kit.testServer>>["host"];

async function withBrowserStore<T>(
	host: ServerHost,
	run: (store: Awaited<ReturnType<typeof getStore>>) => Promise<T>,
): Promise<T> {
	const settings = await getStore(host);
	try {
		return await run(settings);
	} finally {
		settings.release();
	}
}

function getStore(host: ServerHost) {
	return host.get(AgentBrowserStore, {}, context);
}

function readSettings(host: ServerHost) {
	return withBrowserStore(host, async (settings) => {
		return (await settings.settings.ofBrowser.page({ thing: seededThing }, 1, context)).items[0];
	});
}

function writeSettings(host: ServerHost, change: SettingsChange): Promise<void> {
	return withBrowserStore(host, async (settings) => {
		await settings.setSettings({ thing: seededThing, change }, context);
	});
}

await test("legacy v1 settings migrate to v2 and persist across reopen", async (t) => {
	const { server, sqlitePath, openServer } = await seededServer(
		t,
		LEGACY_PATTERN,
		LEGACY_FINGERPRINT,
		{
			...DEFAULTS,
			disabled: ["manage", "web_search", "manage", "browser"],
			defaultMode: "ephemeral",
			sharedProfile: "  legacy-profile  ",
			searchProvider: "brave",
		},
	);
	assert.deepEqual(server.errors, []);
	assert.deepEqual(await readSettings(server.host), {
		disabled: ["browser", "web_search", "manage"],
		defaultMode: "ephemeral",
		sharedProfile: "legacy-profile",
		searchProvider: "brave",
	});
	await writeSettings(server.host, { sharedProfile: "Team Projects" });
	assert.equal((await readSettings(server.host))?.sharedProfile, "Team Projects");
	await server.stop(context);

	await assertMigratedTable(sqlitePath);
	const reopened = await openServer();
	assert.deepEqual(reopened.errors, []);
	assert.deepEqual(await readSettings(reopened.host), {
		disabled: ["browser", "web_search", "manage"],
		defaultMode: "ephemeral",
		sharedProfile: "Team Projects",
		searchProvider: "brave",
	});
});

await test("wide v1 settings migrate to v2 without losing names only the newer schema allowed", async (t) => {
	const { server, sqlitePath } = await seededServer(t, WIDE_PATTERN, WIDE_FINGERPRINT, {
		...DEFAULTS,
		disabled: ["browser"],
		sharedProfile: "  Résumé @ Home  ",
	});
	assert.deepEqual(server.errors, []);
	assert.deepEqual(await readSettings(server.host), {
		...DEFAULTS,
		disabled: ["browser"],
		sharedProfile: "Résumé @ Home",
	});
	await writeSettings(server.host, { sharedProfile: "next profile" });
	assert.equal((await readSettings(server.host))?.sharedProfile, "next profile");
	await server.stop(context);

	await assertMigratedTable(sqlitePath);
});

await test("unknown v1 settings definitions stay refused with their data untouched", async (t) => {
	const unknownPattern = /^[a-z]+$/u;
	const { Rows } = oldSettings(unknownPattern);
	assert.notEqual(Rows.fingerprint, LEGACY_FINGERPRINT);
	assert.notEqual(Rows.fingerprint, WIDE_FINGERPRINT);
	const seededInput: BrowserInput = { ...DEFAULTS, sharedProfile: "other" };
	const { server, sqlitePath } = await seededServer(
		t,
		unknownPattern,
		Rows.fingerprint,
		seededInput,
	);
	assert.ok(
		server.errors.some(
			(error) =>
				error.kind === "host" &&
				error.error.kind === "activation_failed" &&
				/version 1 is recorded with another definition/u.test(error.error.failure.error.message),
		),
	);
	await assert.rejects(readSettings(server.host), /version 1 is recorded with another definition/u);
	await server.stop(context);

	const recorded = await recordedTable(sqlitePath);
	assert.equal(recorded.version, 1);
	assert.equal(recorded.fingerprint, Rows.fingerprint);
	assert.deepEqual(
		await withOldStore(sqlitePath, unknownPattern, (old) =>
			old.get({ thing: seededThing }, context),
		),
		seededInput,
	);
});

await test("fresh stores create the migrated settings table and serve settings", async (t) => {
	const { openServer, sqlitePath } = await tempDataDir(t);
	const server = await openServer();
	assert.deepEqual(server.errors, []);
	assert.equal(await readSettings(server.host), undefined);
	await writeSettings(server.host, { defaultMode: "ephemeral", sharedProfile: "fresh-profile" });
	assert.deepEqual(await readSettings(server.host), {
		...DEFAULTS,
		defaultMode: "ephemeral",
		sharedProfile: "fresh-profile",
	});
	await server.stop(context);

	await assertMigratedTable(sqlitePath);
});

await test("invalid v1 JSON shapes are refused without replacing the stored value", async (t) => {
	const { openServer, sqlitePath } = await tempDataDir(t);
	await seedOldStore(sqlitePath, LEGACY_PATTERN, LEGACY_FINGERPRINT, DEFAULTS);
	const invalid = JSON.stringify({ ...DEFAULTS, disabled: [false] });
	const db = await openNodeSqliteDatabase(sqlitePath);
	try {
		await db.run(`UPDATE "${TABLE_SQL}" SET input = ? WHERE thing = ?`, invalid, seededThing);
	} finally {
		await db.close();
	}
	const server = await openServer();
	await assert.rejects(readSettings(server.host), (error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /migrate from version 1 threw/u);
		assert.ok(error.cause instanceof Error);
		assert.match(error.cause.message, /version 1 value has an unsupported shape/u);
		return true;
	});
	await server.stop(context);

	const persisted = await openNodeSqliteDatabase(sqlitePath);
	try {
		const row = await persisted.get<{ input: string }>(
			`SELECT input FROM "${TABLE_SQL}" WHERE thing = ?`,
			seededThing,
		);
		assert.equal(row?.input, invalid);
	} finally {
		await persisted.close();
	}
});
