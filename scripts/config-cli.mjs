#!/usr/bin/env node
import process from "node:process";
import { runCli } from "../dist/cli/config.js";

try {
	const code = await runCli(process.argv.slice(2));
	process.exitCode = code;
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
