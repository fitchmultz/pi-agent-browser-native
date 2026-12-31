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
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { mock } from "node:test";
import packageManifest from "../package.json" with { type: "json" };
import { MINIMUM_AGENT_BROWSER_VERSION } from "./agent-browser-target.mjs";

const root = resolve(import.meta.dirname, "..");
const smokePi = process.argv.includes("--smoke-pi");
const listFiles = process.argv.includes("--list-files");

const REQUIRED_PACKED_FILES = [
	"package.json",
	"dist/extensions/agent-browser/index.js",
	"dist/durable/index.js",
	"dist/durable/index.d.ts",
	"dist/types/durable/index.d.ts",
	"dist/cli/config.js",
	"src/durable/index.ts",
	"roam/plugin.json",
	"roam/package.json",
	"roam/README.md",
	"roam/tsconfig.json",
	"roam/plugin.ts",
	"roam/messages.ts",
	"roam/contract.ts",
	"roam/server.ts",
	"roam/worker.ts",
	"roam/machine.ts",
	"roam/settings.tsx",
	"roam/web.tsx",
	"roam/tool-cards.tsx",
	"roam/tool-cards.module.css",
	"scripts/config-cli.mjs",
	"scripts/doctor.mjs",
	"scripts/agent-browser-target.mjs",
	"scripts/windows-paths.mjs",
	"README.md",
	"CHANGELOG.md",
	"LICENSE",
];

const FORBIDDEN_PREFIXES = [
	"test/",
	".github/",
	".fitchhub/",
	"extensions/",
	"roam/test/",
	"docs/",
	"AGENTS.md",
	"scripts/automation-common.mjs",
	"scripts/automation-hosts.mjs",
	"scripts/build.mjs",
	"scripts/oxlint-directives-plugin.mjs",
	"scripts/check-size.sh",
	"scripts/check-waivers.mjs",
	"scripts/check-workflows.mjs",
	"scripts/ci-host-compat.mjs",
	"scripts/compat-host.mjs",
	"scripts/prepare.mjs",
	"scripts/release-artifact.mjs",
	"scripts/release-host.mjs",
	"scripts/verify-6cell-matrix.mjs",
	"scripts/verify-6cell-worker.mjs",
];

/** @param {string} cwd
 * @param {readonly string[]} args
 */
function runNpm(cwd, args) {
	const npmExecPath = process.env["npm_execpath"];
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
	const override = process.env["PI_AGENT_BROWSER_RELEASE_TARBALL"]?.trim();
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

/** @param {readonly (string | undefined)[]} entries */
function joinPathEntries(entries) {
	return entries
		.flatMap((entry) => (entry ?? "").split(delimiter))
		.filter((entry) => entry.length > 0)
		.join(delimiter);
}

/** @param {string} consumerDir
 * @param {string} source
 */
function verifyPackedTypes(consumerDir, source) {
	const tsManifest = findPackageJSON("typescript", import.meta.url);
	assert.ok(tsManifest !== undefined, "Test host must have typescript installed");
	const nodeTypesManifest = findPackageJSON("@types/node", import.meta.url);
	assert.ok(nodeTypesManifest !== undefined, "Test host must have @types/node installed");
	const tscBin = join(dirname(tsManifest), "bin", "tsc");
	const consumerTypes = join(consumerDir, "node_modules", "@types");
	const typeRoots = [
		existsSync(consumerTypes) ? consumerTypes : dirname(dirname(nodeTypesManifest)),
	];
	const tsconfigPath = join(consumerDir, "tsconfig.json");
	writeFileSync(join(consumerDir, "types-check.mts"), source);
	writeFileSync(
		tsconfigPath,
		JSON.stringify(
			{
				compilerOptions: {
					target: "ES2025",
					lib: ["ES2025", "ESNext.Disposable", "DOM", "DOM.Iterable"],
					module: "NodeNext",
					moduleResolution: "NodeNext",
					allowImportingTsExtensions: true,
					strict: true,
					exactOptionalPropertyTypes: true,
					noUncheckedIndexedAccess: true,
					noUncheckedSideEffectImports: true,
					skipLibCheck: false,
					noEmit: true,
					typeRoots,
					types: ["node"],
				},
				files: ["types-check.mts"],
			},
			null,
			2,
		),
	);
	execFileSync(process.execPath, [tscBin, "-p", tsconfigPath, "--pretty", "false"], {
		cwd: consumerDir,
		stdio: "inherit",
	});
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
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--cache",
		join(consumerDir, ".npm-cache"),
	]);

	const topLevelModules = readdirSync(join(consumerDir, "node_modules")).filter(
		(entry) => !entry.startsWith("."),
	);
	assert.equal(
		topLevelModules.join(","),
		"pi-agent-browser-native",
		`Expected isolated node_modules to contain only pi-agent-browser-native, got: ${topLevelModules.join(", ")}`,
	);

	const installedPkgDir = join(consumerDir, "node_modules", "pi-agent-browser-native");
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(join(installedPkgDir, "package.json"), "utf8"));
	assert.ok(typeof manifest === "object" && manifest !== null);
	for (const field of [
		"dependencies",
		"optionalDependencies",
		"bundleDependencies",
		"bundledDependencies",
	]) {
		assert.ok(!(field in manifest), `Published package must not ship ${field}`);
	}

	assert.ok(!("os" in manifest), "Published package must not restrict OS installation");
	const readme = readFileSync(join(installedPkgDir, "README.md"), "utf8");
	assert.ok(
		readme.includes("## Install and start"),
		'Packed README.md must retain the "## Install and start" heading',
	);
	return installedPkgDir;
}

/** @param {string} workDir
 * @param {string} tarball
 */
function runPackagedDurableSmoke(workDir, tarball) {
	const consumerDir = join(workDir, "durable-clean");
	// Install with normal npm peer semantics (no --omit=peer / --legacy-peer-deps) to prove
	// optional peerDependencies are never pulled in automatically.
	const installedPkgDir = installConsumer(consumerDir, tarball);
	verifyPackedTypes(
		consumerDir,
		`import {
	createAgentBrowserDurableExtension,
	type AgentBrowserDurableExtension,
	type AgentBrowserDurableOptions,
} from "pi-agent-browser-native/durable";

const options: AgentBrowserDurableOptions = { sessionId: "pkg-durable-types" };
export const extension: AgentBrowserDurableExtension = createAgentBrowserDurableExtension(options);
`,
	);
	console.log("✓ Packaged Durable declarations passed strict external type checking.");
	const fromDurable = createRequire(join(installedPkgDir, "dist/durable/index.js"));
	for (const peer of [
		"typebox",
		"react",
		"@earendil-works/elanor-react",
		"@earendil-works/pi-coding-agent",
		"@earendil-works/pi-ai",
		"@earendil-works/pi-tui",
		"@earendil-works/pi-agent-core",
		"@earendil-works/pi-durable",
		"@earendil-works/pi-roam",
	]) {
		assert.throws(() => fromDurable.resolve(peer), { code: "MODULE_NOT_FOUND" });
	}
	const smokeScript = join(consumerDir, "durable-smoke.mjs");
	writeFileSync(
		smokeScript,
		`import assert from "node:assert/strict";
import { createAgentBrowserDurableExtension } from "pi-agent-browser-native/durable";

const ext = createAgentBrowserDurableExtension({
	sessionId: "pkg-durable-smoke",
	env: { EXA_API_KEY: "test" },
});
try {
	const byName = new Map(ext.tools.map((tool) => [tool.name, tool]));
	const browser = byName.get("agent_browser");
	const search = byName.get("agent_browser_web_search");
	assert.ok(browser !== undefined, "durable export did not return agent_browser");
	assert.ok(search !== undefined, "durable export did not return agent_browser_web_search");
	assert.equal(browser.parameters.type, "object");
	assert.equal(browser.structuredOutputSchema?.type, "object");
	assert.equal(search.parameters.type, "object");
	assert.equal(search.structuredOutputSchema?.type, "object");
} finally {
	await ext.dispose();
}
`,
	);
	execFileSync(process.execPath, [smokeScript], {
		cwd: consumerDir,
		stdio: "inherit",
		env: {
			HOME: consumerDir,
			USERPROFILE: consumerDir,
			TMPDIR: consumerDir,
			TEMP: consumerDir,
			TMP: consumerDir,
			PATH: joinPathEntries([dirname(process.execPath), process.env["PATH"]]),
			...(process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] } : {}),
		},
	});
	console.log(
		"✓ Packaged durable export loaded peer-free with agent_browser and agent_browser_web_search.",
	);
}

/** @param {string} workDir
 * @param {string} tarball
 */
function runPackagedRoamSmoke(workDir, tarball) {
	const consumerDir = join(workDir, "roam-clean");
	installConsumer(consumerDir, tarball);
	const piRoamManifest = findPackageJSON("@earendil-works/pi-roam", import.meta.url);
	assert.ok(piRoamManifest !== undefined, "Test host must have @earendil-works/pi-roam installed");
	const realRoamManifest = realpathSync(piRoamManifest);
	const chordManifest = findPackageJSON("@earendil-works/chord", realRoamManifest);
	assert.ok(
		chordManifest !== undefined,
		"Test Roam host must have @earendil-works/chord installed",
	);
	const scopeDir = join(consumerDir, "node_modules", "@earendil-works");
	mkdirSync(scopeDir, { recursive: true });
	symlinkSync(dirname(realRoamManifest), join(scopeDir, "pi-roam"), "junction");
	symlinkSync(dirname(chordManifest), join(scopeDir, "chord"), "junction");
	const registerUrl = import.meta.resolve("@earendil-works/pi-roam/v1/testing/register");
	const smokeScript = join(consumerDir, "roam-smoke.mjs");
	writeFileSync(
		smokeScript,
		`import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const contract = await import("pi-agent-browser-native/roam/contract");
assert.equal(contract.AgentBrowserKind.name, "fitchmultz.agent-browser.browser");
assert.deepEqual(contract.DEFAULTS, {
	disabled: [],
	defaultMode: "shared",
	sharedProfile: "",
	searchProvider: "auto",
});

const { discoverPlugins, buildFacet } = await import("@earendil-works/chord/plugins");
const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const installed = realpathSync(join(process.cwd(), "node_modules", "pi-agent-browser-native"));
const { plugins, problems } = await discoverPlugins(
	[installed],
	{ kinds: ["server", "worker", "web"] },
	context,
);
assert.deepEqual(problems, []);
const roamPlugin = plugins.find((entry) => entry.dir === join(installed, "roam"));
assert.ok(roamPlugin, "Roam plugin was not discovered from the installed package");
const piRoamManifest = findPackageJSON("@earendil-works/pi-roam", import.meta.url);
assert.ok(piRoamManifest !== undefined);
const piRoam = dirname(piRoamManifest);
const { PLUGIN_API } = await import(pathToFileURL(join(piRoam, "dist/src/install.js")).href);
const { WEB_MODULES } = await import(
	pathToFileURL(join(piRoam, "dist/src/web/web-modules.js")).href
);
const hostPackages = {
	server: ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/server"],
	worker: ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/worker"],
	web: Object.keys(WEB_MODULES),
};
for (const [kind, packages] of Object.entries(hostPackages)) {
	const built = await buildFacet(
		roamPlugin,
		kind,
		{
			hostPackages: packages,
			platform: kind === "web" ? "browser" : "node",
			plugins,
			api: PLUGIN_API,
		},
		context,
	);
	assert.equal(
		built.kind,
		"script",
		built.kind === "failed" ? built.errors.join("; ") : "",
	);
}
console.log("✓ Packaged Roam contract loaded and server, worker, and web facets built cleanly.");
`,
	);
	execFileSync(process.execPath, ["--import", registerUrl, smokeScript], {
		cwd: consumerDir,
		stdio: "inherit",
		env: {
			HOME: consumerDir,
			USERPROFILE: consumerDir,
			TMPDIR: consumerDir,
			TEMP: consumerDir,
			TMP: consumerDir,
			PATH: joinPathEntries([dirname(process.execPath), process.env["PATH"]]),
			...(process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] } : {}),
		},
	});
}

/** @param {string} workDir
 * @param {string} tarball
 */
function runPackagedPiSmoke(workDir, tarball) {
	const fakeBinDir = join(workDir, "fake-bin");
	mkdirSync(fakeBinDir);
	const versionOutput =
		process.platform === "win32"
			? process.version
			: `agent-browser ${MINIMUM_AGENT_BROWSER_VERSION}-packaged-smoke`;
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
					PATH: joinPathEntries([fakeBinDir, dirname(process.execPath), process.env["PATH"]]),
					PI_OFFLINE: "1",
					EXA_API_KEY: "packaged-smoke",
					// Windows does not run shebangs. Use Node for the --version round trip.
					...(process.platform === "win32"
						? { SystemRoot: process.env["SystemRoot"], PI_AGENT_BROWSER_BIN: process.execPath }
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
	assert.deepEqual(loader.getExtensions().errors, []);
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
		assert.notEqual(result.isError, true, JSON.stringify(result));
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
			assert.notEqual(found.isError, true, JSON.stringify(found));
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

		const doctorHelp = execFileSync(
			process.execPath,
			[join(installedPkgDir, "scripts", "doctor.mjs"), "--help"],
			{ cwd, encoding: "utf8" },
		);
		assert.ok(
			doctorHelp.includes("pi-agent-browser-doctor"),
			`Expected doctor --help output, got: ${doctorHelp}`,
		);
	} finally {
		await Promise.try(() => session.dispose());
	}
}

/** @param {string} tarball */
function verifyContents(tarball) {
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
}

/** @param {string} workDir */
function verifyPackage(workDir) {
	const tarball = getTarballPath(workDir);
	verifyContents(tarball);
	runPackagedDurableSmoke(workDir, tarball);
	runPackagedRoamSmoke(workDir, tarball);

	if (smokePi) {
		runPackagedPiSmoke(workDir, tarball);
	}
}

/** @param {string} workDir
 * @param {string} fork
 */
function verifyStrictRoamConsumer(workDir, fork) {
	const tarball = getTarballPath(workDir);
	verifyContents(tarball);
	const consumerDir = join(workDir, "roam-types");
	mkdirSync(consumerDir);
	writeFileSync(join(consumerDir, "package.json"), JSON.stringify({ private: true }));
	// Use the producer's integrity-checked SDK set, including transitive Chord and pi-env.
	execFileSync(
		process.execPath,
		[
			"scripts/use-local-packages.mjs",
			"--manifest",
			".artifacts/sdk/manifest.json",
			"--consumer",
			consumerDir,
			"--package",
			"@earendil-works/pi-roam",
		],
		{ cwd: fork, stdio: "inherit" },
	);
	runNpm(consumerDir, [
		"install",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		tarball,
		`@types/node@${packageManifest.devDependencies["@types/node"]}`,
	]);
	verifyPackedTypes(
		consumerDir,
		`import {
	AgentBrowserKind,
	DEFAULTS,
	type AgentBrowserId,
	type BrowserInput,
} from "pi-agent-browser-native/roam/contract";

export const kind = AgentBrowserKind;
export const defaults: BrowserInput = DEFAULTS;
export type { AgentBrowserId };
`,
	);
	console.log("✓ Packaged Roam contract passed strict external type checking.");
}

if (process.argv[2] === "--smoke-consumer") {
	await smokeConsumer();
} else {
	const workDir = mkdtempSync(join(tmpdir(), "piab-pkg-verify-"));
	try {
		if (process.argv[2] === "--strict-roam-consumer") {
			const [fork, ...extra] = process.argv.slice(3);
			assert.ok(
				fork !== undefined && fork.length > 0 && extra.length === 0,
				"Usage: node scripts/verify-package.mjs --strict-roam-consumer <fork-checkout>",
			);
			verifyStrictRoamConsumer(workDir, fork);
		} else {
			verifyPackage(workDir);
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}
