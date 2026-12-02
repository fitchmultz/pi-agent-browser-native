#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadCommonAutomation } from "./automation-common.mjs";
import { loadHostAutomation } from "./automation-hosts.mjs";

const [flavor, mode, automationPath, target] = process.argv.slice(2);
assert.ok(flavor === "official" || flavor === "fork", "Host must be official or fork");
assert.ok(
	mode === "full" || mode === "smoke" || mode === "install",
	"Mode must be full, smoke, or install",
);
assert.ok(
	automationPath !== undefined && automationPath.length > 0,
	"Pass the pinned automation checkout",
);
assert.ok(
	flavor !== "fork" || (target !== undefined && target.length > 0),
	"Fork requires the built package directory",
);

const hostTarget = target !== undefined && target.length > 0 ? target : "latest";
const source = process.cwd();
const automation = resolve(automationPath);
const common = await loadCommonAutomation(automation);
const rootParent = mode === "install" ? resolve(source, "..", ".artifacts") : "/tmp";
mkdirSync(rootParent, { recursive: true });
const root = mkdtempSync(join(rootParent, "pc-"));
const env = common.isolatedEnvironment(root);
let retainInstalledHost = false;

/** @param {string} command
 * @param {readonly string[]} args
 */
function execute(command, args) {
	console.log(`$ ${command} ${args.join(" ")}`);
	const result = spawnSync(command, args, { cwd: source, env, stdio: "inherit" });
	if (result.error) {
		throw result.error;
	}
	assert.equal(
		result.status,
		0,
		`${command} ${args.join(" ")} exited ${String(result.status ?? result.signal)}`,
	);
}

try {
	execute("npm", ["ci", "--ignore-scripts"]);
	const hosts = await loadHostAutomation(automation);
	const host = await hosts.prepareHost(
		join(root, "host"),
		flavor,
		flavor === "fork" ? resolve(hostTarget) : hostTarget,
		env,
	);
	const selected = hosts.selectDevelopmentHost(source, host, env);
	const receipt = { flavor, provenance: host.provenance, ...selected };
	console.log(JSON.stringify(receipt));
	const envEvidence = process.env.PI_COMPAT_EVIDENCE_DIR;
	const evidence =
		envEvidence !== undefined && envEvidence.length > 0
			? envEvidence
			: join(source, ".artifacts", "ci-host");
	mkdirSync(evidence, { recursive: true });
	common.writeJson(join(evidence, "host.json"), receipt);
	Object.assign(env, {
		PI_COMPAT_HOST: flavor,
		PI_COMPAT_EXPECTED_VERSION: selected.version,
		PI_COMPAT_EXPECTED_PACKAGE_DIR: selected.packageDir,
		PI_PACKAGE_DIR: selected.packageDir,
		PI_HOST_INDEX: selected.index,
		PI_HOST_CLI: selected.cli,
	});
	if (mode === "full") {
		execute("npm", ["run", "build"]);
		execute("npm", ["run", "check:compat"]);
	} else if (mode === "smoke") {
		execute("npm", ["run", "build"]);
		execute("node", ["scripts/verify-package.mjs", "--smoke-pi"]);
		execute("npm", ["run", "typecheck"]);
	} else {
		retainInstalledHost = true;
	}
} finally {
	if (!retainInstalledHost) {
		rmSync(root, { recursive: true, force: true });
	}
}
