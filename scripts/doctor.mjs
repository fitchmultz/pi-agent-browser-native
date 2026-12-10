#!/usr/bin/env node
import { execFileSync } from "node:child_process";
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
import { createRequire } from "node:module";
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
	isFile,
	npmShimModules,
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
function isSupportedNode(version) {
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

/** @returns {string} */
function resolveDoctorCwd() {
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

/** @param {string} targetPath */
function resolveDoctorPath(targetPath) {
	return isAbsolute(targetPath) ? resolve(targetPath) : resolve(resolveDoctorCwd(), targetPath);
}

/** @param {string} cmd
 * @param {readonly string[]} args
 */
function readVersionOutput(cmd, args) {
	try {
		return execFileSync(cmd, [...args], {
			cwd: resolveDoctorCwd(),
			encoding: "utf8",
			timeout: 8_000,
		}).trim();
	} catch {
		return;
	}
}

function getAgentBrowserBinary() {
	if (process.platform === "win32") {
		return resolveWindowsAgentBrowser(process.env);
	}
	const override = process.env.PI_AGENT_BROWSER_BIN?.trim();
	return override !== undefined && override.length > 0 ? override : "agent-browser";
}

function checkAgentBrowser() {
	const binary = getAgentBrowserBinary();
	const abRaw = binary === undefined ? undefined : readVersionOutput(binary, ["--version"]);
	const hasRaw = abRaw !== undefined && abRaw.length > 0;
	const abVer = hasRaw ? parseSemver(abRaw) : undefined;
	const abMin = parseSemver(MINIMUM_AGENT_BROWSER_VERSION) ?? [0, 45, 0];
	if (binary !== undefined && abVer && cmpSemver(abVer, abMin) >= 0) {
		console.log(`✓ ${binary} version ${abVer.join(".")} (>= ${MINIMUM_AGENT_BROWSER_VERSION})`);
		return true;
	}
	console.log(
		`✗ ${binary ?? "agent-browser.exe"} ${hasRaw ? `is too old (${abRaw})` : "is not installed on PATH"} (requires >= ${MINIMUM_AGENT_BROWSER_VERSION})`,
	);
	return false;
}

/** @param {string} dir */
function resolveWindowsPiScript(dir) {
	if (!isFile(join(dir, "pi.cmd"))) {
		return;
	}
	const root = join(npmShimModules(dir), "@earendil-works", "pi-coding-agent");
	try {
		/** @type {unknown} */
		const manifest = createRequire(import.meta.url)(join(root, "package.json"));
		if (isRecord(manifest) && isRecord(manifest.bin) && typeof manifest.bin.pi === "string") {
			const entry = join(root, manifest.bin.pi);
			return isFile(entry) ? entry : undefined;
		}
	} catch {
		return;
	}
	return;
}

function readPiVersion() {
	for (const dir of absolutePathDirectories(process.env)) {
		if (process.platform === "win32") {
			const executable = join(dir, "pi.exe");
			if (isFile(executable)) {
				return readVersionOutput(executable, ["--version"]);
			}
			const script = resolveWindowsPiScript(dir);
			if (script !== undefined) {
				return readVersionOutput(process.execPath, [script, "--version"]);
			}
		} else {
			const executable = join(dir, "pi");
			try {
				accessSync(executable, constants.X_OK);
			} catch {
				continue;
			}
			if (isFile(executable)) {
				return readVersionOutput(executable, ["--version"]);
			}
		}
	}
	return;
}

function checkPi() {
	const piRaw = readPiVersion();
	const hasRaw = piRaw !== undefined && piRaw.length > 0;
	const piVer = hasRaw ? parseSemver(piRaw) : undefined;
	const piMin = parseSemver(MINIMUM_PI_VERSION);
	if (piVer && piMin && cmpSemver(piVer, piMin) >= 0) {
		console.log(`✓ Pi version satisfies the minimum runtime floor: ${piVer.join(".")}`);
		return true;
	}
	console.log(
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

function readConfiguredBrowserExecutablePath() {
	const globalOverride = process.env.PI_AGENT_BROWSER_GLOBAL_CONFIG?.trim();
	const globalPath =
		globalOverride !== undefined && globalOverride.length > 0
			? resolveDoctorPath(expandHome(globalOverride))
			: join(homedir(), ".pi", "config", "pi-agent-browser-native", "config.json");
	let executablePath = readConfiguredExecutablePathFromFile(globalPath);
	const explicitOverride = process.env.PI_AGENT_BROWSER_CONFIG?.trim();
	if (explicitOverride !== undefined && explicitOverride.length > 0) {
		const fromOverride = readConfiguredExecutablePathFromFile(
			resolveDoctorPath(expandHome(explicitOverride)),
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

function collectUnixBrowserDirs() {
	/** @type {Set<string>} */
	const dirs = new Set();
	if (process.env.PREFIX !== undefined && process.env.PREFIX.length > 0) {
		dirs.add(join(process.env.PREFIX, "bin"));
	}
	if (process.env.PATH !== undefined && process.env.PATH.length > 0) {
		for (const entry of process.env.PATH.split(delimiter)) {
			if (entry.length > 0) {
				dirs.add(entry);
			}
		}
	}
	if (process.platform === "linux") {
		dirs.add("/usr/bin");
	}
	return [...dirs];
}

function detectSharedBrowserBinary() {
	if (process.platform === "win32") {
		return detectWindowsBrowser(process.env);
	}
	if (process.platform === "darwin") {
		return [
			"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		].find((candidate) => existsSync(candidate));
	}
	const dirs = collectUnixBrowserDirs();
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

function checkBrowserBinary() {
	const configPath = readConfiguredBrowserExecutablePath();
	if (configPath !== undefined) {
		if (existsSync(configPath)) {
			console.log(`✓ browser.executablePath set: ${configPath}`);
			return true;
		}
		console.log(`✗ browser.executablePath not found: ${configPath}`);
		return false;
	}
	const configured = process.env.AGENT_BROWSER_EXECUTABLE_PATH;
	if (configured !== undefined && configured.length > 0) {
		console.log(`✓ AGENT_BROWSER_EXECUTABLE_PATH set: ${configured}`);
		return true;
	}
	const detected = detectSharedBrowserBinary();
	if (detected !== undefined) {
		console.log(`✓ Detected browser for shared auth host: ${detected}`);
		return true;
	}
	console.log(
		"• No unconfined Brave/Chrome/Chromium detected; shared host will use agent-browser's installed Chromium.",
	);
	return true;
}

function main() {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log(`pi-agent-browser-doctor

Usage: pi-agent-browser-doctor

Checks Node.js (>=24.22.3 <25 || >=26.13.1), agent-browser (or PI_AGENT_BROWSER_BIN, >= ${MINIMUM_AGENT_BROWSER_VERSION}),
Pi (>= ${MINIMUM_PI_VERSION}), and browser binary configuration (browser.executablePath,
AGENT_BROWSER_EXECUTABLE_PATH, or auto-detected Brave/Chrome/Chromium).`);
		return 0;
	}

	let failures = 0;
	const nodeVer = process.versions.node;
	if (isSupportedNode(nodeVer)) {
		console.log(`✓ Node.js version is supported: ${nodeVer}`);
	} else {
		console.log(
			`✗ Node running this doctor is unsupported: ${nodeVer} (requires >=24.22.3 <25 || >=26.13.1)`,
		);
		console.log("  Note: Pi may use a different runtime or Node executable.");
		failures += 1;
	}

	if (!checkAgentBrowser()) {
		failures += 1;
	}

	if (!checkPi()) {
		failures += 1;
	}

	if (!checkBrowserBinary()) {
		failures += 1;
	}

	if (failures > 0) {
		console.log("Doctor found setup failures.");
		return 1;
	}
	console.log("Doctor checks passed.");
	return 0;
}

if (import.meta.main) {
	process.exitCode = main();
}
