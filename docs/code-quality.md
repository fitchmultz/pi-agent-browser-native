# Code Quality Record

[Strict Oxlint and Oxfmt v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md) applies to the Pi extension, both CLIs and repository tooling. See [package.json](../package.json) for the Node 24/26+ ranges, npm pin, tool versions and commands.

## Ownership

- [One NodeNext project](../tsconfig.json) checks TypeScript and JavaScript. [The build](../scripts/build.mjs) recreates `dist/` with esbuild targeting Node 24 and generates the private CLI declaration from the actual entry with TypeScript. Neither declarations nor source are public package exports. There are no standalone templates.
- [Oxlint](../.oxlintrc.json) keeps the Node plugin and import boundaries: use the external browser CLI and reserve shell execution for configured secret commands in `config.ts`. Test limits apply to `test/` including fixtures. Only runner files allow `node:test` registration via `nodeDescribe` and `nodeIt`; await nested subtests. [Oxfmt](../.oxfmtrc.json) owns supported maintained files, excluding npm’s lockfile and build outputs.
- Run `npm ci`, `npm run verify` and `npm run check:compat`. [Code quality](../.github/workflows/code-quality.yml) runs static checks, unit tests, packed smoke and the real Linux browser suite. [Pi compatibility](../.github/workflows/pi-compatibility.yml) checks the official and fork hosts and the installed package on macOS.

## Adoption evidence

[Review and checks for #514](https://github.com/fitchmultz/pi-agent-browser-native/pull/514/checks), upgrading `413c608`: npm 12.2.3, Oxlint 1.98.0, tsrs 7.1.0-rc.5, Oxfmt 0.83.0 and TypeScript 7.1.2. The [host coverage test](../test/host/extension.test.ts) matched Git’s source paths exactly against `oxlint --debug=files .` and `tsc --listFilesOnly`: 30 extension files, 13 checked `.mjs` scripts and 18 test files (including two helpers). `tsc --showConfig` confirmed strict options and `checkJs`.

Temporary probes under the normal lint command rejected dropped CLI Promises in JS, `void` callbacks, floating `t.test` and unrelated Promises, registration from a helper and an unused directive. No bulk suppressions or active quality exceptions. `skipLibCheck` remains limited in effect to dependencies and generated declarations: Pi 1.10.0’s declarations produce TS1543 on provider JSON imports and TS2694 for `path.PlatformPath`. No handwritten declarations exist; the generated CLI declaration also passed a separate NodeNext check with `skipLibCheck` off.
