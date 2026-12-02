# Configuration

`pi-agent-browser-native` works out of the box with zero configuration. Optional JSON settings let you customize the shared browser, named profiles, and Exa/Brave web search.

## Config File Precedence

Layers merge in order (later layers override earlier ones):

1. **Built-in defaults** (`browser.mode: "shared"`, `browser.idleTimeoutMs: 0`, `webSearch.preferredProvider: "exa"`, `webSearch.defaultSearchType: "deep"`)
2. **Global config:** `~/.pi/config/pi-agent-browser-native/config.json` (override path with `PI_AGENT_BROWSER_GLOBAL_CONFIG`)
3. **Project config (trusted workspaces only):** `<cwd>/.pi/config/pi-agent-browser-native/config.json` — automatically skipped when Pi marks the project untrusted
4. **Explicit override file:** `PI_AGENT_BROWSER_CONFIG=/path/to/config.json`
5. **Environment overrides:**
   - `PI_AGENT_BROWSER_MODE` — overrides `browser.mode`
   - `PI_AGENT_BROWSER_PROFILE_ROOT` — overrides the root directory (`~/.pi/agent-browser`) for shared profiles
   - `AGENT_BROWSER_EXECUTABLE_PATH` — upstream binary override used when `browser.executablePath` is unset
   - `EXA_API_KEY` / `BRAVE_API_KEY` — fallback API keys when not configured in JSON

## Schema

```json
{
	"browser": {
		"mode": "shared",
		"sharedProfile": "work",
		"sharedProfileDir": "~/.pi/agent-browser/profile",
		"executablePath": "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		"idleTimeoutMs": 0,
		"defaultProfile": {
			"name": "work",
			"policy": "always"
		}
	},
	"webSearch": {
		"enabled": true,
		"preferredProvider": "exa",
		"defaultSearchType": "deep",
		"exaApiKey": "$EXA_API_KEY",
		"braveApiKey": "!op read op://Private/Brave/api-key"
	}
}
```

### `browser` Options

| Key                        | Values                                                   | Default                                                                                                                                                            | Notes                                                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser.mode`             | `"shared" \| "auto-connect" \| "profile" \| "ephemeral"` | `"shared"`                                                                                                                                                         | `"shared"` runs one persistent host browser with isolated per-session pinned tabs.                                                                                                                                                                              |
| `browser.sharedProfile`    | string                                                   | —                                                                                                                                                                  | Default named profile under `~/.pi/agent-browser/profiles/<name>` for `shared` mode.                                                                                                                                                                            |
| `browser.sharedProfileDir` | directory path                                           | `~/.pi/agent-browser/profile`                                                                                                                                      | Explicit isolated profile directory for the default shared browser. Must not point inside a live desktop Brave/Chrome user-data directory.                                                                                                                      |
| `browser.executablePath`   | file path                                                | auto-detected unconfined Brave, Google Chrome, or Chromium (macOS/Linux, skipping snap shims; or `AGENT_BROWSER_EXECUTABLE_PATH`), else `agent-browser`'s Chromium | Explicit browser binary for `shared`, `profile`, and `ephemeral` modes.                                                                                                                                                                                         |
| `browser.idleTimeoutMs`    | non-negative integer (ms)                                | `0`                                                                                                                                                                | `0` (default) keeps the direct real-keychain `/browser-auth` and headless shared host alive indefinitely; positive values (or authenticated proxies) delegate both `/browser-auth` and the shared host to `agent-browser` so both share the same keychain mode. |
| `browser.defaultProfile`   | `{ name?, path?, policy?: "always" \| "opt-in" }`        | —                                                                                                                                                                  | Used in `profile` mode: when `name` is set and `policy` is `"always"` (or omitted), injects `--profile <name> --restore <root>`. `path` is accepted for backward compatibility with older configs and ignored by profile routing.                               |

### `webSearch` Options

| Key                           | Values                                      | Default          | Notes                                                                         |
| ----------------------------- | ------------------------------------------- | ---------------- | ----------------------------------------------------------------------------- |
| `webSearch.enabled`           | boolean                                     | `true`           | Set `false` to disable `agent_browser_web_search` even when keys are present. |
| `webSearch.preferredProvider` | `"exa" \| "brave"`                          | `"exa"`          | Default provider when both keys resolve.                                      |
| `webSearch.defaultSearchType` | `"deep" \| "deep-lite" \| "auto" \| "lite"` | `"deep"`         | Default Exa search mode when a call omits `searchType`.                       |
| `webSearch.exaApiKey`         | secret string                               | `$EXA_API_KEY`   | Literal value, `$ENV_VAR` / `${ENV_VAR}`, or `!shell command`.                |
| `webSearch.braveApiKey`       | secret string                               | `$BRAVE_API_KEY` | Literal value, `$ENV_VAR` / `${ENV_VAR}`, or `!shell command`.                |

## Secret Resolution Syntax

Secret fields (`webSearch.exaApiKey`, `webSearch.braveApiKey`) support Pi-standard resolution:

- **`$ENV_VAR` or `${ENV_VAR}`** — reads `process.env.ENV_VAR` at call time.
- **`!command args...`** — executes the command with a 10-second timeout and uses trimmed stdout (e.g., `!doppler secrets get EXA_API_KEY --plain` or `!op read ...`).
- **Literal string** — used directly (redacted in `pi-agent-browser status`).

## CLI (`pi-agent-browser`)

After installing via `pi install npm:pi-agent-browser-native`, run the CLI via `npx --package pi-agent-browser-native pi-agent-browser …` (or install globally with `npm install -g pi-agent-browser-native` to put `pi-agent-browser` and `pi-agent-browser-doctor` directly on `PATH`):

```bash
# Show resolved config, browser executable, shared profile path, and masked API key status
npx --package pi-agent-browser-native pi-agent-browser status

# Open headed shared browser to sign into sites once (pass --headless to return to headless)
npx --package pi-agent-browser-native pi-agent-browser auth [url] [--profile <name>] [--headless]

# Update global config (add --project for project-local config)
npx --package pi-agent-browser-native pi-agent-browser set browser.mode shared
npx --package pi-agent-browser-native pi-agent-browser set browser.sharedProfile work
npx --package pi-agent-browser-native pi-agent-browser set browser.idleTimeoutMs 0
npx --package pi-agent-browser-native pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'
npx --package pi-agent-browser-native pi-agent-browser unset browser.sharedProfile
```
