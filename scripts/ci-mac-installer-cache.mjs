import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord, readOperation } from "./automation-common.mjs";

const repository = "https://github.com/earendil-works/pi";
const manifestAsset = "pi-coding-agent-install-package.json";
const lockAsset = "pi-coding-agent-install-package-lock.json";

/** @param {unknown} value @param {string} label @returns {Record<string, unknown>} */
function record(value, label) {
	assert.ok(isRecord(value), label);
	return value;
}

/** @param {Buffer} bytes */
function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/** @param {string} tag */
function resolveTagCommit(tag) {
	const ref = `refs/tags/${tag}`;
	/** @type {Map<string, string>} */
	const refs = new Map();
	const output = execFileSync(
		"git",
		["ls-remote", "--tags", `${repository}.git`, ref, `${ref}^{}`],
		{
			encoding: "utf8",
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			timeout: 30_000,
		},
	);
	for (const line of output.trimEnd().split("\n")) {
		const [sha, name] = line.split("\t");
		if (name !== undefined && sha !== undefined) {
			refs.set(name, sha);
		}
	}
	const commit = refs.get(`${ref}^{}`) ?? refs.get(ref);
	assert.ok(typeof commit === "string" && /^[a-f0-9]{40}$/u.test(commit), `Cannot resolve ${tag}`);
	return commit;
}

const { values } = parseArgs({
	options: {
		automation: { type: "string" },
		"official-version": { type: "string" },
		output: { type: "string" },
		"expected-sha256": { type: "string" },
	},
});
const {
	automation,
	output,
	"official-version": version,
	"expected-sha256": expectedSha256,
} = values;
assert.ok(
	automation !== undefined && automation !== "" && output !== undefined && output !== "",
	"Pass --automation and --output",
);
assert.ok(
	version !== undefined && /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$/u.test(version),
	"Pass an exact --official-version",
);
assert.ok(
	expectedSha256 !== undefined && /^[a-f0-9]{64}$/u.test(expectedSha256),
	"Pass the resolver --expected-sha256 digest",
);

/** @param {string} filename @returns {Promise<unknown>} */
const load = (filename) => import(pathToFileURL(resolve(automation, "scripts", filename)).href);
const officialRelease = readOperation(await load("official-installer.mjs"), "officialRelease");
const releaseFetch = readOperation(await load("release-fetch.mjs"), "releaseFetch");

/** @param {string} url */
async function fetchBytes(url) {
	const response = await releaseFetch("GitHub", url, { attemptTimeoutMs: 30_000 });
	assert.ok(response instanceof Response, `Invalid response for ${url}`);
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Official installer download failed: ${url} (HTTP ${String(response.status)})`);
	}
	return Buffer.from(await response.arrayBuffer());
}

// Rebuild the exact schema-1 bundle produced by resolve-hosts.yml, without GitHub REST.
const release = record(await officialRelease(version), "Invalid Official Pi registry release");
assert.equal(release["version"], version);
const packages = record(release["packages"], "Invalid Official Pi registry cohort");
const tag = `v${version}`;
const sourceRef = resolveTagCommit(tag);
/** @param {string} name */
const download = (name) => fetchBytes(`${repository}/releases/download/${tag}/${name}`);
const [manifestBytes, lockBytes, sumsBytes] = await Promise.all([
	download(manifestAsset),
	download(lockAsset),
	download("SHA256SUMS"),
]);
const manifestSha256 = sha256(manifestBytes);
const lockSha256 = sha256(lockBytes);
const sumsSha256 = sha256(sumsBytes);
const sums = sumsBytes.toString("utf8").trim().split(/\r?\n/u);
const sourceFiles = /** @type {const} */ ([
	[manifestAsset, "package.json", manifestSha256],
	[lockAsset, "package-lock.json", lockSha256],
]);
for (const [asset, filename, digest] of sourceFiles) {
	assert.ok(sums.includes(`${digest}  ${asset}`), `Official SHA256SUMS mismatch: ${asset}`);
	const source = await fetchBytes(
		`https://raw.githubusercontent.com/earendil-works/pi/${sourceRef}/packages/coding-agent/install-lock/${filename}`,
	);
	assert.ok(sha256(source) === digest, `Installer differs from tagged source: ${filename}`);
}

const manifest = record(JSON.parse(manifestBytes.toString("utf8")), "Invalid installer manifest");
const lock = record(JSON.parse(lockBytes.toString("utf8")), "Invalid installer lock");
for (const [path, value] of Object.entries(record(lock["packages"], "Missing lock packages"))) {
	const name = path.replace(/^.*node_modules\//u, "");
	if (name.startsWith("@earendil-works/")) {
		const entry = record(value, `Invalid installer lock entry: ${path}`);
		const pkg = record(packages[name], `Unpublished Official Pi package: ${name}`);
		const dist = record(pkg["dist"], `Missing registry provenance for ${name}`);
		assert.ok(typeof dist["integrity"] === "string" && dist["integrity"] !== "");
		assert.ok(entry["resolved"] === dist["tarball"], `Installer artifact mismatch for ${name}`);
		entry["integrity"] = dist["integrity"];
	}
}

const bundle = {
	schema: 1,
	release,
	installer: {
		manifest,
		lock,
		provenance: {
			sourceRef,
			releaseUrl: `${repository}/releases/tag/${tag}`,
			manifestSha256,
			lockSha256,
			sumsSha256,
		},
	},
};
const bytes = Buffer.from(`${JSON.stringify(bundle)}\n`, "utf8");
const actualSha256 = sha256(bytes);
assert.ok(
	actualSha256 === expectedSha256,
	`Official installer cache differs from the resolver: expected ${expectedSha256}, got ${actualSha256}`,
);
writeFileSync(output, bytes);
