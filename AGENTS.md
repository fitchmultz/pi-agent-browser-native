# pi-agent-browser-native

Thin native Pi integration for `agent-browser` plus optional Exa/Brave companion web search.

## Design Boundaries

- **Do not bundle `agent-browser`.** Expect `agent-browser >=0.45.0` (`scripts/agent-browser-target.mjs`) on `PATH`, and keep `"dependencies"` absent from `package.json`; bundle `dist/extensions/agent-browser/index.js` and `dist/cli/config.js` via `scripts/build.mjs`.
- **Keep the wrapper thin and passthrough-first.** Spawn `agent-browser --json` directly via `child_process.spawn` with zero hidden probes and zero wrapper-owned command blocks. Keep prompt guidance in `extensions/agent-browser/lib/guidance.ts` under 1.5 KiB total.
- **Persistent shared browser auth (`browser.mode: "shared"`).** One persistent host browser (`pi-shared-browser[-<profile>]`) uses an isolated profile under `~/.pi/agent-browser/`; each Pi root session attaches in its own pinned tab (`--cdp --pin-tab --idle-timeout 1800000`) with PID-verified ownership. Never open live desktop Brave or Chrome user-data directories in place.
- **Supported platforms:** Apple Silicon macOS (`darwin`) and Linux (`linux`) on Node `>=24.22.3 <25 || >=26.13.1` and Pi `>=1.8.0` (`package.json#os` includes `"android"` only so Termux installs are not blocked).

## Verification & Dogfooding

Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) (local Appendix B record in [`docs/code-quality.md`](docs/code-quality.md)). Run `npm run verify` (build, `oxfmt --check`, `oxlint --deny-warnings .`, `tsc --noEmit`, and unit/fake-upstream tests; use `npm run lint:agent` for compact lint output) and `npm run check:compat` (packaged tarball + real Pi SDK load/execute smoke). Use `npm run test:real` for live `agent-browser` integration tests.

For interactive checkout dogfooding inside `tmux`, run `pi --approve --no-extensions -e builtin:tool-search -e .` against real sites (`open`, `snapshot -i`, `batch --bail`, `screenshot`, shared auth reuse, and `agent_browser_web_search`) and clean up temporary sessions/files afterward.
