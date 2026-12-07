export const BROWSER_TOOL_DESCRIPTION =
	"Run native `agent-browser` commands (`open`, `snapshot -i`, `click`, `fill`, `get`, `eval --stdin`, `screenshot`, `batch`, `tab`, `network`, `cookies`, `close`) in an isolated pinned tab with shared logins by default.";

export const BROWSER_PROMPT_SNIPPET =
	"Control a real browser via native `agent-browser` commands (shared logins, native screenshots, batch via stdin).";

export const BROWSER_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser` instead of shelling out; prefer `snapshot -i` for `@eN` refs, `batch --bail` (JSON argv array in `stdin`) for multi-step flows, and `eval --stdin` for JS.",
	"Omit `--session` and `--profile` from `args` to keep shared logins (use the `profile` parameter for named shared profiles and `tab new` for extra tabs).",
	"For interactive login or MFA, ask the user to run `/browser-auth <url>` (or `pi-agent-browser auth <url>`) once.",
];

export const WEB_SEARCH_TOOL_DESCRIPTION =
	"Search the live web with Exa (`deep` default with cited synthesis) or Brave fallback.";

export const WEB_SEARCH_PROMPT_SNIPPET =
	"Search the live web with Exa (`deep`, `deep-lite`, `auto`, `lite`) or Brave fallback.";

export const WEB_SEARCH_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser_web_search` for live discovery before opening URLs with `agent_browser`, and cite result URLs when web evidence informs the answer.",
];
