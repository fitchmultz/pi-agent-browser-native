#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import process from "node:process";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	absolutePathDirectories,
	isFile,
	isFullyQualifiedPath,
	npmShimModules,
} from "./windows-paths.mjs";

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

function findWindowsNpmCli() {
	for (const dir of absolutePathDirectories(process.env)) {
		const entry = join(npmShimModules(dir), "npm", "bin", "npm-cli.js");
		if (isFile(join(dir, "npm.cmd")) && isFile(entry)) {
			return entry;
		}
	}
	return;
}

/** @param {string} cwd
 * @param {readonly string[]} args
 */
function runNpm(cwd, args) {
	let cli = process.env.npm_execpath;
	if (process.platform === "win32" && (cli === undefined || !isFullyQualifiedPath(cli))) {
		cli = findWindowsNpmCli();
		assert.ok(cli !== undefined, "Could not locate npm's JS CLI on PATH");
	}
	const entry = cli === undefined || cli.length === 0 ? [] : [cli];
	return execFileSync(entry.length > 0 ? process.execPath : "npm", [...entry, ...args], {
		cwd,
		encoding: "utf8",
		maxBuffer: 20 * 1024 * 1024,
	});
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

/** @param {string} workDir
 * @param {string} tarball
 */
async function runPackagedPiSmoke(workDir, tarball) {
	const consumerDir = join(workDir, "consumer");
	const agentDir = join(workDir, "agent-dir");
	const fakeBinDir = join(workDir, "fake-bin");
	mkdirSync(consumerDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(fakeBinDir, { recursive: true });

	writeFileSync(
		join(consumerDir, "package.json"),
		JSON.stringify({ name: "piab-smoke-consumer", private: true, version: "0.0.0" }),
	);
	runNpm(consumerDir, [
		"install",
		tarball,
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

	const previousPath = process.env.PATH;
	const previousBin = process.env.PI_AGENT_BROWSER_BIN;
	const versionOutput =
		process.platform === "win32" ? process.version : "agent-browser 0.45.0-packaged-smoke";
	if (process.platform === "win32") {
		// Use a real native executable for the --version round trip; Windows does not run shebangs.
		process.env.PI_AGENT_BROWSER_BIN = process.execPath;
	} else {
		const fakeBin = join(fakeBinDir, "agent-browser");
		writeFileSync(
			fakeBin,
			`#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(versionOutput)}); process.exit(0); }\nprocess.exit(1);\n`,
		);
		chmodSync(fakeBin, 0o755);
		delete process.env.PI_AGENT_BROWSER_BIN;
		process.env.PATH = `${fakeBinDir}${delimiter}${previousPath ?? ""}`;
	}
	try {
		const loader = new DefaultResourceLoader({
			cwd: consumerDir,
			agentDir,
			noExtensions: true,
			additionalExtensionPaths: [installedPkgDir],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd: consumerDir,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(consumerDir),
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
			console.log("✓ Packaged Pi smoke loaded and executed agent_browser cleanly.");
		} finally {
			session.dispose();
		}
	} finally {
		if (previousBin === undefined) {
			delete process.env.PI_AGENT_BROWSER_BIN;
		} else {
			process.env.PI_AGENT_BROWSER_BIN = previousBin;
		}
		if (previousPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = previousPath;
		}
	}
}

const workDir = mkdtempSync(join(tmpdir(), "piab-pkg-verify-"));
try {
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
		await runPackagedPiSmoke(workDir, tarball);
	}
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
