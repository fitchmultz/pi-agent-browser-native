# Code Quality Record

- **Standard:** `fitchmultz/pi-agent-browser-native` adopts [Oxlint/Oxfmt v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md).
- **Toolchain & scope:** Runtime, `npm`, `oxlint`, `tsrs`, `oxfmt`, and `typescript` in [`package.json`](../package.json); [`.oxlintrc.json`](../.oxlintrc.json), [`.oxfmtrc.json`](../.oxfmtrc.json), and [`tsconfig.json`](../tsconfig.json) cover `extensions/`, `scripts/`, and `test/`.
- **Ownership & gate:** `oxfmt` formats tracked files (except `package-lock.json` and `scripts/build.mjs` `dist/**`); acceptance is `npm run verify`.
- **Evidence & exceptions:** Verified in [#474](https://github.com/fitchmultz/pi-agent-browser-native/pull/474) (`f70c5f1`). Active `QX-*`: none.
