export const BROWSER_TOOL_DESCRIPTION =
	"Run native `agent-browser` commands (`open`, `snapshot -i`, `click`, `fill`, `get`, `eval --stdin`, `screenshot`, `batch`, `tab`, `network`, `cookies`, `close`) in an isolated pinned tab with shared logins by default.";

export const BROWSER_PROMPT_SNIPPET =
	"Control a real browser via native `agent-browser` commands (shared logins, native screenshots, batch via stdin).";

export const HOST_NEUTRAL_LOGIN_GUIDELINE =
	"For login/MFA/SSO/passkeys/Turnstile, reuse a signed-in shared profile. `pi-agent-browser auth` opens it on the target machine.";

export const CODING_AGENT_LOGIN_GUIDELINE =
	"For login/MFA/SSO/passkeys/Turnstile, reuse a signed-in macOS tab (`macuse`, `allowFocus: false`) if suitable. `/browser-auth <url>` opens the shared profile.";

export const BROWSER_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser` instead of shelling out; prefer `snapshot -i` for `@eN` refs, `batch --bail` (JSON array of argv arrays in `stdin`) for multi-step flows, and `eval --stdin` for JS.",
	"Omit `--session` and `--profile` from `args` to keep shared logins (use the `profile` parameter for named shared profiles and `tab new` for extra tabs).",
	HOST_NEUTRAL_LOGIN_GUIDELINE,
];

export const WEB_SEARCH_TOOL_DESCRIPTION =
	"Search the live web via Exa (deep by default) or Brave. Results include `url` and `snippet`.";

export const WEB_SEARCH_PROMPT_SNIPPET =
	"Research current practices, alternatives and known issues.";

export const WEB_SEARCH_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser_web_search` early and often, even for familiar decisions. Check today's date in context or on the host before searching. Don't guess a year.",
	"Run multiple searches in parallel for current best practices, common pitfalls and alternatives. Read the evidence (`synthesis` or `results[].snippet`), not just URLs. Check failures and gaps.",
	"Compare with the source code for your version and test disagreements. Keep private details out of queries. Search before opening public URLs in a browser. Prefer primary sources and cite the URLs you use.",
];
