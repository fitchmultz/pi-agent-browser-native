import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	checkAgentBrowser,
	checkBrowserBinary,
	checkPi,
	isSupportedNode,
	MINIMUM_AGENT_BROWSER_VERSION,
	runDoctor,
} from "../../scripts/doctor.mjs";

function browserFixture(dir: string, name: string): string {
	const path = join(dir, name);
	writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	chmodSync(path, 0o755);
	return path;
}

function writeConfig(file: string, value: unknown): void {
	writeFileSync(file, JSON.stringify(value));
}

function makeScript(dir: string, name: string, body: string): string {
	const path = join(dir, name);
	writeFileSync(path, body, { mode: 0o755 });
	chmodSync(path, 0o755);
	return path;
}

function writeWindowsExe(path: string): void {
	const buffer = Buffer.alloc(256);
	buffer.writeUInt16LE(0x5a4d, 0);
	buffer.writeUInt32LE(64, 60);
	buffer.writeUInt32LE(0x00004550, 64);
	buffer.writeUInt16LE(0x8664, 68);
	buffer.writeUInt16LE(1, 70);
	buffer.writeUInt16LE(112, 84);
	buffer.writeUInt16LE(0x0002, 86);
	buffer.writeUInt16LE(0x20b, 88);
	writeFileSync(path, buffer);
}

nodeDescribe("doctor browser executable checks", () => {
	nodeIt(
		"resolves global, project, and explicit config layers and treats invalid values as unset",
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-config-"));
			const globalPath = join(dir.path, "global.json");
			const projectDir = join(dir.path, ".pi", "config", "pi-agent-browser-native");
			mkdirSync(projectDir, { recursive: true });
			const projectPath = join(projectDir, "config.json");
			const explicitPath = join(dir.path, "explicit.json");
			const first = browserFixture(dir.path, "first");
			const second = browserFixture(dir.path, "second");
			const third = browserFixture(dir.path, "third");
			writeConfig(globalPath, { browser: { executablePath: first } });
			writeConfig(projectPath, { browser: { executablePath: second } });
			writeConfig(explicitPath, { browser: { executablePath: third } });
			const clean = {
				PI_AGENT_BROWSER_GLOBAL_CONFIG: globalPath,
				PI_AGENT_BROWSER_CONFIG: "",
			};
			const check = (env: NodeJS.ProcessEnv) => {
				const lines: string[] = [];
				const ok = checkBrowserBinary({
					env,
					cwd: dir.path,
					platform: "linux",
					log: (line) => lines.push(line),
				});
				return { ok, lines: lines.join("\n") };
			};

			const project = check(clean);
			assert.equal(project.ok, true, project.lines);
			assert.ok(project.lines.includes(`browser.executablePath set: ${second}`));

			const explicit = check({ ...clean, PI_AGENT_BROWSER_CONFIG: explicitPath });
			assert.equal(explicit.ok, true, explicit.lines);
			assert.ok(explicit.lines.includes(`browser.executablePath set: ${third}`));

			const explicitGlobal = check({ ...clean, PI_AGENT_BROWSER_CONFIG: globalPath });
			assert.equal(explicitGlobal.ok, true, explicitGlobal.lines);
			assert.ok(explicitGlobal.lines.includes(`browser.executablePath set: ${first}`));

			writeConfig(projectPath, { browser: { executablePath: 42 } });
			const nonString = check(clean);
			assert.equal(nonString.ok, true, nonString.lines);
			assert.ok(nonString.lines.includes(`browser.executablePath set: ${first}`));

			writeConfig(projectPath, { browser: "ignored" });
			const nonObject = check(clean);
			assert.equal(nonObject.ok, true, nonObject.lines);
			assert.ok(nonObject.lines.includes(`browser.executablePath set: ${first}`));

			for (const nonObjectJson of ["null", "[]", "42"]) {
				writeFileSync(projectPath, nonObjectJson);
				const invalidLayer = check(clean);
				assert.equal(invalidLayer.ok, false, invalidLayer.lines);
				assert.match(
					invalidLayer.lines,
					/Malformed config file .*config\.json \(project\): expected a JSON object/u,
				);
			}

			writeFileSync(projectPath, "{");
			const malformed = check(clean);
			assert.equal(malformed.ok, false, malformed.lines);
			assert.match(
				malformed.lines,
				/Malformed config file .*config\.json \(project\): invalid JSON/u,
			);

			writeFileSync(globalPath, "{");
			writeConfig(projectPath, { browser: { executablePath: second } });
			const deduped = check({ ...clean, PI_AGENT_BROWSER_CONFIG: globalPath });
			assert.equal(deduped.ok, false, deduped.lines);
			const malformedMatches = deduped.lines.match(/Malformed config file/gu) ?? [];
			assert.equal(malformedMatches.length, 1, deduped.lines);
		},
	);

	nodeIt(
		"fails only for the effective browser executable and ignores a shadowed env override",
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-precedence-"));
			const globalPath = join(dir.path, "global.json");
			const valid = browserFixture(dir.path, "valid");
			const missing = join(dir.path, "missing-browser");
			writeConfig(globalPath, { browser: { executablePath: valid } });
			const baseEnv = {
				PATH: "",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: globalPath,
				PI_AGENT_BROWSER_CONFIG: "",
			};
			const check = (env: NodeJS.ProcessEnv) => {
				const lines: string[] = [];
				const ok = checkBrowserBinary({
					env,
					cwd: dir.path,
					platform: "linux",
					log: (line) => lines.push(line),
				});
				return { ok, lines: lines.join("\n") };
			};

			const shadowed = check({ ...baseEnv, AGENT_BROWSER_EXECUTABLE_PATH: missing });
			assert.equal(shadowed.ok, true, shadowed.lines);
			assert.ok(shadowed.lines.includes(`browser.executablePath set: ${valid}`));

			writeConfig(globalPath, { browser: { executablePath: missing } });
			const brokenConfig = check({ ...baseEnv, AGENT_BROWSER_EXECUTABLE_PATH: valid });
			assert.equal(brokenConfig.ok, false, brokenConfig.lines);
			assert.match(brokenConfig.lines, /browser\.executablePath not found/u);

			writeConfig(globalPath, {});
			const brokenEnv = check({ ...baseEnv, AGENT_BROWSER_EXECUTABLE_PATH: missing });
			assert.equal(brokenEnv.ok, false, brokenEnv.lines);
			assert.match(brokenEnv.lines, /AGENT_BROWSER_EXECUTABLE_PATH not found/u);

			const validEnv = check({ ...baseEnv, AGENT_BROWSER_EXECUTABLE_PATH: valid });
			assert.equal(validEnv.ok, true, validEnv.lines);
			assert.ok(validEnv.lines.includes(`AGENT_BROWSER_EXECUTABLE_PATH set: ${valid}`));
		},
	);

	nodeIt("uses Windows PE validation and lets config executablePath shadow env on win32", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-win32-"));
		const globalPath = join(dir.path, "global.json");
		const executable = join(dir.path, "browser.exe");
		writeWindowsExe(executable);
		const invalid = join(dir.path, "invalid.exe");
		writeFileSync(invalid, "not a PE executable");
		writeConfig(globalPath, { browser: { executablePath: executable } });
		const check = (env: NodeJS.ProcessEnv) => {
			const lines: string[] = [];
			const ok = checkBrowserBinary({
				env: {
					PATH: "",
					PI_AGENT_BROWSER_GLOBAL_CONFIG: globalPath,
					PI_AGENT_BROWSER_CONFIG: "",
					...env,
				},
				cwd: dir.path,
				platform: "win32",
				log: (line) => lines.push(line),
			});
			return { ok, lines: lines.join("\n") };
		};

		const shadowed = check({ AGENT_BROWSER_EXECUTABLE_PATH: invalid });
		assert.equal(shadowed.ok, true, shadowed.lines);
		assert.ok(shadowed.lines.includes(`browser.executablePath set: ${executable}`));

		writeConfig(globalPath, { browser: { executablePath: invalid } });
		const invalidConfig = check({ AGENT_BROWSER_EXECUTABLE_PATH: executable });
		assert.equal(invalidConfig.ok, false, invalidConfig.lines);
		assert.match(
			invalidConfig.lines,
			/browser\.executablePath is not a valid Windows \.exe executable/u,
		);

		writeConfig(globalPath, {});
		const invalidEnv = check({ AGENT_BROWSER_EXECUTABLE_PATH: invalid });
		assert.equal(invalidEnv.ok, false, invalidEnv.lines);
		assert.match(
			invalidEnv.lines,
			/AGENT_BROWSER_EXECUTABLE_PATH is not a valid Windows \.exe executable/u,
		);

		const validEnv = check({ AGENT_BROWSER_EXECUTABLE_PATH: executable });
		assert.equal(validEnv.ok, true, validEnv.lines);
		assert.ok(validEnv.lines.includes(`AGENT_BROWSER_EXECUTABLE_PATH set: ${executable}`));

		const quotedEnv = check({ AGENT_BROWSER_EXECUTABLE_PATH: `"${executable}"` });
		assert.equal(quotedEnv.ok, true, quotedEnv.lines);
		assert.ok(quotedEnv.lines.includes(`AGENT_BROWSER_EXECUTABLE_PATH set: ${executable}`));

		assert.match(invalidEnv.lines, /falls back to auto-detected/u);

		const agentLines: string[] = [];
		const invalidAgentOk = checkAgentBrowser({
			env: { PATH: "", PI_AGENT_BROWSER_BIN: `"${invalid}"` },
			cwd: dir.path,
			platform: "win32",
			log: (line) => agentLines.push(line),
		});
		assert.equal(invalidAgentOk, false);
		assert.match(
			agentLines.join("\n"),
			/PI_AGENT_BROWSER_BIN is not a usable Windows executable:.*falls back to PATH discovery/u,
		);
	});

	nodeIt(
		"rejects non-executable and Snap-wrapped browser executables on POSIX",
		{
			skip: process.platform === "win32",
		},
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-posix-"));
			const globalPath = join(dir.path, "global.json");
			const plain = join(dir.path, "not-executable");
			writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 });
			writeConfig(globalPath, { browser: { executablePath: plain } });
			const check = (env: NodeJS.ProcessEnv) => {
				const lines: string[] = [];
				const ok = checkBrowserBinary({
					env,
					cwd: dir.path,
					platform: "linux",
					log: (line) => lines.push(line),
				});
				return { ok, lines: lines.join("\n") };
			};
			const baseEnv = {
				PATH: "",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: globalPath,
				PI_AGENT_BROWSER_CONFIG: "",
			};
			const notExecutable = check(baseEnv);
			assert.equal(notExecutable.ok, false, notExecutable.lines);
			assert.match(notExecutable.lines, /browser\.executablePath is not executable/u);

			const snap = makeScript(dir.path, "snap-brave", "#!/bin/sh\nsnap run brave\n");
			writeConfig(globalPath, { browser: { executablePath: snap } });
			const snapResult = check(baseEnv);
			assert.equal(snapResult.ok, false, snapResult.lines);
			assert.match(snapResult.lines, /browser\.executablePath is a confined Snap wrapper/u);

			const relBin = join(dir.path, "rel-browser");
			mkdirSync(relBin);
			browserFixture(relBin, "google-chrome");
			writeConfig(globalPath, {});
			const relativePathResult = check({
				PATH: "rel-browser",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: globalPath,
				PI_AGENT_BROWSER_CONFIG: "",
			});
			assert.equal(relativePathResult.ok, true, relativePathResult.lines);
			assert.doesNotMatch(relativePathResult.lines, /rel-browser\/google-chrome/u);
		},
	);
});

nodeDescribe("doctor version probes", () => {
	nodeIt(
		"distinguishes missing default binaries from explicit override and probe failures",
		{
			skip: process.platform === "win32",
		},
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-probes-"));
			const emptyBin = join(dir.path, "empty-bin");
			mkdirSync(emptyBin);
			const check = (env: NodeJS.ProcessEnv) => {
				const lines: string[] = [];
				const ok = checkAgentBrowser({
					env: { PATH: emptyBin, ...env },
					cwd: dir.path,
					log: (line) => lines.push(line),
				});
				return { ok, lines: lines.join("\n") };
			};

			const missingDefault = check({});
			assert.equal(missingDefault.ok, false, missingDefault.lines);
			assert.match(missingDefault.lines, /agent-browser is not installed on PATH/u);

			const missingOverride = check({ PI_AGENT_BROWSER_BIN: join(dir.path, "missing") });
			assert.equal(missingOverride.ok, false, missingOverride.lines);
			assert.match(missingOverride.lines, /PI_AGENT_BROWSER_BIN is not usable/u);
			assert.doesNotMatch(missingOverride.lines, /not installed on PATH/u);

			const failing = makeScript(dir.path, "failing", "#!/bin/sh\necho boom >&2\nexit 3\n");
			const failed = check({ PI_AGENT_BROWSER_BIN: failing });
			assert.equal(failed.ok, false, failed.lines);
			assert.match(failed.lines, /exited with status 3: boom/u);

			const empty = makeScript(dir.path, "empty", "#!/bin/sh\nexit 0\n");
			const emptyResult = check({ PI_AGENT_BROWSER_BIN: empty });
			assert.equal(emptyResult.ok, false, emptyResult.lines);
			assert.match(emptyResult.lines, /returned no output/u);

			const old = makeScript(dir.path, "old", "#!/bin/sh\necho 'agent-browser 0.44.9'\n");
			const tooOld = check({ PI_AGENT_BROWSER_BIN: old });
			assert.equal(tooOld.ok, false, tooOld.lines);
			assert.match(tooOld.lines, /is too old \(agent-browser 0\.44\.9\)/u);

			const good = makeScript(
				dir.path,
				"good",
				`#!/bin/sh\necho 'agent-browser ${MINIMUM_AGENT_BROWSER_VERSION}'\n`,
			);
			const usable = check({ PI_AGENT_BROWSER_BIN: good });
			assert.equal(usable.ok, true, usable.lines);
			assert.match(usable.lines, /version 0\.45\.0 \(>=/u);

			const enoentDir = join(dir.path, "ENOENT");
			mkdirSync(enoentDir);
			const nonExecutable = join(enoentDir, "agent-browser");
			writeFileSync(nonExecutable, "#!/bin/sh\necho 0.45.0\n", { mode: 0o644 });
			chmodSync(nonExecutable, 0o644);
			const eacces = check({ PI_AGENT_BROWSER_BIN: nonExecutable });
			assert.equal(eacces.ok, false, eacces.lines);
			assert.match(eacces.lines, /--version failed:/u);
			assert.doesNotMatch(eacces.lines, /not found/u);

			const prefixedOld = makeScript(
				dir.path,
				"prefixed-old",
				"#!/bin/sh\necho 'Chromium 135.0.0.0; agent-browser 0.44.0'\n",
			);
			const maskedOld = check({ PI_AGENT_BROWSER_BIN: prefixedOld });
			assert.equal(maskedOld.ok, false, maskedOld.lines);
			assert.match(maskedOld.lines, /is too old/u);

			const unrelatedOnly = makeScript(
				dir.path,
				"unrelated-only",
				"#!/bin/sh\necho 'Chromium 135.0.0.0'\n",
			);
			const unparseable = check({ PI_AGENT_BROWSER_BIN: unrelatedOnly });
			assert.equal(unparseable.ok, false, unparseable.lines);
			assert.match(unparseable.lines, /unparseable version output/u);

			const fourSegment = makeScript(
				dir.path,
				"four-segment",
				"#!/bin/sh\necho 'agent-browser 0.45.0.1'\n",
			);
			const invalidBoundary = check({ PI_AGENT_BROWSER_BIN: fourSegment });
			assert.equal(invalidBoundary.ok, false, invalidBoundary.lines);
			assert.match(invalidBoundary.lines, /unparseable version output/u);

			const trailingAlpha = makeScript(
				dir.path,
				"trailing-alpha",
				"#!/bin/sh\necho 'agent-browser 0.45.0abc'\n",
			);
			const invalidSuffix = check({ PI_AGENT_BROWSER_BIN: trailingAlpha });
			assert.equal(invalidSuffix.ok, false, invalidSuffix.lines);
			assert.match(invalidSuffix.lines, /unparseable version output/u);

			const ambiguousBareAb = makeScript(
				dir.path,
				"ambiguous-bare",
				"#!/bin/sh\nprintf '24.22.3\\n0.44.0\\n'\n",
			);
			const ambiguousAbResult = check({ PI_AGENT_BROWSER_BIN: ambiguousBareAb });
			assert.equal(ambiguousAbResult.ok, false, ambiguousAbResult.lines);
			assert.match(ambiguousAbResult.lines, /unparseable version output/u);

			const conflictingLabelsAb = makeScript(
				dir.path,
				"conflicting-labels-ab",
				"#!/bin/sh\nprintf 'agent-browser 0.44.0\\nagent-browser 0.43.0\\n24.22.3\\n'\n",
			);
			const conflictingAbResult = check({ PI_AGENT_BROWSER_BIN: conflictingLabelsAb });
			assert.equal(conflictingAbResult.ok, false, conflictingAbResult.lines);
			assert.match(conflictingAbResult.lines, /unparseable version output/u);

			const relBinDir = join(dir.path, "rel-ab");
			mkdirSync(relBinDir);
			makeScript(
				relBinDir,
				"agent-browser",
				`#!/bin/sh\necho 'agent-browser ${MINIMUM_AGENT_BROWSER_VERSION}'\n`,
			);
			const relLines: string[] = [];
			const relOk = checkAgentBrowser({
				env: { PATH: "rel-ab" },
				cwd: dir.path,
				platform: "linux",
				log: (line) => relLines.push(line),
			});
			assert.equal(relOk, false, relLines.join("\n"));
			assert.match(relLines.join("\n"), /agent-browser is not installed on PATH/u);
		},
	);

	nodeIt("distinguishes Pi version probe failures", { skip: process.platform === "win32" }, () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-pi-"));
		const binDir = join(dir.path, "bin");
		mkdirSync(binDir);
		const check = () => {
			const lines: string[] = [];
			const ok = checkPi({
				env: { PATH: binDir },
				cwd: dir.path,
				platform: "linux",
				log: (line) => lines.push(line),
			});
			return { ok, lines: lines.join("\n") };
		};

		const missing = check();
		assert.equal(missing.ok, false, missing.lines);
		assert.match(missing.lines, /Pi was not found on PATH/u);

		const pi = join(binDir, "pi");
		const writePi = (body: string) => {
			writeFileSync(pi, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			chmodSync(pi, 0o755);
		};
		writePi("echo 1.8.0");
		const old = check();
		assert.equal(old.ok, false, old.lines);
		assert.match(old.lines, /Pi version 1\.8\.0 is below/u);

		writePi("echo not-a-version");
		const unparsable = check();
		assert.equal(unparsable.ok, false, unparsable.lines);
		assert.match(unparsable.lines, /could not be parsed/u);

		writePi("printf '24.22.3 (Node)\\n1.8.0\\n'");
		const mixedOld = check();
		assert.equal(mixedOld.ok, false, mixedOld.lines);
		assert.match(mixedOld.lines, /is below >= 1\.9\.0/u);

		writePi("printf '24.22.3\\n1.8.0\\n'");
		const ambiguousPi = check();
		assert.equal(ambiguousPi.ok, false, ambiguousPi.lines);
		assert.match(ambiguousPi.lines, /could not be parsed/u);

		writePi("printf 'pi 1.8.0\\npi 1.7.0\\n24.22.3\\n'");
		const conflictingPi = check();
		assert.equal(conflictingPi.ok, false, conflictingPi.lines);
		assert.match(conflictingPi.lines, /could not be parsed/u);

		writePi("echo 'pi 1.9.0.1'");
		const piBadBoundary = check();
		assert.equal(piBadBoundary.ok, false, piBadBoundary.lines);
		assert.match(piBadBoundary.lines, /could not be parsed/u);

		writePi("echo 'boom detail' >&2\nexit 2");
		const nonzero = check();
		assert.equal(nonzero.ok, false, nonzero.lines);
		assert.match(nonzero.lines, /exited with status 2: boom detail/u);

		writePi("exit 0");
		const empty = check();
		assert.equal(empty.ok, false, empty.lines);
		assert.match(empty.lines, /returned no output/u);

		writePi("echo 1.9.0");
		const good = check();
		assert.equal(good.ok, true, good.lines);
		assert.match(good.lines, /satisfies the minimum runtime floor: 1\.9\.0/u);
	});

	nodeIt(
		"keeps broken Windows Pi shim errors instead of reporting it missing and trims case-insensitive COMSPEC",
		{ skip: process.platform === "win32" },
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-cmd-"));
			const fakeCmd = makeScript(
				dir.path,
				"cmd.exe",
				"#!/bin/sh\necho \"'node' is not recognized as an internal or external command,\" >&2\nexit 1\n",
			);
			const lines: string[] = [];
			const ok = checkPi({
				env: { PATH: "C:\\Windows\\System32", ComSpec: fakeCmd },
				cwd: dir.path,
				platform: "win32",
				log: (line) => lines.push(line),
			});
			assert.equal(ok, false);
			const output = lines.join("\n");
			assert.match(output, /exited with status 1: 'node' is not recognized/u);
			assert.doesNotMatch(output, /Pi was not found on PATH/u);

			const okCmd = makeScript(dir.path, "ok-cmd.exe", "#!/bin/sh\necho '1.9.0'\n");
			const upperLines: string[] = [];
			const upperOk = checkPi({
				env: { PATH: "C:\\Windows\\System32;relative", COMSPEC: `  ${okCmd}  ` },
				cwd: dir.path,
				platform: "win32",
				log: (line) => upperLines.push(line),
			});
			assert.equal(upperOk, true, upperLines.join("\n"));
			assert.match(upperLines.join("\n"), /minimum runtime floor: 1\.9\.0/u);
		},
	);
});

nodeDescribe("doctor Node floor and CLI entry", () => {
	nodeIt("enforces exact Node 24 and Node 26 semver boundaries", () => {
		assert.equal(isSupportedNode("24.22.2"), false);
		assert.equal(isSupportedNode("24.22.3"), true);
		assert.equal(isSupportedNode("v24.99.0"), true);
		assert.equal(isSupportedNode("25.0.0"), false);
		assert.equal(isSupportedNode("25.9.9"), false);
		assert.equal(isSupportedNode("26.13.0"), false);
		assert.equal(isSupportedNode("26.13.1"), true);
		assert.equal(isSupportedNode("v26.15.1"), true);
		assert.equal(isSupportedNode("27.0.0"), true);
		assert.equal(isSupportedNode("Chromium 135.0.0.0"), false);
		assert.equal(isSupportedNode("not-a-version"), false);
	});

	nodeIt(
		"handles --help/-h and returns exit code 0 or 1 from runDoctor",
		{ skip: process.platform === "win32" },
		() => {
			for (const flag of ["--help", "-h"]) {
				const helpLines: string[] = [];
				const code = runDoctor({ argv: [flag], log: (line) => helpLines.push(line) });
				assert.equal(code, 0);
				const text = helpLines.join("\n");
				assert.match(text, />=24\.22\.3 <25 \|\| >=26\.13\.1/u);
				assert.match(text, /PI_AGENT_BROWSER_BIN/u);
			}

			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-run-doctor-"));
			const binDir = join(dir.path, "bin");
			mkdirSync(binDir);
			makeScript(
				binDir,
				"agent-browser",
				`#!/bin/sh\necho 'agent-browser ${MINIMUM_AGENT_BROWSER_VERSION}'\n`,
			);
			makeScript(binDir, "pi", "#!/bin/sh\necho '1.9.0'\n");
			const browser = browserFixture(dir.path, "chrome");
			const cfg = join(dir.path, "global.json");
			writeConfig(cfg, { browser: { executablePath: browser } });
			const baseEnv = {
				PATH: binDir,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: cfg,
				PI_AGENT_BROWSER_CONFIG: "",
			};

			const passLines: string[] = [];
			assert.equal(
				runDoctor({
					argv: [],
					env: baseEnv,
					cwd: dir.path,
					platform: "linux",
					nodeVersion: "26.13.1",
					log: (line) => passLines.push(line),
				}),
				0,
				passLines.join("\n"),
			);
			assert.match(passLines.join("\n"), /Doctor checks passed\./u);

			const failLines: string[] = [];
			assert.equal(
				runDoctor({
					argv: [],
					env: baseEnv,
					cwd: dir.path,
					platform: "linux",
					nodeVersion: "25.0.0",
					log: (line) => failLines.push(line),
				}),
				1,
				failLines.join("\n"),
			);
			assert.match(failLines.join("\n"), /requires >=24\.22\.3 <25 \|\| >=26\.13\.1/u);
			assert.match(failLines.join("\n"), /Doctor found setup failures\./u);
		},
	);
});
