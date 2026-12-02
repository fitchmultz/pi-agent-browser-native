#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
import { restoreBrowserFixtures, writeBrowserFixture } from "../test/helpers/browser-fixture.mjs";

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
	"README.md",
	"LICENSE",
];

const FORBIDDEN_PREFIXES = ["test/", ".github/", "extensions/", "docs/performance/"];

/** @param {string} cwd
 * @param {readonly string[]} args
 */
function runNpm(cwd, args) {
	const npmCli = process.env.npm_execpath;
	return execFileSync(npmCli ? process.execPath : "npm", npmCli ? [npmCli, ...args] : [...args], {
		cwd,
		encoding: "utf8",
		maxBuffer: 20 * 1024 * 1024,
	});
}

/** @param {string} tempDir */
function getTarballPath(tempDir) {
	const override = process.env.PI_AGENT_BROWSER_RELEASE_TARBALL?.trim();
	if (override) {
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
		const manifest = JSON.parse(readFileSync(join(installedPkgDir, "package.json"), "utf8"));
		assert.equal(
			manifest.dependencies,
			undefined,
			"Published package must have zero runtime dependencies",
		);

		const fakeVersion = "agent-browser 0.45.0-packaged-smoke";
		const fakeBin = join(fakeBinDir, "agent-browser");
		writeBrowserFixture(
			fakeBin,
			`#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(fakeVersion)}); process.exit(0); }\nprocess.exit(1);\n`,
		);
		const previousBinary = process.env.PI_AGENT_BROWSER_BIN;
		const prevPath = process.env.PATH ?? "";
		if (process.platform === "win32") {
			process.env.PI_AGENT_BROWSER_BIN = fakeBin;
		} else {
			delete process.env.PI_AGENT_BROWSER_BIN;
			process.env.PATH = `${fakeBinDir}${delimiter}${prevPath}`;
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
					text.includes(fakeVersion),
					`Expected version output "${fakeVersion}", got: ${text}`,
				);
				console.log("✓ Packaged Pi smoke loaded and executed agent_browser cleanly.");
			} finally {
				session.dispose();
			}
		} finally {
			restoreBrowserFixtures();
			if (previousBinary === undefined) delete process.env.PI_AGENT_BROWSER_BIN;
			else process.env.PI_AGENT_BROWSER_BIN = previousBinary;
			process.env.PATH = prevPath;
		}
	}
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
