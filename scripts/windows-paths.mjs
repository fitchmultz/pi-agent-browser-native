import { realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, parse } from "node:path";

const require = createRequire(import.meta.url);

/** @param {string} path */
export function isFile(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** @param {string} path */
function isNativeExecutable(path) {
	try {
		const stat = statSync(path);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

/** @param {string} path */
export function isFullyQualifiedPath(path) {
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

/** @param {string} shimDir */
export function npmShimModules(shimDir) {
	// Global npm shims live in the prefix; local shims live in node_modules/.bin.
	return basename(shimDir).toLowerCase() === ".bin"
		? dirname(shimDir)
		: join(shimDir, "node_modules");
}

/** @param {string} shimDir
 * @param {NodeJS.Architecture} arch
 */
function resolveNpmNativeExecutable(shimDir, arch) {
	if (!isFile(join(shimDir, "agent-browser.cmd"))) {
		return;
	}
	try {
		const packageRoot = realpathSync(join(npmShimModules(shimDir), "agent-browser"));
		/** @type {unknown} */
		const native = require(join(packageRoot, "scripts", "native.js"));
		if (!isNativeResolver(native)) {
			return;
		}
		const target = native.nativeTarget("win32", arch);
		if (target !== null) {
			const binary = native.findNativeBinary(packageRoot, target);
			if (
				typeof binary === "string" &&
				isFullyQualifiedPath(binary) &&
				isNativeExecutable(binary)
			) {
				return binary;
			}
		}
	} catch {
		// A stale shim or incomplete install must not mask a usable later PATH entry.
		return;
	}
	return;
}

/**
 * @param {unknown} value
 * @returns {value is {nativeTarget: (os: "win32", arch: NodeJS.Architecture) => unknown, findNativeBinary: (root: string, target: unknown) => unknown}}
 */
function isNativeResolver(value) {
	return (
		typeof value === "object" &&
		value !== null &&
		"nativeTarget" in value &&
		typeof value.nativeTarget === "function" &&
		"findNativeBinary" in value &&
		typeof value.findNativeBinary === "function"
	);
}

/**
 * npm installs a CMD shim on Windows. Launch the native executable behind it
 * so browser arguments remain an argv array instead of passing through cmd.exe.
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Architecture} [arch]
 */
export function resolveWindowsAgentBrowser(env, arch = process.arch) {
	const override = env.PI_AGENT_BROWSER_BIN?.trim();
	if (override !== undefined && override.length > 0) {
		return isFullyQualifiedPath(override) && isNativeExecutable(override) ? override : undefined;
	}
	for (const dir of absolutePathDirectories(env)) {
		const executable = join(dir, "agent-browser.exe");
		if (isNativeExecutable(executable)) {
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
	const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA];
	for (const executable of [
		["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
		["Google", "Chrome", "Application", "chrome.exe"],
		["Chromium", "Application", "chrome.exe"],
	]) {
		for (const root of roots) {
			if (root === undefined || root.length === 0) {
				continue;
			}
			const candidate = join(root, ...executable);
			if (isFile(candidate)) {
				return candidate;
			}
		}
	}
	return;
}
