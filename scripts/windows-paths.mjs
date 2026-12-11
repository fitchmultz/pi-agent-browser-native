import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, parse } from "node:path";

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

/** @param {string} path */
function isFullyQualifiedPath(path) {
	return isAbsolute(path) && (process.platform !== "win32" || parse(path).root.length > 1);
}

/** @param {NodeJS.ProcessEnv} env */
export function* absolutePathDirectories(env) {
	const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1];
	for (const entry of path?.split(delimiter) ?? []) {
		const dir = entry.replace(/^"|"$/gu, "");
		if (isFullyQualifiedPath(dir)) {
			yield dir;
		}
	}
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
	let packageRoot;
	try {
		packageRoot = realpathSync(join(modules, "agent-browser"));
	} catch {
		return;
	}
	// Match the published npm layout as data. Never load the package's resolver into Pi.
	for (const candidate of arch === "arm64" ? ["arm64", "x64"] : ["x64"]) {
		const exe = join(packageRoot, "bin", `agent-browser-win32-${candidate}.exe`);
		if (isWindowsExecutable(exe)) {
			return exe;
		}
	}
	return resolveHoistedNativeExecutable(packageRoot);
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
	const override = env.PI_AGENT_BROWSER_BIN?.trim();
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
	const override = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
	if (override !== undefined && isWindowsExecutable(override)) {
		return override;
	}
	const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA];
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
