import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import { withProfileLock } from "../extensions/agent-browser/lib/profile-lock.js";
import { ensureSessionAttachedLocked } from "../extensions/agent-browser/lib/shared-browser.js";
import { sessionPath } from "../extensions/agent-browser/lib/shared-session.js";
import { closeServer, listenOnLoopback } from "./helpers.js";

export interface MockCdpServer {
	readonly server: Server;
	readonly port: number;
	readonly closedTargets: string[];
	failTarget: string | undefined;
	versionOverride: unknown;
	versionStatus: number | "timeout";
}

export interface SharedFixtureTracker {
	readonly tempDirs: string[];
	readonly servers: Server[];
	readonly spawnedDaemons: ChildProcess[];
	readonly startMockCdpServer: () => Promise<MockCdpServer>;
	readonly spawnFakeDaemonProcess: (fakeBin: string) => Promise<number>;
	readonly fakeRootEnv: (
		dir: string,
		log: string,
		port: number,
	) => Promise<{
		readonly PI_AGENT_BROWSER_BIN: string;
		readonly AGENT_BROWSER_SOCKET_DIR: string;
		readonly FAKE_DAEMON_PID: string;
		readonly FAKE_TRACK_ROOT_STATE: string;
	}>;
	readonly cleanup: () => Promise<void>;
}

export function ensureSessionAttachedToSharedHost(
	options: Parameters<typeof ensureSessionAttachedLocked>[0],
): ReturnType<typeof ensureSessionAttachedLocked> {
	const path = sessionPath(options.sessionName, options.cwd, options.env ?? process.env);
	return withProfileLock(`${path}.lock`, () => ensureSessionAttachedLocked(options));
}

export const FAKE_DAEMON = `if (process.argv[2] === "--fake-daemon") {
	process.on("disconnect", () => process.exit(0));
	process.send("ready");
	return;
}`;

export function makeFakeAgentBrowser(dir: string, logPath: string, cdpPort: number): string {
	const bin = join(dir, "fake-agent-browser");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
${FAKE_DAEMON}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, backgroundEnv: process.env.AGENT_BROWSER_BACKGROUND }) + "\\n");

const profileIdx = args.indexOf("--profile");
if (profileIdx !== -1 && args.includes("open")) {
	const pdir = args[profileIdx + 1];
	fs.mkdirSync(pdir, { recursive: true });
	fs.writeFileSync(path.join(pdir, "DevToolsActivePort"), "${cdpPort}\\n/devtools/browser/fixture\\n");
	console.log(JSON.stringify({ success: true, data: { url: "about:blank" }, error: null }));
	process.exit(0);
}
if (process.env.FAKE_TRACK_ROOT_STATE === "1") {
	const session = args[args.indexOf("--session") + 1];
	const pidPath = path.join(${JSON.stringify(dir)}, session + ".pid");
	const statePath = path.join(${JSON.stringify(dir)}, session + ".fixture.json");
	const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
	const reply = (data, pad = false) => {
		const output = JSON.stringify({ success: true, data, error: null });
		if (pad) {
			process.stdout.write(output + " ".repeat(270_000), () => process.exit(0));
		} else {
			console.log(output);
			process.exit(0);
		}
	};
	if (args.includes("session") && args.includes("info")) {
		if (state.active && state.confirm?.split(",").includes("session_info")) {
			state.pending = { action: "session_info", id: "fixture-info-approval" };
			fs.writeFileSync(statePath, JSON.stringify(state));
			reply({ active: true, pid: Number(process.env.FAKE_DAEMON_PID), runtime: { confirmation_required: true, confirmation_id: state.pending.id, action: state.pending.action } });
		}
		reply({ active: state.active === true, pid: state.pid ?? process.ppid, runtime: { browserLaunched: state.attached === true } });
	}
	if (args.includes("close")) {
		fs.rmSync(statePath, { force: true });
		fs.rmSync(pidPath, { force: true });
		reply({ closed: true });
	}
	state.active = true;
	fs.writeFileSync(pidPath, process.env.FAKE_DAEMON_PID);
	const policy = args.indexOf("--action-policy");
	if (policy !== -1) state.deny = JSON.parse(fs.readFileSync(args[policy + 1], "utf8")).deny;
	const confirmation = args.indexOf("--confirm-actions");
	if (confirmation !== -1) state.confirm = args[confirmation + 1];
	const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
	const park = (action, id, url) => {
		state.pending = { action, id, url };
		save();
		reply({ confirmation_required: true, confirmation_id: id, action });
	};
	if (args.includes("read")) {
		state.readLocked = fs.readdirSync(path.join(${JSON.stringify(dir)}, ".pi-tabs")).some(file=>file.startsWith(session+".") && file.endsWith(".json.lock"));
		const hold = process.env.FAKE_HOLD_READ;
		if (hold && args.includes(hold)) {
			const release = path.join(${JSON.stringify(dir)}, "read.release");
			fs.writeFileSync(path.join(${JSON.stringify(dir)}, "read.started"), "");
			while (!fs.existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
		if (state.deny?.includes("read")) {
			save();
			console.log(JSON.stringify({ success: false, error: "Action 'read' denied by policy" }));
			process.exit(1);
		}
		if (state.confirm?.split(",").includes("read")) {
			park("read", "fixture-read-" + require("node:crypto").randomUUID(), args[args.indexOf("read") + 1]);
		}
		const json = args.lastIndexOf("--json");
		const limit = args.indexOf("--max-output");
		if (limit !== -1 && args.includes("--content-boundaries")) {
			const content = "Native plain page text that should be truncated";
			if (json !== -1 && args[json + 1] !== "false") reply({ content });
			const max = Number(args[limit + 1]);
			console.log('--- AGENT_BROWSER_PAGE_CONTENT nonce=fixture origin=' + args[args.indexOf("read") + 1] + ' ---\\n' +
				content.slice(0, max) + '\\n[truncated: showing ' + max + ' of ' + content.length + ' chars. Use --max-output to adjust]\\n--- END_AGENT_BROWSER_PAGE_CONTENT nonce=fixture ---');
			process.exit(0);
		}
	}
	if (args.includes("tab") && args.includes("new") && state.confirm?.split(",").includes("tab_new")) {
		park("tab_new", "fixture-tab-" + require("node:crypto").randomUUID());
	}
	if (args.some((arg, i) => arg === "click" && args[i - 1] !== "--confirm-actions") && state.confirm?.split(",").includes("click")) {
		park("click", "fixture-click-" + require("node:crypto").randomUUID());
	}
	if (args.includes("confirm") || args.includes("deny")) {
		const pending = state.pending;
		if (pending === undefined) {
			console.log(JSON.stringify({ success: false, error: "No pending confirmation" }));
			process.exit(1);
		}
		delete state.pending;
		const json = args.lastIndexOf("--json");
		if (args.includes("deny") && (json === -1 || args[json + 1] === "false")) {
			save();
			console.log("✓ Action denied");
			process.exit(0);
		}
		if (args.includes("confirm") && pending.action === "tab_new") {
			state.attached = true;
			save();
			reply({ confirmed: true, action: pending.action, result: { id: pending.id, success: true, data: { targetId: "T2" } } }, process.env.FAKE_APPROVAL_OVERFLOW === "1");
		}
		save();
		if (args.includes("confirm")) {
			reply({ confirmed: true, action: pending.action, result: { id: pending.id, success: true, data: { url: pending.url } } });
		}
		reply({ action: pending.action, ...(args.includes("deny") ? { denied: true } : {}) });
	}
	if (args.includes("--cdp")) state.attached = true;
	save();
}
const pidPath = path.join(${JSON.stringify(dir)}, args[args.indexOf("--session") + 1] + ".pid");
if (args.includes("--cdp") && process.env.FAKE_DAEMON_PID) fs.writeFileSync(pidPath, process.env.FAKE_DAEMON_PID);
if (args.includes("tab") && args.includes("new")) {
	console.log(JSON.stringify({ success: true, data: { tabId: "t2", targetId: "T2", url: "about:blank" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("close")) {
	console.log(JSON.stringify({ success: true, data: { closed: true }, error: null }));
	process.exit(0);
}
if (args.includes("close")) {
	fs.rmSync(pidPath, { force: true });
	console.log(JSON.stringify({ success: true, data: { closed: true }, error: null }));
	process.exit(0);
}
console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
`;
	writeFileSync(bin, script);
	chmodSync(bin, 0o755);
	return bin;
}

export function createSharedFixtureTracker(): SharedFixtureTracker {
	const tempDirs: string[] = [];
	const servers: Server[] = [];
	const spawnedDaemons: ChildProcess[] = [];

	async function spawnFakeDaemonProcess(fakeBin: string): Promise<number> {
		const child = fork(fakeBin, ["--fake-daemon"], { execArgv: [], stdio: "ignore" });
		spawnedDaemons.push(child);
		// Linux can expose a live PID with an empty /proc/<pid>/cmdline during exec.
		const result: unknown[] = await Promise.race([once(child, "message"), once(child, "exit")]);
		assert.equal(result[0], "ready", "fake daemon exited before signaling readiness");
		assert.ok(child.pid !== undefined, "expected fake daemon child to have a pid");
		return child.pid;
	}

	async function fakeRootEnv(dir: string, log: string, port: number) {
		const bin = makeFakeAgentBrowser(dir, log, port);
		return {
			PI_AGENT_BROWSER_BIN: bin,
			AGENT_BROWSER_SOCKET_DIR: dir,
			FAKE_DAEMON_PID: String(await spawnFakeDaemonProcess(bin)),
			FAKE_TRACK_ROOT_STATE: "1",
		};
	}

	async function startMockCdpServer(): Promise<MockCdpServer> {
		const closedTargets: string[] = [];
		const failState: {
			target: string | undefined;
			version: unknown;
			versionStatus: number | "timeout";
		} = {
			target: undefined,
			version: undefined,
			versionStatus: 200,
		};
		const server = createServer((req, res) => {
			if (req.url === "/json/version") {
				if (failState.versionStatus === "timeout") {
					return;
				}
				res.writeHead(failState.versionStatus, { "content-type": "application/json" });
				res.end(
					JSON.stringify(
						failState.version ?? {
							Browser: "Brave/158",
							webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/fixture`,
						},
					),
				);
				return;
			}
			if (req.url === "/json/list") {
				res.end(
					JSON.stringify([
						{ type: "page", id: "T_ORPHAN" },
						{ type: "page", id: "T_FAIL" },
						{ type: "page", id: "T3" },
						{ type: "page", id: "T4" },
						{ type: "page", id: "T_OTHER" },
					]),
				);
				return;
			}
			if (req.method === "PUT" && req.url !== undefined && req.url.startsWith("/json/close/")) {
				const targetId = decodeURIComponent(req.url.slice("/json/close/".length));
				if (failState.target === targetId) {
					res.writeHead(500);
					res.end("Internal Error");
					return;
				}
				closedTargets.push(targetId);
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("Target is closing");
				return;
			}
			res.writeHead(404);
			res.end();
		});
		const port = await listenOnLoopback(server);
		servers.push(server);
		return {
			server,
			port,
			closedTargets,
			get failTarget() {
				return failState.target;
			},
			set failTarget(value: string | undefined) {
				failState.target = value;
			},
			get versionOverride() {
				return failState.version;
			},
			set versionOverride(value: unknown) {
				failState.version = value;
			},
			get versionStatus() {
				return failState.versionStatus;
			},
			set versionStatus(value: number | "timeout") {
				failState.versionStatus = value;
			},
		};
	}

	async function cleanup(): Promise<void> {
		while (spawnedDaemons.length > 0) {
			const child = spawnedDaemons.pop();
			if (child !== undefined && child.exitCode === null) {
				child.kill("SIGTERM");
			}
		}
		const toClose = servers.splice(0, servers.length);
		await Promise.all(toClose.map((s) => closeServer(s)));
		while (tempDirs.length > 0) {
			const d = tempDirs.pop();
			if (d !== undefined) {
				rmSync(d, { recursive: true, force: true });
			}
		}
	}

	return {
		tempDirs,
		servers,
		spawnedDaemons,
		startMockCdpServer,
		spawnFakeDaemonProcess,
		fakeRootEnv,
		cleanup,
	};
}
