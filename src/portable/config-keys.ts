export const VALID_BROWSER_MODES = ["shared", "auto-connect", "profile", "ephemeral"] as const;
export const VALID_PROFILE_POLICIES = ["always", "opt-in"] as const;
export const VALID_SEARCH_PROVIDERS = ["exa", "brave"] as const;
export const VALID_SEARCH_TYPES = ["deep", "deep-lite", "auto", "lite"] as const;

export type BrowserMode = (typeof VALID_BROWSER_MODES)[number];
export type ProfilePolicy = (typeof VALID_PROFILE_POLICIES)[number];
export type WebSearchProvider = (typeof VALID_SEARCH_PROVIDERS)[number];
export type ExaSearchType = (typeof VALID_SEARCH_TYPES)[number];

export const DEFAULT_BROWSER_MODE: BrowserMode = "shared";
export const DEFAULT_PROFILE_POLICY: ProfilePolicy = "always";
export const DEFAULT_SEARCH_PROVIDER: WebSearchProvider = "exa";
export const DEFAULT_SEARCH_TYPE: ExaSearchType = "deep";

/** Per `agent-browser --help`: `0` disables idle auto-shutdown so the shared auth browser stays alive until closed. */
export const DEFAULT_IDLE_TIMEOUT_MS = 0;

export const EXA_MAX_RESULTS = 100;
export const EXA_MAX_DOMAINS = 1_200;

/** Shared descriptions for each `browser.mode` value across extension, Durable, and Roam references. */
export const BROWSER_MODE_DESCRIPTIONS: Readonly<Record<BrowserMode, string>> = {
	shared:
		"Run one persistent isolated host browser with pinned tabs shared across the root session.",
	"auto-connect": "Attach to a running browser that already has remote debugging enabled.",
	profile:
		'Run a persistent profile selected by browser.defaultProfile.name or browser.defaultProfile.path (auto-applied only when browser.defaultProfile.policy is "always").',
	ephemeral: "Launch a temporary isolated browser that exits with the session or idle timeout.",
};

/** Shared description for `browser.defaultProfile.path`. */
export const DEFAULT_PROFILE_PATH_DESCRIPTION =
	'Direct profile directory passed to --profile when browser.mode is "profile", browser.defaultProfile.policy is "always", and browser.defaultProfile.name is unset.';
