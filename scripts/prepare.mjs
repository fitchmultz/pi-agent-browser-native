import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { buildPackage } from "./build.mjs";

function localEsbuild() {
	try {
		import.meta.resolve("esbuild");
		return true;
	} catch {
		return false;
	}
}

/** @param {string} url @returns {Promise<typeof import("esbuild")>} */
const loadEsbuild = (url) => import(url);

if (localEsbuild()) {
	await buildPackage(await import("esbuild"));
} else {
	// Git installs omit dev dependencies. Never install or prune the checkout's dependency tree.
	const prefix = mkdtempSync(join(tmpdir(), "pi-esbuild-"));
	try {
		const args = [
			"install",
			"--prefix",
			prefix,
			"--no-save",
			"--no-package-lock",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			`esbuild@${manifest.devDependencies.esbuild}`,
		];
		const npm = process.env.npm_execpath;
		if (npm !== undefined && npm.length > 0) {
			execFileSync(process.execPath, [npm, ...args], { cwd: prefix, stdio: "inherit" });
		} else {
			execFileSync("npm", args, { cwd: prefix, stdio: "inherit" });
		}
		const require = createRequire(join(prefix, "package.json"));
		const moduleUrl = pathToFileURL(require.resolve("esbuild")).href;
		await buildPackage(await loadEsbuild(moduleUrl));
	} finally {
		rmSync(prefix, { recursive: true, force: true });
	}
}
