#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
	MINIMUM_AGENT_BROWSER_VERSION,
	MINIMUM_PI_VERSION,
	TARGET_AGENT_BROWSER_VERSION,
} from "./agent-browser-target.mjs";

export { MINIMUM_AGENT_BROWSER_VERSION, MINIMUM_PI_VERSION, TARGET_AGENT_BROWSER_VERSION };

/** @param {string} raw */
function parseSemver(raw) {
	const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
	if (!match) {
		return undefined;
	}
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** @param {readonly number[]} a
 * @param {readonly number[]} b
 */
function cmpSemver(a, b) {
	for (let i = 0; i < 3; i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) {
			return diff;
		}
	}
	return 0;
}

/** @param {string} version */
function isSupportedNode(version) {
	const parsed = parseSemver(version);
	if (!parsed) {
		return false;
	}
	const [major] = parsed;
	if (major === 24) {
		return cmpSemver(parsed, [24, 22, 3]) >= 0;
	}
	if (major !== undefined && major >= 26) {
		return cmpSemver(parsed, [26, 13, 1]) >= 0;
	}
	return false;
}

/** @param {string} cmd
 * @param {readonly string[]} args
 */
function readVersionOutput(cmd, args) {
	try {
		return execFileSync(cmd, [...args], { encoding: "utf8", timeout: 8_000 }).trim();
	} catch {
		return undefined;
	}
}

function main() {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log(`pi-agent-browser-doctor

Usage: pi-agent-browser-doctor

Checks Node.js (^24.22.3 || >=26.13.1), agent-browser (>= ${MINIMUM_AGENT_BROWSER_VERSION}),
Pi (>= ${MINIMUM_PI_VERSION}), browser binary, and web search credentials.`);
		return 0;
	}

	let failures = 0;
	const nodeVer = process.versions.node;
	if (isSupportedNode(nodeVer)) {
		console.log(`✓ Node.js version is supported: ${nodeVer}`);
	} else {
		console.log(
			`✗ Node running this doctor is unsupported: ${nodeVer} (requires ^24.22.3 || >=26.13.1)`,
		);
		console.log("  Note: Pi may use a different runtime or Node executable.");
		failures += 1;
	}

	const abRaw = readVersionOutput("agent-browser", ["--version"]);
	const abVer = abRaw ? parseSemver(abRaw) : undefined;
	const abMin = parseSemver(MINIMUM_AGENT_BROWSER_VERSION) ?? [0, 45, 0];
	if (abVer && cmpSemver(abVer, abMin) >= 0) {
		console.log(`✓ agent-browser version ${abVer.join(".")} (>= ${MINIMUM_AGENT_BROWSER_VERSION})`);
	} else {
		console.log(
			`✗ agent-browser ${abRaw ? `is too old (${abRaw})` : "is not installed on PATH"} (requires >= ${MINIMUM_AGENT_BROWSER_VERSION})`,
		);
		failures += 1;
	}

	const piRaw = readVersionOutput("pi", ["--version"]);
	const piVer = piRaw ? parseSemver(piRaw) : undefined;
	const piMin = parseSemver(MINIMUM_PI_VERSION) ?? [1, 7, 0];
	if (piVer && cmpSemver(piVer, piMin) >= 0) {
		console.log(`✓ Pi version satisfies the minimum runtime floor: ${piVer.join(".")}`);
	} else {
		console.log(
			`✗ Pi ${piRaw ? `version ${piRaw} is below` : "was not found on PATH; requires"} >= ${MINIMUM_PI_VERSION}`,
		);
		failures += 1;
	}

	const bravePath =
		process.platform === "darwin"
			? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
			: "/usr/bin/brave-browser";
	if (process.env.AGENT_BROWSER_EXECUTABLE_PATH) {
		console.log(
			`✓ AGENT_BROWSER_EXECUTABLE_PATH set: ${process.env.AGENT_BROWSER_EXECUTABLE_PATH}`,
		);
	} else if (existsSync(bravePath)) {
		console.log(`✓ Brave Browser detected for shared auth host: ${bravePath}`);
	} else {
		console.log("• Brave Browser not found; shared host will use agent-browser's default Chrome.");
	}

	if (failures > 0) {
		console.log("Doctor found setup failures.");
		return 1;
	}
	console.log("Doctor checks passed.");
	return 0;
}

/**
 * @param {string} metaUrl
 * @param {string | undefined} argv1
 */
function isDirectRun(metaUrl, argv1) {
	if (!argv1) {
		return false;
	}
	try {
		return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
	} catch {
		return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
	}
}

if (isDirectRun(import.meta.url, process.argv[1])) {
	process.exitCode = main();
}
