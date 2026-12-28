# Browser and search reference

## Browser selection and sign-in

The default `browser.mode: "shared"` uses a persistent profile at `~/.pi/agent-browser/profile` and host name `pi-shared-browser`. The extension looks for Brave, Google Chrome or Chromium on macOS, Linux and Windows. It skips confined Linux Snap launchers that can't access hidden profile directories and falls back to Chromium installed by `agent-browser`. Override detection with `browser.executablePath`. Live desktop Brave and Chrome profile directories cannot be used in place.

| `browser.mode`     | Behavior                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared` (default) | Run one persistent isolated host browser with pinned tabs shared across the root session.                                                                           |
| `auto-connect`     | Attach to a running browser that already has remote debugging enabled (`--auto-connect --pin-tab`).                                                                 |
| `profile`          | Run a persistent profile selected by `browser.defaultProfile.name` or `browser.defaultProfile.path` (applied with `--profile` when the profile policy is `always`). |
| `ephemeral`        | Launch a temporary isolated browser that exits with the session or idle timeout.                                                                                    |

- With a local unconfined browser, `browser.idleTimeoutMs: 0` (default) and no authenticated proxy, `/browser-auth` opens an interactive window without remote debugging or automation flags. The headless host uses the same OS keychain and profile with `--disable-blink-features=AutomationControlled`. Cookies, local storage and IndexedDB can persist across restarts.
- Otherwise both launches go through `agent-browser` using the Chrome DevTools Protocol (CDP) and a mock keychain. Google Sign-In and similar services may reject this mode.
- For named profiles, pair `/browser-auth --profile work <url>` with tool parameter `profile: "work"` or set `browser.sharedProfile`. Avoid passing CLI `--profile` or `--session` in shared calls. Use `tab new` for another tab.

## Session lifetime

Each root session attaches with `--session pi-root-<20-hex> --cdp <port> --pin-tab --idle-timeout 1800000`. The extension checks the endpoint and tracks tab ownership and pending approvals. The attached daemon disconnects after 30 idle minutes; a subsequent call can reuse the recorded tab on a live host. Subagents share the root tab. Closing a session releases its ownership; unused tabs and an idle browser can be closed. The profile survives.

- Non-headed `agent_browser` calls (including `--auto-connect` and `--cdp` against a live headed browser) default `AGENT_BROWSER_BACKGROUND=1` so `agent-browser` builds with background-mode support avoid stealing desktop focus (ignored by `agent-browser` 0.45.0). Set `AGENT_BROWSER_BACKGROUND=0` in the environment to opt out across all versions.
- Pass `sessionMode: "fresh"` on each `agent_browser` call that uses the isolated browser. Fresh calls reuse the isolated browser within the root session while it is running. Headless fresh browsers default to a five-minute idle timeout unless overridden. Close it to start over sooner.
- Shared-host bypass: an explicit `--session`, `connect`, `--headed`, `--auto-connect`, `--no-auto-connect`, or any launch/attach flag outside the shared call surface (`--state` for launch storage state, not `wait --state`; `--profile`, `--cdp`, `--cdp-headers`, `--capabilities`, `--allowed-domains`, non-Chrome `--engine`, `--namespace`, `--config`, `--extension`, `--proxy`, `--proxy-bypass`, `--user-agent`, `--args`, `--init-script`, `--device`, `--provider`, `--relaunch`, `--restore`, `--session-name`, `--executable-path`, `--ignore-https-errors`, `--allow-file-access`, `--ca-cert`, `--enable`, `--capture`, `--webgpu`, `--no-webmcp`) routes directly to upstream with the flags you supplied (not necessarily unauthenticated when pointing at an existing profile, state, or CDP endpoint). Common flags such as `--json`, `--observe`, `--smooth-scrolling`, `--max-sessions`, and `--idle-timeout` stay on the shared host. `--cdp` accepts a full WebSocket endpoint such as `--cdp ws://127.0.0.1:<port>/devtools/browser/<id>`.
- When a bypass call omits `--session`, the wrapper isolates it in a per-root `pi-bypass-<8-hex>-<12-hex-flags>` session derived from the root session ID and bypass flags, reuses that isolated session for matching bypass calls, and closes it on session shutdown or reload. An explicit `--session` passes through unchanged without wrapper injection.
- With agent-browser 0.45.1+, `--observe`, `--smooth-scrolling` and `--max-sessions` work in shared calls. WebDriver `--capabilities` values are redacted in echoed arguments.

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

Screenshots attach as images. The extension redacts sensitive tokens and cookies from model-visible output. Pi's `truncateHead` limits inline results to `DEFAULT_MAX_BYTES` or `DEFAULT_MAX_LINES`; larger results spill to disk. Use `outputPath` for an explicit destination. Codemode can consume `structuredContent`.

## Web search

When `EXA_API_KEY` (recommended) or `BRAVE_API_KEY` is available via environment variables or package config, Pi automatically registers `agent_browser_web_search`. Set `webSearch.enabled` to `false` in a trusted project to hide the tool and block calls there, even with a global key. Run `/reload` to apply changes in an open session.

Inline search results show a URL once when it doubles as the title. Identical snippets can point to the first matching result. In Exa’s grounding list, `Result N` refers to the numbered result with the same title and URL. Sources stay in citation order. Truncated responses and saved output use full citations and snippets instead of references.

Exa's `searchType` options are `deep` (default, multi-step synthesis with citations), `deep-lite` (single-pass synthesis), `auto` (ranked URLs and highlights), and `lite` (cached lookups).

Automatic selection first checks whether any provider-specific parameter requires Exa or Brave (for example, Brave-only `offset` routes to Brave even when Exa is preferred). For provider-neutral requests, it checks `webSearch.preferredProvider` (default Exa) first, then the other provider if the preferred key is unavailable. An explicit `provider: "brave"` or `provider: "exa"` requires that provider's key. HTTP errors return status-based guidance without provider response bodies or a second request to another provider. Brave's 1.1-second rate limiter doesn't throttle Exa.

## Configuration CLI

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

## Durable, Roam, and state boundaries

### Pi Durable library adapter

Install with `npm install pi-agent-browser-native` and import from `pi-agent-browser-native/durable` to run `agent_browser` and `agent_browser_web_search` inside a Pi Durable harness without installing Pi coding-agent peers or runtime dependencies:

- `createAgentBrowserStateDoc(defineDoc)` defines the conversation-scoped logical state document (`kind: "pi.agent-browser.state"`, `version: 1`, `scope: "conversation"`, `history: "latest"`, `fork: "initial"`).
- `createAgentBrowserDurableExtension(options)` accepts `stateDoc` and returns a `DurableExtension` ready for `registry.install(ext)` with `tools`, prompt `sections`, `runtime`, `getLogicalState()`, and `dispose()`.
- `createAgentBrowserDurableExtensionForEnv(env, cwd, options, context)` probes the target `DurableExecutionEnv` to decide whether `agent_browser_web_search` should be registered.
- `batch` and `eval --stdin` use `ShellExecOptions.stdin` directly when the `ExecutionEnv` client and any `pi-env` daemon both support stdin piping (`execStdin` on the daemon). Fitch Pi’s `NodeExecutionEnv` supports it. Official Pi 1.12.0’s `NodeExecutionEnv` and `RemoteExecutionEnv` return an actionable error unless you supply a `BrowserProcessRunner` with `supportsStdin: true`.
- `shutdownAgentBrowser(target)` (or `await ext.dispose()`) releases managed leases and cleans up owned browser sessions.

### Pi Roam plugin

`package.json` declares `"chord": { "plugins": ["roam"] }`, registering plugin `fitchmultz.agent-browser` from `roam/`. Install from npm with `pi-roam plugin install npm:pi-agent-browser-native` or from git with `pi-roam plugin install git:…`. Roam installs plugin sources with `--ignore-scripts`; the package ships `src/`, so `roam/worker.ts` and `roam/machine.ts` import tracked `../src/durable/index.ts` directly without a build step:

- `roam/server.ts`, `roam/worker.ts`, and `roam/machine.ts` for workspace configuration, execution environment bridging, and per-machine cleanup.
- `roam/web.tsx`, `roam/settings.tsx`, and `roam/tool-cards.tsx` for settings UI and structured browser/search tool cards.
- `pi-agent-browser-native/roam/contract` for typed cross-plugin contract imports.

### Durable vs ephemeral state and cross-machine reconciliation

The extension, Durable adapter, and Roam plugin enforce a strict split between durable logical state and ephemeral host-local runtime state:

- **Durable logical state** (persisted in Pi session branch entries or the Durable conversation state document): `rootId`, `sessionNamespace`, route generation, browser mode/profile intent, logical tab summary (`sessionName`, `hasAttachedTab`, `tabCount`), `activeFreshSession` name, `lastMachineId`, `surfaceGating` (`projectTrusted`, `searchVisible`), and machine-bound pending approval metadata (`id`, `action`, `machineId`). It never persists PIDs, process creation times, CDP ports, DevTools target IDs, profile directories, socket directories, or credentials.
- **Ephemeral machine-local state** (stored only on the local machine): running browser processes, `agent-browser` daemons, PIDs and process creation times, CDP ports, DevTools target IDs, profile and session locks, browser profiles on disk, and spilled tool outputs.
- **Cross-machine reconciliation and handoff guarantees**:
  - Moving or resuming a conversation on a different machine clears stale machine-local tab markers and `activeFreshSession` references and expires any foreign-machine pending approval.
  - Pending approvals are verified under the local profile lock against both the local machine identity and the live daemon's PID and process creation time before confirming or denying, preventing a stale or roamed approval ID from confirming an unrelated parked command.
  - Coding-agent `session_shutdown` with `reason: "reload"` or `disposition: "handoff"` (or `"provisional"`) preserves root attachment and publishes handoff leases so a replacement worker can seamlessly resume without tearing down the active tab.
