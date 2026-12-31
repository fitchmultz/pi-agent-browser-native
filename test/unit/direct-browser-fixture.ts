import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { probeProcess } from "../../extensions/agent-browser/lib/process-observation.js";
import { closeServer, createIsolatedTestEnv, expectRecord, listenOnLoopback } from "../helpers.js";

interface Launch {
	readonly pid: number;
	readonly args: string[];
}

export function readLaunches(log: string): Launch[] {
	if (!existsSync(log)) {
		return [];
	}
	return readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const { pid, args } = expectRecord(JSON.parse(line), "launch record");
			assert.ok(typeof pid === "number" && pid > 0);
			assert.ok(Array.isArray(args));
			return { pid, args: args.filter((arg): arg is string => typeof arg === "string") };
		});
}

export async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
	for (let i = 0; i < 150; i++) {
		const result = await read();
		if (result !== undefined) {
			return result;
		}
		await sleep(20);
	}
	return assert.fail("Timed out waiting for browser fixture");
}

interface BrowserFixture {
	readonly cwd: string;
	readonly profileDir: string;
	readonly env: NodeJS.ProcessEnv;
	readonly cdp: (server?: Server) => Promise<number>;
	readonly browser: (
		port?: number,
		source?: string,
		name?: string,
	) => { executablePath: string; log: string };
	readonly agent: (port: number) => { bin: string; log: string };
}

export function browserFixture(t: TestContext): BrowserFixture {
	const cwd = mkdtempSync(join(tmpdir(), "piab-direct-"));
	const profileDir = join(cwd, "profile");
	const logs: string[] = [];
	const servers: Server[] = [];
	t.after(async () => {
		const launches = logs.flatMap(readLaunches);
		for (const server of servers) {
			await closeServer(server);
		}
		rmSync(cwd, { recursive: true, force: true });
		await waitFor(() => launches.every(({ pid }) => probeProcess(pid) === "dead") || undefined);
	});
	mkdirSync(profileDir);
	const env = createIsolatedTestEnv({
		HOME: cwd,
		USERPROFILE: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		PI_AGENT_BROWSER_KEEP_HOST: "1",
	});
	return {
		cwd,
		profileDir,
		env,
		async cdp(
			server = createServer((req, res) => {
				if (req.url !== "/json/version") {
					res.writeHead(404).end();
					return;
				}
				res.end(
					JSON.stringify({
						Browser: "Brave/Fake",
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/fixture`,
					}),
				);
			}),
		) {
			servers.push(server);
			return listenOnLoopback(server);
		},
		browser(port?: number, source = "", name = "chrome") {
			const executablePath = join(cwd, name);
			const log = `${executablePath}.log`;
			logs.push(log);
			writeFileSync(
				executablePath,
				`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const dataDir = args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
${source}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
if (args.includes("--remote-debugging-port=0") && dataDir && ${port ?? 0}) {
	fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), "${port ?? 0}\\n/devtools/browser/fixture\\n");
}
// Tie the lifetime to the fixture instead of signaling potentially recycled PIDs.
fs.watchFile(__filename, { interval: 50 }, stat => {
	if (stat.nlink === 0) process.exit(0);
});
`,
				{ mode: 0o755 },
			);
			return { executablePath, log };
		},
		agent(port: number) {
			const bin = join(cwd, "fake-agent-browser");
			const log = `${bin}.log`;
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const profile = args.indexOf("--profile");
if (profile !== -1 && args.includes("open")) {
	fs.mkdirSync(args[profile + 1], { recursive: true });
	fs.writeFileSync(path.join(args[profile + 1], "DevToolsActivePort"), "${port}\\n/devtools/browser/fixture\\n");
}
process.stdout.write(JSON.stringify({ success: true, data: {} }));
`,
				{ mode: 0o755 },
			);
			return { bin, log };
		},
	};
}
