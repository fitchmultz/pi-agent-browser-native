import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkWorkflowSource } from "../../scripts/check-workflows.mjs";

const WORKFLOW = ".github/workflows/ci.yml";
const SHARED = "fitchmultz/.github/.github/workflows";
const PIN = "a".repeat(40);
const CHECKOUT = `actions/checkout@${"c".repeat(40)}`;
const IMAGE = `nginx@sha256:${"a".repeat(64)}`;

function findings(source: string): string[] {
	return checkWorkflowSource(WORKFLOW, source).map(({ message }) => message);
}

function buildJob(body: string): string {
	return `jobs:\n  build:\n    runs-on: ubuntu-latest\n${body}\n`;
}

await it("accepts pinned actions and containers, YAML aliases, local workflows, and script-free npm installs", () => {
	assert.deepEqual(
		findings(`
permissions: { contents: read }
jobs:
  baseline:
    uses: ${SHARED}/baseline.yml@main
  local:
    uses: ./.github/workflows/release-qualification.yml
    with: { automation-ref: ${PIN} }
  shared:
    uses: ${SHARED}/publish.yml@${PIN}
  build:
    runs-on: [self-hosted, Linux, home-linux-isolated]
    container: &image ${IMAGE}
    services:
      db: { image: *image }
    steps:
      - &checkout { uses: ${CHECKOUT} }
      - *checkout
      - uses: ${CHECKOUT}
        with: { repository: FitchMultz/.GitHub, ref: ${PIN} }
      - uses: ${CHECKOUT}
        with: { repository: another-owner/.github, ref: main }
      - uses: docker://${IMAGE}
      - run: npm ci --ignore-scripts
      - run: npm install --global --ignore-scripts agent-browser@0.45.1
`),
		[],
	);
});

await it("requires a single reviewed shared automation SHA across files", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflow-pins-"));
	const workflows = join(dir.path, ".github", "workflows");
	mkdirSync(workflows, { recursive: true });
	const different = "b".repeat(40);
	writeFileSync(
		join(workflows, "release.yml"),
		`jobs:\n  publish:\n    uses: ${SHARED}/publish.yml@${PIN}\n`,
	);
	writeFileSync(
		join(workflows, "smoke.yml"),
		`
jobs:
  floating:
    permissions: { contents: read }
    uses: ${SHARED}/resolve-hosts.yml@main
  smoke:
    runs-on: ubuntu-latest
    steps:
      - uses: Fitchmultz/.github/.github/actions/setup@${different}
      - uses: ${CHECKOUT}
        with: { repository: ' FitchMultz/.GitHub ', REF: ${different} }
  candidate:
    uses: ./.github/workflows/release-qualification.yml
    with: { AUTOMATION-REF: ${different} }
`,
	);
	const script = fileURLToPath(new URL("../../scripts/check-workflows.mjs", import.meta.url));
	const result = spawnSync(process.execPath, [script, "--root", dir.path], { encoding: "utf8" });
	assert.ifError(result.error);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /Unpinned .*resolve-hosts\.yml@main/u);
	const diagnostics = result.stderr
		.trim()
		.split("\n")
		.filter((line) => line.includes("Shared automation pin"));
	assert.equal(diagnostics.length, 3, result.stderr);
	for (const diagnostic of diagnostics) {
		assert.match(diagnostic, /^\.github\/workflows\/smoke\.yml:\d+: /u);
		assert.ok(
			diagnostic.includes(`pin ${different} must match ${PIN} at .github/workflows/release.yml:`),
			diagnostic,
		);
	}
	assert.equal(new Set(diagnostics).size, 3, result.stderr);
});

await it("rejects floating shared automation except the explicit read-only baseline without secrets or OIDC", () => {
	const baseline = `    uses: ${SHARED}/baseline.yml@main`;
	for (const [job, ref] of [
		["", baseline],
		["    permissions: read-all\n    secrets: inherit\n", baseline],
		["    permissions: { id-token: write }\n", baseline],
		["    permissions: { contents: read }\n", `    uses: ${SHARED}/publish.yml@main`],
	] as const) {
		assert.match(findings(`jobs:\n  caller:\n${job}${ref}\n`).join("\n"), /Unpinned .*@main/u);
	}
	assert.deepEqual(findings(`jobs:\n  caller:\n    permissions: {}\n${baseline}\n`), []);

	const checkoutWith = `    steps:\n      - uses: ${CHECKOUT}\n        with:`;
	for (const values of [
		"{ Repository: FitchMultz/.GitHub, Ref: main }",
		"{ repository: FitchMultz/.GitHub }",
	]) {
		assert.match(
			findings(buildJob(`${checkoutWith} ${values}`)).join("\n"),
			/Shared automation with\.ref must use the reviewed SHA/u,
		);
	}
});

await it("reports malformed workflow YAML and enforces pins and runner families in complex YAML", () => {
	assert.match(findings("jobs: [\n").join("\n"), /YAML parse error/u);
	const diagnostics = findings(`
jobs:
  build:
    runs-on: [
      ubuntu-latest,
      macos-latest,
    ]
    container: node:24-slim
    services:
      db: { image: postgres:18 }
    steps:
      - { "uses": actions/checkout@v7 }
      - uses: >-
          docker://alpine:3
`);
	assert.equal(diagnostics.length, 5, diagnostics.join("\n"));
	for (const expected of [
		/Conflicting OS families \(linux, macos\)/u,
		/Unpinned "container: node:24-slim"/u,
		/Unpinned "image: postgres:18"/u,
		/Unpinned "uses: actions\/checkout@v7"/u,
		/Unpinned Docker action "uses: docker:\/\/alpine:3"/u,
	]) {
		assert.ok(
			diagnostics.some((line) => expected.test(line)),
			diagnostics.join("\n"),
		);
	}
});

await it("checks npm installs through shell wrappers without mistaking data and redirections for arguments", () => {
	const safe = [
		"npm --ignore-scripts > install.log ci 2>&1",
		"case mode in mode) env MODE=test timeout 10 command npm ci --ignore-scripts ;; esac",
		"cat <<'EOF'\n$(npm ci)\nEOF",
		"bash script.sh <<'EOF'\nnpm ci\nEOF",
		"bash <<'EOF' </dev/null\nnpm ci\nEOF",
		"bash <<'DATA' <<'SCRIPT'\nnpm ci\nDATA\nnpm ci --ignore-scripts\nSCRIPT",
	];
	const unsafe = [
		"npm ci --ignore-scripts false",
		"npm --omit dev clean-install",
		"npm install --global agent-browser@0.45.1",
		"case mode in mode) env MODE=test timeout 10 command npm ci ;; esac",
		"printf '%s' <(npm ci)",
		"$'n\\x70m' ci",
		'bash -c "npm ci"',
		"0<<-'EOF' bash -es -- arg\n\tnpm ci\n\tEOF",
		"bash <<< 'echo $(npm ci)'",
		"bash <<EOF\necho \\$(npm ci)\nEOF",
		"cat <<EOF\n`npm ci`\nEOF",
		"cat <<'EOF'\nnpm ci\nEOF\nnpm ci",
		'echo >"$(npm ci)"',
		"npm > --ignore-scripts ci",
	];
	for (const script of [...safe, ...unsafe]) {
		const body = script.replaceAll(/^/gmu, "          ");
		const messages = findings(buildJob(`    steps:\n      - run: |\n${body}`));
		if (safe.includes(script)) {
			assert.deepEqual(messages, [], script);
		} else {
			assert.equal(messages.length, 1, script);
			assert.match(
				messages.join(""),
				/"npm (?:ci|clean-install|install)".*"--ignore-scripts"/u,
				script,
			);
		}
	}
});

await it("honors workflow, job, and step shell precedence and recognizes wrapped interpreters", () => {
	const source = `
defaults: { run: { shell: python } }
jobs:
  python:
    runs-on: ubuntu-latest
    steps:
      - run: print("$(npm ci)")
      - shell: bash
        run: npm ci
  bash:
    runs-on: ubuntu-latest
    defaults: { run: { shell: bash } }
    steps:
      - run: npm install example
      - shell: python
        run: print("$(npm ci)")
      - shell: /usr/bin/env bash {0}
        run: >-
          npm
          clean-install
      - shell: /usr/bin/env node {0}
        run: |
          /*
          npm ci
          */
`;
	const messages = findings(source);
	assert.equal(messages.length, 3);
	for (const command of ["ci", "install", "clean-install"]) {
		assert.ok(
			messages.some((message) => message.includes(`"npm ${command}"`)),
			messages.join("\n"),
		);
	}
});
