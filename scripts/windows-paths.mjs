import {
	closeSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, win32 } from "node:path";

/** @param {string} path */
function isFile(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** @param {string} path */
export function isWindowsExecutable(path) {
	if (!isFullyQualifiedPath(path) || extname(path).toLowerCase() !== ".exe" || !isFile(path)) {
		return false;
	}
	let fd;
	try {
		fd = openSync(path, "r");
		return hasPeHeader(fd);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			closeSync(fd);
		}
	}
}

/** @param {number} fd */
function hasPeHeader(fd) {
	const stat = fstatSync(fd);
	const header = Buffer.alloc(64);
	if (
		!stat.isFile() ||
		stat.size < header.length ||
		readSync(fd, header, 0, header.length, 0) !== header.length ||
		header.readUInt16LE(0) !== 0x5a4d
	) {
		return false;
	}
	const offset = header.readUInt32LE(60);
	const pePrefixSize = 26; // signature, COFF header, and optional header magic
	if (
		offset < header.length ||
		offset + pePrefixSize > stat.size ||
		readSync(fd, header, 0, pePrefixSize, offset) !== pePrefixSize ||
		header.readUInt32LE(0) !== 0x00004550
	) {
		return false;
	}
	return hasExecutableCoffHeader(header, stat.size - offset);
}

/** @param {Buffer} header
 * @param {number} remainingBytes
 */
function hasExecutableCoffHeader(header, remainingBytes) {
	const sectionCount = header.readUInt16LE(6);
	const optionalSize = header.readUInt16LE(20);
	const characteristics = header.readUInt16LE(22);
	const magic = header.readUInt16LE(24);
	return (
		(characteristics & 0x2002) === 0x0002 &&
		sectionCount > 0 &&
		((magic === 0x10b && optionalSize >= 96) || (magic === 0x20b && optionalSize >= 112)) &&
		24 + optionalSize + sectionCount * 40 <= remainingBytes
	);
}

/** @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @returns {string | undefined}
 */
export function getWindowsEnvValue(env, name) {
	const target = name.toUpperCase();
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === target && value !== undefined) {
			return value;
		}
	}
	return;
}

/** @param {string | undefined} raw
 * @returns {string | undefined}
 */
export function normalizeWindowsPathOverride(raw) {
	const trimmed = raw?.trim();
	if (trimmed === undefined || trimmed.length === 0) {
		return;
	}
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		const unquoted = trimmed.slice(1, -1).trim();
		return unquoted.length > 0 ? unquoted : undefined;
	}
	return trimmed;
}

/** @param {string} path
 * @param {NodeJS.Platform} [platform]
 */
function isFullyQualifiedPath(path, platform = process.platform) {
	if (platform === "win32") {
		return win32.isAbsolute(path) && win32.parse(path).root.length > 1;
	}
	return isAbsolute(path);
}

/** @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 */
export function* absolutePathDirectories(env, platform = process.platform) {
	const path = getWindowsEnvValue(env, "PATH");
	const sep = platform === "win32" ? ";" : delimiter;
	for (const entry of path?.split(sep) ?? []) {
		const dir = entry.replace(/^"|"$/gu, "");
		if (isFullyQualifiedPath(dir, platform)) {
			yield dir;
		}
	}
}

/** @param {string} candidate @returns {string | undefined} */
function existingRealPath(candidate) {
	try {
		return realpathSync(candidate);
	} catch {
		return;
	}
}

/**
 * pnpm's Windows `.cmd` shim points at its global store instead of a sibling node_modules folder.
 * Resolve the package root from that shim target only.
 * @param {string} shimDir
 * @returns {string | undefined}
 */
function pnpmShimPackageRoot(shimDir) {
	let content;
	try {
		content = readFileSync(join(shimDir, "agent-browser.cmd"), "utf8");
	} catch {
		return;
	}
	const shimRoot = shimDir.replaceAll("\\", "/").replace(/\/+$/u, "");
	/** @type {string[]} */
	const tokens = [];
	for (const match of content.matchAll(/"([^"\r\n]+)"/gu)) {
		const token = match[1];
		if (token !== undefined) {
			tokens.push(token);
		}
	}
	for (const match of content.matchAll(
		/(?:^|\s)([^\s"']*node_modules[\\/]agent-browser[\\/][^\s"']*)/giu,
	)) {
		const token = match[1];
		if (token !== undefined) {
			tokens.push(token);
		}
	}
	for (const token of tokens) {
		const normalized = token.replaceAll("\\", "/").replace(/%~dp0|%dp0%/giu, () => `${shimRoot}/`);
		const root = /^(.*?node_modules\/agent-browser)(?:\/|$)/iu.exec(normalized)?.[1];
		if (root === undefined) {
			continue;
		}
		const candidate =
			/^[A-Za-z]:\//u.test(root) || root.startsWith("/") ? root : join(shimDir, root);
		const real = existingRealPath(candidate);
		if (real !== undefined) {
			return real;
		}
	}
	return;
}

/** @param {string} packageRoot
 * @param {NodeJS.Architecture} arch
 */
function nativeExecutableInPackageRoot(packageRoot, arch) {
	// Match the published npm layout as data. Never load the package's resolver into Pi.
	for (const candidate of arch === "arm64" ? ["arm64", "x64"] : ["x64"]) {
		const exe = join(packageRoot, "bin", `agent-browser-win32-${candidate}.exe`);
		if (isWindowsExecutable(exe)) {
			return exe;
		}
	}
	return resolveHoistedNativeExecutable(packageRoot);
}

/** @param {string} shimDir
 * @param {NodeJS.Architecture} arch
 */
function resolveNpmNativeExecutable(shimDir, arch) {
	if ((arch !== "x64" && arch !== "arm64") || !isFile(join(shimDir, "agent-browser.cmd"))) {
		return;
	}
	const modules =
		basename(shimDir).toLowerCase() === ".bin" ? dirname(shimDir) : join(shimDir, "node_modules");
	const siblingRoot = existingRealPath(join(modules, "agent-browser"));
	if (siblingRoot !== undefined) {
		const executable = nativeExecutableInPackageRoot(siblingRoot, arch);
		if (executable !== undefined) {
			return executable;
		}
	}
	const pnpmRoot = pnpmShimPackageRoot(shimDir);
	return pnpmRoot === undefined ? undefined : nativeExecutableInPackageRoot(pnpmRoot, arch);
}

/** @param {string} packageRoot */
function resolveHoistedNativeExecutable(packageRoot) {
	// ARM64 Windows can use the published x64 package through emulation.
	for (let dir = packageRoot; ; dir = dirname(dir)) {
		if (basename(dir).toLowerCase() !== "node_modules") {
			const exe = join(
				dir,
				"node_modules",
				"@agent-browser",
				"cli-win32-x64-msvc",
				"bin",
				"agent-browser.exe",
			);
			if (isWindowsExecutable(exe)) {
				return exe;
			}
		}
		if (dir === dirname(dir)) {
			return;
		}
	}
}

/**
 * npm installs a CMD shim on Windows. Launch the native executable behind it
 * so browser arguments remain an argv array instead of passing through cmd.exe.
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Architecture} [arch]
 */
export function resolveWindowsAgentBrowser(env, arch = process.arch) {
	const override = normalizeWindowsPathOverride(env["PI_AGENT_BROWSER_BIN"]);
	if (override !== undefined && isWindowsExecutable(override)) {
		return override;
	}
	for (const dir of absolutePathDirectories(env)) {
		const executable = join(dir, "agent-browser.exe");
		if (isWindowsExecutable(executable)) {
			return executable;
		}
		const cli = resolveNpmNativeExecutable(dir, arch);
		if (cli !== undefined) {
			return cli;
		}
	}
	return;
}

/** @param {NodeJS.ProcessEnv} env */
export function detectWindowsBrowser(env) {
	const override = normalizeWindowsPathOverride(env["AGENT_BROWSER_EXECUTABLE_PATH"]);
	if (override !== undefined && isWindowsExecutable(override)) {
		return override;
	}
	const roots = [
		getWindowsEnvValue(env, "ProgramFiles"),
		getWindowsEnvValue(env, "ProgramFiles(x86)"),
		getWindowsEnvValue(env, "LOCALAPPDATA"),
	];
	for (const executable of [
		["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
		["Google", "Chrome", "Application", "chrome.exe"],
		["Chromium", "Application", "chrome.exe"],
	]) {
		for (const root of roots) {
			if (root === undefined || !isFullyQualifiedPath(root)) {
				continue;
			}
			const candidate = join(root, ...executable);
			if (isWindowsExecutable(candidate)) {
				return candidate;
			}
		}
	}
	return;
}
