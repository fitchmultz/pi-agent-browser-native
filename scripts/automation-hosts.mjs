import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readOperation } from "./automation-common.mjs";

/**
 * @typedef {{
 *   directory: string;
 *   packageDir: string;
 *   packageDirs: Record<string, string>;
 *   version: string;
 *   index: string;
 *   cli: string;
 *   indexSha256: string;
 *   cliSha256: string;
 *   cohort: Record<string, string>;
 *   companions: Record<string, string>;
 *   runtimeLockSha256: string;
 *   runtimeGraphSha256: string;
 * }} HostIdentity
 */

/**
 * @typedef {HostIdentity & { flavor: string; provenance: unknown }} PreparedHost
 */

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value
 * @returns {value is Record<string, string>}
 */
function isStringMap(value) {
	return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
}

const REQUIRED_STRING_FIELDS = [
	"directory",
	"packageDir",
	"version",
	"index",
	"cli",
	"indexSha256",
	"cliSha256",
	"runtimeLockSha256",
	"runtimeGraphSha256",
];

/** @param {unknown} value
 * @returns {value is HostIdentity}
 */
function isHostIdentity(value) {
	if (!isRecord(value)) {
		return false;
	}
	for (const field of REQUIRED_STRING_FIELDS) {
		if (typeof value[field] !== "string") {
			return false;
		}
	}
	return (
		isStringMap(value.packageDirs) && isStringMap(value.cohort) && isStringMap(value.companions)
	);
}

/** @param {unknown} value
 * @returns {value is PreparedHost}
 */
export function isPreparedHost(value) {
	return (
		isHostIdentity(value) &&
		"flavor" in value &&
		typeof value.flavor === "string" &&
		"provenance" in value
	);
}

/** @param {string} directory */
export async function loadHostAutomation(directory) {
	/** @type {unknown} */
	const mod = await import(pathToFileURL(join(resolve(directory), "scripts/hosts.mjs")).href);
	const identity = readOperation(mod, "hostIdentity");
	const prepare = readOperation(mod, "prepareHost");
	const select = readOperation(mod, "selectDevelopmentHost");

	return {
		/** @param {string} root
		 * @param {Readonly<NodeJS.ProcessEnv>} [env]
		 */
		hostIdentity(root, env = process.env) {
			const host = identity(root, env);
			assert.ok(isHostIdentity(host), "Invalid host identity from shared automation.");
			return host;
		},
		/** @param {string} root
		 * @param {"official" | "fork"} flavor
		 * @param {string} target
		 * @param {Readonly<NodeJS.ProcessEnv>} env
		 */
		async prepareHost(root, flavor, target, env) {
			const host = await prepare(root, flavor, target, env);
			assert.ok(isPreparedHost(host), "Invalid prepared host from shared automation.");
			return host;
		},
		/** @param {string} root
		 * @param {Readonly<PreparedHost>} host
		 * @param {Readonly<NodeJS.ProcessEnv>} env
		 */
		selectDevelopmentHost(root, host, env) {
			const selected = select(root, host, env);
			assert.ok(isHostIdentity(selected), "Invalid selected host from shared automation.");
			return selected;
		},
	};
}
