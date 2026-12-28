import {
	type Context,
	defineFacet,
	eq,
	json,
	method,
	obj,
	queries,
	query,
	type Tx,
} from "@earendil-works/pi-roam/v1";
import { checkLocks, policySnapshot, thingServer } from "@earendil-works/pi-roam/v1/server";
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

const Rows = agentBrowserPlugin.table("settings", {
	version: 1,
	columns: { thing: AgentBrowserId, input: json(BrowserInput, { version: 1 }) },
	key: ["thing"],
});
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

export default defineFacet((host) => {
	host.serve(AgentBrowserStore, (_params, self) => {
		const rows = self.table(Rows);
		const policy = policySnapshot(self);

		// Merge individual edits with the committed row, not a snapshot from the page.
		async function update(
			tx: Tx,
			thing: AgentBrowserId,
			ctx: Context,
			change: (from: BrowserInput) => BrowserInput,
		) {
			const from = (await tx.get(rows, { thing }))?.input ?? DEFAULTS;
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
			tx.put(rows, { thing, input: to });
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
					await update(tx, thing, ctx, (from) => ({ ...from, ...change }));
					return null;
				}, ctx),
			remove: ({ thing }, ctx) =>
				self.tx(async (tx) => {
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
