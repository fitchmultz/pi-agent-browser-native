export const BROWSER_TOOL_DESCRIPTION =
	"Run native `agent-browser` CLI commands (`open`, `snapshot -i`, `click`, `fill`, `get`, `eval --stdin`, `screenshot`, `batch`, `tab`, `network`, `cookies`, `close`, etc.). " +
	"Pass raw CLI argv tokens in `args` (do not include the `agent-browser` binary name). " +
	'By default, sessions attach in an isolated pinned tab on a persistent shared browser so logins persist across all agents; pass `sessionMode: "fresh"` for a clean unauthenticated browser.';

export const BROWSER_PROMPT_SNIPPET =
	"Control a real browser via native `agent-browser` CLI commands (persistent shared auth by default, native screenshots, batch via stdin).";

export const BROWSER_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser` instead of shelling out to `agent-browser` via bash; pass raw CLI tokens in `args` and multi-line JS or batch JSON arrays in `stdin`.",
	"Prefer `snapshot -i` to inspect interactive `@eN` refs, `batch --bail` (with a JSON array of argv arrays in `stdin`) to combine multi-step flows, and `eval --stdin` for JS.",
	"Screenshots attach directly as images so you can inspect rendered UI; pass `outputPath` when saving large text or JSON to disk.",
	'By default, your session shares persistent auth (cookies/storage/IndexedDB) in its own isolated tab; use `sessionMode: "fresh"` for clean unauthenticated QA or `--state`/`--allowed-domains` runs.',
	'For interactive login/MFA, ask the user to run `/browser-auth <url>` once. Non-headed calls stay in the background; call `["bringtofront"]` only when the user must see a tab.',
];

export const WEB_SEARCH_TOOL_DESCRIPTION =
	"Search the live web with Exa (default: `deep` with cited synthesis) or Brave fallback for current facts, documentation, and research.";

export const WEB_SEARCH_PROMPT_SNIPPET =
	"Search the live web with Exa (`deep` default with grounded synthesis, plus `deep-lite`, `auto`, `lite`) or Brave fallback.";

export const WEB_SEARCH_PROMPT_GUIDELINES: readonly string[] = [
	"Use `agent_browser_web_search` for live discovery and current facts before opening target URLs with `agent_browser`.",
	"Pick `searchType` by task: omit (`deep`) for multi-step research with cited synthesis, `deep-lite` for fast focused docs/API synthesis, `auto` for quick ranked URLs, or `lite` for instant cache-only lookups. Cite result URLs when web evidence informed the answer.",
];
