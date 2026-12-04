# pi-agent-browser-native

Thin native Pi integration for `agent-browser` plus optional Exa/Brave companion web search.

## Design Boundaries

- **Do not bundle `agent-browser`.** Assume `agent-browser >=0.45.0` (defined in `scripts/agent-browser-target.mjs`) is installed separately on `PATH`.
- **Keep the wrapper thin and passthrough-first.** Pass `args` directly to `agent-browser --json` via `child_process.spawn` with zero hidden probes, zero wrapper-owned command/safety gates, and zero runtime npm dependencies.
- **Persistent shared Brave auth is the default (`browser.mode: "shared"`).** One persistent host browser (`pi-shared-browser[-<profile>]`) uses an isolated profile under `~/.pi/agent-browser/`; every Pi root session attaches in its own private pinned tab (`--cdp --pin-tab --idle-timeout 1800000`) with PID-verified attach liveness and `browserLaunched` recovery. Never open live desktop Brave/Chrome user-data folders in-place.
- **Zero runtime dependencies.** Keep `"dependencies"` empty in `package.json`; bundle the extension (`dist/extensions/agent-browser/index.js`) and CLI (`dist/cli/config.js`) cleanly via `scripts/build.mjs` (`esbuild`).
- **Supported platforms:** Apple Silicon macOS (`darwin`) and Linux (`linux`) are the supported and tested targets (`package.json` declares `"os": ["darwin", "linux", "android"]` so Termux/Android installs cleanly while rejecting unsupported Windows). Require Node `>=24.22.3 <25 || >=26.13.1` and Pi `>=1.8.0`.

## Module Map

- `extensions/agent-browser/index.ts` — Extension entrypoint: registers `agent_browser`, `/browser-auth`, conditional `agent_browser_web_search`, and `session_shutdown` cleanup for root attachments and `fresh` sessions.
- `extensions/agent-browser/cli.ts` — `pi-agent-browser` CLI (`status`, `auth`, `set`, `unset`).
- `extensions/agent-browser/lib/argv.ts` — CLI flag/command classifier built on `node:util` `parseArgs`, honoring `--` end-of-options and `wait --state`.
- `extensions/agent-browser/lib/config.ts` — Layered config loader, Pi-style secret resolver (`$ENV`, `!cmd`, literal), Brave auto-detection, live-profile guard, and config writer (zero non-stdlib deps so CLI runs standalone).
- `extensions/agent-browser/lib/session.ts` — Root-session resolution and session routing (`shared`, `fresh`, `bypass`, `auto-connect`, `profile`, `ephemeral`, `stateless`, `inspection`).
- `extensions/agent-browser/lib/shared-browser.ts` — Shared host bootstrap, PID-verified root ownership, idle-safe pinned tab attachment (`--idle-timeout 1800000`), stale-CDP & detached-browser recovery, and headed `/browser-auth` flow.
- `extensions/agent-browser/lib/process.ts` — `child_process.spawn` wrapper using Node's native `AbortSignal.any`/`timeout` + `killSignal` and short exit-stdio grace handling.
- `extensions/agent-browser/lib/redact.ts` — Secret redaction for model-visible text, JSON, URLs, and argv.
- `extensions/agent-browser/lib/browser-tool.ts` — `agent_browser` tool schema, routing, shared-host attach/retry execution, and lifecycle orchestration.
- `extensions/agent-browser/lib/browser-output.ts` — Upstream JSON/batch envelope parsing, native screenshot attachment, Pi `truncateHead` spill, `outputPath`, non-empty text guarantee, and `structuredContent`.
- `extensions/agent-browser/lib/exa.ts`, `brave.ts`, `web-search-format.ts`, `web-search-tool.ts` — TypeBox-validated Exa `deep`/`deep-lite`/`auto`/`lite` with free grounded synthesis & `SearchNoticeOutput` parsing, Brave fallback with Brave-only 1.1s rate limiting, source-free HTTP/JSON errors, URL dedupe/sanitization/spill formatting, and `agent_browser_web_search` tool.
- `extensions/agent-browser/lib/guidance.ts` — Short tool descriptions, prompt snippets, and prompt guidelines (<1.5 KiB total).

## Code Quality Standard

Follow the canonical [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md). The canonical acceptance command is `npm run verify` (use `npm run lint:agent` for compact lint output). Repository adoption and exception records live in `docs/code-quality.md`.

## Verification Commands

- `npm run verify` — Build (`esbuild`), `oxfmt --check`, `oxlint --deny-warnings .` (`tsrs` type-aware backend), `tsc --noEmit`, and unit/fake-upstream tests (~1.5s).
- `npm run check:compat` — Pi host compatibility receipt, tests, typecheck, and isolated external-consumer tarball install + Pi load/execute smoke (`scripts/verify-package.mjs --smoke-pi`).
- `npm run test:real` — Opt-in real `agent-browser` integration test (concurrent isolated tabs, literal `fill "|"` pipe, cookie + `localStorage` + `IndexedDB` persistence across host restart, screenshot attachment, and `fresh` isolation).
- `npm run doctor` — Checks Node, Pi, `agent-browser`, and browser binary prerequisites.

## Interactive Dogfood Workflow

For checkout validation in Pi inside `tmux`, launch:

```bash
pi --approve --no-extensions -e builtin:tool-search -e .
```

Exercise real sites (navigation, `snapshot -i`, clicks, `batch --bail`, screenshots, shared auth reuse, and `agent_browser_web_search`), verify transcripts, and clean up temporary sessions/files afterward.
