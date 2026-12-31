# pi-agent-browser-native

## Overview

`pi install npm:pi-agent-browser-native` installs the bundled Pi coding-agent extension; the same package also exports the peer-free Pi Durable adapter (`pi-agent-browser-native/durable`) and declares the Pi Roam plugin (`chord.plugins: ["roam"]`, id `fitchmultz.agent-browser`). Official Pi and Fitch Pi 1.9.0+ supply host APIs. The separately installed `agent-browser` CLI (0.45.0+) owns browser commands; this package manages profiles, tabs, results, logical state reconciliation, and optional Exa/Brave search. See `scripts/agent-browser-target.mjs` for version floors.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue.

## Architecture and code map

Coding-agent extension (`extensions/agent-browser/`):

- `index.ts` registers `agent_browser`, conditional `agent_browser_web_search`, `/browser-auth`, logical-state ledger hooks (`session_start`, `session_tree`, `working_session_save`), and shutdown/handoff handling. `src/portable/guidance.ts` supplies model instructions. `cli.ts` implements the configuration and sign-in CLI; `lib/config-layers.ts` reads settings and `src/portable/config-sources.ts` detects configured providers without running commands.
- `lib/browser-tool.ts` registers the tool. `lib/browser-execute.ts` routes calls using `lib/browser-call.ts`, `src/portable/argv.ts`, `lib/session.ts`, `lib/fresh-session.ts`, and `lib/browser-state.ts`. `lib/direct-browser.ts` and `lib/shared-session.ts` consume `lib/upstream-launch-flags.ts`. Follow `lib/process.ts` for CLI execution and `lib/browser-output.ts`, `src/portable/redact.ts`, `lib/json-document.ts`, and `lib/spill.ts` for result handling.
- Profile lifetime: `lib/shared-browser.ts`, `lib/shared-profile-host.ts`, and `lib/shared-host-probe.ts` coordinate sign-in, persistent hosts, and endpoint probes; `lib/direct-browser.ts` launches local browsers, `lib/browser-cdp.ts` checks endpoints, and `lib/browser-profile-markers.ts` manages process markers. The profile on disk outlives the browser process.
- Tab & durable lease lifetime: `lib/session.ts:resolveRootSessionId` groups subagents with their root. `lib/shared-session.ts`, `lib/managed-sessions.ts`, and `lib/shared-ownership.ts` manage attachment, leases, handoffs, and approvals. `lib/logical-ledger.ts` and `lib/machine-id.ts` bridge portable logical state with local machine identity. `src/portable/tab-sync.ts` interprets tab changes and replay safety. `lib/tab-sync.ts` persists tab markers; `lib/profile-lock.ts`, `lib/process-identity.ts`, `lib/process-observation.ts`, and `lib/shared-reap.ts` coordinate ownership and cleanup.
- `lib/web-search-tool.ts` registers the tool. `lib/web-search-execute.ts` selects a provider and validates its parameters before calling `src/portable/exa.ts` or `src/portable/brave.ts`. `src/portable/web-search-format.ts` renders results; `lib/web-search-format.ts` saves overflow to disk.

Shared portable core, Durable adapter, and Roam plugin:

- `src/portable/`: host-agnostic, zero-I/O modules shared across coding-agent, Durable, and Roam (`argv.ts`, `argv-tables.ts`, `logical-state.ts`, `approval.ts`, `schemas.ts`, `guidance.ts`, `browser-output.ts`, `redact.ts`, `tab-sync.ts`, `config-keys.ts`, `config-shared.ts`, `config-sources.ts`, `exa.ts`, `brave.ts`, `search-common.ts`, `web-search-format.ts`, `text.ts`, `env-types.ts`).
- `src/env/`: `DurableExecutionEnv`-backed browser and web-search runtime (`browser-engine.ts`, `browser-daemon.ts`, `browser-process.ts`, `browser-result.ts`, `browser-session.ts`, `durable-root-state.ts`, `shared-host.ts`, `host-profile.ts`, `markers.ts`, `locks.ts`, `config-loader.ts`, `search-engine.ts`, `files.ts`).
- `src/durable/`: peer-free Pi Durable entry (`index.ts`), bundled to `dist/durable/index.js` with emitted declarations under `dist/types/` + `dist/durable/index.d.ts` (`exports["./durable"]`).
- `roam/`: Pi Roam plugin `fitchmultz.agent-browser` (`plugin.json`, `package.json`, `plugin.ts`, `contract.ts`, `messages.ts`, `server.ts`, `worker.ts`, `machine.ts`, `settings.tsx`, `web.tsx`, `tool-cards.tsx`, `tool-cards.module.css`).

## Documentation map

- Human: [README](README.md), [browser and search reference](docs/reference.md).
- Agent (contributor/explorer): [quality record](.fitchhub/standards-record.json).
- Agent (runtime): [tool guidance](src/portable/guidance.ts). No separate skill or prompt package.

## Invariants and gotchas

- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- Keep sign-in and headless launches on compatible keychains. Never reuse a live desktop profile. Shared calls need JSON for approval tracking. Fresh calls reuse the isolated browser within the root session while it is running. Headless fresh browsers default to a five-minute idle timeout unless overridden. Close it to start over sooner.
- Pi shutdown releases one owner's lease; explicit close targets the root tab. Don't close a host still in use. See `test/unit/perf-resource.test.ts`.
- Respect Pi project trust and hidden search exposure. Don't resolve an unselected provider's secret command or retry an HTTP failure with a different provider.
- Preserve README heading `## Install and start`: `pi-fitch-kit/setup-manifest.json` links to it. `scripts/verify-package.mjs` requires README and excludes `docs/`, `.github/` and `AGENTS.md` from npm. Use absolute URLs there.

## Verification

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md).
- Follow the [Strict Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md). Run `npm run build` after a script-free install or CLI signature change: it generates the declaration consumed by `scripts/config-cli.mjs`.
- Fast: `npm run format:check`, `npm run lint:agent`, `npm test`.
- Required: `npm run verify` and `npm run check:compat` (includes packaged Pi smoke test). Both `verify` and `check:static` run `check:size`, `check:waivers`, and `check:workflows` (directive policy is enforced inside `npm run lint`); CI splits full verification into `check:static`, `check:runtime` on both hosts, macOS package smoke, and `test:real` on Linux.
- Recheck `tsc --noEmit --skipLibCheck false` at the root and with `-p roam` on Pi updates. Only those host programs skip dependency declarations. With official Pi 1.12.0, exact optional properties fail in Chord `dist/contracts/evolve.d.ts` (`MembersShape`) and Roam `dist/src/api/v1/index.d.ts` (`Principal`, TS2344). Both also hit pi-env `dist/remote-env.d.ts` (TS2305); the root adds pi-coding-agent `dist/core/tools/find.d.ts` (TS2694). Both reference `PlatformPath`, removed from Node 26 types. Remove each skip when its program passes.
- `npm run typecheck:declarations` strictly checks every emitted declaration after build. The external packed Durable consumer runs without Pi peers. For the public Roam contract, run `npm ci --ignore-scripts`, `npm --prefix packages/ai run generate-models:snapshot`, and `node scripts/pack-packages.mjs --offline-model-data --include-roam --out .artifacts/sdk` in the resolved fork. Run `node scripts/verify-package.mjs --strict-roam-consumer <fork-checkout>` here. PR and retained-release checks use the repaired peer graph without skipping declaration checks. Keep the private SDK out of release artifacts.
- Put `*.test.ts` files directly in `test/unit/` for host-independent tests, `test/host/` for each Pi host, or `test/real/` for `npm run test:real` with the installed CLI and browser.
