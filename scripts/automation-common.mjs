import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value
 * @returns {value is (...args: readonly unknown[]) => unknown}
 */
function isCallable(value) {
	return typeof value === "function";
}

/** @param {unknown} value
 * @returns {value is NodeJS.ProcessEnv & { PATH: string }}
 */
function isProcessEnv(value) {
	return (
		isRecord(value) &&
		typeof value["PATH"] === "string" &&
		Object.values(value).every((entry) => entry === undefined || typeof entry === "string")
	);
}

/** @param {unknown} mod
 * @param {string} name
 */
export function readOperation(mod, name) {
	assert.ok(isRecord(mod), "Expected a module namespace.");
	const op = mod[name];
	assert.ok(isCallable(op), `Module must export function ${name}.`);
	return op;
}

/** @param {string} directory */
export async function loadCommonAutomation(directory) {
	const scripts = resolve(directory, "scripts");
	/** @param {string} filename @returns {Promise<unknown>} */
	const load = (filename) => import(pathToFileURL(join(scripts, filename)).href);
	const [workspace, process, jsonIo] = await Promise.all([
		load("workspace.mjs"),
		load("process.mjs"),
		load("json-io.mjs"),
	]);
	const isolatedEnvironment = readOperation(workspace, "isolatedEnvironment");
	const run = readOperation(process, "run");
	const readJson = readOperation(jsonIo, "readJson");
	const sha256 = readOperation(jsonIo, "sha256");
	const writeJson = readOperation(jsonIo, "writeJson");

	return {
		/** @param {string} root */
		isolatedEnvironment(root) {
			const env = isolatedEnvironment(root);
			assert.ok(
				isProcessEnv(env),
				"Shared automation must return a process environment with PATH.",
			);
			return env;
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
