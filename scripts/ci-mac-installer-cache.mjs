import assert from "node:assert/strict";
import { mkdtempDisposableSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord, readOperation } from "./automation-common.mjs";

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

/** @type {unknown} */
const installer = await import(
	pathToFileURL(join(automation, "scripts", "official-installer.mjs")).href
);
const resolveOfficialHost = readOperation(installer, "resolveOfficialHost");

using staging = mkdtempDisposableSync(join(dirname(output), ".official-installer-"));
const stagingPath = join(staging.path, "cache.json");
const resolved = await resolveOfficialHost(version, { cachePath: stagingPath, tokenless: true });
assert.ok(
	isRecord(resolved) && isRecord(resolved["release"]),
	"Invalid Official Pi registry release",
);
assert.equal(resolved["release"]["version"], version);
const actualSha256 = resolved["cacheSha256"];
assert.ok(typeof actualSha256 === "string", "Official installer resolver did not return a digest");
assert.ok(
	actualSha256 === expectedSha256,
	`Official installer cache differs from the resolver: expected ${expectedSha256}, got ${actualSha256}`,
);
renameSync(stagingPath, output);
