#!/usr/bin/env node
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const distDir = resolve(root, "dist");
const cliEntry = resolve(root, "extensions/agent-browser/cli.ts");
const durableEntry = resolve(root, "src/durable/index.ts");
const srcDir = resolve(root, "src");

/**
 * @typedef {{
 *   typescript: typeof import("typescript/async");
 *   typeRoots: readonly string[];
 *   wsPackageDir: string;
 * }} DeclarationTooling
 */

const CREATE_REQUIRE_SHIM =
	'import { createRequire as requireFrom } from "node:module";\nconst require = requireFrom(import.meta.url);\n';

/** @param {readonly import("esbuild").OutputFile[] | undefined} outputFiles */
function writeBundledOutputs(outputFiles) {
	if (outputFiles === undefined) {
		throw new Error("esbuild build with write: false did not return outputFiles.");
	}
	for (const file of outputFiles) {
		mkdirSync(dirname(file.path), { recursive: true });
		if (/^var __require\s*=/mu.test(file.text)) {
			writeFileSync(file.path, `${CREATE_REQUIRE_SHIM}${file.text}`);
		} else {
			writeFileSync(file.path, file.contents);
		}
	}
}

/** @param {typeof import("esbuild")} esbuild
 * @param {DeclarationTooling | undefined} tooling
 */
export async function buildPackage(esbuild, tooling) {
	if (tooling === undefined) {
		throw new Error(
			"buildPackage requires a resolved TypeScript compiler and typeRoots for declaration emission.",
		);
	}
	const wsLicense = readFileSync(resolve(tooling.wsPackageDir, "LICENSE"), "utf8");
	const wsWrapperPath = resolve(tooling.wsPackageDir, "wrapper.mjs");
	rmSync(distDir, { recursive: true, force: true });

	/** @type {import("esbuild").Plugin} */
	const wsLicensePlugin = {
		name: "ws-license",
		setup(build) {
			build.onLoad({ filter: /wrapper\.mjs$/ }, (args) => {
				if (resolve(args.path) !== wsWrapperPath) {
					return null;
				}
				return {
					contents: `/*! ws license\n${wsLicense}*/\n${readFileSync(args.path, "utf8")}`,
					loader: "js",
				};
			});
		},
	};

	const sharedOptions = {
		bundle: true,
		format: /** @type {const} */ ("esm"),
		platform: /** @type {const} */ ("node"),
		target: "node24",
		sourcemap: false,
		minify: false,
		write: false,
		// Bundle the CommonJS CDP client without adding an npm runtime dependency.
		nodePaths: [dirname(tooling.wsPackageDir)],
		plugins: [wsLicensePlugin],
		external: [
			"@earendil-works/pi-ai",
			"@earendil-works/pi-coding-agent",
			"@earendil-works/pi-tui",
			"typebox",
		],
	};

	const [extensionResult, cliResult] = await Promise.all([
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
	writeBundledOutputs(extensionResult.outputFiles);
	writeBundledOutputs(cliResult.outputFiles);
	chmodSync(resolve(root, "scripts/config-cli.mjs"), 0o755);
	chmodSync(resolve(root, "scripts/doctor.mjs"), 0o755);
	const { API, EmitOnly, ModuleKind, ModuleResolutionKind, ScriptTarget, formatDiagnostics } =
		tooling.typescript;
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
		typeRoots: [...tooling.typeRoots],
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

/** @returns {Promise<DeclarationTooling>} */
async function resolveLocalTooling() {
	try {
		const require = createRequire(import.meta.url);
		const typeRoots = [dirname(dirname(require.resolve("@types/node/package.json")))];
		const wsPackageDir = dirname(require.resolve("ws/package.json"));
		return { typescript: await import("typescript/async"), typeRoots, wsPackageDir };
	} catch (error) {
		throw new Error(
			"TypeScript, @types/node, and ws are required to build; install devDependencies first.",
			{ cause: error },
		);
	}
}

if (import.meta.main) {
	const esbuild = await import("esbuild");
	try {
		await buildPackage(esbuild, await resolveLocalTooling());
	} finally {
		await esbuild.stop();
	}
}
