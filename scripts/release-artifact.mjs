#!/usr/bin/env node
import assert from "node:assert/strict";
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

const CANDIDATE_STRING_FIELDS = [
	"repository",
	"name",
	"version",
	"source",
	"releaseSource",
	"filename",
	"sha256",
];

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function hasForkRef(value) {
	return isRecord(value) && typeof value["ref"] === "string";
}

/** @param {unknown} value
 * @returns {value is ReleaseCandidate}
 */
function isReleaseCandidate(value) {
	if (!isRecord(value)) {
		return false;
	}
	if (!CANDIDATE_STRING_FIELDS.every((key) => typeof value[key] === "string")) {
		return false;
	}
	const hosts = value["hosts"];
	if (!isRecord(hosts)) {
		return false;
	}
	const forkHost = hosts["fork"];
	return (
		isPreparedHost(hosts["official"]) && isPreparedHost(forkHost) && hasForkRef(forkHost.provenance)
	);
}

/** @param {Readonly<Record<string, string | undefined>>} values
 * @param {string} key
 */
export function requireOption(values, key) {
	const value = values[key];
	assert.ok(value !== undefined && value.length > 0, `Missing --${key}`);
	return value;
}

/** @param {Readonly<Record<string, string | undefined>>} values */
export async function inspectCandidate(values) {
	for (const key of Object.keys(options)) {
		requireOption(values, key);
	}
	const automationDir = requireOption(values, "automation");
	const artifactDir = requireOption(values, "artifact");
	const common = await loadCommonAutomation(automationDir);
	const candidate = common.readJson(join(resolve(artifactDir), "release.json"));
	assert.ok(
		isReleaseCandidate(candidate),
		"Candidate receipt is missing release or host identity fields.",
	);
	assert.equal(candidate.repository, values["repository"]);
	assert.equal(candidate.name, "pi-agent-browser-native");
	assert.equal(candidate.source, values["source-ref"]);
	assert.equal(candidate.releaseSource, values["release-source"]);
	const head = common.capture("git", ["rev-parse", "HEAD"], { cwd: source, quiet: true }).trim();
	assert.ok(
		head === candidate.source,
		`Expected candidate source ${candidate.source}, got ${head}`,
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
	assert.ok(
		basename(candidate.filename) === candidate.filename,
		"Expected a bare tarball filename",
	);
	const tarball = join(resolve(artifactDir), candidate.filename);
	assert.ok(common.sha256(tarball) === candidate.sha256, "Candidate tarball differs from receipt");
	return { candidate, tarball, common, values };
}

if (import.meta.main) {
	const { values } = parseArgs({ options });
	await inspectCandidate(values);
	console.log("Candidate receipt verified.");
}
