import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	checkAgentBrowser,
	checkPi,
	isSupportedNode,
	MINIMUM_AGENT_BROWSER_VERSION,
	MINIMUM_PI_VERSION,
	runDoctor,
} from "../../scripts/doctor.mjs";

const posix = { skip: process.platform === "win32" };

function script(dir: string, name: string, body: string, mode = 0o700): string {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode });
	return path;
}

function diagnose<T>(run: (log: (line: string) => void) => T) {
	const lines: string[] = [];
	const result = run((line) => lines.push(line));
	return { result, output: lines.join("\n") };
}

await it("doctor rejects relative PATH entries when looking up agent-browser", posix, () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-path-"));
	const bin = join(dir.path, "bin");
	mkdirSync(bin);
	script(bin, "agent-browser", `echo 'agent-browser ${MINIMUM_AGENT_BROWSER_VERSION}'`);
	const check = (PATH: string) =>
		diagnose((log) => checkAgentBrowser({ cwd: dir.path, env: { PATH }, log }));
	const relative = check("bin");
	assert.equal(relative.result, false, relative.output);
	assert.match(relative.output, /agent-browser is not installed on PATH/u);
	const absolute = check(bin);
	assert.equal(absolute.result, true, absolute.output);
});

await it(
	"doctor distinguishes missing, inaccessible, failing, and silent agent-browser overrides",
	posix,
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-override-"));
		for (const [path, expected] of [
			[join(dir.path, "missing"), /PI_AGENT_BROWSER_BIN is not usable \(not found\)/u],
			[script(dir.path, "inaccessible", "exit 0", 0o600), /--version failed:/u],
			[script(dir.path, "failing", "echo boom >&2\nexit 3"), /exited with status 3: boom/u],
			[script(dir.path, "silent", "exit 0"), /returned no output/u],
		] as const) {
			const { result, output } = diagnose((log) =>
				checkAgentBrowser({ cwd: dir.path, env: { PATH: "", PI_AGENT_BROWSER_BIN: path }, log }),
			);
			assert.equal(result, false, output);
			assert.match(output, expected);
		}
	},
);

await it(
	"doctor rejects old or malformed agent-browser versions even alongside unrelated numbers",
	posix,
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-agent-version-"));
		for (const [name, versionOutput, expected] of [
			["old", "Chromium 135.0.0.0; agent-browser 0.44.9", /is too old/u],
			["unrelated", "Chromium 135.0.0.0", /unparseable version output/u],
			["four-segment", "agent-browser 0.45.0.1", /unparseable version output/u],
			["missing-separator", "agent-browser 0.45.0abc", /unparseable version output/u],
			[
				"conflicting-labels",
				"agent-browser 0.44.0\\nagent-browser 0.43.0\\n24.22.3",
				/unparseable version output/u,
			],
		] as const) {
			const path = script(dir.path, name, `printf '%b\\n' '${versionOutput}'`);
			const { result, output } = diagnose((log) =>
				checkAgentBrowser({ cwd: dir.path, env: { PATH: "", PI_AGENT_BROWSER_BIN: path }, log }),
			);
			assert.equal(result, false, output);
			assert.match(output, expected);
		}
	},
);

await it(
	"doctor distinguishes missing Pi from a Pi probe that fails or prints no version",
	posix,
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-pi-probe-"));
		const check = () => diagnose((log) => checkPi({ env: { PATH: dir.path }, cwd: dir.path, log }));
		const missing = check();
		assert.equal(missing.result, false, missing.output);
		assert.match(missing.output, /Pi was not found on PATH/u);

		for (const [body, expected] of [
			["echo 'boom detail' >&2\nexit 2", /exited with status 2: boom detail/u],
			["exit 0", /returned no output/u],
		] as const) {
			script(dir.path, "pi", body);
			const { result, output } = check();
			assert.equal(result, false, output);
			assert.match(output, expected);
		}
	},
);

await it("doctor does not mistake a Node banner for the Pi version", posix, () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-pi-version-"));
	for (const [versionOutput, expected] of [
		["24.22.3 (Node)\\n1.8.0", /is below/u],
		["24.22.3\\n1.8.0", /could not be parsed/u],
	] as const) {
		script(dir.path, "pi", `printf '%b\\n' '${versionOutput}'`);
		const { result, output } = diagnose((log) =>
			checkPi({ env: { PATH: dir.path }, cwd: dir.path, log }),
		);
		assert.equal(result, false, output);
		assert.match(output, expected);
	}
});

await it(
	"doctor surfaces broken Windows Pi shims and accepts case-insensitive, padded COMSPEC",
	posix,
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-comspec-"));
		const broken = script(
			dir.path,
			"broken-cmd.exe",
			"echo \"'node' is not recognized as an internal or external command,\" >&2\nexit 1",
		);
		const working = script(dir.path, "working-cmd.exe", `echo '${MINIMUM_PI_VERSION}'`);
		const check = (env: NodeJS.ProcessEnv) =>
			diagnose((log) =>
				checkPi({
					env: { PATH: "C:\\Windows\\System32", ...env },
					cwd: dir.path,
					platform: "win32",
					log,
				}),
			);
		const failure = check({ ComSpec: `  ${broken}  ` });
		assert.equal(failure.result, false, failure.output);
		assert.match(failure.output, /exited with status 1: 'node' is not recognized/u);
		const success = check({ COMSPEC: working });
		assert.equal(success.result, true, success.output);
		assert.match(success.output, /minimum runtime floor/u);
	},
);

await it("doctor enforces the Node 24 and 26 minimums, excludes 25, and rejects invalid versions", () => {
	for (const [version, expected] of [
		["24.22.2", false],
		["24.22.3", true],
		["v24.99.0", true],
		["25.0.0", false],
		["26.13.0", false],
		["26.13.1", true],
		["27.0.0", true],
		["Chromium 135.0.0.0", false],
	] as const) {
		assert.equal(isSupportedNode(version), expected, version);
	}
});

await it("doctor help succeeds without probing a broken setup", () => {
	for (const flag of ["--help", "-h"]) {
		const { result, output } = diagnose((log) =>
			runDoctor({ argv: [flag], nodeVersion: "25.0.0", env: { PATH: "" }, log }),
		);
		assert.equal(result, 0, output);
		assert.match(output, /Usage: pi-agent-browser-doctor/u);
		assert.match(output, />=24\.22\.3 <25 \|\| >=26\.13\.1/u);
		assert.doesNotMatch(output, /setup failures/u);
	}
});

await it("doctor reports success or exits with setup failure when a check fails", posix, () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-run-doctor-"));
	script(dir.path, "agent-browser", `echo 'agent-browser ${MINIMUM_AGENT_BROWSER_VERSION}'`);
	script(dir.path, "pi", `echo '${MINIMUM_PI_VERSION}'`);
	const browser = script(dir.path, "chrome", "exit 0");
	const config = join(dir.path, "config.json");
	writeFileSync(config, JSON.stringify({ browser: { executablePath: browser } }));
	const env = {
		PATH: dir.path,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: config,
		PI_AGENT_BROWSER_CONFIG: "",
	};
	const run = (nodeVersion: string) =>
		diagnose((log) =>
			runDoctor({ argv: [], env, cwd: dir.path, platform: "linux", nodeVersion, log }),
		);
	const success = run("26.13.1");
	assert.equal(success.result, 0, success.output);
	assert.match(success.output, /Doctor checks passed\./u);
	const failure = run("25.0.0");
	assert.equal(failure.result, 1, failure.output);
	assert.match(failure.output, /Node running this doctor is unsupported/u);
	assert.match(failure.output, /Doctor found setup failures\./u);
});
