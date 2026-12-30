# Code Quality Record

## Pinned standards

- [Agentic Engineering Baseline v1.7](https://fitchhub.com/standards/agent-baseline/v1.7.md)
- [Strict Oxlint and Oxfmt v6.3](https://fitchhub.com/standards/oxlint-oxfmt/v6.3.md)

## Standing baseline waiver

- **Rule and scope:** `skipLibCheck: true` is approved only in [`tsconfig.json`](../tsconfig.json). [`tsconfig.declarations.json`](../tsconfig.declarations.json) overrides it with `skipLibCheck: false`.
- **Owner approval:** Mitch Fultz.
- **Rationale:** `tsc --noEmit --skipLibCheck false` fails in transitive `@earendil-works/chord`, `@earendil-works/pi-roam`, `@earendil-works/pi-env`, and `@earendil-works/pi-coding-agent` declarations, including `exactOptionalPropertyTypes` conflicts and `TS2694` for `path.PlatformPath`. It reports zero repo-owned errors.
- **Compensating check:** `npm run typecheck:declarations` runs `tsc -p tsconfig.declarations.json --noEmit` with `skipLibCheck: false` in `verify` and `check:static`.
- **Removal condition:** Remove the waiver when `tsc --noEmit --skipLibCheck false` exits 0 after the upstream `@earendil-works/*` declarations pass without transitive errors.
