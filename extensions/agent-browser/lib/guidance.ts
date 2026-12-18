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
	"Search public sources early and often to verify technical facts, check API and library behavior, investigate unfamiliar errors, and compare alternatives and trade-offs.";

export const WEB_SEARCH_PROMPT_SNIPPET =
	"Check the live web for current docs, known issues, and alternatives.";

export const WEB_SEARCH_PROMPT_GUIDELINES: readonly string[] = [
	"Start `agent_browser_web_search` alongside local checks. Run independent queries in parallel (e.g. API docs and known issues). Keep successful results if another query fails. Keep private details out of queries.",
	"Use `agent_browser_web_search` before opening URLs with `agent_browser`. Refine searches when evidence is thin, conflicts, or leaves gaps. Cite the source URLs you rely on.",
];
