#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadHostAutomation } from "./automation-hosts.mjs";
import { inspectCandidate, options, source } from "./release-artifact.mjs";

const { values } = parseArgs({
	options: {
		...options,
		"fork-artifact": { type: "string" },
		host: { type: "string" },
		output: { type: "string" },
	},
});

const forkArtifact = values["fork-artifact"];
const hostFlavor = values.host;
const outputPath = values.output;
assert.ok(forkArtifact && forkArtifact.length > 0, "Missing --fork-artifact");
assert.ok(hostFlavor === "official" || hostFlavor === "fork", "Host must be official or fork");
assert.ok(outputPath && outputPath.length > 0, "Missing --output");

const output = resolve(outputPath);
mkdirSync(output, { recursive: true });
const { candidate, tarball, common } = await inspectCandidate(values);
const hosts = await loadHostAutomation(/** @type {string} */ (values.automation));

const env = common.isolatedEnvironment(join(output, "isolation"));
const host = await hosts.prepareHost(
	join(output, "host"),
	hostFlavor,
	hostFlavor === "official"
		? /** @type {string} */ (values["official-version"])
		: resolve(forkArtifact),
	env,
);
const expected = candidate.hosts[hostFlavor];
for (const key of /** @type {const} */ ([
	"version",
	"indexSha256",
	"cliSha256",
	"runtimeLockSha256",
	"runtimeGraphSha256",
])) {
	assert.equal(
		host[key],
		expected[key],
		`${hostFlavor} host ${key} differs from candidate preparation`,
	);
}
const selected = hosts.selectDevelopmentHost(source, host, env);
const runtime = {
	...env,
	PI_COMPAT_HOST: hostFlavor,
	PI_COMPAT_EXPECTED_VERSION: host.version,
	PI_COMPAT_EXPECTED_PACKAGE_DIR: selected.packageDir,
	PI_HOST_INDEX: selected.index,
	PI_HOST_CLI: selected.cli,
	PI_AGENT_BROWSER_RELEASE_TARBALL: tarball,
	...(process.env.AGENT_BROWSER_EXECUTABLE_PATH
		? { AGENT_BROWSER_EXECUTABLE_PATH: process.env.AGENT_BROWSER_EXECUTABLE_PATH }
		: {}),
};

common.run("npm", ["run", "build"], { cwd: source, env: runtime, stdio: "inherit" });
common.run("npm", ["run", "verify:package"], { cwd: source, env: runtime, stdio: "inherit" });
common.run("npm", ["test"], { cwd: source, env: runtime, stdio: "inherit" });

assert.equal(
	common.sha256(tarball),
	candidate.sha256,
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
