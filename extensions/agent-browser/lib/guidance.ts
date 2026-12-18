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
	"Search the live web for public facts, docs, APIs, libraries, errors and trade-offs. Exa (deep by default) or Brave.";

export const WEB_SEARCH_PROMPT_SNIPPET =
	"Research current practices, alternatives and known issues.";

export const WEB_SEARCH_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser_web_search` early and often. Start from what you know, then verify it against live docs and the relevant source code for the version you use. Test where they disagree.",
	"Check today's date in context or on the host before searching. Don't guess a year. Even for familiar problems, search current best practices, common pitfalls and alternatives in parallel with local checks. Choose what fits the project.",
	"Check failed searches. Keep private details out of queries. Search before opening URLs with `agent_browser`. Prefer primary sources and cite the URLs you use.",
];
