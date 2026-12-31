#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { loadHostAutomation } from "./automation-hosts.mjs";
import { inspectCandidate, options, requireOption, source } from "./release-artifact.mjs";

const { values } = parseArgs({
	options: {
		...options,
		"fork-artifact": { type: "string" },
		host: { type: "string" },
		output: { type: "string" },
	},
});

const forkArtifact = requireOption(values, "fork-artifact");
const hostFlavor = values.host;
const outputPath = requireOption(values, "output");
assert.ok(hostFlavor === "official" || hostFlavor === "fork", "Host must be official or fork");

const output = resolve(outputPath);
mkdirSync(output, { recursive: true });
const { candidate, tarball, common } = await inspectCandidate(values);
const hosts = await loadHostAutomation(requireOption(values, "automation"));

const env = common.isolatedEnvironment(join(output, "isolation"));
const host = await hosts.prepareHost(
	join(output, "host"),
	hostFlavor,
	hostFlavor === "official" ? requireOption(values, "official-version") : resolve(forkArtifact),
	env,
);
/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const expected = candidate.hosts[hostFlavor];
for (const key of /** @type {const} */ ([
	"version",
	"indexSha256",
	"cliSha256",
	"runtimeLockSha256",
	"runtimeGraphSha256",
])) {
	assert.ok(
		host[key] === expected[key],
		`${hostFlavor} host ${key} differs from candidate preparation`,
	);
}
if (hostFlavor === "fork") {
	assert.ok(
		isRecord(host.provenance) && host.provenance["ref"] === requireOption(values, "fork-ref"),
		"fork host provenance ref differs from expected fork-ref",
	);
} else {
	assert.ok(
		isDeepStrictEqual(host.provenance, expected.provenance),
		"official host provenance differs from candidate preparation",
	);
}
const selected = await hosts.selectDevelopmentHost(source, host, env);
const executablePath = process.env["AGENT_BROWSER_EXECUTABLE_PATH"];
const runtime = {
	...env,
	PI_COMPAT_HOST: hostFlavor,
	PI_COMPAT_EXPECTED_VERSION: host.version,
	PI_COMPAT_EXPECTED_PACKAGE_DIR: selected.packageDir,
	PI_PACKAGE_DIR: selected.packageDir,
	PI_HOST_INDEX: selected.index,
	PI_HOST_CLI: selected.cli,
	PI_AGENT_BROWSER_RELEASE_TARBALL: tarball,
	...(executablePath !== undefined && executablePath.length > 0
		? { AGENT_BROWSER_EXECUTABLE_PATH: executablePath }
		: {}),
};

common.run("npm", ["run", "build"], { cwd: source, env: runtime, stdio: "inherit" });
common.run("npm", ["run", "verify:package"], { cwd: source, env: runtime, stdio: "inherit" });
if (hostFlavor === "fork") {
	common.run(
		process.execPath,
		["scripts/verify-package.mjs", "--strict-roam-consumer", resolve(source, "../pi-host")],
		{ cwd: source, env: runtime, stdio: "inherit" },
	);
}
common.run("npm", ["test"], { cwd: source, env: runtime, stdio: "inherit" });

assert.ok(
	common.sha256(tarball) === candidate.sha256,
	"Candidate tarball changed during qualification",
);
common.writeJson(join(output, "report.json"), {
	source: candidate.source,
	releaseSource: candidate.releaseSource,
	candidateSha256: candidate.sha256,
	candidateVersion: candidate.version,
	host: hostFlavor,
	hostVersion: host.version,
	status: "passed",
});
