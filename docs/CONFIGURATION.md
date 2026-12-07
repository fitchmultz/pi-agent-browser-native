# Configuration

`pi-agent-browser-native` works with zero configuration. Optional JSON settings customize the shared browser, named profiles, and Exa/Brave web search.

## Config File Precedence

Later layers override earlier ones:

1. **Defaults:** `browser.mode: "shared"`, `browser.idleTimeoutMs: 0`, `webSearch.preferredProvider: "exa"`, `webSearch.defaultSearchType: "deep"`
2. **Global config:** `~/.pi/config/pi-agent-browser-native/config.json` (`PI_AGENT_BROWSER_GLOBAL_CONFIG`)
3. **Project config (trusted projects only):** `<cwd>/.pi/config/pi-agent-browser-native/config.json` (skipped when Pi marks the project untrusted)
4. **Explicit file override:** `PI_AGENT_BROWSER_CONFIG=/path/to/config.json`
5. **Environment overrides:** `PI_AGENT_BROWSER_MODE`, `PI_AGENT_BROWSER_PROFILE_ROOT` (root for `~/.pi/agent-browser`), `AGENT_BROWSER_EXECUTABLE_PATH` (fallback when `browser.executablePath` is unset), and `EXA_API_KEY` / `BRAVE_API_KEY`.

## Schema

```json
{
	"browser": {
		"mode": "shared",
		"sharedProfile": "work",
		"sharedProfileDir": "~/.pi/agent-browser/profile",
		"executablePath": "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		"idleTimeoutMs": 0,
		"defaultProfile": { "name": "work", "policy": "always" }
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

| Key                        | Values                                                   | Default                                                                       | Notes                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser.mode`             | `"shared" \| "auto-connect" \| "profile" \| "ephemeral"` | `"shared"`                                                                    | `"shared"` runs one persistent host browser with isolated per-session pinned tabs.                                                                                             |
| `browser.sharedProfile`    | string                                                   | —                                                                             | Named profile under `~/.pi/agent-browser/profiles/<name>` for `shared` mode (non-`[a-z0-9_-]` names append an 8-hex hash suffix).                                              |
| `browser.sharedProfileDir` | path                                                     | `~/.pi/agent-browser/profile`                                                 | Explicit isolated profile directory for the default shared browser (live desktop Brave/Chrome user-data paths are refused).                                                    |
| `browser.executablePath`   | path                                                     | auto-detected unconfined Brave/Chrome/Chromium, else `agent-browser` Chromium | Explicit browser binary for `shared`, `profile`, and `ephemeral` modes (Linux snap shims are skipped during auto-detection).                                                   |
| `browser.idleTimeoutMs`    | integer `>= 0`                                           | `0`                                                                           | `0` keeps direct real-keychain `/browser-auth` and headless host alive indefinitely; `> 0` (or authenticated proxy) delegates both to `agent-browser` so keychain modes match. |
| `browser.defaultProfile`   | `{ name?, path?, policy?: "always" \| "opt-in" }`        | —                                                                             | In `profile` mode with `name` and `policy: "always"` (default), injects `--profile <name> --restore <root>` (`path` is ignored legacy compatibility).                          |

### `webSearch` Options

| Key                                   | Values                                      | Default                           | Notes                                                                                                                  |
| ------------------------------------- | ------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `webSearch.enabled`                   | boolean                                     | `true`                            | `false` disables `agent_browser_web_search` even when API keys exist.                                                  |
| `webSearch.preferredProvider`         | `"exa" \| "brave"`                          | `"exa"`                           | Default provider when both keys resolve.                                                                               |
| `webSearch.defaultSearchType`         | `"deep" \| "deep-lite" \| "auto" \| "lite"` | `"deep"`                          | Default Exa search mode when a call omits `searchType`.                                                                |
| `webSearch.exaApiKey` / `braveApiKey` | secret string                               | `$EXA_API_KEY` / `$BRAVE_API_KEY` | Literal string (redacted in `status`), `$ENV_VAR` / `${ENV_VAR}`, or `!command args...` (10s timeout, trimmed stdout). |

See [`README.md`](../README.md#configuration-cli-pi-agent-browser) for `pi-agent-browser` CLI commands (`status`, `auth`, `set`, `unset`, `--project`).
