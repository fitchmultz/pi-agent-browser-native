import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url));
const RECORD = ".fitchhub/standards-record.json";
const SOURCE = "src/tracked.ts";
const WORKFLOW = ".github/workflows/release.yml";
const BIG_SOURCE = "// line\n".repeat(1001);
const STANDARD = {
	slug: "agent-baseline",
	version: "v1.9",
	url: "https://fitchhub.com/standards/agent-baseline/v1.9.md",
};
const WAIVER = {
	id: "W-001",
	rule: "example/rule",
	scope: SOURCE,
	approvedBy: "mitch",
	approvedAt: "2026-01-01",
	reason: "Temporary waiver for test coverage",
	compensatingCheck: "unit test",
	expiresOn: "2026-12-31",
	removalCommand: "exit 1",
};

function write(root: string, path: string, content: string): void {
	const target = join(root, path);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, content);
}

function run(root: string, command: string, args: readonly string[], status: number): string {
	const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
	assert.ifError(result.error);
	assert.equal(result.status, status, result.stderr);
	return result.stderr;
}

function initGit(root: string, tracked: Readonly<Record<string, string>> = {}): void {
	run(root, "git", ["init", "--quiet"], 0);
	for (const [path, content] of Object.entries(tracked)) {
		write(root, path, content);
	}
	const files = Object.keys(tracked);
	if (files.length > 0) {
		run(
			root,
			"git",
			["--git-dir", join(root, ".git"), "--work-tree", root, "add", "--", ...files],
			0,
		);
	}
}

function checkWaivers(root: string, record: unknown, status: number): string {
	write(root, RECORD, JSON.stringify(record));
	return run(
		root,
		process.execPath,
		[join(SCRIPTS, "check-waivers.mjs"), "--root", root, "--today", "2026-06-01", "--probe"],
		status,
	);
}

function checkSize(root: string, status: number): string {
	return run(root, "sh", [join(SCRIPTS, "check-size.sh"), "--root", root], status);
}

await it("rejects URL spellings that normalize to HTTPS but lack the required scheme delimiter", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waiver-url-"));
	const errors = checkWaivers(
		dir.path,
		{
			standards: [{ ...STANDARD, url: STANDARD.url.replace("https://", "https:") }],
			waivers: [],
		},
		1,
	);
	assert.match(errors, /standards\[0\]\.url: must be a valid https:\/\//u);
});

await it("accepts an active waiver with a passing probe, decision metadata, and an exact tracked workflow scope", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waiver-valid-"));
	initGit(dir.path, { [WORKFLOW]: "name: Release\n" });
	assert.equal(
		checkWaivers(
			dir.path,
			{
				standards: [STANDARD],
				waivers: [
					{
						...WAIVER,
						rule: "agent-baseline/workflow-pin",
						scope: WORKFLOW,
						expiresOn: "2026-06-01",
						decisionRef: "PAB-233",
						decidedBy: "standards-delegate",
						program: "release-automation",
					},
				],
			},
			0,
		),
		"",
	);
});

await it("rejects expired or orphaned waivers and distinguishes stale, failed, and signaled probes", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waiver-lifecycle-"));
	initGit(dir.path, { [SOURCE]: "export const ok = true;\n" });
	const cases = [
		["expired", { expiresOn: "2026-05-31" }, /Waiver expired expired on 2026-05-31/u],
		["orphan", { scope: "src/missing.ts" }, /Waiver orphan is stale\/orphaned/u],
		["stale", { removalCommand: "exit 0" }, /Waiver stale is stale: removalCommand exited 0/u],
		["failed", { removalCommand: "exit 2" }, /Waiver failed: broken removalCommand exited 2/u],
		[
			"signal",
			{ removalCommand: "kill -TERM $$" },
			/Waiver signal: broken removalCommand was terminated by SIGTERM/u,
		],
	] as const;
	const errors = checkWaivers(
		dir.path,
		{
			standards: [STANDARD],
			waivers: cases.map(([id, fields]) => ({ ...WAIVER, id, ...fields })),
		},
		1,
	);
	for (const [, , pattern] of cases) {
		assert.match(errors, pattern);
	}
});

await it("rejects incomplete decision metadata, blank program, and nonexact or untracked workflow scopes", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-waiver-schema-"));
	initGit(dir.path, { [WORKFLOW]: "name: Release\n" });
	write(dir.path, ".github/workflows/untracked.yaml", "name: Untracked\n");
	const pin = { ...WAIVER, rule: "agent-baseline/workflow-pin", scope: WORKFLOW };
	const errors = checkWaivers(
		dir.path,
		{
			standards: [STANDARD],
			waivers: [
				{ ...pin, id: "missing-decision", decidedBy: "standards-delegate", program: " " },
				{ ...pin, id: "directory", scope: ".github/workflows" },
				{ ...pin, id: "untracked", scope: ".github/workflows/untracked.yaml" },
			],
		},
		1,
	);
	assert.match(errors, /decisionRef: required when decidedBy is present/u);
	assert.match(errors, /program: must be a non-empty string/u);
	assert.match(errors, /workflow-pin requires an exact \.github\/workflows\//u);
	assert.match(errors, /untracked\.yaml" is not a Git-tracked workflow file/u);
});

await it("applies the production line limit and enforces a finite override for the named file", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-limit-"));
	initGit(dir.path);
	write(dir.path, SOURCE, BIG_SOURCE);
	assert.match(checkSize(dir.path, 1), /src\/tracked\.ts:.*1001 lines \(limit 1000\)/u);

	write(
		dir.path,
		RECORD,
		JSON.stringify({
			standards: [STANDARD],
			waivers: [],
			sizeOverrides: [
				{ path: SOURCE, maxBytes: 49152, maxLines: 1050, reason: "Finite test override" },
			],
		}),
	);
	assert.equal(checkSize(dir.path, 0), "");

	write(dir.path, SOURCE, "// line\n".repeat(1051));
	assert.match(checkSize(dir.path, 1), /src\/tracked\.ts:.*1051 lines \(limit 1050\)/u);
});

await it("honors generated, vendored, and table Git attributes but rejects a false exemption", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-attrs-"));
	initGit(dir.path);
	const attrs = [
		["gen/a.ts", "linguist-generated=tRuE"],
		["vendor/b.ts", "linguist-vendored=yEs"],
		["tables/c.ts", "size-exempt=tAbLe"],
		[SOURCE, "size-exempt=false"],
	] as const;
	write(
		dir.path,
		".gitattributes",
		`${attrs.map(([path, attr]) => `${path} ${attr}`).join("\n")}\n`,
	);
	for (const [path] of attrs) {
		write(dir.path, path, BIG_SOURCE);
	}
	assert.match(
		checkSize(dir.path, 1).trim(),
		/^src\/tracked\.ts: [^\n]*1001 lines \(limit 1000\)$/u,
	);
});

await it("ignores symlinks, unreadable exempt files, and empty extensionless files", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-exempt-"));
	initGit(dir.path);
	write(dir.path, ".gitattributes", "exempt.ts linguist-generated=yEs\n");
	write(dir.path, "exempt.ts", BIG_SOURCE);
	write(dir.path, "empty", "");
	symlinkSync("exempt.ts", join(dir.path, "link.ts"));
	chmodSync(join(dir.path, "exempt.ts"), 0o000);
	assert.equal(checkSize(dir.path, 0), "");
});

for (const [path, content] of [
	["src/source.ts", "export const value = 1;\n"],
	["bin/tool", "#!/bin/sh\necho hi\n"],
] as const) {
	await it(`reports unreadable non-exempt file ${path}`, () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-size-unreadable-"));
		initGit(dir.path);
		write(dir.path, path, content);
		chmodSync(join(dir.path, path), 0o000);
		assert.ok(checkSize(dir.path, 1).includes(path));
	});
}
