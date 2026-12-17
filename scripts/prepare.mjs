#!/usr/bin/env node
import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const REQUIRED_MODULES = [
	"esbuild",
	"typescript/async",
	"typebox",
	"@earendil-works/pi-coding-agent",
];
const OMIT_ENV = /^npm_config_(?:also|dev|dry[-_]run|include|omit|only|production)$/iu;

function canResolveBuildDeps() {
	return REQUIRED_MODULES.every((mod) => {
		try {
			return existsSync(new URL(import.meta.resolve(mod)));
		} catch {
			return false;
		}
	});
}

function cleanNpmEnv() {
	/** @type {NodeJS.ProcessEnv} */
	const env = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (!OMIT_ENV.test(k)) {
			env[k] = v;
		}
	}
	return env;
}

/** @param {readonly string[]} args */
async function runNpm(args) {
	const opts = { cwd: process.cwd(), env: cleanNpmEnv(), maxBuffer: 20 * 1024 * 1024 };
	const npmExecPath = process.env.npm_execpath;
	if (npmExecPath !== undefined && npmExecPath.length > 0) {
		await execFile(process.execPath, [npmExecPath, ...args], opts);
		return;
	}
	await execFile("npm", [...args], opts);
}

const installedTemp = !canResolveBuildDeps();
if (installedTemp) {
	await runNpm([
		"install",
		"--include=dev",
		"--legacy-peer-deps",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
	]);
}

try {
	await execFile(process.execPath, [join(process.cwd(), "scripts", "build.mjs")], {
		cwd: process.cwd(),
		maxBuffer: 20 * 1024 * 1024,
	});
} finally {
	if (installedTemp) {
		await runNpm([
			"prune",
			"--omit=dev",
			"--legacy-peer-deps",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
		]);
	}
}
