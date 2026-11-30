# Configuration

`pi-agent-browser-native` works out of the box with zero configuration. Optional JSON settings let you customize the shared browser, named profiles, and Exa/Brave web search.

## Config File Precedence

Layers merge in order (later layers override earlier ones):

1. **Built-in defaults** (`browser.mode: "shared"`, `webSearch.preferredProvider: "exa"`, `webSearch.defaultSearchType: "deep"`)
2. **Global config:** `~/.pi/config/pi-agent-browser-native/config.json` (override path with `PI_AGENT_BROWSER_GLOBAL_CONFIG`)
3. **Project config (trusted workspaces only):** `<cwd>/.pi/config/pi-agent-browser-native/config.json` — automatically skipped when Pi marks the project untrusted
4. **Explicit override file:** `PI_AGENT_BROWSER_CONFIG=/path/to/config.json`
5. **Environment overrides:** `PI_AGENT_BROWSER_MODE`, `PI_AGENT_BROWSER_EXECUTABLE`, `PI_AGENT_BROWSER_PROFILE_ROOT`, `EXA_API_KEY`, `BRAVE_API_KEY`

## Schema

```json
{
	"browser": {
		"mode": "shared",
		"executablePath": "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		"profileDir": "~/.pi/agent-browser/profile",
		"defaultProfile": "work",
		"headedAuth": true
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

| Key                      | Values                                                   | Default                            | Notes                                                                                                         |
| ------------------------ | -------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `browser.mode`           | `"shared" \| "auto-connect" \| "profile" \| "ephemeral"` | `"shared"`                         | `"shared"` runs one persistent host browser with isolated per-session pinned tabs.                            |
| `browser.executablePath` | file path                                                | auto-detected Brave, else Chromium | Explicit browser binary for `shared` and `profile` modes.                                                     |
| `browser.profileDir`     | directory path                                           | `~/.pi/agent-browser/profile`      | Isolated persistent profile directory. Must not point inside a live desktop Brave/Chrome user-data directory. |
| `browser.defaultProfile` | string (alphanumeric/`._-`)                              | —                                  | Optional named profile under `~/.pi/agent-browser/profiles/<name>`.                                           |
| `browser.headedAuth`     | boolean                                                  | `true`                             | Whether `pi-agent-browser auth` / `/browser-auth` opens a visible window by default.                          |

### `webSearch` Options

| Key                           | Values                                      | Default          | Notes                                                                         |
| ----------------------------- | ------------------------------------------- | ---------------- | ----------------------------------------------------------------------------- |
| `webSearch.enabled`           | boolean                                     | `true`           | Set `false` to disable `agent_browser_web_search` even when keys are present. |
| `webSearch.preferredProvider` | `"exa" \| "brave"`                          | `"exa"`          | Default provider when both keys resolve.                                      |
| `webSearch.defaultSearchType` | `"deep" \| "deep-lite" \| "auto" \| "lite"` | `"deep"`         | Default Exa search mode when a call omits `searchType`.                       |
| `webSearch.exaApiKey`         | secret string                               | `$EXA_API_KEY`   | Literal value, `$ENV_VAR`, or `!shell command`.                               |
| `webSearch.braveApiKey`       | secret string                               | `$BRAVE_API_KEY` | Literal value, `$ENV_VAR`, or `!shell command`.                               |

## Secret Resolution Syntax

Secret fields (`webSearch.exaApiKey`, `webSearch.braveApiKey`) support Pi-standard resolution:

- **`$ENV_VAR`** — reads `process.env.ENV_VAR` at call time.
- **`!command args...`** — executes the command with a 10-second timeout and uses trimmed stdout (e.g., `!doppler secrets get EXA_API_KEY --plain` or `!op read ...`).
- **Literal string** — used directly (redacted in `pi-agent-browser status`).

## CLI (`pi-agent-browser`)

```bash
# Show resolved config, browser executable, shared profile path, and masked API key status
pi-agent-browser status

# Open headed shared browser to sign into sites once (pass --headless to return to headless)
pi-agent-browser auth [url] [--profile <name>] [--headless]

# Update global config (add --project for project-local config)
pi-agent-browser set browser.mode shared
pi-agent-browser set browser.defaultProfile work
pi-agent-browser set webSearch.exaApiKey '$EXA_API_KEY'
pi-agent-browser unset browser.defaultProfile
```
