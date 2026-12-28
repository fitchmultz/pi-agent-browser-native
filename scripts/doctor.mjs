#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import {
	MINIMUM_AGENT_BROWSER_VERSION,
	MINIMUM_PI_VERSION,
	TARGET_AGENT_BROWSER_VERSION,
} from "./agent-browser-target.mjs";

import {
	absolutePathDirectories,
	detectWindowsBrowser,
	isWindowsExecutable,
	resolveWindowsAgentBrowser,
} from "./windows-paths.mjs";

export { MINIMUM_AGENT_BROWSER_VERSION, MINIMUM_PI_VERSION, TARGET_AGENT_BROWSER_VERSION };

/** @param {string} raw */
function parseSemver(raw) {
	const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
	if (!match) {
		return;
	}
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** @param {readonly number[]} a
 * @param {readonly number[]} b
 */
function cmpSemver(a, b) {
	for (let i = 0; i < 3; i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) {
			return diff;
		}
	}
	return 0;
}

/** @param {string} version */
export function isSupportedNode(version) {
	const parsed = parseSemver(version);
	if (!parsed) {
		return false;
	}
	const [major] = parsed;
	if (major === 24) {
		return cmpSemver(parsed, [24, 22, 3]) >= 0;
	}
	if (major !== undefined && major >= 26) {
		return cmpSemver(parsed, [26, 13, 1]) >= 0;
	}
	return false;
}

/** @param {string} [preferred]
 * @returns {string}
 */
function resolveDoctorCwd(preferred) {
	if (preferred !== undefined) {
		try {
			if (statSync(preferred).isDirectory()) {
				return preferred;
			}
		} catch {
			// Fall back if the preferred working directory was deleted.
		}
	}
	try {
		const current = process.cwd();
		if (statSync(current).isDirectory()) {
			return current;
		}
	} catch {
		// Fall back when the shell's working directory was deleted.
	}
	return existsSync(tmpdir()) ? tmpdir() : "/";
}

/** @param {string} targetPath
 * @param {string} [cwd]
 */
function resolveDoctorPath(targetPath, cwd) {
	return isAbsolute(targetPath) ? resolve(targetPath) : resolve(resolveDoctorCwd(cwd), targetPath);
}

/** @typedef {{ status: "ok"; output: string }} ProbeOk */
/** @typedef {{ status: "missing" }} ProbeMissing */
/** @typedef {{ status: "timeout" }} ProbeTimeout */
/** @typedef {{ status: "empty" }} ProbeEmpty */
/** @typedef {{ status: "non-zero"; code: number | null; stderr: string }} ProbeNonZero */
/** @typedef {{ status: "failed"; reason: string }} ProbeFailed */
/** @typedef {ProbeOk | ProbeMissing | ProbeTimeout | ProbeEmpty | ProbeNonZero | ProbeFailed} VersionProbe */

/** @param {string} cmd
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 * @returns {VersionProbe}
 */
function readVersionOutput(cmd, args, env, cwd) {
	const result = spawnSync(cmd, [...args], {
		cwd: resolveDoctorCwd(cwd),
		encoding: "utf8",
		timeout: 8_000,
		windowsHide: true,
		...(env ? { env } : {}),
	});
	const { error } = result;
	if (error !== undefined) {
		if (/\bENOENT\b/u.test(error.message)) {
			return { status: "missing" };
		}
		if (/\bETIMEDOUT\b/u.test(error.message)) {
			return { status: "timeout" };
		}
		return { status: "failed", reason: error.message.trim() };
	}
	if (result.signal !== null) {
		return { status: "failed", reason: `terminated by ${result.signal}` };
	}
	if (result.status !== 0) {
		return {
			status: "non-zero",
			code: result.status,
			stderr: result.stderr.trim().split(/\r?\n/u)[0] ?? "",
		};
	}
	const output = result.stdout.trim();
	return output.length > 0 ? { status: "ok", output } : { status: "empty" };
}

/**
 * @typedef {{
 *   binary?: string;
 *   explicitOverride: boolean;
 *   invalidOverride?: string;
 * }} AgentBrowserResolution
 */

/** @param {string} binary
 * @param {VersionProbe} probe
 * @param {boolean} explicitOverride
 * @param {(line: string) => void} log
 */
function reportAgentBrowserProbe(binary, probe, explicitOverride, log) {
	const requirement = `requires >= ${MINIMUM_AGENT_BROWSER_VERSION}`;
	if (probe.status === "ok") {
		const abVer = parseSemver(probe.output);
		const abMin = parseSemver(MINIMUM_AGENT_BROWSER_VERSION) ?? [0, 45, 0];
		if (abVer && cmpSemver(abVer, abMin) >= 0) {
			log(`✓ ${binary} version ${abVer.join(".")} (>= ${MINIMUM_AGENT_BROWSER_VERSION})`);
			return true;
		}
		log(
			`✗ ${binary} ${abVer ? `is too old (${probe.output})` : `returned unparseable version output: ${probe.output}`} (${requirement})`,
		);
		return false;
	}
	const label = explicitOverride ? `PI_AGENT_BROWSER_BIN=${binary}` : binary;
	if (probe.status === "missing") {
		log(
			explicitOverride
				? `✗ PI_AGENT_BROWSER_BIN is not usable (not found): ${binary} (${requirement})`
				: `✗ ${binary} is not installed on PATH (${requirement})`,
		);
		return false;
	}
	if (probe.status === "empty") {
		log(`✗ ${label} --version returned no output (${requirement})`);
		return false;
	}
	if (probe.status === "timeout") {
		log(`✗ ${label} --version timed out (${requirement})`);
		return false;
	}
	if (probe.status === "non-zero") {
		const detail = probe.stderr.length > 0 ? `: ${probe.stderr}` : "";
		log(`✗ ${label} --version exited with status ${String(probe.code)}${detail} (${requirement})`);
		return false;
	}
	log(`✗ ${label} --version failed: ${probe.reason} (${requirement})`);
	return false;
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {AgentBrowserResolution}
 */
function getAgentBrowserBinary(env = process.env, platform = process.platform) {
	const override = env.PI_AGENT_BROWSER_BIN?.trim();
	if (platform === "win32") {
		if (override !== undefined && override.length > 0) {
			return isWindowsExecutable(override)
				? { binary: override, explicitOverride: true }
				: { explicitOverride: true, invalidOverride: override };
		}
		const binary = resolveWindowsAgentBrowser(env);
		return binary === undefined ? { explicitOverride: false } : { binary, explicitOverride: false };
	}
	return override !== undefined && override.length > 0
		? { binary: override, explicitOverride: true }
		: { binary: "agent-browser", explicitOverride: false };
}

/** @param {{
 *   env?: NodeJS.ProcessEnv;
 *   cwd?: string;
 *   platform?: NodeJS.Platform;
 *   log?: (line: string) => void;
 * }} [options]
 */
export function checkAgentBrowser(options = {}) {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line) => console.log(line));
	const resolution = getAgentBrowserBinary(env, options.platform);
	if (resolution.invalidOverride !== undefined) {
		log(
			`✗ PI_AGENT_BROWSER_BIN is not a usable Windows executable: ${resolution.invalidOverride} (requires >= ${MINIMUM_AGENT_BROWSER_VERSION})`,
		);
		return false;
	}
	if (resolution.binary === undefined) {
		log(
			`✗ agent-browser.exe is not installed on PATH (requires >= ${MINIMUM_AGENT_BROWSER_VERSION})`,
		);
		return false;
	}
	const probe = readVersionOutput(resolution.binary, ["--version"], env, options.cwd);
	return reportAgentBrowserProbe(resolution.binary, probe, resolution.explicitOverride, log);
}

/** @param {NodeJS.ProcessEnv} [sourceEnv]
 * @param {NodeJS.Platform} [platform]
 */
function buildAbsolutePathEnv(sourceEnv = process.env, platform = process.platform) {
	if (platform === "win32") {
		const dirs = [...absolutePathDirectories(sourceEnv)];
		if (dirs.length === 0) {
			return;
		}
		/** @type {NodeJS.ProcessEnv} */
		const env = {};
		for (const [key, value] of Object.entries(sourceEnv)) {
			const upper = key.toUpperCase();
			if (upper === "PATH" || upper === "NODEFAULTCURRENTDIRECTORYINEXEPATH") {
				continue;
			}
			env[key] = value;
		}
		env.PATH = dirs.join(delimiter);
		env.NoDefaultCurrentDirectoryInExePath = "1";
		return env;
	}
	const dirs = (sourceEnv.PATH ?? "")
		.split(delimiter)
		.filter((entry) => entry.length > 0 && isAbsolute(entry));
	if (dirs.length === 0) {
		return;
	}
	return { ...sourceEnv, PATH: dirs.join(delimiter) };
}

/** @param {NodeJS.ProcessEnv} [sourceEnv]
 * @param {string} [cwd]
 * @param {NodeJS.Platform} [platform]
 * @returns {VersionProbe}
 */
function readPiVersion(sourceEnv = process.env, cwd, platform = process.platform) {
	const env = buildAbsolutePathEnv(sourceEnv, platform);
	if (env === undefined) {
		return { status: "missing" };
	}
	const probe =
		platform === "win32"
			? readVersionOutput(sourceEnv.ComSpec ?? "cmd.exe", ["/d", "/c", "pi", "--version"], env, cwd)
			: readVersionOutput("pi", ["--version"], env, cwd);
	if (
		platform === "win32" &&
		probe.status === "non-zero" &&
		probe.code === 9009 &&
		/'pi' is not recognized/iu.test(probe.stderr)
	) {
		return { status: "missing" };
	}
	return probe;
}

/** @param {{
 *   env?: NodeJS.ProcessEnv;
 *   cwd?: string;
 *   platform?: NodeJS.Platform;
 *   log?: (line: string) => void;
 * }} [options]
 */
export function checkPi(options = {}) {
	const log = options.log ?? ((line) => console.log(line));
	const probe = readPiVersion(options.env, options.cwd, options.platform);
	const piMin = parseSemver(MINIMUM_PI_VERSION);
	if (probe.status === "ok") {
		const piVer = parseSemver(probe.output);
		if (piVer && piMin && cmpSemver(piVer, piMin) >= 0) {
			log(`✓ Pi version satisfies the minimum runtime floor: ${piVer.join(".")}`);
			return true;
		}
		log(
			`✗ Pi ${piVer ? `version ${probe.output} is below` : `version output could not be parsed (${probe.output}); requires`} >= ${MINIMUM_PI_VERSION}`,
		);
		return false;
	}
	if (probe.status === "missing") {
		log(`✗ Pi was not found on PATH; requires >= ${MINIMUM_PI_VERSION}`);
	} else if (probe.status === "empty") {
		log(`✗ Pi --version returned no output; requires >= ${MINIMUM_PI_VERSION}`);
	} else if (probe.status === "timeout") {
		log(`✗ Pi --version timed out; requires >= ${MINIMUM_PI_VERSION}`);
	} else if (probe.status === "non-zero") {
		const detail = probe.stderr.length > 0 ? `: ${probe.stderr}` : "";
		log(
			`✗ Pi --version exited with status ${String(probe.code)}${detail}; requires >= ${MINIMUM_PI_VERSION}`,
		);
	} else {
		log(`✗ Pi --version failed: ${probe.reason}; requires >= ${MINIMUM_PI_VERSION}`);
	}
	return false;
}

/** @param {string} real */
function isSnapPath(real) {
	return (
		real.startsWith("/snap/") ||
		real.includes("/snap/bin/") ||
		real === "/usr/bin/snap" ||
		real === "/bin/snap" ||
		real.endsWith("/usr/bin/snap")
	);
}

/** @param {string} filePath */
function isSnapWrappedBrowser(filePath) {
	try {
		if (isSnapPath(realpathSync(filePath))) {
			return true;
		}
	} catch {
		return false;
	}
	let fd;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.alloc(512);
		const bytesRead = readSync(fd, buf, 0, buf.length, 0);
		if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) {
			return false;
		}
		const head = buf.subarray(0, bytesRead).toString("utf8");
		return /(?:^|[\s"'`])(?:\/snap\/|snap\s+run\b)/u.test(head);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			closeSync(fd);
		}
	}
}

/** @param {string} input */
function expandHome(input) {
	if (input === "~") {
		return homedir();
	}
	if (input.startsWith("~/")) {
		return join(homedir(), input.slice(2));
	}
	return input;
}

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @typedef {{
 *   executablePath?: string;
 *   error?: string;
 * }} ConfiguredPathLayer
 */

/** @param {string} filePath
 * @returns {ConfiguredPathLayer}
 */
function readConfiguredExecutablePathFromFile(filePath) {
	if (!existsSync(filePath)) {
		return {};
	}
	let raw;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		return {
			error: `cannot read (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	/** @type {unknown} */
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { error: "invalid JSON" };
	}
	if (!isRecord(parsed)) {
		return { error: "expected a JSON object" };
	}
	if (parsed.browser === undefined) {
		return {};
	}
	if (!isRecord(parsed.browser)) {
		return {};
	}
	const rawPath = parsed.browser.executablePath;
	if (typeof rawPath !== "string") {
		return {};
	}
	const trimmed = rawPath.trim();
	return trimmed.length > 0 ? { executablePath: trimmed } : {};
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 * @returns {{ executablePath?: string; problems: string[] }}
 */
function readConfiguredBrowserExecutablePath(env = process.env, cwd) {
	/** @type {string[]} */
	const problems = [];
	/** @type {string | undefined} */
	let executablePath;
	/** @param {string} filePath @param {string} label */
	const readLayer = (filePath, label) => {
		const layer = readConfiguredExecutablePathFromFile(filePath);
		if (layer.error !== undefined) {
			problems.push(`Malformed config file ${filePath} (${label}): ${layer.error}`);
		} else if (layer.executablePath !== undefined) {
			executablePath = layer.executablePath;
		}
	};
	const globalOverride = env.PI_AGENT_BROWSER_GLOBAL_CONFIG?.trim();
	const globalPath =
		globalOverride !== undefined && globalOverride.length > 0
			? resolveDoctorPath(expandHome(globalOverride), cwd)
			: join(homedir(), ".pi", "config", "pi-agent-browser-native", "config.json");
	const projectPath = resolveDoctorPath(
		join(".pi", "config", "pi-agent-browser-native", "config.json"),
		cwd,
	);
	/** @type {{ filePath: string; label: string }[]} */
	const layers = [
		{ filePath: globalPath, label: "global" },
		{ filePath: projectPath, label: "project" },
	];
	const explicitOverride = env.PI_AGENT_BROWSER_CONFIG?.trim();
	if (explicitOverride !== undefined && explicitOverride.length > 0) {
		layers.push({
			filePath: resolveDoctorPath(expandHome(explicitOverride), cwd),
			label: "PI_AGENT_BROWSER_CONFIG",
		});
	}
	let previousPath;
	for (const layer of layers) {
		if (layer.filePath === previousPath) {
			continue;
		}
		readLayer(layer.filePath, layer.label);
		previousPath = layer.filePath;
	}
	return {
		...(executablePath !== undefined ? { executablePath } : {}),
		problems,
	};
}

/** @param {string} candidate
 * @returns {string | undefined}
 */
function unixBrowserExecutableProblem(candidate) {
	try {
		if (!statSync(candidate).isFile()) {
			return "is not a file";
		}
	} catch {
		return "not found";
	}
	if (isSnapWrappedBrowser(candidate)) {
		return "is a confined Snap wrapper";
	}
	try {
		accessSync(candidate, constants.X_OK);
	} catch {
		return "is not executable";
	}
	return;
}

/** @param {string} candidate */
function isUsableUnixBrowser(candidate) {
	return unixBrowserExecutableProblem(candidate) === undefined;
}

/** @param {string} candidate
 * @param {NodeJS.Platform} platform
 */
function browserExecutableProblem(candidate, platform) {
	if (platform === "win32") {
		return isWindowsExecutable(candidate) ? undefined : "is not a valid Windows .exe executable";
	}
	return unixBrowserExecutableProblem(candidate);
}

/** @param {string} label
 * @param {string} candidate
 * @param {NodeJS.Platform} platform
 * @param {(line: string) => void} log
 */
function reportBrowserExecutable(label, candidate, platform, log) {
	const problem = browserExecutableProblem(candidate, platform);
	if (problem === undefined) {
		log(`✓ ${label} set: ${candidate}`);
		return true;
	}
	log(
		problem === "not found"
			? `✗ ${label} not found: ${candidate}`
			: `✗ ${label} ${problem}: ${candidate}`,
	);
	return false;
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 */
function collectUnixBrowserDirs(env = process.env, platform = process.platform) {
	/** @type {Set<string>} */
	const dirs = new Set();
	if (env.PREFIX !== undefined && env.PREFIX.length > 0) {
		dirs.add(join(env.PREFIX, "bin"));
	}
	if (env.PATH !== undefined && env.PATH.length > 0) {
		for (const entry of env.PATH.split(delimiter)) {
			if (entry.length > 0) {
				dirs.add(entry);
			}
		}
	}
	if (platform === "linux") {
		dirs.add("/usr/bin");
	}
	return [...dirs];
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 */
function detectSharedBrowserBinary(env = process.env, platform = process.platform) {
	if (platform === "win32") {
		return detectWindowsBrowser(env);
	}
	if (platform === "darwin") {
		return [
			"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		].find((candidate) => existsSync(candidate));
	}
	const dirs = collectUnixBrowserDirs(env, platform);
	const names = [
		"brave-browser",
		"brave-browser-stable",
		"google-chrome",
		"google-chrome-stable",
		"chromium",
		"chromium-browser",
	];
	return names
		.flatMap((name) => dirs.map((dir) => join(dir, name)))
		.find((candidate) => isUsableUnixBrowser(candidate));
}

/** @param {{
 *   env?: NodeJS.ProcessEnv;
 *   cwd?: string;
 *   platform?: NodeJS.Platform;
 *   log?: (line: string) => void;
 * }} [options]
 */
export function checkBrowserBinary(options = {}) {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line) => console.log(line));
	const platform = options.platform ?? process.platform;
	const config = readConfiguredBrowserExecutablePath(env, options.cwd);
	if (config.problems.length > 0) {
		for (const problem of config.problems) {
			log(`✗ ${problem}`);
		}
		return false;
	}
	if (config.executablePath !== undefined) {
		return reportBrowserExecutable(
			"browser.executablePath",
			resolveDoctorPath(expandHome(config.executablePath), options.cwd),
			platform,
			log,
		);
	}
	const envPath = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
	if (envPath !== undefined && envPath.length > 0) {
		return reportBrowserExecutable(
			"AGENT_BROWSER_EXECUTABLE_PATH",
			resolveDoctorPath(expandHome(envPath), options.cwd),
			platform,
			log,
		);
	}
	const detected = detectSharedBrowserBinary(env, platform);
	if (detected !== undefined) {
		log(`✓ Detected browser for shared auth host: ${detected}`);
		return true;
	}
	log(
		"• No unconfined Brave/Chrome/Chromium detected; shared host will use agent-browser's installed Chromium.",
	);
	return true;
}

/** @param {string} nodeVer
 * @param {(line: string) => void} log
 */
function checkNodeVersion(nodeVer, log) {
	if (isSupportedNode(nodeVer)) {
		log(`✓ Node.js version is supported: ${nodeVer}`);
		return true;
	}
	log(
		`✗ Node running this doctor is unsupported: ${nodeVer} (requires >=24.22.3 <25 || >=26.13.1)`,
	);
	log("  Note: Pi may use a different runtime or Node executable.");
	return false;
}

/** @param {{
 *   env?: NodeJS.ProcessEnv;
 *   cwd?: string;
 *   platform?: NodeJS.Platform;
 * }} options
 * @param {(line: string) => void} log
 */
function buildDoctorCheckOptions(options, log) {
	return {
		...(options.env !== undefined ? { env: options.env } : {}),
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		...(options.platform !== undefined ? { platform: options.platform } : {}),
		log,
	};
}

/** @param {{
 *   argv?: readonly string[];
 *   env?: NodeJS.ProcessEnv;
 *   cwd?: string;
 *   platform?: NodeJS.Platform;
 *   nodeVersion?: string;
 *   log?: (line: string) => void;
 * }} [options]
 */
export function runDoctor(options = {}) {
	const argv = options.argv ?? process.argv.slice(2);
	const log = options.log ?? ((line) => console.log(line));
	if (argv.includes("--help") || argv.includes("-h")) {
		log(`pi-agent-browser-doctor

Usage: pi-agent-browser-doctor

Checks Node.js (>=24.22.3 <25 || >=26.13.1), agent-browser (or PI_AGENT_BROWSER_BIN, >= ${MINIMUM_AGENT_BROWSER_VERSION}),
Pi (>= ${MINIMUM_PI_VERSION}), and browser binary configuration (browser.executablePath,
AGENT_BROWSER_EXECUTABLE_PATH, or auto-detected Brave/Chrome/Chromium).`);
		return 0;
	}

	const checkOpts = buildDoctorCheckOptions(options, log);
	const checks = [
		checkNodeVersion(options.nodeVersion ?? process.versions.node, log),
		checkAgentBrowser(checkOpts),
		checkPi(checkOpts),
		checkBrowserBinary(checkOpts),
	];
	if (checks.includes(false)) {
		log("Doctor found setup failures.");
		return 1;
	}
	log("Doctor checks passed.");
	return 0;
}

if (import.meta.main) {
	process.exitCode = runDoctor();
}
