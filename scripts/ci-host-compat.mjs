#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadCommonAutomation } from "./automation-common.mjs";
import { loadHostAutomation } from "./automation-hosts.mjs";

const [flavor, mode, automationPath, target] = process.argv.slice(2);
assert.ok(flavor === "official" || flavor === "fork", "Host must be official or fork");
assert.ok(
	mode === "full" || mode === "runtime" || mode === "smoke" || mode === "install",
	"Mode must be full, runtime, smoke, or install",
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
const rootParent = mode === "install" ? resolve(source, "..", ".artifacts") : tmpdir();
mkdirSync(rootParent, { recursive: true });
const root = mkdtempSync(join(rootParent, "pc-"));
let retainInstalledHost = false;

/** @param {string} command
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
function execute(command, args, env) {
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
	const env = common.isolatedEnvironment(root);
	execute("npm", ["ci", "--ignore-scripts"], env);
	const hosts = await loadHostAutomation(automation);
	const host = await hosts.prepareHost(
		join(root, "host"),
		flavor,
		flavor === "fork" ? resolve(hostTarget) : hostTarget,
		env,
	);
	const selected = await hosts.selectDevelopmentHost(source, host, env);
	const receipt = { flavor, provenance: host.provenance, ...selected };
	console.log(JSON.stringify(receipt));
	const envEvidence = process.env["PI_COMPAT_EVIDENCE_DIR"];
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
		execute("npm", ["run", "check:compat"], env);
	} else if (mode === "runtime") {
		execute("npm", ["run", "check:runtime"], env);
		if (flavor === "fork") {
			// The official unit lane cannot exercise native executionCwd or stdin delivery.
			execute(
				process.execPath,
				[
					"--import",
					"tsx",
					"--test",
					"test/unit/browser-tool.test.ts",
					"test/unit/durable-coding-agent-invariants.test.ts",
					"test/unit/durable-adapter.test.ts",
					"test/unit/durable-adapter-exec.test.ts",
					"test/unit/durable-adapter-recovery.test.ts",
				],
				env,
			);
		}
	} else if (mode === "smoke") {
		execute("npm", ["run", "build"], env);
		execute("npm", ["run", "verify:package"], env);
		if (process.platform === "darwin") {
			execute(
				process.execPath,
				[
					"--import",
					"tsx",
					"--test",
					"test/unit/profile-lock.test.ts",
					"test/unit/shared-browser-reap.test.ts",
				],
				env,
			);
		}
	} else {
		retainInstalledHost = true;
	}
} finally {
	if (!retainInstalledHost) {
		rmSync(root, { recursive: true, force: true });
	}
}
