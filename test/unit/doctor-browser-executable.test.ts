import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { checkAgentBrowser, checkBrowserBinary } from "../../scripts/doctor.mjs";

import { writeWindowsExecutable } from "../windows-executable-fixture.js";

function configFixture(cwd: string, platform: NodeJS.Platform = "linux") {
	const global = join(cwd, "global.json");
	const project = join(cwd, ".pi", "config", "pi-agent-browser-native", "config.json");
	mkdirSync(dirname(project), { recursive: true });
	const env = { PATH: "", PI_AGENT_BROWSER_GLOBAL_CONFIG: global, PI_AGENT_BROWSER_CONFIG: "" };
	return {
		global,
		project,
		check: (overrides: NodeJS.ProcessEnv = {}) => {
			const lines: string[] = [];
			const ok = checkBrowserBinary({
				cwd,
				platform,
				env: { ...env, ...overrides },
				log: (line) => lines.push(line),
			});
			return { ok, output: lines.join("\n") };
		},
	};
}

function executable(dir: string, name: string, body = "exit 0", mode = 0o700): string {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode });
	return path;
}

function writeConfig(file: string, executablePath: unknown): void {
	writeFileSync(file, JSON.stringify({ browser: { executablePath } }));
}

function assertExecutable(
	result: { ok: boolean; output: string },
	field: string,
	path: string,
): void {
	assert.equal(result.ok, true, result.output);
	assert.ok(result.output.includes(`${field} set: ${path}`), result.output);
}

await it("doctor resolves config precedence and falls back when a browser executable value has the wrong type", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-layers-"));
	const { global, project, check } = configFixture(dir.path);
	const explicit = join(dir.path, "explicit.json");
	const globalBrowser = executable(dir.path, "global-browser");
	const projectBrowser = executable(dir.path, "project-browser");
	const explicitBrowser = executable(dir.path, "explicit-browser");
	writeConfig(global, globalBrowser);
	writeConfig(project, projectBrowser);
	writeConfig(explicit, explicitBrowser);

	assertExecutable(check(), "browser.executablePath", projectBrowser);
	assertExecutable(
		check({ PI_AGENT_BROWSER_CONFIG: explicit }),
		"browser.executablePath",
		explicitBrowser,
	);
	assertExecutable(
		check({ PI_AGENT_BROWSER_CONFIG: global }),
		"browser.executablePath",
		globalBrowser,
	);

	writeConfig(project, 42);
	assertExecutable(check(), "browser.executablePath", globalBrowser);
	writeFileSync(project, JSON.stringify({ browser: "invalid shape" }));
	assertExecutable(check(), "browser.executablePath", globalBrowser);
});

await it("doctor reports malformed config before falling back and diagnoses a repeated config path once", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-invalid-config-"));
	const { global, project, check } = configFixture(dir.path);
	const browser = executable(dir.path, "valid-browser");
	writeConfig(global, browser);
	for (const [data, reason] of [
		["[]", "expected a JSON object"],
		["{", "invalid JSON"],
	] as const) {
		writeFileSync(project, data);
		const result = check();
		assert.equal(result.ok, false, result.output);
		assert.ok(
			result.output.includes(`Malformed config file ${project} (project): ${reason}`),
			result.output,
		);
	}

	writeConfig(project, browser);
	writeFileSync(global, "{");
	const repeated = check({ PI_AGENT_BROWSER_CONFIG: global });
	assert.equal(repeated.ok, false, repeated.output);
	assert.equal(repeated.output.match(/Malformed config file/gu)?.length, 1, repeated.output);
	assert.ok(repeated.output.includes(global), repeated.output);
});

await it("doctor validates only the effective browser override and identifies the failing source", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-effective-browser-"));
	const { global, check } = configFixture(dir.path);
	const valid = executable(dir.path, "valid");
	const missing = join(dir.path, "missing-browser");

	writeConfig(global, valid);
	assertExecutable(
		check({ AGENT_BROWSER_EXECUTABLE_PATH: missing }),
		"browser.executablePath",
		valid,
	);

	writeConfig(global, missing);
	const brokenConfig = check({ AGENT_BROWSER_EXECUTABLE_PATH: valid });
	assert.equal(brokenConfig.ok, false, brokenConfig.output);
	assert.match(brokenConfig.output, /browser\.executablePath not found/u);

	writeFileSync(global, "{}");
	const brokenEnv = check({ AGENT_BROWSER_EXECUTABLE_PATH: missing });
	assert.equal(brokenEnv.ok, false, brokenEnv.output);
	assert.match(brokenEnv.output, /AGENT_BROWSER_EXECUTABLE_PATH not found/u);
	assertExecutable(
		check({ AGENT_BROWSER_EXECUTABLE_PATH: valid }),
		"AGENT_BROWSER_EXECUTABLE_PATH",
		valid,
	);
});

await it("doctor accepts quoted Windows PE paths and rejects plain text masquerading as an executable", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-pe-"));
	const { global, check } = configFixture(dir.path, "win32");
	const valid = join(dir.path, "browser.exe");
	writeWindowsExecutable(valid);
	const invalid = join(dir.path, "invalid.exe");
	writeFileSync(invalid, "not a PE executable");

	writeConfig(global, valid);
	assertExecutable(
		check({ AGENT_BROWSER_EXECUTABLE_PATH: invalid }),
		"browser.executablePath",
		valid,
	);

	writeConfig(global, invalid);
	const invalidConfig = check({ AGENT_BROWSER_EXECUTABLE_PATH: valid });
	assert.equal(invalidConfig.ok, false, invalidConfig.output);
	assert.match(
		invalidConfig.output,
		/browser\.executablePath is not a valid Windows \.exe executable/u,
	);

	writeFileSync(global, "{}");
	const invalidEnv = check({ AGENT_BROWSER_EXECUTABLE_PATH: invalid });
	assert.equal(invalidEnv.ok, false, invalidEnv.output);
	assert.match(
		invalidEnv.output,
		/AGENT_BROWSER_EXECUTABLE_PATH is not a valid Windows \.exe executable.*falls back to auto-detected/u,
	);
	assertExecutable(
		check({ AGENT_BROWSER_EXECUTABLE_PATH: `"${valid}"` }),
		"AGENT_BROWSER_EXECUTABLE_PATH",
		valid,
	);

	const lines: string[] = [];
	const ok = checkAgentBrowser({
		env: { PATH: "", PI_AGENT_BROWSER_BIN: `"${invalid}"` },
		cwd: dir.path,
		platform: "win32",
		log: (line) => lines.push(line),
	});
	assert.equal(ok, false);
	assert.match(
		lines.join("\n"),
		/PI_AGENT_BROWSER_BIN is not a usable Windows executable:.*falls back to PATH discovery/u,
	);
});

await it(
	"doctor rejects non-executable files and confined Snap wrappers on POSIX",
	{ skip: process.platform === "win32" },
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-posix-"));
		const { global, check } = configFixture(dir.path);
		for (const [path, expected] of [
			[
				executable(dir.path, "not-executable", "exit 0", 0o600),
				/browser\.executablePath is not executable/u,
			],
			[
				executable(dir.path, "snap-brave", "snap run brave"),
				/browser\.executablePath is a confined Snap wrapper/u,
			],
		] as const) {
			writeConfig(global, path);
			const result = check();
			assert.equal(result.ok, false, result.output);
			assert.match(result.output, expected);
		}
	},
);

await it(
	"doctor does not auto-detect a browser through a relative PATH entry",
	{ skip: process.platform === "win32" },
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-relative-browser-"));
		const { check } = configFixture(dir.path);
		const bin = join(dir.path, "bin");
		mkdirSync(bin);
		const browser = executable(bin, "brave-browser");
		const absolute = check({ PATH: bin });
		assert.equal(absolute.ok, true, absolute.output);
		assert.ok(absolute.output.includes(browser), absolute.output);
		const relative = check({ PATH: "bin" });
		assert.equal(relative.ok, true, relative.output);
		assert.ok(!relative.output.includes(browser), relative.output);
	},
);
