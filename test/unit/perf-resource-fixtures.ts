import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { probeProcess } from "../../extensions/agent-browser/lib/process-observation.js";
import {
	closeServer,
	createIsolatedTestEnv,
	listenOnLoopback,
	parseJsonRecord,
} from "../helpers.js";

export const resourceBrowserId = "/devtools/browser/fixture";
export const sharedResourceConfig = { mode: "shared", idleTimeoutMs: 0 } as const;

export function resourceRoot(cwd: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return createIsolatedTestEnv({
		HOME: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		AGENT_BROWSER_SOCKET_DIR: cwd,
		PI_AGENT_BROWSER_BIN: join(cwd, "no-agent-browser"),
		AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-browser"),
		...overrides,
	});
}

export function resourceTempDir(t: TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

export function publishResourceEndpoint(profileDir: string, port: number): void {
	mkdirSync(profileDir, { recursive: true });
	writeFileSync(join(profileDir, "DevToolsActivePort"), `${port}\n${resourceBrowserId}\n`);
}

export async function waitForResource(
	condition: () => boolean,
	label: string,
	timeoutMs = 3500,
): Promise<void> {
	const until = performance.now() + timeoutMs;
	while (!condition()) {
		assert.ok(performance.now() < until, `Timed out waiting for ${label}`);
		await sleep(15);
	}
}

export async function stopResourceProcess(pid: number | undefined): Promise<void> {
	if (pid !== undefined && probeProcess(pid) === "live") {
		try {
			process.kill(pid, "SIGTERM");
		} catch (error) {
			if (probeProcess(pid) !== "dead") {
				throw error;
			}
		}
		await waitForResource(() => probeProcess(pid) === "dead", `process ${pid} to exit`);
	}
}

interface Target {
	readonly id: string;
	readonly url: string;
}

interface DirectResourceBrowser {
	readonly options: {
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly config: typeof sharedResourceConfig & { readonly executablePath: string };
		readonly profileOverride?: string;
	};
	readonly profileDir: string;
	readonly port: number;
	readonly closedTargets: readonly string[];
	readonly closeRequests: () => number;
	readonly pid: () => number | undefined;
	readonly args: () => unknown;
}

interface DirectResourceFixture {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly browser: (
		profile?: string,
		targets?: readonly Target[],
	) => Promise<DirectResourceBrowser>;
}

export function createDirectResourceFixture(t: TestContext): DirectResourceFixture {
	const cwd = mkdtempSync(join(tmpdir(), "piab-resource-"));
	const env = resourceRoot(cwd);
	const launchLogs: string[] = [];
	const endpoints: { server: ReturnType<typeof createServer>; ws: WebSocketServer }[] = [];
	function readLaunch(log: string) {
		return existsSync(log) ? parseJsonRecord(readFileSync(log, "utf8")) : undefined;
	}
	function pidFromLog(log: string) {
		const pid = readLaunch(log)?.["pid"];
		return typeof pid === "number" ? pid : undefined;
	}
	t.after(async () => {
		const failures: unknown[] = [];
		const collect = (results: readonly PromiseSettledResult<void>[]) => {
			for (const result of results) {
				if (result.status === "rejected") {
					failures.push(result.reason);
				}
			}
		};
		try {
			collect(
				await Promise.allSettled(
					launchLogs.map(async (log) => stopResourceProcess(pidFromLog(log))),
				),
			);
			collect(
				await Promise.allSettled(
					endpoints.map(async ({ server, ws }) => {
						for (const client of ws.clients) {
							client.terminate();
						}
						ws.close();
						await closeServer(server);
					}),
				),
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
		if (failures.length > 0) {
			throw new AggregateError(failures, "Failed to clean up direct Chrome fixtures");
		}
	});

	async function browser(profile?: string, initialTargets: readonly Target[] = []) {
		const name = profile ?? "default";
		const profileDir =
			profile === undefined ? join(cwd, "profile") : join(cwd, "profiles", profile);
		const log = join(cwd, `${name}.launch.json`);
		const executablePath = join(cwd, `${name}-chrome`);
		const targets = new Map(initialTargets.map((target) => [target.id, target]));
		const closedTargets: string[] = [];
		let closeRequests = 0;
		const server = createServer((req, res) => {
			if (req.url === "/json/version") {
				res.end(
					JSON.stringify({
						Browser: "Brave/Fixture",
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}${resourceBrowserId}`,
					}),
				);
			} else if (req.url === "/json/list") {
				res.end(
					JSON.stringify(
						Array.from(targets.values(), ({ id, url }) => ({ type: "page", id, url })),
					),
				);
			} else if (req.method === "PUT" && req.url?.startsWith("/json/close/") === true) {
				const id = decodeURIComponent(req.url.slice("/json/close/".length));
				closedTargets.push(id);
				targets.delete(id);
				res.end("Target is closing");
			} else {
				res.writeHead(404).end();
			}
		});
		const ws = new WebSocketServer({ server });
		endpoints.push({ server, ws });
		ws.on("connection", (client) => {
			client.on("message", (data) => {
				assert.ok(Buffer.isBuffer(data));
				if (parseJsonRecord(data.toString("utf8"))["method"] !== "Browser.close") {
					return;
				}
				closeRequests += 1;
				const pid = pidFromLog(log);
				if (pid !== undefined && probeProcess(pid) === "live") {
					process.kill(pid, "SIGTERM");
				}
				client.close();
			});
		});
		const port = await listenOnLoopback(server);
		launchLogs.push(log);
		writeFileSync(
			executablePath,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const prefix = "--user-data-dir=";
const dataDir = args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args }));
if (args.includes("--remote-debugging-port=0") && dataDir) {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.writeFileSync(path.join(dataDir, "DevToolsActivePort"), ${JSON.stringify(`${port}\n${resourceBrowserId}\n`)});
}
setInterval(() => {}, 60_000);
`,
			{ mode: 0o755 },
		);
		return {
			options: {
				cwd,
				env,
				config: { ...sharedResourceConfig, executablePath },
				...(profile === undefined ? {} : { profileOverride: profile }),
			},
			profileDir,
			port,
			closedTargets,
			closeRequests: () => closeRequests,
			pid: () => pidFromLog(log),
			args: () => readLaunch(log)?.["args"],
		};
	}

	return { browser, cwd, env };
}
