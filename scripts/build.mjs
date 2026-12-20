#!/usr/bin/env node
import { existsSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const distDir = resolve(root, "dist");
const cliEntry = resolve(root, "extensions/agent-browser/cli.ts");

/** @param {typeof import("esbuild")} esbuild */
export async function buildPackage(esbuild) {
	rmSync(distDir, { recursive: true, force: true });

	const sharedOptions = {
		bundle: true,
		format: /** @type {const} */ ("esm"),
		platform: /** @type {const} */ ("node"),
		target: "node24",
		sourcemap: false,
		minify: false,
		external: [
			"@earendil-works/pi-ai",
			"@earendil-works/pi-coding-agent",
			"@earendil-works/pi-tui",
			"typebox",
		],
	};

	await Promise.all([
		esbuild.build({
			...sharedOptions,
			entryPoints: [resolve(root, "extensions/agent-browser/index.ts")],
			outdir: resolve(distDir, "extensions/agent-browser"),
			splitting: true,
		}),
		esbuild.build({
			...sharedOptions,
			entryPoints: [cliEntry],
			outfile: resolve(distDir, "cli/config.js"),
		}),
	]);
	chmodSync(resolve(root, "scripts/config-cli.mjs"), 0o755);
	chmodSync(resolve(root, "scripts/doctor.mjs"), 0o755);
	// The CLI's type declaration is only consumed by development checks.
	if (!existsSync(resolve(root, "node_modules/typescript"))) {
		return;
	}
	const { API, formatDiagnostics } = await import("typescript/async");
	await using compiler = new API();
	const declaration = await compiler.transpileDeclarationFromFile(cliEntry, {
		reportDiagnostics: true,
	});
	if (declaration.diagnostics !== undefined && declaration.diagnostics.length > 0) {
		throw new Error(formatDiagnostics(declaration.diagnostics, compiler));
	}
	writeFileSync(resolve(distDir, "cli/config.d.ts"), declaration.outputText);
}

if (import.meta.main) {
	await buildPackage(await import("esbuild"));
}
