#!/usr/bin/env node
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadCommonAutomation } from "./automation-common.mjs";
import { isPreparedHost } from "./automation-hosts.mjs";

export const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** @satisfies {import("node:util").ParseArgsOptionsConfig} */
export const options = {
	artifact: { type: "string" },
	automation: { type: "string" },
	repository: { type: "string" },
	"source-ref": { type: "string" },
	"release-source": { type: "string" },
	"official-version": { type: "string" },
	"fork-ref": { type: "string" },
};

/**
 * @typedef {{
 *   repository: string;
 *   name: string;
 *   version: string;
 *   source: string;
 *   releaseSource: string;
 *   filename: string;
 *   sha256: string;
 *   hosts: {
 *     official: import("./automation-hosts.mjs").PreparedHost;
 *     fork: import("./automation-hosts.mjs").PreparedHost & { provenance: { ref: string } };
 *   };
 * }} ReleaseCandidate
 */

/** @param {unknown} value
 * @returns {value is ReleaseCandidate}
 */
function isReleaseCandidate(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const rec = /** @type {Record<string, unknown>} */ (value);
	for (const key of [
		"repository",
		"name",
		"version",
		"source",
		"releaseSource",
		"filename",
		"sha256",
	]) {
		if (typeof rec[key] !== "string") {
			return false;
		}
	}
	if (typeof rec.hosts !== "object" || rec.hosts === null || Array.isArray(rec.hosts)) {
		return false;
	}
	const hosts = /** @type {Record<string, unknown>} */ (rec.hosts);
	if (!isPreparedHost(hosts.official) || !isPreparedHost(hosts.fork)) {
		return false;
	}
	const forkProv = hosts.fork.provenance;
	return (
		typeof forkProv === "object" &&
		forkProv !== null &&
		!Array.isArray(forkProv) &&
		"ref" in forkProv &&
		typeof forkProv.ref === "string"
	);
}

/** @param {Readonly<Record<string, string | undefined>>} values */
export async function inspectCandidate(values) {
	for (const key of Object.keys(options)) {
		assert.ok(values[key] && values[key].length > 0, `Missing --${key}`);
	}
	const common = await loadCommonAutomation(/** @type {string} */ (values.automation));
	const candidate = common.readJson(
		join(resolve(/** @type {string} */ (values.artifact)), "release.json"),
	);
	assert.ok(
		isReleaseCandidate(candidate),
		"Candidate receipt is missing release or host identity fields.",
	);
	assert.equal(candidate.repository, values.repository);
	assert.equal(candidate.name, "pi-agent-browser-native");
	assert.equal(candidate.source, values["source-ref"]);
	assert.equal(candidate.releaseSource, values["release-source"]);
	assert.equal(
		common.capture("git", ["rev-parse", "HEAD"], { cwd: source, quiet: true }).trim(),
		candidate.source,
	);
	assert.equal(
		common.capture("git", ["status", "--porcelain"], { cwd: source, quiet: true }).trim(),
		"",
	);
	const manifest = common.readJson(join(source, "package.json"));
	assert.ok(typeof manifest === "object" && manifest !== null && "version" in manifest);
	assert.equal(manifest.version, candidate.version);
	assert.equal(candidate.hosts.official.version, values["official-version"]);
	assert.equal(candidate.hosts.fork.provenance.ref, values["fork-ref"]);
	assert.equal(basename(candidate.filename), candidate.filename);
	const tarball = join(resolve(/** @type {string} */ (values.artifact)), candidate.filename);
	assert.equal(common.sha256(tarball), candidate.sha256, "Candidate tarball differs from receipt");
	return { candidate, tarball, common, values };
}

/**
 * @param {string} metaUrl
 * @param {string | undefined} argv1
 */
function isDirectRun(metaUrl, argv1) {
	if (!argv1) {
		return false;
	}
	try {
		return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
	} catch {
		return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
	}
}

if (isDirectRun(import.meta.url, process.argv[1])) {
	const { values } = parseArgs({ options });
	await inspectCandidate(values);
	console.log("Candidate receipt verified.");
}
