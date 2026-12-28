export type BrowserMode = "shared" | "auto-connect" | "profile" | "ephemeral";
export type ProfilePolicy = "always" | "opt-in";
export type ExaSearchType = "deep" | "deep-lite" | "auto" | "lite";
export type WebSearchProvider = "exa" | "brave";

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
