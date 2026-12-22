#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { mock } from "node:test";

const root = resolve(import.meta.dirname, "..");
const smokePi = process.argv.includes("--smoke-pi");
const listFiles = process.argv.includes("--list-files");

const REQUIRED_PACKED_FILES = [
	"package.json",
	"dist/extensions/agent-browser/index.js",
	"dist/cli/config.js",
	"scripts/config-cli.mjs",
	"scripts/doctor.mjs",
	"scripts/agent-browser-target.mjs",
	"scripts/windows-paths.mjs",
	"README.md",
	"LICENSE",
];

const FORBIDDEN_PREFIXES = [
	"test/",
	".github/",
	"extensions/",
	"docs/",
	"AGENTS.md",
	"scripts/build.mjs",
	"scripts/prepare.mjs",
];

/** @param {string} cwd
 * @param {readonly string[]} args
 */
function runNpm(cwd, args) {
	const npmExecPath = process.env.npm_execpath;
	const hasNpmExecPath = npmExecPath !== undefined && npmExecPath.length > 0;
	if (!hasNpmExecPath && process.platform === "win32") {
		throw new Error("On Windows, run npm run verify:package so npm_execpath is set.");
	}
	return execFileSync(
		hasNpmExecPath ? process.execPath : "npm",
		hasNpmExecPath ? [npmExecPath, ...args] : args,
		{
			cwd,
			encoding: "utf8",
			maxBuffer: 20 * 1024 * 1024,
		},
	);
}

/** @param {string} tempDir */
function getTarballPath(tempDir) {
	const override = process.env.PI_AGENT_BROWSER_RELEASE_TARBALL?.trim();
	if (override !== undefined && override.length > 0) {
		assert.ok(existsSync(override), `Retained tarball not found: ${override}`);
		return resolve(override);
	}
	runNpm(root, ["pack", "--pack-destination", tempDir, "--silent"]);
	const filename = readdirSync(tempDir).find((entry) => entry.endsWith(".tgz"));
	assert.ok(
		typeof filename === "string" && filename.length > 0,
		"npm pack did not create a tarball",
	);
	return join(tempDir, filename);
}

/** @param {string} tarball */
function listTarballEntries(tarball) {
	const raw = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" });
	return raw
		.split(/\r?\n/u)
		.map((line) => line.replace(/^package\//u, "").trim())
		.filter((line) => line.length > 0);
}

/** @param {string} consumerDir
 * @param {string} tarball
 */
function installConsumer(consumerDir, tarball) {
	mkdirSync(consumerDir, { recursive: true });

	writeFileSync(
		join(consumerDir, "package.json"),
		JSON.stringify({ name: "piab-smoke-consumer", private: true, version: "0.0.0" }),
	);
	runNpm(consumerDir, [
		"install",
		tarball,
		"--offline",
		"--omit=dev",
		"--omit=peer",
		"--ignore-scripts",
		"--legacy-peer-deps",
		"--no-audit",
		"--no-fund",
	]);

	const installedPkgDir = join(consumerDir, "node_modules", "pi-agent-browser-native");
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(join(installedPkgDir, "package.json"), "utf8"));
	assert.ok(
		typeof manifest === "object" && manifest !== null && !("dependencies" in manifest),
		"Published package must have zero runtime dependencies",
	);

	assert.ok(!("os" in manifest), "Published package must not restrict OS installation");
	return installedPkgDir;
}

/** @param {string} workDir
 * @param {string} tarball
 */
function runPackagedPiSmoke(workDir, tarball) {
	const fakeBinDir = join(workDir, "fake-bin");
	mkdirSync(fakeBinDir);
	const versionOutput =
		process.platform === "win32" ? process.version : "agent-browser 0.45.0-packaged-smoke";
	if (process.platform !== "win32") {
		writeFileSync(
			join(fakeBinDir, "agent-browser"),
			`#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(versionOutput)}); process.exit(0); }\nprocess.exit(1);\n`,
			{ mode: 0o755 },
		);
	}

	for (const layout of ["clean", "neighboring-typebox"]) {
		const consumerDir = join(workDir, layout);
		const installedPkgDir = installConsumer(consumerDir, tarball);
		const fromExtension = createRequire(
			join(installedPkgDir, "dist/extensions/agent-browser/index.js"),
		);
		if (layout === "clean") {
			assert.throws(() => fromExtension.resolve("typebox"), { code: "MODULE_NOT_FOUND" });
		} else {
			// A sibling dependency lets native ESM load the entry without Pi's aliases.
			const typebox = findPackageJSON("typebox", import.meta.url);
			assert.ok(typebox !== undefined);
			cpSync(dirname(typebox), join(consumerDir, "node_modules/typebox"), { recursive: true });
			fromExtension.resolve("typebox");
		}
		for (const peer of ["pi-coding-agent", "pi-ai", "pi-tui", "pi-agent-core"]) {
			assert.throws(() => fromExtension.resolve(`@earendil-works/${peer}`), {
				code: "MODULE_NOT_FOUND",
			});
		}

		// Start cold for each layout, without the caller's Pi settings or provider credentials.
		const home = join(consumerDir, "home");
		mkdirSync(home);
		execFileSync(
			process.execPath,
			[import.meta.filename, "--smoke-consumer", home, versionOutput],
			{
				cwd: consumerDir,
				stdio: "inherit",
				env: {
					HOME: home,
					USERPROFILE: home,
					TMPDIR: home,
					TEMP: home,
					TMP: home,
					PATH: [fakeBinDir, dirname(process.execPath), process.env.PATH].join(delimiter),
					PI_OFFLINE: "1",
					EXA_API_KEY: "packaged-smoke",
					// Windows does not run shebangs. Use Node for the --version round trip.
					...(process.platform === "win32"
						? { SystemRoot: process.env.SystemRoot, PI_AGENT_BROWSER_BIN: process.execPath }
						: {}),
				},
			},
		);
		console.log(`✓ Packaged Pi executed agent_browser and agent_browser_web_search (${layout}).`);
	}
}

async function smokeConsumer() {
	const { createAgentSession, DefaultResourceLoader, SessionManager } =
		await import("@earendil-works/pi-coding-agent");
	const [agentDir, versionOutput] = process.argv.slice(3);
	assert.ok(agentDir !== undefined && versionOutput !== undefined);
	const cwd = process.cwd();
	const installedPkgDir = join(cwd, "node_modules", "pi-agent-browser-native");
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noContextFiles: true,
		additionalExtensionPaths: [installedPkgDir],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
	});
	try {
		const tools = session.getAllTools();
		const browserToolInfo = tools.find((t) => t.name === "agent_browser");
		assert.ok(browserToolInfo, "Packaged extension did not register agent_browser");
		const active = session.agent.state.tools.find((t) => t.name === "agent_browser");
		assert.ok(active, "Packaged agent_browser tool was not active");
		const result = await active.execute("pkg-smoke-1", { args: ["--version"] });
		const text = result.content
			.filter((b) => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		assert.ok(
			text.includes(versionOutput),
			`Expected version output "${versionOutput}", got: ${text}`,
		);

		const search = session.agent.state.tools.find((t) => t.name === "agent_browser_web_search");
		assert.ok(search, "Packaged agent_browser_web_search tool was not active");
		const url = "https://example.org/packaged-smoke";
		const request = mock.method(globalThis, "fetch", async () =>
			Response.json({ results: [{ title: "Fixture", url, text: "Offline result" }] }),
		);
		try {
			const found = await search.execute("pkg-smoke-2", { query: "smoke", searchType: "auto" });
			assert.equal(request.mock.callCount(), 1);
			assert.partialDeepStrictEqual(found.structuredContent, {
				ok: true,
				provider: "exa",
				results: [{ title: "Fixture", url, snippet: "Offline result" }],
			});
		} finally {
			request.mock.restore();
		}

		const cliHelp = execFileSync(
			process.execPath,
			[join(installedPkgDir, "scripts", "config-cli.mjs"), "--help"],
			{ cwd, encoding: "utf8" },
		);
		assert.ok(
			cliHelp.includes("pi-agent-browser (config & shared-auth CLI)"),
			`Expected config-cli --help output, got: ${cliHelp}`,
		);
	} finally {
		await Promise.try(() => session.dispose());
	}
}

/** @param {string} workDir */
function verifyPackage(workDir) {
	const tarball = getTarballPath(workDir);
	const files = listTarballEntries(tarball);

	for (const req of REQUIRED_PACKED_FILES) {
		assert.ok(files.includes(req), `Required file missing from tarball: ${req}`);
	}
	for (const file of files) {
		for (const prefix of FORBIDDEN_PREFIXES) {
			assert.ok(!file.startsWith(prefix), `Forbidden file packed into tarball: ${file}`);
		}
	}

	if (listFiles) {
		console.log(files.join("\n"));
	}
	console.log(`✓ Tarball contract passed (${files.length} files).`);

	if (smokePi) {
		runPackagedPiSmoke(workDir, tarball);
	}
}

if (process.argv[2] === "--smoke-consumer") {
	await smokeConsumer();
} else {
	const workDir = mkdtempSync(join(tmpdir(), "piab-pkg-verify-"));
	try {
		verifyPackage(workDir);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}
