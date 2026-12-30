import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { buildPackage } from "./build.mjs";

/**
 * @typedef {{
 *   esbuildUrl: string;
 *   typescriptUrl: string;
 *   typeRoots: readonly string[];
 *   wsPackageDir: string;
 * }} ResolvedTooling
 */

/** @returns {ResolvedTooling | undefined} */
function localTooling() {
	try {
		const require = createRequire(import.meta.url);
		return {
			esbuildUrl: pathToFileURL(require.resolve("esbuild")).href,
			typescriptUrl: pathToFileURL(require.resolve("typescript/async")).href,
			typeRoots: [dirname(dirname(require.resolve("@types/node/package.json")))],
			wsPackageDir: dirname(require.resolve("ws/package.json")),
		};
	} catch {
		return;
	}
}

/** @param {string} url @returns {Promise<typeof import("esbuild")>} */
const loadEsbuild = (url) => import(url);
/** @param {string} url @returns {Promise<typeof import("typescript/async")>} */
const loadTypeScript = (url) => import(url);

/** @returns {"npm" | "pnpm" | "bun"} */
function packageManagerKind() {
	const userAgent = process.env.npm_config_user_agent ?? "";
	if (userAgent.startsWith("pnpm/")) {
		return "pnpm";
	}
	if (userAgent.startsWith("bun/")) {
		return "bun";
	}
	if (userAgent.startsWith("npm/")) {
		return "npm";
	}
	const name = basename(process.env.npm_execpath ?? "").toLowerCase();
	if (name.includes("pnpm")) {
		return "pnpm";
	}
	if (name.includes("bun")) {
		return "bun";
	}
	return "npm";
}

/** @param {"npm" | "pnpm" | "bun"} kind @returns {string[]} */
function installArgs(kind) {
	switch (kind) {
		case "pnpm":
			return ["install", "--ignore-scripts", "--no-lockfile"];
		case "bun":
			return ["install", "--ignore-scripts"];
		case "npm":
			return ["install", "--ignore-scripts", "--no-package-lock", "--no-audit", "--no-fund"];
	}
}

/** @param {readonly string[]} args @param {string} cwd */
function runPackageManager(args, cwd) {
	const manager = process.env.npm_execpath;
	if (manager !== undefined && manager.length > 0) {
		const extension = extname(manager).toLowerCase();
		if (extension === ".js" || extension === ".cjs" || extension === ".mjs") {
			execFileSync(process.execPath, [manager, ...args], { cwd, stdio: "inherit" });
		} else {
			execFileSync(manager, args, { cwd, stdio: "inherit" });
		}
		return;
	}
	execFileSync("npm", args, { cwd, stdio: "inherit" });
}

/** @param {ResolvedTooling} tooling */
async function runBuild(tooling) {
	const esbuild = await loadEsbuild(tooling.esbuildUrl);
	try {
		await buildPackage(esbuild, {
			typescript: await loadTypeScript(tooling.typescriptUrl),
			typeRoots: tooling.typeRoots,
			wsPackageDir: tooling.wsPackageDir,
		});
	} finally {
		await esbuild.stop();
	}
}

const local = localTooling();
if (local !== undefined) {
	await runBuild(local);
} else {
	// Git installs omit dev dependencies. Never install or prune the checkout's dependency tree.
	const prefix = mkdtempSync(join(tmpdir(), "pi-esbuild-"));
	try {
		writeFileSync(
			join(prefix, "package.json"),
			`${JSON.stringify(
				{
					name: "pi-agent-browser-native-prepare",
					private: true,
					version: "0.0.0",
					dependencies: {
						"@types/node": manifest.devDependencies["@types/node"],
						esbuild: manifest.devDependencies.esbuild,
						typescript: manifest.devDependencies.typescript,
						ws: manifest.devDependencies.ws,
					},
				},
				null,
				2,
			)}\n`,
		);
		runPackageManager(installArgs(packageManagerKind()), prefix);
		const require = createRequire(join(prefix, "package.json"));
		await runBuild({
			esbuildUrl: pathToFileURL(require.resolve("esbuild")).href,
			typescriptUrl: pathToFileURL(require.resolve("typescript/async")).href,
			typeRoots: [dirname(dirname(require.resolve("@types/node/package.json")))],
			wsPackageDir: dirname(require.resolve("ws/package.json")),
		});
	} finally {
		rmSync(prefix, { recursive: true, force: true });
	}
}
