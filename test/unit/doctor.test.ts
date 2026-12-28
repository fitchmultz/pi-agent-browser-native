import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	checkAgentBrowser,
	checkBrowserBinary,
	checkPi,
	MINIMUM_AGENT_BROWSER_VERSION,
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
	buffer.writeUInt16LE(96, 84);
	buffer.writeUInt16LE(0x0002, 86);
	buffer.writeUInt16LE(0x10b, 88);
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
		"keeps broken Windows Pi shim errors instead of reporting it missing",
		{ skip: process.platform === "win32" },
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-cmd-"));
			const binDir = join(dir.path, "bin");
			mkdirSync(binDir);
			const fakeCmd = makeScript(
				dir.path,
				"cmd.exe",
				"#!/bin/sh\necho \"'node' is not recognized as an internal or external command,\" >&2\nexit 1\n",
			);
			const lines: string[] = [];
			const ok = checkPi({
				env: { PATH: binDir, ComSpec: fakeCmd },
				cwd: dir.path,
				platform: "win32",
				log: (line) => lines.push(line),
			});
			assert.equal(ok, false);
			const output = lines.join("\n");
			assert.match(output, /exited with status 1: 'node' is not recognized/u);
			assert.doesNotMatch(output, /Pi was not found on PATH/u);
		},
	);
});
