import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
			"no-debugger": "error",
		},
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

function readOptionalString(record: object, key: string): string {
	if (!(key in record)) {
		return "";
	}
	const value: unknown = Reflect.get(record, key);
	return typeof value === "string" ? value : "";
}

function parseOxlintDiagnostics(stdout: string): readonly OxlintDiagnostic[] {
	const parsed: unknown = JSON.parse(stdout);
	assert.ok(typeof parsed === "object" && parsed !== null && "diagnostics" in parsed);
	const rawDiagnostics: unknown = Reflect.get(parsed, "diagnostics");
	assert.ok(Array.isArray(rawDiagnostics));
	const diagnostics: OxlintDiagnostic[] = [];
	for (const rawEntry of rawDiagnostics) {
		const entry: unknown = rawEntry;
		assert.ok(typeof entry === "object" && entry !== null);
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
				version: "v1.8",
				url: "https://fitchhub.com/standards/agent-baseline.md",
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
		await it("passes on documented oxlint-disable-next-line and ignores directive text in strings, templates, JSX text, and regexes", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-directives-pass-"));
			const configPath = writeDirectivesOxlintConfig(dir.path);
			const tsSource = [
				"// oxlint-disable-next-line no-debugger -- allowed in fixture",
				"debugger;",
				'export const strA = "// @ts-ignore";',
				'export const strB = "/* eslint-disable */";',
				"export const tpl = `// eslint-disable-next-line no-console",
				"// @ts-nocheck",
				"/* oxlint-disable */`;",
				'export const regexOk = /[/* eslint\\-disable */]/.test("x");',
				"",
			].join("\n");
			const tsxSource = "export const jsx = <div>/* eslint-disable */</div>;\n";
			writeRepoFile(dir.path, "src/clean.ts", tsSource);
			writeRepoFile(dir.path, "src/clean.tsx", tsxSource);

			const result = runOxlintDirectives(dir.path, configPath, ["src/clean.ts", "src/clean.tsx"]);
			assert.equal(result.status, 0, result.stderr.length > 0 ? result.stderr : result.stdout);
			assert.equal(result.stderr, "");
			assert.deepEqual(parseOxlintDiagnostics(result.stdout), []);
		});

		await it("rejects banned eslint, TypeScript, blanket oxlint, self-disabling, and undocumented oxlint directives", () => {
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
				["ts-nocheck.mjs", "// @ts-nocheck\nexport const a = 1;\n", /Banned @ts-nocheck/u],
				[
					"ts-expect-error.ts",
					"// @ts-expect-error: reason\nexport const a = 1;\n",
					/Banned @ts-expect-error outside/u,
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
					"oxlint-blanket-then-ts-ignore.ts",
					"/* oxlint-disable */\n// @ts-ignore\nexport const a = 1;\n",
					/Use a standalone "\/\/ oxlint-disable-next-line <rules> -- <reason>" comment\./u,
				],
				[
					"oxlint-dash-rule.ts",
					"// oxlint-disable-next-line - -- reason\nexport const a = 1;\n",
					/Name valid rules in oxlint-disable-next-line\./u,
				],
				[
					"oxlint-disable-self.ts",
					"// oxlint-disable-next-line directives/ban-directives -- nope\nexport const a = 1;\n",
					/The directives plugin cannot be disabled\./u,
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
	});

	await describe("scripts/check-workflows.mjs", async () => {
		await it("passes on pinned actions, anchors, env image values, local/first-party workflows, digest docker refs, valid runs-on, and safe npm installs", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-pass-"));
			const validWorkflow = [
				"name: CI",
				"on: push",
				"permissions: { contents: read }",
				"jobs:",
				"  local-call:",
				"    uses: ./local.yml",
				"  reusable:",
				"    uses: fitchmultz/.github/.github/workflows/foo.yml@main",
				"  build:",
				"    runs-on: [self-hosted, Linux, home-linux-isolated]",
				"    env: { image: production }",
				"    steps:",
				"      - &checkout",
				"        uses: actions/checkout@0123456789abcdef0123456789abcdef01234567",
				"      - *checkout",
				"      - uses: docker://img@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
				"      - run: |",
				"          npm ci --ignore-scripts",
				"          npm install --global agent-browser@0.45.0",
				"",
			].join("\n");
			writeRepoFile(dir.path, ".github/workflows/ci.yml", validWorkflow);

			const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
		});

		await it("requires an active waiver for privileged and secret-bearing first-party workflow callers", () => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-workflows-waiver-"));
			const workflowPath = ".github/workflows/release.yml";
			const recordPath = ".fitchhub/standards-record.json";
			const workflow = [
				"permissions: { contents: read }",
				"jobs:",
				"  publish:",
				"    permissions: { contents: write }",
				"    uses: fitchmultz/.github/.github/workflows/publish.yml@main",
				"  attest:",
				"    secrets: inherit",
				"    uses: fitchmultz/.github/.github/workflows/attest.yml@main",
				"",
			].join("\n");
			writeRepoFile(dir.path, workflowPath, workflow);
			const waiver = createWaiver({
				id: "first-party-release-workflow-main-ref",
				rule: "agent-baseline/8-sha-pin-release-callers",
				scope: ".github/workflows",
				expiresOn: undefined,
			});

			for (const waivers of [
				undefined,
				[],
				[{ ...waiver, scope: ".github/workflows/other.yml" }],
				[{ ...waiver, expiresOn: "2026-01-01" }],
				[{ ...waiver, approvedAt: "2999-01-01" }],
				[waiver],
			]) {
				if (waivers !== undefined) {
					writeRepoFile(dir.path, recordPath, buildStandardsRecord(waivers));
				}
				const result = runNode(CHECK_WORKFLOWS, ["--root", dir.path], dir.path);
				if (waivers?.[0] === waiver) {
					assert.equal(result.status, 0, result.stderr);
				} else {
					assert.equal(result.status, 1, result.stderr);
					assert.match(result.stderr, /release\.yml:5: .*first-party-release-workflow-main-ref/u);
					assert.match(result.stderr, /release\.yml:8: .*first-party-release-workflow-main-ref/u);
				}
			}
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
				"npm install --global agent-browser@0.45.0 >install.log 2>&1",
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
	});
});
