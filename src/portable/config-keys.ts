export type BrowserMode = "shared" | "auto-connect" | "profile" | "ephemeral";
export type ProfilePolicy = "always" | "opt-in";
export type ExaSearchType = "deep" | "deep-lite" | "auto" | "lite";
export type WebSearchProvider = "exa" | "brave";

export const DEFAULT_BROWSER_MODE: BrowserMode = "shared";
export const DEFAULT_PROFILE_POLICY: ProfilePolicy = "always";
export const DEFAULT_SEARCH_PROVIDER: WebSearchProvider = "exa";
export const DEFAULT_SEARCH_TYPE: ExaSearchType = "deep";

/** Per `agent-browser --help`: `0` disables idle auto-shutdown so the shared auth browser stays alive until closed. */
export const DEFAULT_IDLE_TIMEOUT_MS = 0;

export const VALID_BROWSER_MODES: readonly BrowserMode[] = [
	"shared",
	"auto-connect",
	"profile",
	"ephemeral",
];
export const VALID_PROFILE_POLICIES: readonly ProfilePolicy[] = ["always", "opt-in"];
export const VALID_SEARCH_PROVIDERS: readonly WebSearchProvider[] = ["exa", "brave"];
export const VALID_SEARCH_TYPES: readonly ExaSearchType[] = ["deep", "deep-lite", "auto", "lite"];
export const EXA_MAX_RESULTS = 100;
export const EXA_MAX_DOMAINS = 1_200;

/** Shared descriptions for each `browser.mode` value across extension, Durable, and Roam references. */
export const BROWSER_MODE_DESCRIPTIONS: Readonly<Record<BrowserMode, string>> = {
	shared:
		"Run one persistent isolated host browser with pinned tabs shared across the root session.",
	"auto-connect": "Attach to a running browser that already has remote debugging enabled.",
	profile:
		"Run a persistent profile selected by browser.defaultProfile.name or browser.defaultProfile.path.",
	ephemeral: "Launch a temporary isolated browser that exits with the session or idle timeout.",
};

/** Shared description for `browser.defaultProfile.path`. */
export const DEFAULT_PROFILE_PATH_DESCRIPTION =
	'Direct profile directory passed to --profile when browser.mode is "profile" and browser.defaultProfile.name is unset.';
