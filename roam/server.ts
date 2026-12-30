import {
	arr,
	checkValue,
	type Context,
	defineFacet,
	eq,
	evolveTable,
	json,
	method,
	obj,
	oneOf,
	queries,
	query,
	str,
	type Static,
	type Tx,
	type JsonValue,
} from "@earendil-works/pi-roam/v1";
import {
	checkLocks,
	policySnapshot,
	ServerRuntime,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	AgentBrowserKind,
	AgentBrowserId,
	BROWSER_SWITCHES,
	BrowserInput,
	DEFAULTS,
	Disabled,
	FIELDS,
	profileName,
	SettingsChange,
	SwitchChange,
	switched,
} from "./contract.ts";
import { agentBrowserPlugin } from "./plugin.ts";

// Version-1 settings schemas shipped with the Roam plugin. Table fingerprints include these json schemas and their
// patterns, so the historical shapes stay frozen here; validation changes belong to the wire schema or a new version.
const PROFILE_PATTERN_V1_LEGACY = /^\s*(?:[\w-][\w.-]*)?\s*$/u;
const PROFILE_PATTERN_V1_WIDE = /^(?!\s*\.{1,2}\s*$)(?![\s\S]*[\p{Cc}\\/])[\s\S]*$/u;
const StoredInputV1Legacy = obj({
	disabled: arr(oneOf("browser", "web_search", "manage")),
	defaultMode: oneOf("shared", "ephemeral"),
	sharedProfile: str({ max: 128, pattern: PROFILE_PATTERN_V1_LEGACY.source }),
	searchProvider: oneOf("auto", "exa", "brave", "off"),
});
const StoredInputV1Wide = obj({
	disabled: arr(oneOf("browser", "web_search", "manage")),
	defaultMode: oneOf("shared", "ephemeral"),
	sharedProfile: str({ max: 128, pattern: PROFILE_PATTERN_V1_WIDE.source }),
	searchProvider: oneOf("auto", "exa", "brave", "off"),
});
// Stored settings keep shape only: the wire schema checks profile names, so future rule changes need no migration.
const StoredInput = obj({
	disabled: arr(oneOf("browser", "web_search", "manage")),
	defaultMode: oneOf("shared", "ephemeral"),
	sharedProfile: str(),
	searchProvider: oneOf("auto", "exa", "brave", "off"),
});
type StoredInput = Static<typeof StoredInput>;

function isStoredInput(value: JsonValue): value is StoredInput {
	return checkValue(StoredInput, value) === undefined;
}

function migrateStoredInput(old: JsonValue, from: number): StoredInput {
	if (from !== 1) {
		throw new Error(`fitchmultz.agent-browser.settings.input: no migration from version ${from}`);
	}
	if (!isStoredInput(old)) {
		throw new Error(
			"fitchmultz.agent-browser.settings.input: version 1 value has an unsupported shape",
		);
	}
	return {
		...old,
		disabled: BROWSER_SWITCHES.filter((name) => old.disabled.includes(name)),
		sharedProfile: profileName(old.sharedProfile),
	};
}

const RowsV1Legacy = agentBrowserPlugin.table("settings", {
	version: 1,
	columns: { thing: AgentBrowserId, input: json(StoredInputV1Legacy, { version: 1 }) },
	key: ["thing"],
});
const RowsV1Wide = agentBrowserPlugin.table("settings", {
	version: 1,
	columns: { thing: AgentBrowserId, input: json(StoredInputV1Wide, { version: 1 }) },
	key: ["thing"],
});
const RowsLegacy = evolveTable(RowsV1Legacy, (t) =>
	t.json("input", json(StoredInput, { version: 2, migrate: migrateStoredInput })),
);
const RowsWide = evolveTable(RowsV1Wide, (t) =>
	t.json("input", json(StoredInput, { version: 2, migrate: migrateStoredInput })),
);
const Key = obj({ thing: AgentBrowserId });
export const AgentBrowserStore = agentBrowserPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		settings: queries(BrowserInput, { ofBrowser: Key }),
		set: method(obj({ thing: AgentBrowserId, input: BrowserInput })),
		switchTool: method(obj({ thing: AgentBrowserId, change: SwitchChange }), Disabled),
		setSettings: method(obj({ thing: AgentBrowserId, change: SettingsChange })),
		remove: method(Key),
	},
});

function sameInput(from: BrowserInput, to: BrowserInput): boolean {
	return (
		from.defaultMode === to.defaultMode &&
		from.sharedProfile === to.sharedProfile &&
		from.searchProvider === to.searchProvider &&
		from.disabled.length === to.disabled.length &&
		from.disabled.every((name, index) => name === to.disabled[index])
	);
}

export default defineFacet((host) => {
	host.serve(AgentBrowserStore, (_params, self) => {
		// pi-roam's things-host test runtime omits store; keep this lookup optional.
		// oxlint-disable-next-line typescript/no-unnecessary-condition -- QX-001: things-host test runtime omits store
		const recorded = self
			.registry(ServerRuntime)
			.value.store?.table(`${AgentBrowserStore.name}:${RowsV1Wide.name}`);
		const Rows =
			recorded?.version === 1 && recorded.fingerprint === RowsV1Wide.fingerprint
				? RowsWide
				: RowsLegacy;
		const rows = self.table(Rows);
		const policy = policySnapshot(self);

		// Merge individual edits with the committed row, not a snapshot from the page.
		async function update(
			tx: Tx,
			thing: AgentBrowserId,
			ctx: Context,
			change: (from: BrowserInput) => BrowserInput,
		) {
			const existing = await tx.get(rows, { thing });
			const from = existing?.input ?? DEFAULTS;
			const next = change(from);
			const to = { ...next, sharedProfile: profileName(next.sharedProfile) };
			tx.check(() =>
				checkLocks(
					policy,
					AgentBrowserKind.name,
					thing,
					FIELDS.map((field) => ({ field, from: from[field], to: to[field] })),
					ctx,
				),
			);
			if (existing === undefined || !sameInput(from, to)) {
				tx.put(rows, { thing, input: to });
			}
			return to;
		}
		return {
			settings: self.queries(
				rows,
				{ map: ({ input }) => input },
				{
					ofBrowser: ({ thing }: { thing: AgentBrowserId }) =>
						query(Rows).where((row) => eq(row.thing, thing)),
				},
			),
			set: ({ thing, input }, ctx) =>
				self.tx(async (tx) => {
					await update(tx, thing, ctx, () => ({
						...input,
						disabled: BROWSER_SWITCHES.filter((name) => input.disabled.includes(name)),
					}));
					return null;
				}, ctx),
			switchTool: ({ thing, change }, ctx) =>
				self.tx(async (tx) => {
					const to = await update(tx, thing, ctx, (from) => ({
						...from,
						disabled: switched(from.disabled, change.tool, change.on),
						...(change.tool === "web_search" && change.on && from.searchProvider === "off"
							? { searchProvider: "auto" as const }
							: {}),
					}));
					return to.disabled;
				}, ctx),
			setSettings: ({ thing, change }, ctx) =>
				self.tx(async (tx) => {
					const { defaultMode, sharedProfile, searchProvider } = change;
					await update(tx, thing, ctx, (from) => ({
						...from,
						...(defaultMode === undefined ? {} : { defaultMode }),
						...(sharedProfile === undefined ? {} : { sharedProfile }),
						...(searchProvider === undefined ? {} : { searchProvider }),
					}));
					return null;
				}, ctx),
			remove: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					ctx.abortSignal?.throwIfAborted();
					tx.delete(rows, { thing });
					return null;
				}, ctx),
		};
	});
	thingServer(host, AgentBrowserKind, {
		implement: ({ thing, self }) => {
			const store = self.get(AgentBrowserStore, {});
			const row = self.liveQuery(store.settings.ofBrowser, { thing }, { first: 1 });
			function field<K extends keyof BrowserInput>(key: K) {
				return self.derive([row], ([{ rows }]) => (rows[0] ?? DEFAULTS)[key]);
			}
			return {
				disabled: () => field("disabled"),
				defaultMode: () => field("defaultMode"),
				sharedProfile: () => field("sharedProfile"),
				searchProvider: () => field("searchProvider"),
				switchTool: (change, ctx) => store.switchTool({ thing, change }, ctx),
				setSettings: (change, ctx) => store.setSettings({ thing, change }, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(AgentBrowserStore, {})).set({ thing, input }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(AgentBrowserStore, {})).remove({ thing }, ctx);
		},
	});
});
