// Run with Node, optionally --cell <family>-<runtime>. Each child resolves host imports
// from its own directory, and the extension from the same cold install one level up.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RUNTIME_IDS } from "./verify-6cell-worker.mjs";

const root = resolve(import.meta.dirname, "..");
const packageName = "pi-agent-browser-native";
const scope = "@earendil-works";
/** @type {(actual: unknown, expected: unknown) => void} */
const same = assert.deepStrictEqual;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {string} path */
function manifest(path) {
	/** @type {unknown} */
	const data = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
	assert.ok(typeof data === "object" && data !== null && "name" in data && "version" in data);
	assert.equal(typeof data.name, "string");
	assert.ok(typeof data.version === "string");
	const repository = "repository" in data ? data.repository : undefined;
	const url =
		typeof repository === "object" && repository !== null && "url" in repository
			? repository.url
			: repository;
	return {
		name: data.name,
		version: data.version,
		repository: typeof url === "string" ? url : "",
		dependencies: "dependencies" in data ? data.dependencies : {},
	};
}

/** @param {string} directory @param {string[]} args */
function npm(directory, args) {
	const cli = process.env["npm_execpath"];
	const hasCli = cli !== undefined && cli.length > 0;
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) => !/^npm_config_(?:omit|legacy_peer_deps)$/iu.test(key),
		),
	);
	try {
		execFileSync(hasCli ? process.execPath : "npm", hasCli ? [cli, ...args] : args, {
			cwd: directory,
			env,
			encoding: "utf8",
		});
	} catch (error) {
		if (
			error instanceof Error &&
			"stderr" in error &&
			typeof error.stderr === "string" &&
			error.stderr.trim().length > 0
		) {
			throw new Error(`${error.message}\n${error.stderr.trim()}`, { cause: error });
		}
		throw error;
	}
}

/** @param {string} directory */
function install(directory) {
	const override = process.env["PI_AGENT_BROWSER_RELEASE_TARBALL"]?.trim();
	let path;
	if (override !== undefined && override.length > 0) {
		path = resolve(override);
	} else {
		npm(root, ["pack", "--pack-destination", directory, "--silent"]);
		const files = readdirSync(directory).filter((file) => file.endsWith(".tgz"));
		assert.equal(files.length, 1);
		assert.ok(files[0] !== undefined);
		path = join(directory, files[0]);
	}
	const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
	// The peer-free run alone cannot reveal a peer accidentally made mandatory.
	const normal = join(directory, "normal-peers");
	mkdirSync(normal);
	coldInstall(normal, path, ["--include=peer", "--legacy-peer-deps=false", "--strict-peer-deps"]);
	coldInstall(directory, path, ["--omit=peer", "--legacy-peer-deps"]);
	return { filename: basename(path), sha256 };
}

/** @param {string} directory @param {string} path @param {string[]} peerOptions */
function coldInstall(directory, path, peerOptions) {
	writeFileSync(
		join(directory, "package.json"),
		JSON.stringify({ name: "matrix-consumer", private: true }),
	);
	npm(directory, [
		"install",
		path,
		"--offline",
		"--omit=dev",
		...peerOptions,
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--cache",
		join(directory, "cache"),
	]);
	const modules = join(directory, "node_modules");
	const pkg = manifest(join(modules, packageName));
	assert.equal(pkg.name, packageName);
	assert.deepEqual(pkg.dependencies, {});
	same(
		readdirSync(modules).filter((name) => !name.startsWith(".")),
		[packageName],
	);
}

/** @param {boolean} fitch */
function candidates(fitch) {
	const override = fitch
		? process.env["PI_MATRIX_FITCH_DIR"]
		: process.env["PI_MATRIX_OFFICIAL_DIR"];
	if (override !== undefined && override.length > 0) {
		return [resolve(override)];
	}
	if (!fitch) {
		return [root];
	}
	const releases = join(homedir(), ".local/share/pi-fork/releases");
	/** @type {{ path: string; mtimeMs: number }[]} */
	const builds = [];
	if (existsSync(releases)) {
		for (const entry of readdirSync(releases)) {
			const path = join(releases, entry);
			try {
				const stats = statSync(path);
				if (stats.isDirectory()) {
					builds.push({ path, mtimeMs: stats.mtimeMs });
				}
			} catch {
				// Ignore dangling symlinks or entries removed during scan.
			}
		}
	}
	builds.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return [resolve(root, "..", "pi-fork"), ...builds.map((entry) => entry.path)];
}

/** @param {string} dir @param {string} runtime */
function layouts(dir, runtime) {
	const name = `pi-${runtime}`;
	const packages = join(dir, "packages");
	return [
		{
			path: runtime === "roam" ? join(dir, "apps", "roam") : join(packages, runtime),
			agent: join(packages, "coding-agent"),
			peers: { "pi-ai": join(packages, "ai"), chord: join(packages, "chord") },
			unpacked: false,
		},
		...[join(dir, "node_modules", scope), join(dir, scope), dir].map((parent) => ({
			path: join(parent, name),
			agent: join(parent, "pi-coding-agent"),
			peers: { "pi-ai": join(parent, "pi-ai"), chord: join(parent, "chord") },
			unpacked: false,
		})),
		{
			path: join(dir, name, "package"),
			agent: join(dir, "pi-coding-agent/package"),
			peers: {},
			unpacked: true,
		},
	];
}

/**
 * @typedef {{
 *   path: string;
 *   agent: string;
 *   peers: Record<string, string>;
 *   unpacked: boolean;
 * }} HostLayout
 */

/** @param {HostLayout} layout
 * @param {{
 *   name: string;
 *   entry: string;
 *   fitch: boolean;
 *   expectedVersion: string | undefined;
 *   repository: RegExp;
 *   mismatches: string[];
 * }} criteria
 */
function matchHostLayout(layout, criteria) {
	const { path, unpacked, peers } = layout;
	if ((criteria.fitch && unpacked) || !existsSync(join(path, criteria.entry))) {
		return;
	}
	const { name: actual, version, repository: url } = manifest(path);
	if (
		actual !== `${scope}/${criteria.name}` ||
		(criteria.expectedVersion !== undefined && version !== criteria.expectedVersion)
	) {
		criteria.mismatches.push(`${path}: found ${String(actual)}@${version}`);
		return;
	}
	const agent = join(layout.agent, "dist/core/agent-session.js");
	if (
		!criteria.repository.test(url) ||
		(existsSync(agent) &&
			readFileSync(agent, "utf8").includes("restoredFromWorkingSession") !== criteria.fitch)
	) {
		criteria.mismatches.push(`${path}: wrong Pi family (repository: ${url})`);
		return;
	}
	return {
		peers,
		name: criteria.name,
		unpacked,
		hostPath: realpathSync(path),
		hostVersion: version,
	};
}

/** @param {string} runtime @param {boolean} fitch */
function locate(runtime, fitch) {
	/** @type {unknown} */
	const packageManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	assert.ok(isRecord(packageManifest));
	const devDependencies = packageManifest["devDependencies"];
	assert.ok(isRecord(devDependencies));
	const official = devDependencies["@earendil-works/pi-coding-agent"];
	assert.ok(typeof official === "string");
	const name = `pi-${runtime}`;
	const entry = runtime === "roam" ? "dist/pi-roam.js" : "dist/index.js";
	const officialOverride = !fitch && (process.env["PI_MATRIX_OFFICIAL_DIR"]?.length ?? 0) > 0;
	const paths = candidates(fitch);
	const repository = fitch
		? /github\.com[/:]fitchmultz\/pi(?:\.git)?\/?$/u
		: /github\.com[/:]earendil-works\/pi(?:\.git)?\/?$/u;
	/** @type {string[]} */
	const mismatches = [];
	const criteria = {
		name,
		entry,
		fitch,
		expectedVersion: fitch || officialOverride ? undefined : official,
		repository,
		mismatches,
	};
	for (const dir of paths) {
		for (const layout of layouts(dir, runtime)) {
			const matched = matchHostLayout(layout, criteria);
			if (matched !== undefined) {
				return matched;
			}
		}
	}
	throw new Error(
		`No matching built ${name} in ${paths.join(", ")}. Set PI_MATRIX_${fitch ? "FITCH" : "OFFICIAL"}_DIR. ${mismatches.join("; ")}`,
	);
}

/** @param {string} a @param {string} b */
function compareCodeUnits(a, b) {
	if (a < b) {
		return -1;
	}
	return a > b ? 1 : 0;
}

/** Hash the compiled host, not just its usually identical index re-exports. @param {string} host */
function hostDigest(host) {
	const dist = join(host, "dist");
	const hash = createHash("sha256");
	const files = readdirSync(dist, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
		.map((entry) => relative(dist, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
		.sort(compareCodeUnits);
	for (const file of files) {
		hash
			.update(file)
			.update("\0")
			.update(readFileSync(join(dist, file)))
			.update("\0");
	}
	return hash.digest("hex");
}

/** @param {string} directory @param {string} cell @param {ReturnType<typeof locate>} host */
function launch(directory, cell, host) {
	const home = join(directory, cell);
	const worker = host.unpacked ? join(home, "worker") : home;
	const modules = join(worker, "node_modules");
	mkdirSync(modules, { recursive: true });
	let hostDir = host.hostPath;
	if (host.unpacked) {
		// npm tar extractions have no dependencies. Give the selected package its own
		// resolution layer over the official dev install without writing to either.
		const dependencies = join(root, "node_modules");
		symlinkSync(dependencies, join(home, "node_modules"), "junction");
		hostDir = join(modules, scope, host.name);
		cpSync(host.hostPath, hostDir, { recursive: true });
		const nested = join(dependencies, scope, host.name, "node_modules");
		if (existsSync(nested)) {
			symlinkSync(nested, join(hostDir, "node_modules"), "junction");
		}
	} else {
		mkdirSync(join(modules, scope));
		symlinkSync(hostDir, join(modules, scope, host.name), "junction");
		for (const [name, path] of Object.entries(host.peers)) {
			if (existsSync(path)) {
				symlinkSync(path, join(modules, scope, name), "junction");
			}
		}
	}
	const workerSource = resolve(import.meta.dirname, "verify-6cell-worker.mjs");
	const script = join(worker, "verify-6cell-worker.mjs");
	copyFileSync(workerSource, script);
	const result = join(home, "result.json");
	execFileSync(process.execPath, [script, "--worker", cell, hostDir], {
		cwd: home,
		timeout: 90_000,
		killSignal: "SIGKILL",
		env: {
			HOME: home,
			TMPDIR: home,
			TMP: home,
			TEMP: home,
			PATH: [home, dirname(process.execPath), process.env["PATH"]]
				.flatMap((entry) => (entry ?? "").split(delimiter))
				.filter((entry) => entry.length > 0)
				.join(delimiter),
			PI_CODING_AGENT_DIR: join(home, "agent"),
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(home, "absent.json"),
			PI_AGENT_BROWSER_PROFILE_ROOT: join(home, "profiles"),
			PI_AGENT_BROWSER_MODE: "ephemeral",
			PI_AGENT_BROWSER_BIN: join(home, "agent-browser"),
			EXA_API_KEY: "matrix-fixture",
		},
		stdio: "pipe",
	});
	/** @type {unknown} */
	const details = JSON.parse(readFileSync(result, "utf8"));
	return details;
}

function matrix() {
	const {
		values: { cell: selected },
	} = parseArgs({ options: { cell: { type: "string" } } });
	const targets = ["official", "fitch"].flatMap((family) =>
		RUNTIME_IDS.map((runtime) => ({ family, runtime, cell: `${family}-${runtime}` })),
	);
	const plan = targets.filter(({ cell }) => selected === undefined || selected === cell);
	if (plan.length === 0) {
		console.error(
			`Unknown cell "${selected ?? ""}". Choose one of: ${targets.map(({ cell }) => cell).join(", ")}.`,
		);
		process.exitCode = 1;
		return;
	}
	const cells = [];
	/** @type {Record<string, string>} */
	const hostSha256s = {};
	const tempRoot = process.env["PI_MATRIX_TEMP_DIR"];
	const scratch = tempRoot !== undefined && tempRoot.length > 0 ? tempRoot : tmpdir();
	mkdirSync(scratch, { recursive: true });
	const directory = realpathSync(mkdtempSync(join(scratch, "piab-matrix-")));
	try {
		const tarball = install(directory);
		for (const { family, runtime, cell } of plan) {
			const start = performance.now();
			let host;
			try {
				host = locate(runtime, family === "fitch");
				hostSha256s[cell] = hostDigest(host.hostPath);
				const details = launch(directory, cell, host);
				if (isRecord(details) && typeof details["pluginCheckSkipped"] === "string") {
					console.error(`[${cell}] ${details["pluginCheckSkipped"]}`);
				}
				cells.push({
					cell,
					status: "passed",
					hostVersion: host.hostVersion,
					hostPath: host.hostPath,
					durationMs: Math.round(performance.now() - start),
					details,
				});
			} catch (error) {
				cells.push({
					cell,
					status: "failed",
					hostVersion: host?.hostVersion ?? null,
					hostPath: host?.hostPath ?? null,
					durationMs: Math.round(performance.now() - start),
					error: error instanceof Error ? error.message : String(error),
				});
				process.exitCode = 1;
			}
		}
		console.log(JSON.stringify({ tarball, hostSha256s, cells }, null, 2));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	matrix();
}
