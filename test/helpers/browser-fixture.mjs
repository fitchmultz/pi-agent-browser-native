import childProcess from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";

const nativeSpawn = childProcess.spawn;
const fixtures = new Map();

// Windows cannot execute a shebang. Adapt only the exact registered test paths to
// Node, keeping a real child process, literal argv, streams and abort behavior.
/** @param {string} path @param {string} source */
export function writeBrowserFixture(path, source) {
	if (process.platform !== "win32") {
		writeFileSync(path, source);
		chmodSync(path, 0o755);
		return path;
	}

	const script = `${path}.cjs`;
	writeFileSync(script, source);
	fixtures.set(path, script);
	if (fixtures.size === 1) {
		childProcess.spawn = new Proxy(nativeSpawn, {
			/** @param {typeof nativeSpawn} target @param {unknown} receiver @param {unknown[]} args */
			apply(target, receiver, args) {
				const [command, argv, ...options] = args;
				const fixture = typeof command === "string" ? fixtures.get(command) : undefined;
				if (fixture && Array.isArray(argv)) {
					return Reflect.apply(target, receiver, [
						process.execPath,
						[fixture, ...argv],
						...options,
					]);
				}
				return Reflect.apply(target, receiver, args);
			},
		});
		syncBuiltinESMExports();
	}
	return path;
}

export function restoreBrowserFixtures() {
	if (fixtures.size === 0) return;
	fixtures.clear();
	childProcess.spawn = nativeSpawn;
	syncBuiltinESMExports();
}
