import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob, relative, resolve } from "node:path";
import { test } from "node:test";
import { expectRecord, parseJsonRecord } from "../helpers.js";

const root = resolve(import.meta.dirname, "../..");

await test("the browser CLI stays external and the SDK peers are tested at one revision", () => {
	const pkg = parseJsonRecord(readFileSync(join(root, "package.json"), "utf8"));
	const dev = expectRecord(pkg["devDependencies"]);
	const peers = expectRecord(pkg["peerDependencies"]);
	assert.ok(!("agent-browser" in dev || "agent-browser" in peers));
	const host = dev["@earendil-works/pi-coding-agent"];
	assert.ok(typeof host === "string");
	for (const peer of ["pi-ai", "pi-tui"]) {
		assert.equal(dev[`@earendil-works/${peer}`], host);
	}
});

await test("every source file reaches lint and type checking, and every test has a CI lane", () => {
	const run = (command: string, ...args: string[]) =>
		execFileSync(command, args, { cwd: root, encoding: "utf8" });
	const sources = run("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
		.split("\0")
		.filter(
			(path) =>
				/\.[cm]?[jt]sx?$/u.test(path) && !path.startsWith("dist/") && existsSync(join(root, path)),
		);
	for (const [tool, ...args] of [
		["oxlint", "--debug=files", "."],
		["tsc", "--listFilesOnly", "--noEmit"],
	] as const) {
		const covered = new Set(
			run(join(root, "node_modules/.bin", tool), ...args)
				.trim()
				.split(/\r?\n/u)
				.map((path) => relative(root, resolve(root, path)).replaceAll("\\", "/")),
		);
		assert.deepEqual(
			sources.filter((path) => !covered.has(path)),
			[],
			`Sources missed by ${tool}`,
		);
	}
	for (const path of sources.filter((file) => file.endsWith(".test.ts"))) {
		assert.ok(matchesGlob(path, "test/{unit,host,real}/*.test.ts"), `No CI lane for ${path}`);
	}
});
