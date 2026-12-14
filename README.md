# pi-agent-browser-native

Native [Pi](https://github.com/earendil-works/pi) integration for [`agent-browser`](https://github.com/vercel-labs/agent-browser), plus an optional Exa/Brave companion web-search tool.

- **Thin native passthrough:** Passes your `args` directly to `agent-browser --json` with zero hidden probes, zero wrapper-owned command blocks, and zero runtime npm dependencies.
- **Persistent shared browser auth:** All Pi sessions and subagents share one persistent headless Brave, Google Chrome, or unconfined Chromium browser (auto-detected on macOS, Linux, and Windows, skipping snap-confined shims and falling back to `agent-browser`'s installed Chromium) in an isolated profile (`~/.pi/agent-browser/profile`). Each Pi root session gets its own private pinned tab over CDP (`--cdp --pin-tab --idle-timeout 1800000`) and its spawned subagents share that pinned tab, so logins persist across sessions and restarts without corrupting your personal desktop browser profile.
- **Native screenshots & structured outputs:** Screenshots attach directly as images, `outputPath` writes full results to disk, large outputs truncate via Pi's built-in `truncateHead` (`DEFAULT_MAX_BYTES` / `DEFAULT_MAX_LINES`) and spill cleanly to disk, sensitive tokens/cookies are redacted from model-visible output, and `structuredContent` works cleanly in Pi codemode.
- **Optional Exa `deep` web search:** When an Exa or Brave API key is configured, `agent_browser_web_search` provides Exa `deep` (with free cited synthesis), `deep-lite`, `auto`, and `lite` search, with Brave fallback.

## Requirements

- **Platforms:** Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue. If the native CLI is not found on Windows, set `PI_AGENT_BROWSER_BIN` to the path to `agent-browser.exe`.
- **Node.js:** `>=24.22.3 <25 || >=26.13.1`
- **Pi:** 1.9.0 or later
- **`agent-browser`:** `>=0.45.0` installed separately on `PATH` (`npm install -g agent-browser && agent-browser install`)

## Install

```bash
pi install npm:pi-agent-browser-native
```

Verify prerequisites or inspect active config and shared browser state at any time (or run `pi-agent-browser-doctor` / `pi-agent-browser status` directly when also installed via `npm install -g pi-agent-browser-native`):

```bash
npx --package pi-agent-browser-native pi-agent-browser-doctor
npx --package pi-agent-browser-native pi-agent-browser status
```

## Shared Persistent Auth

By default (`browser.mode: "shared"`), `agent_browser` maintains one long-lived persistent browser (`pi-shared-browser`) backed by unconfined Brave, Google Chrome, or Chromium (auto-detected on macOS, Linux, and Windows, skipping snap-confined Linux shims such as Ubuntu's `chromium-browser` snap that cannot read hidden `~/.pi` profiles, and falling back to `agent-browser`'s installed Chromium) with an isolated profile at `~/.pi/agent-browser/profile`. To use a specific browser binary, set `browser.executablePath`.

1. **Sign in once** (when an unconfined local Brave, Google Chrome, or Chromium is available with default `browser.idleTimeoutMs: 0` and no authenticated proxy, `/browser-auth` opens a clean interactive browser with no `--remote-debugging-port`, no automation flags, and the real OS keychain so Google Sign-In, Passkeys/Touch ID, Cloudflare, and Okta work normally):
   - Inside Pi: `/browser-auth https://accounts.google.com`
   - From terminal: `npx --package pi-agent-browser-native pi-agent-browser auth https://accounts.google.com` (or `pi-agent-browser auth …` if installed globally via `npm install -g pi-agent-browser-native`)
   - When you finish signing in, quit that browser window (`Cmd+Q`) or run `/browser-auth --headless` so agents can attach to the saved profile in headless mode.
2. **Every Pi session & subagent reuses that auth automatically:**
   - With an unconfined local browser, `browser.idleTimeoutMs: 0`, and no authenticated proxy, `/browser-auth` launches cleanly with the real OS keychain and the persistent headless host launches directly on the same profile with the real OS keychain and `--disable-blink-features=AutomationControlled`, so cookies, `localStorage`, and `IndexedDB` saved during sign-in decrypt and survive restarts. If no unconfined local browser is found, or if `browser.idleTimeoutMs > 0` or an authenticated proxy is configured, both `/browser-auth` and the shared host delegate to `agent-browser` (CDP + mock keychain, which Google Sign-In may reject) so sign-in and headless attach still share one consistent keychain mode.
   - Each Pi root session attaches in its own isolated pinned tab (`--session pi-root-<20-hex> --cdp <port> --pin-tab --idle-timeout 1800000`), and subagents spawned by that root session share its pinned tab. The attached daemon disconnects after 30 idle minutes. Returning to the same live host reuses the tab. Reloading or restarting Pi keeps it; the last owner to quit closes the recorded tab without closing the shared browser.
   - Closing an agent session closes only its own tab — the shared browser stays running.
   - Non-headed `agent_browser` calls (including `--auto-connect` and `--cdp` against a live headed browser) default `AGENT_BROWSER_BACKGROUND=1` so `agent-browser` builds with background-mode support avoid stealing desktop focus (ignored by `agent-browser` 0.45.0). Set `AGENT_BROWSER_BACKGROUND=0` in the environment to opt out across all versions.
3. **Need a clean unauthenticated run or direct upstream launch?**
   - Pass `sessionMode: "fresh"` on each `agent_browser` call that uses the isolated browser. The same Pi root session reuses that browser until you close it or Pi shuts down. After closing, the next fresh call starts a new browser.
   - Passing launch-conflicting flags (`--state`, `--allowed-domains`, non-Chrome `--engine`, custom `--profile`, `--cdp`, `--auto-connect`, `--headed`, `--relaunch`, or an explicit `--session`) bypasses the shared host and routes directly to upstream with the flags you supplied (not necessarily unauthenticated when pointing at an existing profile, state, or CDP endpoint).
4. **Multiple auth profiles** (for example work vs personal):
   - Pass `profile: "work"` on `agent_browser`, run `/browser-auth --profile work https://...`, or set `browser.sharedProfile` (`npx --package pi-agent-browser-native pi-agent-browser set browser.sharedProfile work`).
   - To keep shared logins, omit `--session` and `--profile` from the tool's `args`. Use `tab new` to open another tab in the shared browser.
5. **Desktop profile safety:**
   - The extension refuses to open live desktop Brave or Chrome user-data directories in-place to prevent profile corruption.

## Using `agent_browser`

Pass raw `agent-browser` CLI tokens in `args` (omit the `agent-browser` binary name). Multi-line JavaScript and `batch` JSON arrays go in `stdin`.

`read <url>` fetches the URL without opening the shared browser. Omit the URL to read the current browser tab, including when using `--filter`.

Shared commands use JSON internally to track approvals and reject `--json false`. For native plain text, including `--content-boundaries` and `--max-output`, specify an explicit `--session` to run outside the shared session.

```json
{ "args": ["open", "https://example.com"] }
```

```json
{ "args": ["snapshot", "-i"] }
```

```json
{
	"args": ["batch", "--bail"],
	"stdin": "[[\"open\",\"https://example.com\"],[\"snapshot\",\"-i\"],[\"click\",\"@e2\"]]"
}
```

```json
{
	"args": ["eval", "--stdin"],
	"stdin": "document.title"
}
```

```json
{
	"args": ["screenshot", "--full"],
	"outputPath": "/tmp/page-snapshot.json"
}
```

In an inline snapshot, use the tree’s `[ref=eN]` markers. The `refs` map in the displayed text only lists entries the tree doesn’t already show in full. This applies separately to each snapshot in a successful batch. Explicit `--json`, saved output and Codemode’s structured data keep the complete map.

For the full `agent-browser` CLI surface, run `agent_browser` with `args: ["--help"]` or `args: ["<command>", "--help"]`.

## Optional Web Search (`agent_browser_web_search`)

When `EXA_API_KEY` (recommended) or `BRAVE_API_KEY` is available via environment variables or package config, Pi registers `agent_browser_web_search` at session start. Set `webSearch.enabled` to `false` in a trusted project to hide the tool and block calls there, even with a global key. Run `/reload` to apply changes in an open session.

Inline search results show a URL once when it doubles as the title. Identical snippets can point to the first matching result. In Exa’s grounding list, `Result N` refers to the numbered result with the same title and URL. Sources stay in citation order. Truncated responses and saved output use full citations and snippets instead of references.

| Mode (`searchType`) | Best for                                         | Typical latency | Approx. Exa cost |
| ------------------- | ------------------------------------------------ | --------------- | ---------------- |
| `deep` (default)    | Multi-step research + cited `## Synthesis`       | ~4–15 s         | $0.012           |
| `deep-lite`         | Fast single-pass synthesis for focused docs/APIs | ~2–4 s          | $0.012           |
| `auto`              | Quick ranked URLs & highlights without synthesis | ~1 s            | $0.007           |
| `lite`              | Instant cache-only factual lookups               | ~0.25 s         | $0.004           |

Brave is used automatically when only `BRAVE_API_KEY` is configured or when `provider: "brave"` is passed. Brave's 1.1 s rate limiter applies only to Brave and never throttles parallel Exa calls. Search-provider HTTP failures report deterministic status-based hints without echoing raw provider response bodies.

## Configuration CLI (`pi-agent-browser`)

After `pi install npm:pi-agent-browser-native`, invoke the CLI with `npx --package pi-agent-browser-native pi-agent-browser …` (or install globally with `npm install -g pi-agent-browser-native` to put `pi-agent-browser` and `pi-agent-browser-doctor` on `PATH`):

```bash
npx --package pi-agent-browser-native pi-agent-browser status
npx --package pi-agent-browser-native pi-agent-browser keys
npx --package pi-agent-browser-native pi-agent-browser auth [url] [--profile <name>] [--headless]
npx --package pi-agent-browser-native pi-agent-browser set browser.mode shared
npx --package pi-agent-browser-native pi-agent-browser set browser.sharedProfile work
npx --package pi-agent-browser-native pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'
npx --package pi-agent-browser-native pi-agent-browser set webSearch.defaultSearchType deep
npx --package pi-agent-browser-native pi-agent-browser unset browser.executablePath
```

Add `--project` to write to `.pi/config/pi-agent-browser-native/config.json` (in Pi sessions, loaded only when Pi trusts the project; standalone `pi-agent-browser` CLI reads `cwd` config directly) instead of the global `~/.pi/config/pi-agent-browser-native/config.json`. Run `pi-agent-browser keys` (or `--help`) to inspect every supported dotted key, default, allowed value, layer precedence, environment override vs fallback, and `$ENV` / `!command` secret syntax.
