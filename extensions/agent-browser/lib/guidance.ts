export const BROWSER_TOOL_DESCRIPTION =
	"Run native `agent-browser` commands (`open`, `snapshot -i`, `click`, `fill`, `get`, `eval --stdin`, `screenshot`, `batch`, `tab`, `network`, `cookies`, `close`). Each session gets its own pinned tab with shared logins by default.";

export const BROWSER_PROMPT_SNIPPET =
	"Control a real browser via native `agent-browser` CLI commands (persistent shared auth by default, native screenshots, batch via stdin).";

export const BROWSER_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser` instead of shelling out. Pass raw CLI tokens without the binary name in `args` and multi-line JS or batch JSON arrays in `stdin`.",
	"Prefer `snapshot -i` for interactive `@eN` refs, `batch --bail` with a JSON array of argv arrays in `stdin` for multi-step flows, and `eval --stdin` for JS.",
	"Screenshots attach as images. Pass `outputPath` to save large text or JSON to disk.",
	"To keep shared logins, omit `--session` and `--profile` in `args`: both bypass the shared browser. Use the `profile` tool parameter for named shared profiles and `tab new` for extra tabs.",
	'Use `sessionMode: "fresh"` on each call to an isolated, unauthenticated browser. The same fresh browser is reused until closed.',
	"For interactive login or MFA, ask the user to run `/browser-auth <url>` (or `pi-agent-browser auth <url>`) once to share the login.",
];

export const WEB_SEARCH_TOOL_DESCRIPTION =
	"Search the live web with Exa (default: `deep` with cited synthesis) or Brave fallback for current facts, documentation, and research.";

export const WEB_SEARCH_PROMPT_SNIPPET =
	"Search the live web with Exa (`deep` default with grounded synthesis, plus `deep-lite`, `auto`, `lite`) or Brave fallback.";

export const WEB_SEARCH_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser_web_search` for live discovery and current facts before opening target URLs with `agent_browser`.",
	"Pick `searchType` by task: omit (`deep`) for multi-step research with cited synthesis, `deep-lite` for fast focused docs/API synthesis, `auto` for quick ranked URLs, or `lite` for instant cache-only lookups. Cite result URLs when web evidence informed the answer.",
];
