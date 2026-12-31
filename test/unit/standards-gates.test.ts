import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord } from "../../src/portable/schemas.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPTS_DIR = join(REPO_ROOT, "scripts");
const OXLINT_BIN = join(
	REPO_ROOT,
	"node_modules",
	".bin",
	process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);
const DIRECTIVES_PLUGIN = join(SCRIPTS_DIR, "oxlint-directives-plugin.mjs");
const CHECK_WORKFLOWS = join(SCRIPTS_DIR, "check-workflows.mjs");
const CHECK_WAIVERS = join(SCRIPTS_DIR, "check-waivers.mjs");
const CHECK_SIZE = join(SCRIPTS_DIR, "check-size.sh");

interface CommandResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

function runCommand(command: string, args: readonly string[], cwd: string): CommandResult {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	assert.equal(
		result.error,
		undefined,
		`failed to spawn ${command}: ${result.error?.message ?? ""}`,
	);
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

function runNode(scriptPath: string, args: readonly string[], cwd: string): CommandResult {
	return runCommand(process.execPath, [scriptPath, ...args], cwd);
}

interface OxlintDiagnostic {
	readonly filename: string;
	readonly code: string;
	readonly message: string;
}

function writeDirectivesOxlintConfig(rootDir: string): string {
	const config = {
		plugins: ["eslint", "typescript"],
		jsPlugins: [DIRECTIVES_PLUGIN],
		categories: {
			correctness: "off",
		},
		options: {
			denyWarnings: true,
			reportUnusedDisableDirectives: "error",
			respectEslintDisableDirectives: false,
		},
		rules: {
			"directives/ban-directives": "error",
			"typescript/ban-ts-comment": [
				"error",
				{
					"ts-check": false,
					"ts-expect-error": true,
					"ts-ignore": true,
					"ts-nocheck": true,
				},
			],
			"no-debugger": "error",
		},
		overrides: [
			{
				files: ["**/*.test-d.{ts,tsx,mts,cts}", "**/*.spec-d.{ts,tsx,mts,cts}"],
				rules: {
					"typescript/ban-ts-comment": [
						"error",
						{
							"ts-check": false,
							"ts-expect-error": "allow-with-description",
							"ts-ignore": true,
							"ts-nocheck": true,
						},
					],
				},
			},
		],
	};
	writeRepoFile(rootDir, ".oxlintrc.json", `${JSON.stringify(config, null, "\t")}\n`);
	return join(rootDir, ".oxlintrc.json");
}

function runOxlintDirectives(
	rootDir: string,
	configPath: string,
	files: readonly string[],
): CommandResult {
	return runCommand(
		OXLINT_BIN,
		["--no-ignore", "--deny-warnings", "--format=json", "-c", configPath, ...files],
		rootDir,
	);
}

function readOptionalString(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	return typeof value === "string" ? value : "";
}

function parseOxlintDiagnostics(stdout: string): readonly OxlintDiagnostic[] {
	const parsed: unknown = JSON.parse(stdout);
	assert.ok(isRecord(parsed));
	const rawDiagnostics = parsed["diagnostics"];
	assert.ok(Array.isArray(rawDiagnostics));
	const diagnostics: OxlintDiagnostic[] = [];
	for (const rawEntry of rawDiagnostics) {
		const entry: unknown = rawEntry;
		assert.ok(isRecord(entry));
		diagnostics.push({
			filename: readOptionalString(entry, "filename"),
			code: readOptionalString(entry, "code"),
			message: readOptionalString(entry, "message"),
		});
	}
	return diagnostics;
}

function writeRepoFile(rootDir: string, relativePath: string, content: string): void {
	const fullPath = join(rootDir, relativePath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, content, "utf8");
}

function initGitRepo(rootDir: string): void {
	const init = runCommand("git", ["init", "-q"], rootDir);
	assert.equal(init.status, 0, init.stderr);
}

function stageAll(rootDir: string): void {
	const add = runCommand("git", ["add", "-A"], rootDir);
	assert.equal(add.status, 0, add.stderr);
}

function buildStandardsRecord(
	waivers: readonly Record<string, unknown>[],
	sizeOverrides?: readonly Record<string, unknown>[],
): string {
	const record: Record<string, unknown> = {
		standards: [
			{
				slug: "agent-baseline",
				version: "v1.9",
				url: "https://fitchhub.com/standards/agent-baseline/v1.9.md",
			},
		],
		waivers,
	};
	if (sizeOverrides !== undefined) {
		record["sizeOverrides"] = sizeOverrides;
	}
	return `${JSON.stringify(record, null, "\t")}\n`;
}

function createWaiver(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "W-001",
		rule: "example/rule",
		scope: "src/tracked.ts",
		approvedBy: "mitch",
		approvedAt: "2026-01-01",
		reason: "Temporary waiver for test coverage",
		compensatingCheck: "unit test",
		expiresOn: "2026-12-31",
		removalCommand: "exit 1",
		...overrides,
	};
}

await describe("standards gate scripts", async () => {
	await describe("scripts/oxlint-directives-plugin.mjs via oxlint", async () => {
		await it("passes on documented oxlint-disable-next-line, valid test-d @ts-expect-error, and directive text in strings, templates, JSX text, and regexes", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-directives-pass-"));
			const configPath = writeDirectivesOxlintConfig(dir.path);
			const tsSource = [
				"// oxlint-disable-next-line no-debugger -- allowed in fixture",
				"debugger;",
				'export const strA = "// @ts-ignore";',
				"/* prose mentioning @ts-ignore */",
				'export const strB = "/* eslint-disable */";',
				"export const tpl = `// eslint-disable-next-line no-console",
				"// @ts-nocheck",
				"/* oxlint-disable */`;",
				'export const regexOk = /[/* eslint\\-disable */]/.test("x");',
				"",
			].join("\n");
			const tsxSource = "export const jsx = <div>/* eslint-disable */</div>;\n";
			const testDSource =
				"// @ts-expect-error: intentional negative type test\nexport const ok = 1;\n";
			writeRepoFile(dir.path, "src/clean.ts", tsSource);
			writeRepoFile(dir.path, "src/clean.tsx", tsxSource);
			writeRepoFile(dir.path, "src/clean.test-d.ts", testDSource);

			const result = runOxlintDirectives(dir.path, configPath, [
				"src/clean.ts",
				"src/clean.tsx",
				"src/clean.test-d.ts",
			]);
			assert.equal(result.status, 0, result.stderr.length > 0 ? result.stderr : result.stdout);
			assert.equal(result.stderr, "");
			assert.deepEqual(parseOxlintDiagnostics(result.stdout), []);
		});

		await it("rejects banned eslint, TypeScript, U+FEFF, block-prefix, JS compiler, and malformed oxlint directives", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-directives-fail-"));
			const configPath = writeDirectivesOxlintConfig(dir.path);

			const cases: readonly (readonly [string, string, RegExp])[] = [
				[
					"eslint-next-line.ts",
					"// eslint-disable-next-line no-console\nexport const a = 1;\n",
					/Banned ESLint directive\./u,
				],
				[
					"eslint-block.ts",
					"/* eslint-disable */\nexport const a = 1;\n",
					/Banned ESLint directive\./u,
				],
				["ts-ignore-bang.ts", "// @ts-ignore!\nexport const a = 1;\n", /Banned @ts-ignore/u],
				["ts-ignore-now.ts", "// @ts-ignoreNow\nexport const a = 1;\n", /Banned @ts-ignore/u],
				["ts-nocheck-semi.ts", "// @ts-nocheck;\nexport const a = 1;\n", /Banned @ts-nocheck/u],
				["ts-nocheck-upper.ts", "/// @TS-NOCHECK\nexport const a = 1;\n", /Banned @ts-nocheck/u],
				[
					"ts-nocheck-kelvin.ts",
					"// @TS-NOCHECKK\nexport const a: string = 1;\n",
					/Banned @ts-nocheck/u,
				],
				[
					"ts-ignore-cr.ts",
					"/* text\r * @ts-ignore */\nexport const a: string = 1;\n",
					/Banned @ts-ignore/u,
				],
				[
					"ts-ignore-ls.ts",
					"/* text\u2028 * @ts-ignore */\nexport const a: string = 1;\n",
					/Banned @ts-ignore/u,
				],
				[
					"ts-ignore-ps.ts",
					"/* text\u2029 * @ts-ignore */\nexport const a: string = 1;\n",
					/Banned @ts-ignore/u,
				],
				["ts-nocheck.mjs", "// @ts-nocheck\nexport const a = 1;\n", /Banned @ts-nocheck/u],
				["ts-ignore.mjs", "// @ts-ignore\nexport const a = 1;\n", /Banned @ts-ignore/u],
				[
					"ts-expect-error.mjs",
					"// @ts-expect-error: reason\nexport const a = 1;\n",
					/Banned @ts-expect-error outside/u,
				],
				[
					"ts-expect-error.ts",
					"// @ts-expect-error: reason\nexport const a = 1;\n",
					/Banned @ts-expect-error outside/u,
				],
				[
					"ts-expect-error-short.test-d.ts",
					"// @ts-expect-error ab\nexport const a = 1;\n",
					/@ts-expect-error requires a description of at least three bytes\./u,
				],
				[
					"ts-expect-error-feff.test-d.ts",
					"//\ufeff@ts-expect-error: reason\nexport const a = 1;\n",
					/preceded by U\+FEFF are prohibited\./u,
				],
				[
					"ts-ignore-feff.ts",
					"//\ufeff@ts-ignore\nexport const a = 1;\n",
					/preceded by U\+FEFF are prohibited\./u,
				],
				[
					"ts-ignore-block-slash-star.mjs",
					"/*/*@ts-ignore*/\nexport const a = 1;\n",
					/Banned @ts-ignore/u,
				],
				[
					"ts-ignore-block-multiline-slash-star.ts",
					"/*\n /*@ts-ignore\n */\nexport const a = 1;\n",
					/Banned @ts-ignore/u,
				],
				["ts-check.ts", "// @ts-check\nexport const a = 1;\n", /Banned @ts-check/u],
				[
					"division-then-ts-ignore.ts",
					"const of = 2; const n = of / 2; // @ts-ignore\nexport { n };\n",
					/Banned @ts-ignore/u,
				],
				[
					"jsx-backtick-ts-ignore.tsx",
					"export const el = <p>Use ` for code</p>;\n// @ts-ignore\nexport const a = 1;\n",
					/Banned @ts-ignore/u,
				],
				[
					"oxlint-range-rule.ts",
					"/* oxlint-disable no-debugger */\ndebugger;\n",
					/Use a standalone "\/\/ oxlint-disable-next-line <rules> -- <reason>" comment\./u,
				],
				[
					"oxlint-invalid-rule.ts",
					"// oxlint-disable-next-line a/b/c -- reason\nexport const a = 1;\n",
					/Name valid rules in oxlint-disable-next-line\./u,
				],
				[
					"oxlint-undocumented.ts",
					"// oxlint-disable-next-line foo\nexport const a = 1;\n",
					/Use a standalone "\/\/ oxlint-disable-next-line <rules> -- <reason>" comment\./u,
				],
			];

			for (const [file, source] of cases) {
				writeRepoFile(dir.path, file, source);
			}

			const result = runOxlintDirectives(
				dir.path,
				configPath,
				cases.map(([file]) => file),
			);
			assert.equal(
				result.status,
				1,
				`expected oxlint failure: ${result.stderr.length > 0 ? result.stderr : result.stdout}`,
			);
			assert.equal(result.stderr, "");

			const diagnostics = parseOxlintDiagnostics(result.stdout);
			for (const [file, , pattern] of cases) {
				const matched = diagnostics.filter(
					(entry) =>
						entry.filename.replaceAll("\\", "/") === file &&
						entry.code === "directives(ban-directives)",
				);
				assert.ok(matched.length > 0, `expected directives(ban-directives) diagnostic for ${file}`);
				assert.ok(
					matched.some((entry) => pattern.test(entry.message)),
					`expected ${file} diagnostic to match ${String(pattern)}, got: ${matched
						.map((entry) => entry.message)
						.join("; ")}`,
				);
			}
		});

		await it("rejects blanket and self-disabling oxlint directives unsuppressibly, including mutual suppression and ban-ts-comment disables", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-directives-self-disable-"));
			const configPath = writeDirectivesOxlintConfig(dir.path);

			const cases: readonly (readonly [string, string])[] = [
				["blanket-block.ts", "/* oxlint-disable */\n// @ts-ignore\nexport const a = 1;\n"],
				[
					"blanket-next-line.ts",
					"// oxlint-disable-next-line -- blanket reason\nexport const a = 1;\n",
				],
				["blanket-dash-rule.ts", "// oxlint-disable-next-line - -- reason\nexport const a = 1;\n"],
				[
					"self-disable-directives.ts",
					"// oxlint-disable-next-line directives/ban-directives -- nope\nexport const a = 1;\n",
				],
				[
					"self-disable-ban-ts-comment.ts",
					"// oxlint-disable-next-line typescript/ban-ts-comment -- nope\n/*/* @ts-ignore */\nexport const a = 1;\n",
				],
				[
					"self-disable-alias-ban-ts-comment.ts",
					"// oxlint-disable-next-line @typescript-eslint/ban-ts-comment -- nope\n// @ts-ignore\nexport const a = 1;\n",
				],
				[
					"mutual-suppression-blanket.ts",
					"/* oxlint-disable */ // oxlint-disable-line\n// @ts-ignore\ndebugger;\n",
				],
				[
					"mutual-suppression-targeted.ts",
					"/* oxlint-disable directives/ban-directives */ // oxlint-disable-line directives/ban-directives\n// @ts-ignore\n",
				],
			];

			for (const [file, source] of cases) {
				writeRepoFile(dir.path, file, source);
			}

			const result = runOxlintDirectives(
				dir.path,
				configPath,
				cases.map(([file]) => file),
			);
			assert.equal(
				result.status,
				1,
				`expected oxlint failure: ${result.stderr.length > 0 ? result.stderr : result.stdout}`,
			);
			assert.equal(result.stderr, "");

			const diagnostics = parseOxlintDiagnostics(result.stdout);
			for (const [file] of cases) {
				const matched = diagnostics.filter(
					(entry) =>
						entry.filename.replaceAll("\\", "/").endsWith(file) &&
						/Disabling directives\/ban-directives is prohibited/u.test(entry.message),
				);
				assert.ok(
					matched.length > 0,
					`expected unsuppressible self-disable error for ${file}, got: ${diagnostics
						.filter((entry) => entry.filename.replaceAll("\\", "/").endsWith(file))
						.map((entry) => entry.message)
						.join("; ")}`,
				);
			}
		});
	});

	await describe("scripts/check-workflows.mjs", async () => {
		await it("passes on pinned actions, aliases, local workflows, image digests, and script-free npm installs", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-pass-"));
			const sharedSha = "a".repeat(40);
			const checkoutSha = "b".repeat(40);
			const image = `nginx@sha256:${"a".repeat(64)}`;
			const validWorkflow = [
				"name: CI",
				"on: push",
				"permissions: { contents: read }",
				"jobs:",
				"  local-call:",
				"    uses: ./.github/workflows/release-qualification.yml",
				"    with:",
				`      automation-ref: ${sharedSha}`,
				"  local-self-call:",
				"    uses: $/.github/workflows/local.yml",
				"  baseline:",
				"    uses: fitchmultz/.github/.github/workflows/baseline.yml@main",
				"  reusable:",
				`    uses: fitchmultz/.github/.github/workflows/foo.yml@${sharedSha}`,
				"  build:",
				"    runs-on: [self-hosted, Linux, home-linux-isolated]",
				"    env: { image: production }",
				`    container: &image ${image}`,
				"    services:",
				"      db: { image: *image }",
				"    steps:",
				"      - &checkout",
				`        uses: actions/checkout@${checkoutSha}`,
				"      - *checkout",
				`      - uses: fitchmultz/.github/.github/actions/setup@${sharedSha}`,
				`      - uses: actions/checkout@${checkoutSha}`,
				"        with:",
				"          repository: FitchMultz/.GitHub",
				`          ref: ${sharedSha}`,
				`      - uses: actions/checkout@${checkoutSha}`,
				"        with:",
				"          repository: another-owner/.github",
				"          ref: main",
				`      - uses: actions/checkout@${checkoutSha}`,
				"        with:",
				"          repository: fitchmultz/another-repo",
				`      - uses: docker://${image}`,
				"      - run: |",
				"          npm ci --ignore-scripts",
				"          npm install --global --ignore-scripts --include=optional agent-browser@0.45.1",
				"",
			].join("\n");
			writeRepoFile(dir.path, ".github/workflows/ci.yml", validWorkflow);

			const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
		});

		await it("rejects mutable shared automation even with read-only permissions or an old waiver", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-mutable-"));
			const workflowPath = ".github/workflows/release.yml";
			const checkoutSha = "c".repeat(40);
			const workflow = [
				"permissions: { contents: read }",
				"jobs:",
				"  publish:",
				"    permissions: { contents: write }",
				"    uses: fitchmultz/.github/.github/workflows/publish.yml@main",
				"  attest:",
				"    secrets: inherit",
				"    uses: fitchmultz/.github/.github/workflows/attest.yml@main",
				"  resolve:",
				"    uses: fitchmultz/.github/.github/workflows/resolve-hosts.yml@main",
				"  qualify:",
				"    runs-on: ubuntu-26.04",
				"    steps:",
				`      - uses: actions/checkout@${checkoutSha}`,
				"        with:",
				"          Repository: FitchMultz/.GitHub",
				"          Ref: main",
				`      - uses: actions/checkout@${checkoutSha}`,
				"        with:",
				"          repository: FitchMultz/.GitHub",
				"",
			].join("\n");
			writeRepoFile(dir.path, workflowPath, workflow);
			const waiver = createWaiver({
				id: "first-party-release-workflow-main-ref",
				rule: "agent-baseline/8-sha-pin-release-callers",
				scope: ".github/workflows",
				expiresOn: undefined,
			});

			writeRepoFile(dir.path, ".fitchhub/standards-record.json", buildStandardsRecord([waiver]));
			const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stderr, /release\.yml:5: Unpinned .*publish\.yml@main/u);
			assert.match(result.stderr, /release\.yml:8: Unpinned .*attest\.yml@main/u);
			assert.match(result.stderr, /release\.yml:10: Unpinned .*resolve-hosts\.yml@main/u);
			const message =
				"Shared automation with.ref must use the reviewed SHA or a resolved automation-ref.";
			assert.deepEqual(
				result.stderr.trim().split("\n").slice(3),
				[17, 18].map((line) => `${workflowPath}:${line}: ${message}`),
			);
		});

		await it("requires shared actions, reusable workflows, and checkouts to use the same SHA across files", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-shared-pins-"));
			const expected = "a".repeat(40);
			const different = "b".repeat(40);
			const checkoutSha = "c".repeat(40);
			writeRepoFile(
				dir.path,
				".github/workflows/release.yml",
				`jobs:\n  publish:\n    uses: fitchmultz/.github/.github/workflows/publish.yml@${expected}\n`,
			);
			writeRepoFile(
				dir.path,
				".github/workflows/smoke.yml",
				[
					"jobs:",
					"  smoke:",
					"    runs-on: ubuntu-26.04",
					"    steps:",
					`      - uses: actions/checkout@${checkoutSha}`,
					`      - uses: Fitchmultz/.github/.github/actions/setup@${different}`,
					`      - uses: actions/checkout@${checkoutSha}`,
					"        with:",
					"          repository: ' FitchMultz/.GitHub '",
					`          REF: ${different}`,
					"  candidate:",
					"    uses: ./.github/workflows/release-qualification.yml",
					"    with:",
					`      AUTOMATION-REF: ${different}`,
					"",
				].join("\n"),
			);
			const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 1, result.stderr);
			const message = `Shared automation pin ${different} must match ${expected} at .github/workflows/release.yml:3.`;
			assert.deepEqual(
				result.stderr.trim().split("\n"),
				[6, 10, 14].map((line) => `.github/workflows/smoke.yml:${line}: ${message}`),
			);
		});

		await it("allows a floating baseline check only with explicit read-only permissions and no secrets or OIDC", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-baseline-ref-"));
			const workflowPath = ".github/workflows/baseline.yml";
			const caller = "uses: fitchmultz/.github/.github/workflows/baseline.yml@main";
			writeRepoFile(
				dir.path,
				workflowPath,
				[
					"jobs:",
					"  read-only:",
					"    permissions: { contents: read }",
					`    ${caller}`,
					"  implicit:",
					`    ${caller}`,
					"  empty:",
					"    permissions: {}",
					`    ${caller}`,
					"  secrets:",
					"    permissions: read-all",
					"    secrets: inherit",
					`    ${caller}`,
					"  oidc:",
					"    permissions: { id-token: write }",
					`    ${caller}`,
					"",
				].join("\n"),
			);
			const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 1, result.stderr);
			assert.deepEqual(
				result.stderr
					.trim()
					.split("\n")
					.map((finding) => finding.split(": ", 1)[0]),
				[`${workflowPath}:6`, `${workflowPath}:13`, `${workflowPath}:16`],
			);
		});

		await it("rejects unpinned actions, unpinned containers, conflicting cross-OS runs-on, unsafe npm installs, and YAML/shell obfuscations", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-fail-"));
			const cases: readonly {
				readonly file: string;
				readonly yaml: string;
				readonly pattern: RegExp;
			}[] = [
				{
					file: "unpinned-action.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - uses: actions/checkout@v7\n",
					pattern: /Unpinned "uses: actions\/checkout@v7"/u,
				},
				{
					file: "quoted-uses.yml",
					yaml: 'jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - "uses": actions/checkout@v7\n',
					pattern: /Unpinned "uses: actions\/checkout@v7"/u,
				},
				{
					file: "flow-uses.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - { uses: actions/checkout@v7 }\n",
					pattern: /Unpinned "uses: actions\/checkout@v7"/u,
				},
				{
					file: "folded-uses.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - uses: >-\n          actions/checkout@v7\n",
					pattern: /Unpinned "uses: actions\/checkout@v7"/u,
				},
				{
					file: "unpinned-container.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    container: node:24-slim\n",
					pattern: /Unpinned "container: node:24-slim"/u,
				},
				{
					file: "unpinned-service.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    services:\n      db: { image: postgres:18 }\n",
					pattern: /Unpinned "image: postgres:18"/u,
				},
				{
					file: "unpinned-docker-action.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - uses: docker://alpine:3\n",
					pattern: /Unpinned Docker action "uses: docker:\/\/alpine:3"/u,
				},
				{
					file: "cross-os-runs-on.yml",
					yaml: "jobs:\n  test:\n    runs-on: [ubuntu-26.04, macos-latest]\n",
					pattern: /Conflicting OS families \(linux, macos\)/u,
				},
				{
					file: "multiline-flow-runs-on.yml",
					yaml: "jobs:\n  test:\n    runs-on: [\n      ubuntu-26.04,\n      macos-latest,\n    ]\n",
					pattern: /Conflicting OS families \(linux, macos\)/u,
				},
				{
					file: "npm-ci-unsafe.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: npm ci\n",
					pattern: /"npm ci" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-ci-ignore-scripts-false.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: npm ci --ignore-scripts false\n",
					pattern: /"npm ci" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-clean-install.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: npm clean-install\n",
					pattern: /"npm clean-install" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-omit-dev-ci.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: npm --omit dev ci\n",
					pattern: /"npm ci" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-folded-run.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: >-\n          npm\n          ci\n",
					pattern: /"npm ci" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-command-substitution.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: $(npm ci)\n",
					pattern: /"npm ci" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-bash-c.yml",
					yaml: 'jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: bash -c "npm ci"\n',
					pattern: /"npm ci" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "npm-global-unsafe.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: npm install --global npm@12\n",
					pattern: /"npm install" in workflow run block must include "--ignore-scripts"/u,
				},
				{
					file: "agent-browser-global-unsafe.yml",
					yaml: "jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: npm install --global agent-browser@0.45.1\n",
					pattern: /"npm install" in workflow run block must include "--ignore-scripts"/u,
				},
			];

			for (const entry of cases) {
				const relPath = join(".github", "workflows", entry.file);
				writeRepoFile(dir.path, relPath, entry.yaml);
				const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path, relPath], dir.path);
				assert.equal(result.status, 1, `expected failure for ${entry.file}`);
				assert.match(result.stderr, entry.pattern);
			}
		});

		await it("keeps redirections out of argv and scans expanded or executed heredoc content", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-redirections-"));
			const relPath = ".github/workflows/ci.yml";
			const safe = [
				"case mode in mode) env MODE=test timeout 10 command npm ci --ignore-scripts ;; esac",
				"printf '%s' <(npm ci --ignore-scripts)",
				"bash -c \"printf '%s' '\\$(npm ci)'\"",
				"cat <<'EOF'\nnpm ci\n$(npm ci)\nEOF",
				"cat <<EOF\nnpm ci\nEOF",
				"cat <<- 'EOF'\n\tnpm ci\n\tEOF",
				"cat <<'EOF'\nnpm ci\nEOF",
				'cat <<"EOF"\n`npm ci`\nEOF',
				"cat <<\\EOF\n$(npm ci)\nEOF",
				"cat >/dev/null 3<<EOF <<-'END'\nnpm ci\nEOF\n\t$(npm ci)\n\tEND",
				"cat <<EOF\n\\$(npm ci)\n\\`npm ci\\`\nEOF",
				"cat <<EOF\njoined \\\nEOF\nnpm ci\nEOF",
				"echo $(cat <<'EOF'\n)\nnpm ci\nEOF\n)",
				"(cat <<EOF)\nnpm ci\nEOF",
				"npm --ignore-scripts > install.log ci 2>&1",
				"npm install --global --ignore-scripts agent-browser@0.45.1 >install.log 2>&1",
				"bash -s <<'EOF'\nnpm ci --ignore-scripts\nEOF",
				"bash script.sh <<'EOF'\nnpm ci\nEOF",
				"bash -sc 'printf data' <<'EOF'\nnpm ci\nEOF",
				"bash 3<<'EOF'\nnpm ci\nEOF",
				"bash <<'EOF' </dev/null\nnpm ci\nEOF",
				"bash <<'EOF' <<< 'printf data'\nnpm ci\nEOF",
				"cat <<'DATA'; bash <<'SCRIPT'\nnpm ci\nDATA\nnpm ci --ignore-scripts\nSCRIPT",
				"bash <<'IGNORED' <<'SCRIPT'\nnpm ci\nIGNORED\nnpm ci --ignore-scripts\nSCRIPT",
				'bash <<EOF\necho "\\\\\\$(npm ci)"\nEOF',
			];
			const unsafe = [
				"case mode in mode) env MODE=test timeout 10 command npm ci ;; esac",
				"printf '%s' <(npm ci)",
				"$'n\\x70m' ci",
				'bash -c "echo $(npm ci)"',
				"bash -s <<'EOF'\nnpm ci\nEOF",
				"sh <<'EOF'\nnpm ci\nEOF",
				"sh -eu <<'EOF'\nnpm ci\nEOF",
				"bash <<< 'npm ci'",
				"0<<-'EOF' bash -es -- arg\n\tnpm ci\n\tEOF",
				"cat <<'DATA'; bash 0<<< 'npm ci'\ntext\nDATA",
				"(bash <<'EOF')\nnpm ci\nEOF",
				"bash <<EOF\necho $(npm ci)\nEOF",
				"bash <<EOF\necho \\$(npm ci)\nEOF",
				"bash <<EOF\necho `npm ci`\nEOF",
				"bash <<EOF\necho \\`npm ci\\`\nEOF",
				"bash <<< echo\\ $(npm ci)",
				'bash <<< "echo $(npm ci)"',
				'bash <<< "echo \\$(npm ci)"',
				"bash <<< 'echo $(npm ci)'",
				">install.log npm ci",
				"> install.log npm ci",
				"2>/dev/null npm ci",
				"2> err.log npm ci",
				"npm ci >install.log 2>&1",
				"npm > --ignore-scripts ci",
				">>out <in 3<>rw >|clobber 0<&3 npm ci &>>combined",
				"&>combined npm 3<<<data ci",
				'echo >"$(npm ci)"',
				"echo >`npm ci`",
				"cat <<EOF\n$(npm ci)\nEOF",
				"cat <<EOF\n`npm ci`\nEOF",
				"cat <<EOF\n'$(npm ci)'\nEOF",
				"cat <<'EOF' <<-END\n$(npm ci)\nEOF\n\t$(npm ci)\n\tEND",
				"cat <<'EOF'\nnpm ci\nEOF\nnpm ci",
				"echo $((1 << 2))\nnpm ci",
			];
			for (const [status, scripts] of [
				[0, safe],
				[1, unsafe],
			] as const) {
				for (const script of scripts) {
					const body = script.replaceAll(/^/gmu, "          ");
					writeRepoFile(
						dir.path,
						relPath,
						`jobs:\n  test:\n    runs-on: ubuntu-26.04\n    steps:\n      - run: |\n${body}\n`,
					);
					const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path, relPath], dir.path);
					assert.equal(result.status, status, `${script}\n${result.stderr}`);
					if (status === 1) {
						const findings = result.stderr.trim().split("\n");
						assert.equal(findings.length, 1, `${script}\n${result.stderr}`);
						assert.match(findings[0] ?? "", /"npm ci" in workflow run block/u, script);
					} else {
						assert.equal(result.stderr, "", script);
					}
				}
			}
		});

		await it("uses step and job shell overrides before workflow defaults and resolves wrapped interpreters", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-shell-"));
			const workflowPath = ".github/workflows/ci.yml";
			const workflow = [
				"defaults: { run: { shell: python } }",
				"jobs:",
				"  python:",
				"    runs-on: ubuntu-latest",
				"    steps:",
				'      - run: print("$(npm ci)")',
				"      - shell: bash",
				"        run: npm ci",
				"  bash:",
				"    runs-on: ubuntu-latest",
				"    defaults: { run: { shell: bash } }",
				"    steps:",
				"      - run: npm ci",
				"      - shell: python",
				'        run: print("$(npm ci)")',
				"      - shell: /usr/bin/env bash {0}",
				"        run: npm ci",
				"      - shell: /usr/bin/env node {0}",
				"        run: |",
				"          /*",
				"          npm ci",
				"          */",
				"",
			].join("\n");
			writeRepoFile(dir.path, workflowPath, workflow);

			const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 1);
			assert.deepEqual(
				result.stderr
					.trim()
					.split("\n")
					.map((finding) => finding.split(": ", 1)[0]),
				[`${workflowPath}:8`, `${workflowPath}:13`, `${workflowPath}:17`],
			);
		});
	});

	await describe("scripts/check-waivers.mjs", async () => {
		await it("rejects HTTPS forms that URL normalizes but the record schema forbids", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waivers-url-"));
			writeRepoFile(
				dir.path,
				".fitchhub/standards-record.json",
				buildStandardsRecord([]).replace("https://", "https:"),
			);
			const result = runNode(CHECK_WAIVERS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 1);
			assert.match(result.stderr, /standards\[0\]\.url: must be a valid https:/u);
		});

		await it("passes on a valid standards record with --probe when removalCommand exits 1", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waivers-pass-"));
			initGitRepo(dir.path);
			writeRepoFile(dir.path, "src/tracked.ts", "export const ok = true;\n");
			writeRepoFile(
				dir.path,
				".fitchhub/standards-record.json",
				buildStandardsRecord([createWaiver()]),
			);
			stageAll(dir.path);

			const result = runNode(
				CHECK_WAIVERS,
				["--root", dir.path, "--today", "2026-06-01", "--probe"],
				dir.path,
			);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
		});

		await it("rejects expired expiresOn, orphaned scope, stale removalCommand, and broken removalCommand", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waivers-fail-"));
			initGitRepo(dir.path);
			writeRepoFile(dir.path, "src/tracked.ts", "export const ok = true;\n");
			stageAll(dir.path);

			const cases: readonly {
				readonly name: string;
				readonly waiver: Record<string, unknown>;
				readonly pattern: RegExp;
			}[] = [
				{
					name: "expired expiresOn",
					waiver: createWaiver({ expiresOn: "2026-05-31" }),
					pattern: /Waiver W-001 expired on 2026-05-31/u,
				},
				{
					name: "orphaned scope",
					waiver: createWaiver({ scope: "src/missing.ts" }),
					pattern: /Waiver W-001 is stale\/orphaned: scope "src\/missing\.ts"/u,
				},
				{
					name: "stale removalCommand (exit 0)",
					waiver: createWaiver({ removalCommand: "exit 0" }),
					pattern: /Waiver W-001 is stale: removalCommand exited 0/u,
				},
				{
					name: "broken removalCommand (exit 2)",
					waiver: createWaiver({ removalCommand: "exit 2" }),
					pattern: /Waiver W-001: broken removalCommand exited 2/u,
				},
			];

			for (const entry of cases) {
				writeRepoFile(
					dir.path,
					".fitchhub/standards-record.json",
					buildStandardsRecord([entry.waiver]),
				);
				const result = runNode(
					CHECK_WAIVERS,
					["--root", dir.path, "--today", "2026-06-01", "--probe"],
					dir.path,
				);
				assert.equal(result.status, 1, `expected failure for ${entry.name}`);
				assert.match(result.stderr, entry.pattern);
			}
		});

		await it("validates v1.9 decision metadata, program field, signal probes, and exact workflow-pin scopes", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waivers-v19-"));
			initGitRepo(dir.path);
			writeRepoFile(dir.path, "scripts/gen.mjs", "export const ok = true;\n");
			writeRepoFile(dir.path, ".github/workflows/release.yml", "name: Release\n");
			writeRepoFile(dir.path, ".github/workflows/deploy.yaml", "name: Deploy\n");
			stageAll(dir.path);

			const validWaivers: readonly Record<string, unknown>[] = [
				createWaiver({
					id: "W-DECISION",
					scope: "scripts/gen.mjs",
					decisionRef: "PAB-233",
					decidedBy: "standards-delegate",
					program: "generated-consumer",
				}),
				createWaiver({
					id: "W-PIN-YML",
					rule: "agent-baseline/workflow-pin",
					scope: ".github/workflows/release.yml",
					decisionRef: "https://example.invalid/decisions/1",
				}),
				createWaiver({
					id: "W-PIN-YAML",
					rule: "agent-baseline/workflow-pin",
					scope: ".github/workflows/deploy.yaml",
				}),
			];
			writeRepoFile(
				dir.path,
				".fitchhub/standards-record.json",
				buildStandardsRecord(validWaivers),
			);

			const passResult = runNode(
				CHECK_WAIVERS,
				["--root", dir.path, "--today", "2026-06-01", "--probe"],
				dir.path,
			);
			assert.equal(passResult.status, 0, passResult.stderr);
			assert.equal(passResult.stderr, "");

			const exactWorkflowPattern =
				/waivers\[0\]\.scope: agent-baseline\/workflow-pin requires an exact \.github\/workflows\/<filename>\.yml or \.yaml path\./u;
			const failCases: readonly {
				readonly name: string;
				readonly waiver: Record<string, unknown>;
				readonly pattern: RegExp;
			}[] = [
				{
					name: "decidedBy without decisionRef",
					waiver: createWaiver({ scope: "scripts/gen.mjs", decidedBy: "standards-delegate" }),
					pattern: /waivers\[0\]\.decisionRef: required when decidedBy is present\./u,
				},
				{
					name: "blank decisionRef",
					waiver: createWaiver({ scope: "scripts/gen.mjs", decisionRef: "   " }),
					pattern: /waivers\[0\]\.decisionRef: must be a non-empty string\./u,
				},
				{
					name: "blank decidedBy",
					waiver: createWaiver({ scope: "scripts/gen.mjs", decisionRef: "PAB-233", decidedBy: "" }),
					pattern: /waivers\[0\]\.decidedBy: must be a non-empty string\./u,
				},
				{
					name: "blank program",
					waiver: createWaiver({ scope: "scripts/gen.mjs", program: " " }),
					pattern: /waivers\[0\]\.program: must be a non-empty string\./u,
				},
				{
					name: "workflow-pin directory scope",
					waiver: createWaiver({
						rule: "agent-baseline/workflow-pin",
						scope: ".github/workflows",
					}),
					pattern: exactWorkflowPattern,
				},
				{
					name: "workflow-pin nested path",
					waiver: createWaiver({
						rule: "agent-baseline/workflow-pin",
						scope: ".github/workflows/sub/release.yml",
					}),
					pattern: exactWorkflowPattern,
				},
				{
					name: "workflow-pin non-workflow path",
					waiver: createWaiver({
						rule: "agent-baseline/workflow-pin",
						scope: "scripts/gen.mjs",
					}),
					pattern: exactWorkflowPattern,
				},
				{
					name: "workflow-pin untracked workflow file",
					waiver: createWaiver({
						rule: "agent-baseline/workflow-pin",
						scope: ".github/workflows/missing.yml",
					}),
					pattern:
						/Waiver W-001 is stale\/orphaned: scope "\.github\/workflows\/missing\.yml" is not a Git-tracked workflow file\./u,
				},
				{
					name: "signal-terminated removalCommand",
					waiver: createWaiver({ scope: "scripts/gen.mjs", removalCommand: "kill -TERM $$" }),
					pattern: /Waiver W-001: broken removalCommand was terminated by SIGTERM/u,
				},
			];

			for (const entry of failCases) {
				writeRepoFile(
					dir.path,
					".fitchhub/standards-record.json",
					buildStandardsRecord([entry.waiver]),
				);
				const result = runNode(
					CHECK_WAIVERS,
					["--root", dir.path, "--today", "2026-06-01", "--probe"],
					dir.path,
				);
				assert.equal(result.status, 1, `expected failure for ${entry.name}`);
				assert.match(result.stderr, entry.pattern);
			}
		});
	});

	await describe("scripts/check-size.sh", async () => {
		await it("passes on normal files, rejects a production .ts file over 1,000 lines, and honors a finite sizeOverrides entry", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-gate-"));
			initGitRepo(dir.path);
			writeRepoFile(dir.path, "src/normal.ts", "export const value = 1;\n");
			stageAll(dir.path);

			const normalPass = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
			assert.equal(normalPass.status, 0, normalPass.stderr);
			assert.equal(normalPass.stderr, "");

			writeRepoFile(dir.path, "src/oversized.ts", "// line\n".repeat(1001));
			stageAll(dir.path);

			const oversizedFail = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
			assert.equal(oversizedFail.status, 1);
			assert.match(oversizedFail.stderr, /src\/oversized\.ts:.*1001 lines \(limit 1000\)/u);

			writeRepoFile(
				dir.path,
				".fitchhub/standards-record.json",
				buildStandardsRecord(
					[],
					[
						{
							path: "src/oversized.ts",
							maxBytes: 49152,
							maxLines: 1050,
							reason: "Finite override for test fixture",
						},
					],
				),
			);
			stageAll(dir.path);

			const overridePass = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
			assert.equal(overridePass.status, 0, overridePass.stderr);
			assert.equal(overridePass.stderr, "");

			writeRepoFile(dir.path, "src/oversized.ts", "// line\n".repeat(1051));
			const overrideExceeded = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
			assert.equal(overrideExceeded.status, 1);
			assert.match(overrideExceeded.stderr, /src\/oversized\.ts:.*1051 lines \(limit 1050\)/u);
		});

		await it("matches truthy Git attribute exemptions case-insensitively and still rejects non-exempt files", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-attrs-"));
			initGitRepo(dir.path);
			const bigSource = "// line\n".repeat(1001);
			writeRepoFile(
				dir.path,
				".gitattributes",
				[
					"gen/a.ts linguist-generated=tRuE",
					"vendor/b.ts linguist-vendored=yEs",
					"tables/c.ts size-exempt=tAbLe",
					"tables/d.ts size-exempt=sEt",
					"src/not-exempt.ts size-exempt=false",
					"",
				].join("\n"),
			);
			writeRepoFile(dir.path, "gen/a.ts", bigSource);
			writeRepoFile(dir.path, "vendor/b.ts", bigSource);
			writeRepoFile(dir.path, "tables/c.ts", bigSource);
			writeRepoFile(dir.path, "tables/d.ts", bigSource);
			stageAll(dir.path);

			const exemptPass = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
			assert.equal(exemptPass.status, 0, exemptPass.stderr);
			assert.equal(exemptPass.stderr, "");

			writeRepoFile(dir.path, "src/not-exempt.ts", bigSource);
			stageAll(dir.path);

			const falseAttrFail = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
			assert.equal(falseAttrFail.status, 1);
			assert.match(falseAttrFail.stderr, /src\/not-exempt\.ts:.*1001 lines \(limit 1000\)/u);
		});

		await it("fails on unreadable non-exempt files while ignoring symlinks, exempt files, and empty extensionless files", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-unreadable-"));
			initGitRepo(dir.path);
			writeRepoFile(dir.path, ".gitattributes", "gen/exempt.ts linguist-generated=yEs\n");
			writeRepoFile(dir.path, "gen/exempt.ts", "export const exempt = true;\n");
			writeRepoFile(dir.path, "src/source.ts", "export const ok = true;\n");
			writeRepoFile(dir.path, "bin/empty-file", "");
			writeRepoFile(dir.path, "bin/tool", "#!/usr/bin/env sh\necho hi\n");
			symlinkSync("../gen/exempt.ts", join(dir.path, "src/link.ts"));
			stageAll(dir.path);

			const exemptPath = join(dir.path, "gen/exempt.ts");
			const sourcePath = join(dir.path, "src/source.ts");
			const toolPath = join(dir.path, "bin/tool");

			try {
				chmodSync(exemptPath, 0o000);
				const exemptAndSymlinkPass = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
				assert.equal(exemptAndSymlinkPass.status, 0, exemptAndSymlinkPass.stderr);
				assert.equal(exemptAndSymlinkPass.stderr, "");

				chmodSync(sourcePath, 0o000);
				const unreadableSourceFail = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
				assert.equal(unreadableSourceFail.status, 1);
				assert.notEqual(unreadableSourceFail.stderr.trim(), "");
				chmodSync(sourcePath, 0o644);

				chmodSync(toolPath, 0o000);
				const unreadableShebangFail = runCommand("sh", [CHECK_SIZE, "--root", dir.path], dir.path);
				assert.equal(unreadableShebangFail.status, 1);
				assert.notEqual(unreadableShebangFail.stderr.trim(), "");
			} finally {
				chmodSync(exemptPath, 0o644);
				chmodSync(sourcePath, 0o644);
				chmodSync(toolPath, 0o644);
			}
		});
	});
});
