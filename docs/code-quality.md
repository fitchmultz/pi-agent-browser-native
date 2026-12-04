# Code Quality Record

## Adoption record

- **Repository:** `fitchmultz/pi-agent-browser-native`
- **Adopted standard:** Strict Oxlint and Oxfmt Engineering Standard `v5.8` ([pinned release](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md); canonical latest specification at [fitchhub.com/standards/oxlint-oxfmt.md](https://fitchhub.com/standards/oxlint-oxfmt.md))
- **Supported runtimes and package manager:** Node.js `>=24.22.3 <25 || >=26.13.1` on macOS (`darwin`), Linux (`linux`), and Android/Termux (`android`); `npm@12.2.0`
- **Installed toolchain versions:**
  - `oxlint`: `1.96.0`
  - `tsrs`: `7.1.0-beta.tsrs8` (type-aware backend replacing legacy `oxlint-tsgolint`)
  - `oxfmt`: `0.81.0`
  - `typescript`: `7.0.2`
- **Configuration files and compiler projects:**
  - `.oxlintrc.json` — Appendix A baseline with `"node"` plugin, `typeAware: true`, `denyWarnings: true`, `reportUnusedDisableDirectives: "error"`, `max-lines: 800`, and Section 6.4 Option 2 `node:test` override (`nodeTest`, `nodeIt`, `nodeDescribe`, `nodeSuite`).
  - `.oxfmtrc.json` — Tab indentation, `printWidth: 100`, `sortPackageJson: true`, ignoring `package-lock.json` and `dist/**`.
  - `tsconfig.json` — Strict TypeScript 7 config with explicit `target: "ES2024"`, `lib: ["ES2024", "DOM"]`, `module: "NodeNext"`, `types: ["node"]`, `noCheck: false`, `noImplicitOverride: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `noUncheckedSideEffectImports: true`, and `allowJs: true` / `checkJs: true` covering `extensions/**/*.ts`, `scripts/**/*.mjs`, and `test/**/*.ts`.
  - `.vscode/extensions.json` & `.vscode/settings.json` — `oxc.oxc-vscode` default formatter, format-on-save, and `source.fixAll.oxc`.
- **Source profiles:**
  - Production extension & CLI source: `extensions/**/*.ts`
  - Maintained build, verification, and doctor scripts: `scripts/**/*.mjs`
  - Unit, integration, and opt-in real-upstream tests: `test/**/*.ts`
  - Generated build artifacts (excluded from lint/format): `dist/**`
- **Acceptance commands:**
  - Canonical local & CI acceptance: `npm run verify` (`npm run build && npm run format:check && npm run lint && npm run typecheck && npm test`)
  - Compact agent diagnostics: `npm run lint:agent`
  - Package & Pi load smoke: `npm run verify:package`
  - Hosted CI: `.github/workflows/code-quality.yml` (`quality` job runs `npm run verify`, `npm run verify:package`, and `git diff --exit-code`; `native-lifecycle-linux` runs `npm run build` and `npm run test:real`)
- **Formatter and generator ownership:**
  - `oxfmt` owns formatting for all tracked JS/TS/JSON/Markdown files except `package-lock.json` and generated `dist/**` bundles.
  - `scripts/build.mjs` (`esbuild`) owns `dist/extensions/agent-browser/index.js` and `dist/cli/config.js`.
- **Verification evidence:**
  - Recorded on the v5.8 adoption PR (`chore/oxlint-oxfmt-v5-8`) via `oxlint --print-config`, `oxlint --debug=files`, `npm run verify`, `npm run verify:package`, and `npm pack --dry-run`. Live upstream browser tests (`npm run test:real`) run in hosted CI (`native-lifecycle-linux`).

## Quality-exception records

None. All maintained files in `extensions/`, `scripts/`, and `test/` satisfy the v5.8 baseline with zero `oxlint-disable` directives and zero Section 2 exceptions.
