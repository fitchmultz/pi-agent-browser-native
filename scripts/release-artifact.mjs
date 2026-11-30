#!/usr/bin/env node
import assert from "node:assert/strict";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { loadCommonAutomation } from "./automation-common.mjs";
import { preparedHostSchema } from "./automation-hosts.mjs";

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

const candidateSchema = Type.Object({
	repository: Type.String(),
	name: Type.String(),
	version: Type.String(),
	source: Type.String(),
	releaseSource: Type.String(),
	filename: Type.String(),
	sha256: Type.String(),
	hosts: Type.Object({
		official: preparedHostSchema,
		fork: Type.Intersect([
			preparedHostSchema,
			Type.Object({ provenance: Type.Object({ ref: Type.String() }) }),
		]),
	}),
});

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
		Check(candidateSchema, candidate),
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const { values } = parseArgs({ options });
	await inspectCandidate(values);
	console.log("Candidate receipt verified.");
}
