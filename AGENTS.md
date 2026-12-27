# pi-agent-browser-native

## Overview

`pi install npm:pi-agent-browser-native` installs the bundled Pi extension. Official Pi and Fitch Pi 1.9.0+ supply host APIs. The separately installed `agent-browser` CLI (0.45.0+) owns browser commands; this package manages profiles, tabs, results and optional Exa/Brave search. See `scripts/agent-browser-target.mjs` for version floors.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue.

## Architecture and code map

Paths below are relative to `extensions/agent-browser/` unless noted.

- `index.ts` registers `agent_browser`, conditional `agent_browser_web_search`, `/browser-auth` and shutdown handling. `lib/guidance.ts` supplies model instructions. `cli.ts` implements the configuration and sign-in CLI; `lib/config-layers.ts` reads settings and `lib/config-sources.ts` detects configured providers without running commands.
- `lib/browser-tool.ts` registers the tool. `lib/browser-execute.ts` routes calls using `lib/argv.ts`, `lib/upstream-launch-flags.ts` and `lib/session.ts`. Follow `lib/process.ts` for CLI execution and `lib/browser-output.ts`, `lib/redact.ts`, `lib/json-document.ts` and `lib/spill.ts` for result handling.
- Profile lifetime: `lib/shared-browser.ts` coordinates sign-in and persistent hosts; `lib/direct-browser.ts` launches local browsers and `lib/browser-cdp.ts` checks endpoints. The profile on disk outlives the browser process.
- Tab lifetime: `lib/session.ts:resolveRootSessionId` groups subagents with their root. `lib/shared-session.ts` manages attachment and approvals. `lib/tab-sync.ts` tracks tab markers; `lib/profile-lock.ts`, `lib/process-identity.ts` and `lib/shared-reap.ts` coordinate ownership and cleanup.
- `lib/web-search-tool.ts` registers the tool. `lib/web-search-execute.ts` selects a provider and validates its parameters before calling `lib/exa.ts` or `lib/brave.ts`. `lib/web-search-format.ts` renders results.

## Documentation map

- Human: [README](README.md), [browser and search reference](docs/reference.md).
- Agent (contributor/explorer): [quality record](docs/code-quality.md).
- Agent (runtime): [tool guidance](extensions/agent-browser/lib/guidance.ts). No separate skill or prompt package.

## Invariants and gotchas

- Keep sign-in and headless launches on compatible keychains. Never reuse a live desktop profile. Shared calls need JSON for approval tracking. Fresh calls reuse the isolated browser within the root session while it is running. Headless fresh browsers default to a five-minute idle timeout unless overridden. Close it to start over sooner.
- Pi shutdown releases one owner's lease; explicit close targets the root tab. Don't close a host still in use. See `test/unit/perf-resource.test.ts`.
- Respect Pi project trust and hidden search exposure. Don't resolve an unselected provider's secret command or retry an HTTP failure with a different provider.
- Preserve README heading `## Install and start`: `pi-fitch-kit/setup-manifest.json` links to it. `scripts/verify-package.mjs` requires README and excludes `docs/`, `.github/` and `AGENTS.md` from npm. Use absolute URLs there.

## Verification

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md).
- Follow the [Strict Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md). Run `npm run build` after a script-free install or CLI signature change: it generates the declaration consumed by `scripts/config-cli.mjs`.
- Fast: `npm run format:check`, `npm run lint:agent`, `npm test`.
- Required: `npm run verify` and `npm run check:compat` (includes packaged Pi smoke test). CI splits this into `check:static`, `check:runtime` on both hosts, macOS package smoke and `test:real` on Linux.
- Put `*.test.ts` files directly in `test/unit/` for host-independent tests, `test/host/` for each Pi host, or `test/real/` for `npm run test:real` with the installed CLI and browser.
