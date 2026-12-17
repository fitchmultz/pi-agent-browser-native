#!/usr/bin/env node
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";
import { API, formatDiagnostics } from "typescript/async";

const root = resolve(import.meta.dirname, "..");
const distDir = resolve(root, "dist");
const cliEntry = resolve(root, "extensions/agent-browser/cli.ts");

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
	build({
		...sharedOptions,
		entryPoints: [resolve(root, "extensions/agent-browser/index.ts")],
		outfile: resolve(distDir, "extensions/agent-browser/index.js"),
	}),
	build({
		...sharedOptions,
		entryPoints: [cliEntry],
		outfile: resolve(distDir, "cli/config.js"),
	}),
]);

await using compiler = new API();
const declaration = await compiler.transpileDeclarationFromFile(cliEntry, {
	reportDiagnostics: true,
});
if (declaration.diagnostics !== undefined && declaration.diagnostics.length > 0) {
	throw new Error(formatDiagnostics(declaration.diagnostics, compiler));
}
writeFileSync(resolve(distDir, "cli/config.d.ts"), declaration.outputText);
chmodSync(resolve(root, "scripts/config-cli.mjs"), 0o755);
chmodSync(resolve(root, "scripts/doctor.mjs"), 0o755);
console.error("Built dist/extensions/agent-browser/index.js and dist/cli/config.js");
