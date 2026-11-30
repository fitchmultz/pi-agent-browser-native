# Tool Contract

`pi-agent-browser-native` registers one always-on browser tool (`agent_browser`), one slash command (`/browser-auth`), and one conditional companion search tool (`agent_browser_web_search`).

## `agent_browser`

Executes a single native `agent-browser` invocation with `--json` enabled unless the command is plain-text inspection (`--help`, `-h`, `--version`, `-V`).

### Parameters

| Parameter     | Type                             | Default                             | Description                                                                                                                                                            |
| ------------- | -------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `args`        | `string[]` (required, non-empty) | —                                   | Raw `agent-browser` CLI tokens (without the binary name). Passed verbatim to `child_process.spawn` (no shell parsing).                                                 |
| `stdin`       | `string`                         | —                                   | Optional stdin payload (e.g., JSON array for `batch` or multi-line JS for `eval --stdin`).                                                                             |
| `sessionMode` | `"shared" \| "fresh"`            | `"shared"`                          | `"shared"` attaches to the persistent shared auth browser (or honors configured `browser.mode`); `"fresh"` starts an isolated ephemeral session closed on Pi shutdown. |
| `profile`     | `string`                         | configured `browser.defaultProfile` | Named profile under `~/.pi/agent-browser/profiles/<name>` for shared mode.                                                                                             |
| `outputPath`  | `string`                         | —                                   | Optional file path (resolved against the active execution directory) where the full redacted result is written before inline truncation.                               |
| `timeoutMs`   | `number` (`1000`–`300000`)       | `120000`                            | Per-invocation timeout in milliseconds.                                                                                                                                |

### Session Routing

| Call shape                                                                                                                                                | Effective route                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspection (`--help`, `--version`) or local stateless (`skills`, `session list`, `install`, `upgrade`, `auth list`, `state list/show/clean/clear/rename`) | Direct passthrough with no injected `--session`.                                                                                                                  |
| Explicit `--session`, `--cdp`, `--auto-connect`, `--profile`, `--state`, `--allowed-domains`, `--engine`, `--provider`/`-p`, `--device`, `--headed`       | Direct passthrough (`bypass-flags`) so upstream launch flags are never silently overridden.                                                                       |
| `sessionMode: "fresh"`                                                                                                                                    | Unique ephemeral `--session piab-fresh-<id>`, automatically closed on Pi `session_shutdown`.                                                                      |
| Default (`browser.mode: "shared"`)                                                                                                                        | Ensures persistent shared host (`pi-shared-browser[-<profile>]`) is running and attaches this Pi root session via `--session piab-<root> --cdp <port> --pin-tab`. |
| `browser.mode: "auto-connect"`                                                                                                                            | Passes `--session piab-<root> --auto-connect`.                                                                                                                    |
| `browser.mode: "profile"`                                                                                                                                 | Passes `--session piab-<root> --profile <dir>` (+ configured executable).                                                                                         |
| `browser.mode: "ephemeral"`                                                                                                                               | Passes `--session piab-<root>`.                                                                                                                                   |

Root session identity uses `PI_INTERCOM_ROOT_SESSION_ID` (when matching `PI_INTERCOM_PARENT_SESSION_ID`), `PI_SUBAGENT_ROOT_SESSION_ID` (when `PI_SUBAGENT_CHILD=1`), or Pi's current session ID, so a parent session and its subagents can coordinate cleanly while independent sessions stay tab-isolated.

When an agent closes its own session (`close`, `quit`, `exit`) in `shared` mode, the wrapper closes only that agent's attached tab — never the shared host browser.

### Output, Images, Redaction, and Spill

- **Clean output:** Internal daemon `lifecycle` metadata is stripped from normal text output; explicit caller `--json` remains raw valid JSON.
- **Native screenshot attachment:** Any captured image path (direct `screenshot` or `batch` rows, up to 4 images per batch, 20 MiB per image) is read and attached as a native Pi `ImageContent` block. Conditional unchanged screenshots (`changed: false`) are skipped cleanly.
- **Redaction:** Cookies, passwords, bearer/basic tokens, authorization headers, secret URL query parameters (`token`, `code`, `api_key`, `signature`, etc.), and URL userinfo are redacted from model-visible output and argv echoes without blocking execution.
- **Spill to disk:** Inline text exceeding 40,000 characters is written to a temp file and replaced with a preview plus the saved file path (or `outputPath` if provided).
- **`structuredContent`:** Every response returns typed JSON (`{ ok, exitCode, timedOut, session, mode, data?, error?, outputPath?, savedArtifacts? }`) matching `outputSchema` for direct use in Pi codemode scripts.

## `/browser-auth`

Slash command inside Pi:

```text
/browser-auth [url] [--profile <name>] [--headless]
```

Launches (or switches) the shared persistent browser in headed mode so you can complete interactive sign-ins or MFA once. Pass `--headless` to switch back to headless mode while keeping all persisted sessions intact.

## `agent_browser_web_search`

Conditionally registered when `webSearch.enabled !== false` and either `EXA_API_KEY` (`webSearch.exaApiKey`) or `BRAVE_API_KEY` (`webSearch.braveApiKey`) resolves. Runs with `executionMode: "parallel"`.

### Parameters

| Parameter                           | Type                                        | Default                                   | Description                                                                                   |
| ----------------------------------- | ------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| `query`                             | `string` (required)                         | —                                         | Search query.                                                                                 |
| `searchType`                        | `"deep" \| "deep-lite" \| "auto" \| "lite"` | configured `defaultSearchType` (`"deep"`) | Exa search mode.                                                                              |
| `objective`                         | `string`                                    | —                                         | Exa only: focuses `contents.highlights.query` on a specific extraction goal.                  |
| `synthesize`                        | `boolean`                                   | `true` (`deep`/`deep-lite`)               | Exa only: requests free grounded synthesis (`outputSchema: { type: "text" }`) with citations. |
| `additionalQueries`                 | `string[]` (1–10)                           | —                                         | Exa `deep`/`deep-lite` only: extra query variations.                                          |
| `count`                             | `integer` (`1`–`10`)                        | `5`                                       | Maximum deduplicated results to return.                                                       |
| `includeDomains` / `excludeDomains` | `string[]` (1–20)                           | —                                         | Exa domain/path filters.                                                                      |
| `freshness`                         | `"pd" \| "pw" \| "pm" \| "py"`              | —                                         | Past day, week, month, or year.                                                               |
| `country`                           | `string` (2-letter ISO)                     | —                                         | Country bias (e.g. `US`).                                                                     |
| `safesearch`                        | `"off" \| "moderate" \| "strict"`           | —                                         | Safe search filtering.                                                                        |
| `provider`                          | `"auto" \| "exa" \| "brave"`                | `"auto"`                                  | Provider override (`auto` follows `webSearch.preferredProvider`, default `"exa"`).            |
| `offset` / `searchLang`             | `integer` / `string`                        | —                                         | Brave pagination offset (`0`–`9`) and language code (`en-US`).                                |

### Output

- Deduplicates results first-wins by normalized URL (lowercase host, stripped hash, trailing slash, and `utm_*`/`fbclid`/`gclid`/`ref` tracking parameters).
- Renders `## Synthesis`, `Grounding sources`, Exa `Notices`, and numbered `## Results` with up to 2,000-char highlights.
- Returns typed `structuredContent` matching `{ ok, provider, searchType?, synthesis?, grounding?, notices?, costUsd?, results }`.
