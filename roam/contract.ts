import {
	admin,
	arr,
	bool,
	editor,
	type IdOf,
	method,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { agentBrowserPlugin } from "./plugin.ts";

export { messages };
export const BROWSER_TOOLS = ["browser", "web_search"] as const;
export const BROWSER_SWITCHES = [...BROWSER_TOOLS, MANAGE] as const;
export const BrowserSwitch = oneOf(...BROWSER_SWITCHES);
export type BrowserSwitch = Static<typeof BrowserSwitch>;
export const Disabled = arr(BrowserSwitch);
export const BrowserMode = oneOf("shared", "ephemeral");
export const SearchProviderPref = oneOf("auto", "exa", "brave", "off");
export const PROFILE_LIMIT = 128;
// Matches src/portable/config-shared.ts:isValidProfileName while allowing the empty default profile.
export const PROFILE_PATTERN = /^(?!\s*\.{1,2}\s*$)(?![\s\S]*[\p{Cc}\\/])[\s\S]*$/u;
const Profile = str({ max: PROFILE_LIMIT, pattern: PROFILE_PATTERN.source });
const state = {
	disabled: Disabled,
	defaultMode: BrowserMode,
	sharedProfile: Profile,
	searchProvider: SearchProviderPref,
};
export const BrowserInput = obj(state);
export type BrowserInput = Static<typeof BrowserInput>;
export const SettingsChange = obj({
	defaultMode: opt(BrowserMode),
	sharedProfile: opt(Profile),
	searchProvider: opt(SearchProviderPref),
});
export type SettingsChange = Static<typeof SettingsChange>;
export const SwitchChange = obj({ tool: BrowserSwitch, on: bool() });
export const DEFAULTS: BrowserInput = {
	disabled: [],
	defaultMode: "shared",
	sharedProfile: "",
	searchProvider: "auto",
};
export const FIELDS = ["disabled", "defaultMode", "sharedProfile", "searchProvider"] as const;

export function profileName(value: string): string {
	return value.trim();
}

export function webSearchEnabled(
	input: Pick<BrowserInput, "disabled" | "searchProvider">,
): boolean {
	return !input.disabled.includes("web_search") && input.searchProvider !== "off";
}

export const AgentBrowserKind = agentBrowserPlugin.thing("browser", {
	implements: AgentTools,
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	override: true,
	state,
	methods: {
		switchTool: method(SwitchChange, Disabled),
		setSettings: method(SettingsChange),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: [...FIELDS], atLeast: viewer },
		use: { label: messages.message("tickUse"), for: "agents", gives: ["read"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "switchTool", "setSettings"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: BrowserInput,
	seed: { name: "Browser", input: DEFAULTS },
});

export type AgentBrowserId = IdOf<typeof AgentBrowserKind>;
export const AgentBrowserId = str<AgentBrowserId>();

export function switched(
	off: readonly BrowserSwitch[],
	tool: BrowserSwitch,
	on: boolean,
): BrowserSwitch[] {
	return BROWSER_SWITCHES.filter((name) => (name === tool ? !on : off.includes(name)));
}
