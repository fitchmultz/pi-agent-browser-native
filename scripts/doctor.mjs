#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
	closeSync,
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

/** @param {string} cmd
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 */
function readVersionOutput(cmd, args, env, cwd) {
	try {
		return execFileSync(cmd, [...args], {
			cwd: resolveDoctorCwd(cwd),
			encoding: "utf8",
			timeout: 8_000,
			windowsHide: true,
			...(env ? { env } : {}),
		}).trim();
	} catch {
		return;
	}
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 */
function getAgentBrowserBinary(env = process.env, platform = process.platform) {
	if (platform === "win32") {
		return resolveWindowsAgentBrowser(env);
	}
	const override = env.PI_AGENT_BROWSER_BIN?.trim();
	return override !== undefined && override.length > 0 ? override : "agent-browser";
}

/** @param {string} binary
 * @param {string | undefined} abRaw
 * @param {(line: string) => void} log
 */
function reportAgentBrowserCheck(binary, abRaw, log) {
	const hasRaw = abRaw !== undefined && abRaw.length > 0;
	const abVer = hasRaw ? parseSemver(abRaw) : undefined;
	const abMin = parseSemver(MINIMUM_AGENT_BROWSER_VERSION) ?? [0, 45, 0];
	if (abVer && cmpSemver(abVer, abMin) >= 0) {
		log(`✓ ${binary} version ${abVer.join(".")} (>= ${MINIMUM_AGENT_BROWSER_VERSION})`);
		return true;
	}
	log(
		`✗ ${binary} ${hasRaw ? `is too old (${abRaw})` : "is not installed on PATH"} (requires >= ${MINIMUM_AGENT_BROWSER_VERSION})`,
	);
	return false;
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
	const binary = getAgentBrowserBinary(env, options.platform);
	if (binary === undefined) {
		log(
			`✗ agent-browser.exe is not installed on PATH (requires >= ${MINIMUM_AGENT_BROWSER_VERSION})`,
		);
		return false;
	}
	const abRaw = readVersionOutput(binary, ["--version"], env, options.cwd);
	return reportAgentBrowserCheck(binary, abRaw, log);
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
 */
function readPiVersion(sourceEnv = process.env, cwd, platform = process.platform) {
	const env = buildAbsolutePathEnv(sourceEnv, platform);
	if (env === undefined) {
		return;
	}
	return platform === "win32"
		? readVersionOutput(sourceEnv.ComSpec ?? "cmd.exe", ["/d", "/c", "pi", "--version"], env, cwd)
		: readVersionOutput("pi", ["--version"], env, cwd);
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
	const piRaw = readPiVersion(options.env, options.cwd, options.platform);
	const hasRaw = piRaw !== undefined && piRaw.length > 0;
	const piVer = hasRaw ? parseSemver(piRaw) : undefined;
	const piMin = parseSemver(MINIMUM_PI_VERSION);
	if (piVer && piMin && cmpSemver(piVer, piMin) >= 0) {
		log(`✓ Pi version satisfies the minimum runtime floor: ${piVer.join(".")}`);
		return true;
	}
	log(
		`✗ Pi ${hasRaw ? `version ${piRaw} is below` : "was not found on PATH; requires"} >= ${MINIMUM_PI_VERSION}`,
	);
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

/** @param {string} filePath */
function readConfiguredExecutablePathFromFile(filePath) {
	if (!existsSync(filePath)) {
		return;
	}
	try {
		/** @type {unknown} */
		const parsed = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isRecord(parsed) || !isRecord(parsed.browser)) {
			return;
		}
		const rawPath = parsed.browser.executablePath;
		return typeof rawPath === "string" && rawPath.trim().length > 0 ? rawPath.trim() : undefined;
	} catch {
		return;
	}
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 */
function readConfiguredBrowserExecutablePath(env = process.env, cwd) {
	const globalOverride = env.PI_AGENT_BROWSER_GLOBAL_CONFIG?.trim();
	const globalPath =
		globalOverride !== undefined && globalOverride.length > 0
			? resolveDoctorPath(expandHome(globalOverride), cwd)
			: join(homedir(), ".pi", "config", "pi-agent-browser-native", "config.json");
	let executablePath = readConfiguredExecutablePathFromFile(globalPath);
	const explicitOverride = env.PI_AGENT_BROWSER_CONFIG?.trim();
	if (explicitOverride !== undefined && explicitOverride.length > 0) {
		const fromOverride = readConfiguredExecutablePathFromFile(
			resolveDoctorPath(expandHome(explicitOverride), cwd),
		);
		if (fromOverride !== undefined) {
			executablePath = fromOverride;
		}
	}
	return executablePath;
}

/** @param {string} candidate */
function isUsableUnixBrowser(candidate) {
	try {
		return statSync(candidate).isFile() && !isSnapWrappedBrowser(candidate);
	} catch {
		return false;
	}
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
	const configPath = readConfiguredBrowserExecutablePath(env, options.cwd);
	if (configPath !== undefined) {
		if (existsSync(configPath)) {
			log(`✓ browser.executablePath set: ${configPath}`);
			return true;
		}
		log(`✗ browser.executablePath not found: ${configPath}`);
		return false;
	}
	const configured = env.AGENT_BROWSER_EXECUTABLE_PATH;
	if (configured !== undefined && configured.length > 0) {
		log(`✓ AGENT_BROWSER_EXECUTABLE_PATH set: ${configured}`);
		return true;
	}
	const detected = detectSharedBrowserBinary(env, options.platform);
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
