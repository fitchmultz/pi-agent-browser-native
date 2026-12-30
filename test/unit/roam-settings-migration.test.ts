import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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

async function seedOldStore(
	path: string,
	pattern: RegExp,
	expectedFingerprint: string,
	input: BrowserInput,
): Promise<void> {
	const { facet, OldStore, Rows } = oldSettings(pattern);
	assert.equal(Rows.fingerprint, expectedFingerprint);
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createChordHost({
		address: Server(),
		principal: { kind: "server" },
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		const loaded = await host.load([{ name: "old-settings", facet }], context);
		assert.deepEqual(loaded.failed, []);
		const old = await host.get(OldStore, {}, context);
		try {
			await old.set({ thing: seededThing, input }, context);
		} finally {
			old.release();
		}
		const recorded = store.table(TABLE_SQL);
		assert.ok(recorded);
		assert.equal(recorded.version, 1);
		assert.equal(recorded.fingerprint, expectedFingerprint);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

async function oldRow(path: string, pattern: RegExp): Promise<BrowserInput> {
	const { facet, OldStore } = oldSettings(pattern);
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createChordHost({
		address: Server(),
		principal: { kind: "server" },
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		const loaded = await host.load([{ name: "old-settings", facet }], context);
		assert.deepEqual(loaded.failed, []);
		const old = await host.get(OldStore, {}, context);
		try {
			return await old.get({ thing: seededThing }, context);
		} finally {
			old.release();
		}
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

async function seededServer(
	t: TestContext,
	pattern: RegExp,
	expectedFingerprint: string,
	input: BrowserInput,
) {
	const root = await mkdtemp(join(tmpdir(), "roam-settings-migration-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dataDir = join(root, "data");
	await mkdir(join(dataDir, "server"), { recursive: true });
	const sqlitePath = join(dataDir, "server", "store.sqlite");
	await seedOldStore(sqlitePath, pattern, expectedFingerprint, input);
	const server = await kit.testServer(
		{ plugins: [ROAM_ROOT], dataDir, recording: "none" },
		context,
	);
	return { server, sqlitePath, dataDir };
}

type RecordedTable = NonNullable<ReturnType<ChordStore["table"]>>;

async function recordedTable(path: string): Promise<RecordedTable> {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	try {
		const recorded = store.table(TABLE_SQL);
		assert.ok(recorded);
		return recorded;
	} finally {
		await store.close(context);
	}
}

async function readSettings(host: Awaited<ReturnType<typeof kit.testServer>>["host"]) {
	const settings = await host.get(AgentBrowserStore, {}, context);
	try {
		return (await settings.settings.ofBrowser.page({ thing: seededThing }, 1, context)).items[0];
	} finally {
		settings.release();
	}
}

await test("legacy v1 settings migrate to v2 and keep settings usable", async (t) => {
	const { server, sqlitePath, dataDir } = await seededServer(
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
	try {
		assert.deepEqual(server.errors, []);
		assert.deepEqual(await readSettings(server.host), {
			disabled: ["browser", "web_search", "manage"],
			defaultMode: "ephemeral",
			sharedProfile: "legacy-profile",
			searchProvider: "brave",
		});
		const settings = await server.host.get(AgentBrowserStore, {}, context);
		try {
			await settings.setSettings(
				{ thing: seededThing, change: { sharedProfile: "Team Projects" } },
				context,
			);
		} finally {
			settings.release();
		}
		assert.equal((await readSettings(server.host))?.sharedProfile, "Team Projects");
	} finally {
		await server.stop(context);
	}
	try {
		const recorded = await recordedTable(sqlitePath);
		assert.equal(recorded.version, 2);
		assert.equal(recorded.state, "ready");
		assert.equal(recorded.fingerprint, MIGRATED_FINGERPRINT);
		const reopened = await kit.testServer(
			{ plugins: [ROAM_ROOT], dataDir, recording: "none" },
			context,
		);
		try {
			assert.deepEqual(reopened.errors, []);
			assert.deepEqual(await readSettings(reopened.host), {
				disabled: ["browser", "web_search", "manage"],
				defaultMode: "ephemeral",
				sharedProfile: "Team Projects",
				searchProvider: "brave",
			});
		} finally {
			await reopened.close(context);
		}
	} finally {
		await server.close(context);
	}
});

await test("wide v1 settings migrate to v2 without losing names only the newer schema allowed", async (t) => {
	const { server, sqlitePath } = await seededServer(t, WIDE_PATTERN, WIDE_FINGERPRINT, {
		...DEFAULTS,
		disabled: ["browser"],
		sharedProfile: "  Résumé @ Home  ",
	});
	try {
		assert.deepEqual(server.errors, []);
		assert.equal((await readSettings(server.host))?.sharedProfile, "Résumé @ Home");
		assert.deepEqual((await readSettings(server.host))?.disabled, ["browser"]);
		const settings = await server.host.get(AgentBrowserStore, {}, context);
		try {
			await settings.setSettings(
				{ thing: seededThing, change: { sharedProfile: "next profile" } },
				context,
			);
		} finally {
			settings.release();
		}
		assert.equal((await readSettings(server.host))?.sharedProfile, "next profile");
	} finally {
		await server.stop(context);
	}
	try {
		const recorded = await recordedTable(sqlitePath);
		assert.equal(recorded.version, 2);
		assert.equal(recorded.state, "ready");
		assert.equal(recorded.fingerprint, MIGRATED_FINGERPRINT);
	} finally {
		await server.close(context);
	}
});

await test("unknown v1 settings definitions stay refused with their data untouched", async (t) => {
	const unknownPattern = /^[a-z]+$/u;
	const { Rows } = oldSettings(unknownPattern);
	assert.notEqual(Rows.fingerprint, LEGACY_FINGERPRINT);
	assert.notEqual(Rows.fingerprint, WIDE_FINGERPRINT);
	const seededInput: BrowserInput = {
		...DEFAULTS,
		sharedProfile: "other",
	};
	const { server, sqlitePath } = await seededServer(
		t,
		unknownPattern,
		Rows.fingerprint,
		seededInput,
	);
	try {
		assert.ok(
			server.errors.some(
				(error) =>
					error.kind === "host" &&
					error.error.kind === "activation_failed" &&
					/version 1 is recorded with another definition/u.test(error.error.failure.error.message),
			),
		);
		await assert.rejects(
			readSettings(server.host),
			/version 1 is recorded with another definition/u,
		);
	} finally {
		await server.stop(context);
	}
	try {
		const recorded = await recordedTable(sqlitePath);
		assert.equal(recorded.version, 1);
		assert.equal(recorded.fingerprint, Rows.fingerprint);
		assert.deepEqual(await oldRow(sqlitePath, unknownPattern), seededInput);
	} finally {
		await server.close(context);
	}
});

await test("fresh stores create the migrated settings table and serve settings", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "roam-settings-migration-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dataDir = join(root, "data");
	const server = await kit.testServer(
		{ plugins: [ROAM_ROOT], dataDir, recording: "none" },
		context,
	);
	try {
		assert.deepEqual(server.errors, []);
		assert.equal(await readSettings(server.host), undefined);
		const settings = await server.host.get(AgentBrowserStore, {}, context);
		try {
			await settings.setSettings(
				{
					thing: seededThing,
					change: { defaultMode: "ephemeral", sharedProfile: "fresh-profile" },
				},
				context,
			);
		} finally {
			settings.release();
		}
		assert.deepEqual(await readSettings(server.host), {
			...DEFAULTS,
			defaultMode: "ephemeral",
			sharedProfile: "fresh-profile",
		});
		await server.stop(context);
		const recorded = await recordedTable(join(dataDir, "server", "store.sqlite"));
		assert.equal(recorded.version, 2);
		assert.equal(recorded.state, "ready");
		assert.equal(recorded.fingerprint, MIGRATED_FINGERPRINT);
	} finally {
		await server.close(context);
	}
});

await test("invalid v1 JSON shapes are refused without replacing the stored value", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "roam-invalid-settings-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dataDir = join(root, "data");
	await mkdir(join(dataDir, "server"), { recursive: true });
	const sqlitePath = join(dataDir, "server", "store.sqlite");
	await seedOldStore(sqlitePath, LEGACY_PATTERN, LEGACY_FINGERPRINT, DEFAULTS);
	const invalid = JSON.stringify({ ...DEFAULTS, disabled: [false] });
	const db = await openNodeSqliteDatabase(sqlitePath);
	try {
		await db.run(`UPDATE "${TABLE_SQL}" SET input = ? WHERE thing = ?`, invalid, seededThing);
	} finally {
		await db.close();
	}
	const server = await kit.testServer(
		{ plugins: [ROAM_ROOT], dataDir, recording: "none" },
		context,
	);
	try {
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
	} finally {
		await server.close(context);
	}
});
