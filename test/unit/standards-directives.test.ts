import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord } from "../../src/portable/schemas.js";

const OXLINT = fileURLToPath(
	new URL(
		`../../node_modules/.bin/${process.platform === "win32" ? "oxlint.cmd" : "oxlint"}`,
		import.meta.url,
	),
);
const BANNED_TS_COMMENTS = {
	"ts-check": false,
	"ts-expect-error": true,
	"ts-ignore": true,
	"ts-nocheck": true,
};
const CONFIG = {
	plugins: ["eslint", "typescript"],
	jsPlugins: [
		fileURLToPath(new URL("../../scripts/oxlint-directives-plugin.mjs", import.meta.url)),
	],
	categories: { correctness: "off" },
	options: { reportUnusedDisableDirectives: "error", respectEslintDisableDirectives: false },
	rules: {
		"directives/ban-directives": "error",
		"typescript/ban-ts-comment": ["error", BANNED_TS_COMMENTS],
		"no-debugger": "error",
	},
	overrides: [
		{
			files: ["*.test-d.ts"],
			rules: {
				"typescript/ban-ts-comment": [
					"error",
					{ ...BANNED_TS_COMMENTS, "ts-expect-error": "allow-with-description" },
				],
			},
		},
	],
};

function lintSources(sources: Readonly<Record<string, string>>, status: number) {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-directives-"));
	writeFileSync(join(dir.path, ".oxlintrc.json"), JSON.stringify(CONFIG));
	for (const [file, source] of Object.entries(sources)) {
		writeFileSync(join(dir.path, file), source);
	}
	const result = spawnSync(OXLINT, ["--format=json", ...Object.keys(sources)], {
		cwd: dir.path,
		encoding: "utf8",
	});
	assert.ifError(result.error);
	assert.equal(result.status, status, `${result.stderr}${result.stdout}`);
	const parsed: unknown = JSON.parse(result.stdout);
	assert.ok(isRecord(parsed) && Array.isArray(parsed["diagnostics"]));
	return parsed["diagnostics"].map((entry: unknown) => {
		assert.ok(isRecord(entry));
		const { filename, message, code } = entry;
		assert.ok(typeof filename === "string" && typeof message === "string");
		return { filename, message, code };
	});
}

await it("allows documented directives and ignores directive text outside comments", () => {
	assert.deepEqual(
		lintSources(
			{
				"clean.tsx": [
					"// oxlint-disable-next-line no-debugger -- intentional fixture",
					"debugger;",
					'export const string = "// @ts-ignore";',
					"export const template = `/* eslint-disable */\n// @ts-nocheck`;",
					"export const regex = /[/* eslint\\-disable */]/;",
					"export const jsx = <div>/* eslint-disable */</div>;",
				].join("\n"),
				"clean.test-d.ts":
					"// @ts-expect-error: intentional negative type test\nexport const value: string = 1;\n",
			},
			0,
		),
		[],
	);
});

await it("reports banned and malformed comments across source and negative-test files", () => {
	const cases = [
		["eslint.ts", "/* eslint-disable */", /Banned ESLint directive/u],
		["suffixed-ignore.ts", "// @ts-ignoreNow", /Banned @ts-ignore/u],
		["uppercase-nocheck.ts", "/// @TS-NOCHECKK", /Banned @ts-nocheck/u],
		["js-nocheck.mjs", "// @ts-nocheck", /Banned @ts-nocheck/u],
		["multiline-block.ts", "/* text\u2028 /*@ts-ignore */", /Banned @ts-ignore/u],
		["ts-check.ts", "// @ts-check", /Banned @ts-check/u],
		["division.ts", "const of = 2; const n = of / 2; // @ts-ignore", /Banned @ts-ignore/u],
		["jsx.tsx", "export const el = <p>Use ` for code</p>;\n// @ts-ignore", /Banned @ts-ignore/u],
		["expect-error.mjs", "// @ts-expect-error: reason", /Banned @ts-expect-error outside/u],
		["short.test-d.ts", "// @ts-expect-error ab", /description of at least three bytes/u],
		["feff.test-d.ts", "//\ufeff@ts-expect-error: reason", /preceded by U\+FEFF/u],
		["range.ts", "/* oxlint-disable no-debugger */\ndebugger;", /Use a standalone/u],
		["invalid-rule.ts", "// oxlint-disable-next-line a/b/c -- reason", /Name valid rules/u],
		["undocumented.ts", "// oxlint-disable-next-line no-debugger\ndebugger;", /Use a standalone/u],
	] as const;
	const diagnostics = lintSources(
		Object.fromEntries(
			cases.map(([file, comments]) => [file, `${comments}\nexport const a = 1;\n`]),
		),
		1,
	);
	for (const [filename, , message] of cases) {
		assert.ok(
			diagnostics.some(
				(d) =>
					d.filename === filename &&
					d.code === "directives(ban-directives)" &&
					message.test(d.message),
			),
			`Missing directive diagnostic for ${filename}: ${JSON.stringify(diagnostics.filter((d) => d.filename === filename))}`,
		);
	}
});

await it("cannot suppress its own directive policy or the native TypeScript comment rule", () => {
	const sources = {
		"blanket.ts": "/* oxlint-disable */ // oxlint-disable-line\n// @ts-ignore\ndebugger;",
		"self.ts":
			"// oxlint-disable-next-line directives/ban-directives -- hidden\nexport const value = 1;",
		"mutual.ts":
			"/* oxlint-disable directives/ban-directives */ // oxlint-disable-line directives/ban-directives\n// @ts-ignore",
		"typescript-alias.ts":
			"// oxlint-disable-next-line @typescript-eslint/ban-ts-comment -- hidden\n// @ts-ignore",
	};
	const diagnostics = lintSources(sources, 1);
	for (const file of Object.keys(sources)) {
		assert.ok(
			diagnostics.some(
				({ filename, message }) =>
					filename === file && /Disabling directives\/ban-directives is prohibited/u.test(message),
			),
			`Missing unsuppressible diagnostic for ${file}`,
		);
	}
});
