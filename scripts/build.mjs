#!/usr/bin/env node
import { existsSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const distDir = resolve(root, "dist");
const cliEntry = resolve(root, "extensions/agent-browser/cli.ts");
const durableEntry = resolve(root, "src/durable/index.ts");
const srcDir = resolve(root, "src");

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
		esbuild.build({
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node24",
			sourcemap: false,
			minify: false,
			external: [],
			entryPoints: [durableEntry],
			outfile: resolve(distDir, "durable/index.js"),
		}),
	]);
	chmodSync(resolve(root, "scripts/config-cli.mjs"), 0o755);
	chmodSync(resolve(root, "scripts/doctor.mjs"), 0o755);
	// Type declarations are emitted when TypeScript is available (dev builds & publishing).
	if (!existsSync(resolve(root, "node_modules/typescript"))) {
		return;
	}
	const { API, EmitOnly, ModuleKind, ModuleResolutionKind, ScriptTarget, formatDiagnostics } =
		await import("typescript/async");
	await using compiler = new API();
	const declaration = await compiler.transpileDeclarationFromFile(cliEntry, {
		reportDiagnostics: true,
	});
	if (declaration.diagnostics !== undefined && declaration.diagnostics.length > 0) {
		throw new Error(formatDiagnostics(declaration.diagnostics, compiler));
	}
	writeFileSync(resolve(distDir, "cli/config.d.ts"), declaration.outputText);

	const durableProgram = await compiler.createProgram([durableEntry], {
		target: ScriptTarget.ES2024,
		lib: [
			"lib.es2024.d.ts",
			"lib.es2025.promise.d.ts",
			"lib.esnext.disposable.d.ts",
			"lib.dom.d.ts",
		],
		module: ModuleKind.NodeNext,
		moduleResolution: ModuleResolutionKind.NodeNext,
		strict: true,
		exactOptionalPropertyTypes: true,
		noUncheckedIndexedAccess: true,
		declaration: true,
		emitDeclarationOnly: true,
		rootDir: srcDir,
		outDir: resolve(distDir, "types"),
		skipLibCheck: true,
		types: ["node"],
	});
	const preEmitDiagnostics = [
		...(await durableProgram.getConfigFileParsingDiagnostics()),
		...(await durableProgram.getProgramDiagnostics()),
		...(await durableProgram.getGlobalDiagnostics()),
		...(await durableProgram.getSemanticDiagnostics()),
		...(await durableProgram.getDeclarationDiagnostics()),
	];
	if (preEmitDiagnostics.length > 0) {
		throw new Error(formatDiagnostics(preEmitDiagnostics, compiler));
	}
	const emitResult = await durableProgram.emit(EmitOnly.OnlyDts);
	if (emitResult.diagnostics.length > 0) {
		throw new Error(formatDiagnostics(emitResult.diagnostics, compiler));
	}
	writeFileSync(
		resolve(distDir, "durable/index.d.ts"),
		'export * from "../types/durable/index.js";\n',
	);
}

if (import.meta.main) {
	await buildPackage(await import("esbuild"));
}
