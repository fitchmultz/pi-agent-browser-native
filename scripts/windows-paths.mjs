import { statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** @param {string} path */
function isFile(path) {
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

/** @param {string} shimDir
 * @param {NodeJS.Architecture} arch
 */
function resolveNpmNativeExecutable(shimDir, arch) {
	const names =
		arch === "arm64"
			? ["agent-browser-win32-arm64.exe", "agent-browser-win32-x64.exe"]
			: ["agent-browser-win32-x64.exe"];
	// A global shim lives in the npm prefix; a project shim lives in node_modules/.bin.
	for (const modules of [join(shimDir, "node_modules"), join(shimDir, "..")]) {
		const packageRoot = join(modules, "agent-browser");
		// Match upstream: prefer the package-local binary over the optional platform package.
		const candidates = names.map((name) => join(packageRoot, "bin", name));
		for (const deps of [join(packageRoot, "node_modules"), modules]) {
			candidates.push(
				join(deps, "@agent-browser", "cli-win32-x64-msvc", "bin", "agent-browser.exe"),
			);
		}
		const cli = candidates.find(isNativeExecutable);
		if (cli !== undefined) {
			return cli;
		}
	}
	return;
}

/**
 * npm installs a CMD shim on Windows. Launch the native executable behind it
 * so browser arguments remain an argv array instead of passing through cmd.exe.
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Architecture} [arch]
 */
export function resolveWindowsAgentBrowser(env, arch = process.arch) {
	const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1];
	for (const entry of path?.split(delimiter) ?? []) {
		const dir = entry.replace(/^"|"$/gu, "");
		if (dir.length === 0) {
			continue;
		}
		const executable = join(dir, "agent-browser.exe");
		if (isFile(executable)) {
			return executable;
		}
		if (!isFile(join(dir, "agent-browser.cmd"))) {
			continue;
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
