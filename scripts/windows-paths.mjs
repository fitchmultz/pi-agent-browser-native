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

/**
 * npm installs a CMD shim on Windows. Launch the native executable behind it
 * so browser arguments remain an argv array instead of passing through cmd.exe.
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveWindowsAgentBrowser(env) {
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
		for (const modules of [join(dir, "node_modules"), join(dir, "..")]) {
			const cli = join(modules, "@agent-browser", "cli-win32-x64-msvc", "bin", "agent-browser.exe");
			if (isFile(cli)) {
				return cli;
			}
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
