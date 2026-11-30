import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} mod
 * @param {string} name
 */
export function readOperation(mod, name) {
	assert.ok(isRecord(mod), "Expected a module namespace.");
	const op = mod[name];
	assert.ok(typeof op === "function", `Module must export function ${name}.`);
	return /** @type {(...args: readonly unknown[]) => unknown} */ (op);
}

/** @param {string} directory */
export async function loadCommonAutomation(directory) {
	/** @type {unknown} */
	const mod = await import(pathToFileURL(join(resolve(directory), "scripts/common.mjs")).href);
	const isolatedEnvironment = readOperation(mod, "isolatedEnvironment");
	const run = readOperation(mod, "run");
	const readJson = readOperation(mod, "readJson");
	const sha256 = readOperation(mod, "sha256");
	const writeJson = readOperation(mod, "writeJson");

	return {
		/** @param {string} root */
		isolatedEnvironment(root) {
			const env = isolatedEnvironment(root);
			assert.ok(
				isRecord(env) && typeof env.PATH === "string",
				"Shared automation must return a process environment with PATH.",
			);
			return /** @type {NodeJS.ProcessEnv & { PATH: string }} */ (env);
		},
		/** @param {string} command
		 * @param {readonly string[]} args
		 * @param {Record<string, unknown>} [options]
		 */
		run(command, args, options = {}) {
			return run(command, args, options);
		},
		/** @param {string} command
		 * @param {readonly string[]} args
		 * @param {Record<string, unknown>} [options]
		 */
		capture(command, args, options = {}) {
			const out = run(command, args, options);
			assert.ok(typeof out === "string", "Shared automation command must capture stdout.");
			return out;
		},
		/** @param {string} file */
		readJson(file) {
			return readJson(file);
		},
		/** @param {string} file */
		sha256(file) {
			const h = sha256(file);
			assert.ok(typeof h === "string", "Shared automation SHA-256 must be a string.");
			return h;
		},
		/** @param {string} file
		 * @param {unknown} value
		 */
		writeJson(file, value) {
			writeJson(file, value);
		},
	};
}
