# pi-agent-browser-native

Ask [Pi](https://github.com/earendil-works/pi) to test a form, inspect a page or take a screenshot in a real browser. Pi uses [agent-browser](https://github.com/vercel-labs/agent-browser) and keeps its own browser profile, so you can sign in once without giving it your everyday browser profile.

![A Pi request runs through agent_browser and the separately installed agent-browser CLI. Page snapshots, screenshots and saved files come back to Pi.](https://raw.githubusercontent.com/fitchmultz/pi-agent-browser-native/main/.github/readme/browser-flow.png)

## Install and start

Use Pi 1.9.0+, Node.js 24.22.3 or later in the 24.x series or 26.13.1+, and `agent-browser` 0.45.0+. Install the browser CLI separately:

```bash
npm install -g agent-browser
agent-browser install
pi install npm:pi-agent-browser-native
pi
```

Start with a public page:

> Open https://example.com, follow the “Learn more” link and take a screenshot of the destination.

Pi uses `agent_browser` to run browser commands, return screenshots and save large results to disk. If setup fails, run `npx --package pi-agent-browser-native pi-agent-browser-doctor`.

## Sign in and reuse a profile

Run `/browser-auth https://accounts.google.com` in Pi, replacing the URL with your sign-in page. Sign in yourself, then quit that browser or run `/browser-auth --headless` to return to background browsing.

Each Pi session gets its own tab. Its subagents share that tab, and sessions using the same profile share logins. For separate accounts, use a named profile such as `/browser-auth --profile work https://accounts.google.com` and ask Pi to use the work profile. For a signed-out test, ask it to use `sessionMode: "fresh"` throughout the task.

## Optional web search

Set `EXA_API_KEY` or `BRAVE_API_KEY` and restart Pi to enable `agent_browser_web_search`. For provider-neutral requests when both keys are set, Pi prefers Exa unless you change the preference or choose a provider; provider-specific parameters route directly to the matching provider. It picks a provider before sending the query and doesn't switch providers after an error.

Search may incur charges. See [Exa pricing](https://exa.ai/pricing) and [Brave Search API plans](https://brave.com/search/api/).

## Compatibility

Tested on Apple Silicon macOS and Linux. Windows support is best-effort. If the CLI isn't found on Windows, set `PI_AGENT_BROWSER_BIN` to the path to `agent-browser.exe`.

Pi looks for Brave, Chrome or Chromium and can use the Chromium installed by `agent-browser`. Some sign-in providers reject automated browsers. See [browser selection and sign-in](https://github.com/fitchmultz/pi-agent-browser-native/blob/main/docs/reference.md#browser-selection-and-sign-in) if a login doesn't stick.

## More docs

- [Browser commands, sessions and search](https://github.com/fitchmultz/pi-agent-browser-native/blob/main/docs/reference.md) · [Configuration CLI](https://github.com/fitchmultz/pi-agent-browser-native/blob/main/docs/reference.md#configuration-cli) · [Changelog](https://github.com/fitchmultz/pi-agent-browser-native/blob/main/CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-agent-browser-native/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.
