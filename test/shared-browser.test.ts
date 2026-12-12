import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	utimesSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { createBrowserTool } from "../extensions/agent-browser/lib/browser-tool.js";
import { getSharedProfilesRoot } from "../extensions/agent-browser/lib/config.js";
import { withProfileLock } from "../extensions/agent-browser/lib/profile-lock.js";
import { buildRootSessionName } from "../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSessionAttachedLocked,
	ensureSharedHost,
	openSharedAuthWindow,
} from "../extensions/agent-browser/lib/shared-browser.js";
import { markerPath } from "../extensions/agent-browser/lib/tab-sync.js";
import { readActiveDaemonPid } from "../extensions/agent-browser/lib/shared-session.js";
import { resolveUpstreamNamespace } from "../extensions/agent-browser/lib/upstream-launch-flags.js";
import {
	closeServer,
	createTestEventsPi,
	createTestExtensionContext,
	createTestExtensionHarness,
	createTestToolContext,
	expectRecord,
	getFirstText,
	listenOnLoopback,
	parseJsonRecord,
	type ShutdownTestHandler,
} from "./helpers.js";

const tempDirs: string[] = [];
const servers: Server[] = [];
const spawnedDaemons: ChildProcess[] = [];

function ensureSessionAttachedToSharedHost(
	options: Parameters<typeof ensureSessionAttachedLocked>[0],
) {
	const path = markerPath(getSharedProfilesRoot(options.env), options.sessionName);
	return withProfileLock(`${path}.lock`, () => ensureSessionAttachedLocked(options));
}

function spawnFakeDaemonProcess(fakeBin: string): number {
	// Immediate PID checks must see Node, not the transient /usr/bin/env shebang launcher.
	const child = spawn(process.execPath, [fakeBin, "--fake-daemon"], { stdio: "ignore" });
	spawnedDaemons.push(child);
	assert.ok(child.pid !== undefined, "expected fake daemon child to have a pid");
	return child.pid;
}

function fakeRootEnv(dir: string, log: string, port: number) {
	const bin = makeFakeAgentBrowser(dir, log, port);
	return {
		PI_AGENT_BROWSER_BIN: bin,
		AGENT_BROWSER_SOCKET_DIR: dir,
		FAKE_DAEMON_PID: String(spawnFakeDaemonProcess(bin)),
		FAKE_TRACK_ROOT_STATE: "1",
	};
}

async function startMockCdpServer(): Promise<{
	server: Server;
	port: number;
	closedTargets: string[];
	failTarget: string | undefined;
	versionOverride: unknown;
	versionStatus: number | "timeout";
}> {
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
		set versionOverride(value: unknown) {
			failState.version = value;
		},
		set versionStatus(value: number | "timeout") {
			failState.versionStatus = value;
		},
	};
}

function makeFakeAgentBrowser(dir: string, logPath: string, cdpPort: number): string {
	const bin = join(dir, "fake-agent-browser");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--fake-daemon") {
	setInterval(() => {}, 60_000);
	process.on("SIGTERM", () => process.exit(0));
	return;
}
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
		state.readLocked = fs.existsSync(path.join(${JSON.stringify(dir)}, ".pi-tabs", session + ".json.lock"));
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

afterEach(async () => {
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
});

nodeDescribe("shared persistent browser orchestration", () => {
	nodeIt(
		"uses the Unix account home for native inventory when HOME is empty or unset",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-account-home-"));
			tempDirs.push(dir);
			const log = join(dir, "calls.jsonl");
			const bin = makeFakeAgentBrowser(dir, log, 0);
			const pid = spawnFakeDaemonProcess(bin);
			const accountHome = join(dir, "account");
			const inventory = join(accountHome, ".agent-browser", "namespaces", "account", "run");
			mkdirSync(inventory, { recursive: true });
			writeFileSync(join(accountHome, ".agent-browser", "config.json"), '{"namespace":"account"}');
			writeFileSync(join(inventory, "fixture.pid"), String(pid));
			const userInfo = t.mock.method(os, "userInfo", () => ({
				username: "fixture",
				uid: 1000,
				gid: 1000,
				shell: "/bin/sh",
				homedir: accountHome,
			}));
			for (const HOME of ["", undefined]) {
				const env = { HOME, PI_AGENT_BROWSER_BIN: bin };
				assert.equal(await readActiveDaemonPid("fixture", dir, env), pid);
			}
			userInfo.mock.mockImplementation(() => {
				throw new Error("No account data");
			});
			t.mock.method(os, "tmpdir", () => dir);
			mkdirSync(join(dir, "agent-browser"));
			writeFileSync(join(dir, "agent-browser", "fixture.pid"), String(pid));
			assert.equal(
				await readActiveDaemonPid("fixture", dir, { HOME: "", PI_AGENT_BROWSER_BIN: bin }),
				pid,
			);
			assert.equal(existsSync(log), false);
		},
	);

	nodeIt(
		"follows symlinks before resolving parent components in native socket and config paths",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-inventory-"));
			tempDirs.push(dir);
			const cwd = join(dir, "cwd");
			const bin = makeFakeAgentBrowser(dir, join(dir, "calls.jsonl"), 0);
			const pid = spawnFakeDaemonProcess(bin);
			mkdirSync(join(cwd, "a"), { recursive: true });
			mkdirSync(join(cwd, "b", "nested"), { recursive: true });
			symlinkSync(join(cwd, "b", "nested"), join(cwd, "a", "link"), "dir");
			writeFileSync(join(cwd, "a", "config.json"), JSON.stringify({ namespace: "wrong" }));
			writeFileSync(join(cwd, "b", "config.json"), JSON.stringify({ namespace: "right" }));
			const inventory = join(cwd, "b", "run", "namespaces", "right", "run");
			mkdirSync(inventory, { recursive: true });
			writeFileSync(join(inventory, "fixture.pid"), String(pid));
			for (const prefix of ["", `${cwd}/`]) {
				const env = {
					PI_AGENT_BROWSER_BIN: bin,
					AGENT_BROWSER_CONFIG: `${prefix}a/link/../config.json`,
					AGENT_BROWSER_SOCKET_DIR: `${prefix}a/link/../run`,
				};
				assert.deepEqual(
					{
						namespace: resolveUpstreamNamespace(env, cwd, dir),
						pid: await readActiveDaemonPid("fixture", cwd, env),
					},
					{ namespace: "right", pid },
				);
			}
		},
	);

	async function setupTabApproval(confirmActions = "tab_new") {
		const cwd = mkdtempSync(join(tmpdir(), "piab-tab-approval-"));
		tempDirs.push(cwd);
		const cdp = await startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const env: NodeJS.ProcessEnv = {
			...process.env,
			AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
			...fakeRootEnv(cwd, log, cdp.port),
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
			PI_AGENT_BROWSER_MODE: "shared",
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		};
		const rootId = "approval-root";
		const ctx = await createTestToolContext(cwd, rootId);
		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const run = (args: string[], signal?: AbortSignal) =>
			tool.execute("approval", { args }, signal, undefined, ctx);
		const sessionName = buildRootSessionName(rootId);
		const marker = join(cwd, ".pi-tabs", `${sessionName}.json`);
		const record = () => parseJsonRecord(readFileSync(marker, "utf8"));
		const park = async () => {
			const parked = await run(["--json", "get", "title"]);
			const data = expectRecord(expectRecord(parked.structuredContent, "parked").data, "approval");
			assert.equal(data.confirmation_required, true);
			assert.equal(typeof data.confirmation_id, "string");
			return String(data.confirmation_id);
		};
		const initial = await run([
			"--json",
			"--confirm-actions",
			confirmActions,
			"read",
			`http://127.0.0.1:${cdp.port}/initial`,
		]);
		assert.equal(initial.isError, false);
		const initialData = expectRecord(parseJsonRecord(getFirstText(initial.content)).data);
		if (initialData.confirmation_required === true) {
			assert.equal(initialData.action, "read");
			assert.equal((await run(["deny", String(initialData.confirmation_id)])).isError, false);
		}
		return { cwd, cdp, log, env, sessionName, ctx, tool, run, record, park };
	}

	nodeIt("never replaces a read approval with a policy-gated daemon info probe", async () => {
		const { cdp, log, run } = await setupTabApproval("read,session_info");
		const url = `http://127.0.0.1:${cdp.port}/original-read`;
		const read = await run(["read", url]);
		const data = expectRecord(expectRecord(read.structuredContent).data);
		assert.equal(data.action, "read");
		const approval = String(data.confirmation_id);
		assert.deepEqual(
			expectRecord((await run(["read", `${url}/replacement`])).structuredContent).data,
			data,
		);
		const confirmed = await run(["confirm", approval]);
		assert.equal(confirmed.isError, false);
		const result = expectRecord(expectRecord(confirmed.structuredContent).data);
		assert.deepEqual(result.result, { id: approval, success: true, data: { url } });
		assert.doesNotMatch(readFileSync(log, "utf8"), /"session","info"/u);
	});

	nodeIt("keeps native bounded plain reads intact with an explicit session", async () => {
		const { cdp, log, run } = await setupTabApproval();
		const url = `http://127.0.0.1:${cdp.port}/bounded`;
		const args = ["--json", "false", "--content-boundaries", "--max-output", "12", "read", url];
		const shared = await run(args);
		assert.equal(shared.isError, true);
		assert.match(getFirstText(shared.content), /--session/u);
		assert.equal(readFileSync(log, "utf8").includes(url), false);
		const direct = await run(["--session", "bounded-fixture", ...args]);
		assert.equal(direct.isError, false);
		const text = getFirstText(direct.content);
		assert.match(
			text,
			/--- AGENT_BROWSER_PAGE_CONTENT nonce=fixture origin=http:\/\/127\.0\.0\.1:\d+\/bounded ---\nNative plain\n\[truncated: showing 12 of \d+ chars\. Use --max-output to adjust\]\n--- END_AGENT_BROWSER_PAGE_CONTENT nonce=fixture ---/u,
		);
		assert.doesNotMatch(text, /page text that should/u);
	});

	nodeIt("protects a parked read from another URL and from tab attachment", async () => {
		const { cdp, cwd, log, run, record, sessionName } = await setupTabApproval("read");
		const firstUrl = `http://127.0.0.1:${cdp.port}/first`;
		const secondUrl = `http://127.0.0.1:${cdp.port}/second`;
		const read = async (url: string) =>
			expectRecord(
				parseJsonRecord(getFirstText((await run(["--json", "read", url])).content)).data,
			);
		const first = await read(firstUrl);
		assert.equal(first.action, "read");
		assert.equal(first.confirmation_required, true);
		assert.deepEqual(await read(secondUrl), first);
		assert.deepEqual(parseJsonRecord(getFirstText((await run(["get", "title"])).content)), first);
		assert.equal(readFileSync(log, "utf8").includes(secondUrl), false);
		assert.doesNotMatch(readFileSync(log, "utf8"), /"--cdp"|"get","title"/u);
		assert.equal((await run(["confirm", "wrong-read-id"])).isError, true);
		assert.equal((await run(["deny", "wrong-read-id"])).isError, true);
		assert.doesNotMatch(readFileSync(log, "utf8"), /"wrong-read-id"/u);
		const firstId = String(first.confirmation_id);
		const resolution = await run(["--json", "confirm", firstId]);
		assert.equal(resolution.isError, false);
		const confirmed = expectRecord(parseJsonRecord(getFirstText(resolution.content)).data);
		assert.deepEqual(confirmed.result, { id: firstId, success: true, data: { url: firstUrl } });

		const second = await read(secondUrl);
		assert.notEqual(second.confirmation_id, firstId);
		assert.equal((await run(["deny", firstId])).isError, true);
		const statePath = join(cwd, `${sessionName}.fixture.json`);
		writeFileSync(statePath, JSON.stringify({ active: true, confirm: "read" }));
		writeFileSync(join(cwd, `${sessionName}.pid`), String(process.pid));
		const expired = await run(["deny", String(second.confirmation_id)]);
		assert.equal(expired.isError, true);
		assert.match(getFirstText(expired.content), /expired/u);
		assert.doesNotMatch(
			readFileSync(log, "utf8"),
			new RegExp(`"deny","${String(second.confirmation_id)}"`, "u"),
		);
		assert.equal(record().targetId, undefined);
		assert.notEqual((await read(secondUrl)).confirmation_id, second.confirmation_id);
	});

	nodeIt("cancels a queued URL read while the root lock is still held", async () => {
		const { cwd, cdp, env, log, run } = await setupTabApproval();
		const holdUrl = `http://127.0.0.1:${cdp.port}/hold`;
		const queuedUrl = `http://127.0.0.1:${cdp.port}/queued`;
		env.FAKE_HOLD_READ = holdUrl;
		const held = run(["read", holdUrl]);
		const controller = new AbortController();
		let queued: ReturnType<typeof run> | undefined;
		const deadline = AbortSignal.timeout(2_500);
		const waitFor = async (ready: () => boolean) => {
			while (!ready()) {
				await sleep(10, undefined, { signal: deadline });
			}
		};
		try {
			await waitFor(() => existsSync(join(cwd, "read.started")));
			queued = run(["read", queuedUrl], controller.signal);
			await waitFor(() =>
				readdirSync(join(cwd, ".pi-tabs")).some((entry) => entry.includes(".lock.pending-")),
			);
			controller.abort();
			const cancelled = await Promise.race([queued, sleep(500, undefined, { signal: deadline })]);
			assert.ok(cancelled, "the cancelled read must settle before the first read is released");
			assert.equal(cancelled.details.aborted, true);
			assert.doesNotMatch(readFileSync(log, "utf8"), /\/queued/u);
		} finally {
			writeFileSync(join(cwd, "read.release"), "");
			await Promise.all([held, queued]);
		}
		assert.equal((await held).isError, false);
		assert.equal((await run(["read", queuedUrl])).isError, false);
	});

	nodeIt("tracks approvals from ordinary shared commands without replacing their tab", async () => {
		const { cdp, log, run, record } = await setupTabApproval("click");
		const url = `http://127.0.0.1:${cdp.port}/next`;
		const parked = await run(["click", "--", "#control"]);
		const approval = parseJsonRecord(getFirstText(parked.content));
		assert.equal(approval.action, "click");
		assert.equal(approval.confirmation_required, true);
		assert.equal(record().targetId, "T2");
		assert.deepEqual(parseJsonRecord(getFirstText((await run(["read", url])).content)), approval);
		assert.equal((await run(["confirm", String(approval.confirmation_id)])).isError, false);
		assert.equal((await run(["get", "title"])).isError, false);
		assert.equal(record().targetId, "T2");
		const calls = readFileSync(log, "utf8");
		assert.equal(calls.match(/"--cdp"/gu)?.length, 1);
		assert.match(calls, /"click","--","#control"/u);
	});

	nodeIt("retries an outstanding attachment without replacing its approval", async () => {
		const { cwd, log, sessionName, run, record, park } = await setupTabApproval();
		const firstId = await park();
		assert.equal(await park(), firstId);
		const textRetry = await run(["--json", "false", "get", "title"]);
		assert.equal(textRetry.isError, true);
		for (const resolution of ["deny", "confirm"]) {
			assert.equal((await run([resolution, "wrong-id"])).isError, true);
		}
		const firstCalls = readFileSync(log, "utf8");
		assert.equal(firstCalls.match(/"tab","new","about:blank"/gu)?.length, 1);
		assert.doesNotMatch(firstCalls, /"get","title"|"wrong-id"/u);
		assert.equal(record().port, undefined);

		const denied = await run(["deny", firstId]);
		assert.equal(denied.isError, false);
		assert.equal(record().pendingApproval, undefined);
		assert.equal(record().port, undefined);

		const staleId = await park();
		const statePath = join(cwd, `${sessionName}.fixture.json`);
		// Simulate the root daemon being replaced while a marker survives on disk.
		writeFileSync(statePath, JSON.stringify({ active: true, confirm: "tab_new" }));
		rmSync(join(cwd, `${sessionName}.pid`));
		assert.equal((await run(["confirm", staleId])).isError, true);
		assert.doesNotMatch(readFileSync(log, "utf8"), new RegExp(`"confirm","${staleId}"`, "u"));
		const currentId = await park();
		assert.notEqual(currentId, staleId);
		assert.equal((await run(["confirm", staleId])).isError, true);
		writeFileSync(statePath, JSON.stringify({ active: true, confirm: "tab_new" }));
		rmSync(join(cwd, `${sessionName}.pid`));
		const restartedId = await park();
		assert.notEqual(restartedId, currentId);
		const resolved = await run(["--json", "deny", restartedId]);
		assert.deepEqual(parseJsonRecord(getFirstText(resolved.content)), {
			success: true,
			data: { action: "tab_new", denied: true },
			error: null,
		});
	});

	nodeIt(
		"preserves the tab approval when plain output is rejected and settles a spilled replay",
		async () => {
			const { cwd, cdp, log, env, ctx, tool, run, record, park } = await setupTabApproval();
			const firstId = await park();
			assert.equal((await run(["--json", "false", "deny", firstId])).isError, true);
			assert.equal(await park(), firstId);
			const denied = await run(["deny", firstId]);
			assert.equal(denied.isError, false);
			assert.deepEqual(parseJsonRecord(getFirstText(denied.content)), {
				action: "tab_new",
				denied: true,
			});
			assert.equal(record().pendingApproval, undefined);

			const currentId = await park();
			env.FAKE_APPROVAL_OVERFLOW = "1";
			const outputPath = join(cwd, "approved.txt");
			const approved = await tool.execute(
				"approval",
				{ args: ["confirm", currentId], outputPath },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(approved.isError, false);
			assert.deepEqual(parseJsonRecord(readFileSync(outputPath, "utf8")), {
				confirmed: true,
				action: "tab_new",
				result: { id: currentId, success: true, data: { targetId: "T2" } },
			});
			assert.equal(record().port, cdp.port);
			assert.equal(record().targetId, "T2");
			assert.deepEqual(record().ownedTargetIds, ["T2"]);
			const beforeRetry = readFileSync(log, "utf8").length;
			assert.equal((await run(["get", "title"])).isError, false);
			assert.doesNotMatch(readFileSync(log, "utf8").slice(beforeRetry), /"--cdp"/u);
			assert.equal((await run(["close"])).isError, false);
			assert.deepEqual(cdp.closedTargets, ["T2"]);
		},
	);

	nodeIt(
		"keeps a parked tab approval intact when a URL read would also require approval",
		async () => {
			const { cwd, cdp, log, sessionName, run, record, park } =
				await setupTabApproval("tab_new,read");
			const id = await park();
			const url = `http://127.0.0.1:${cdp.port}/protected-read`;
			for (const format of [["--json"], []]) {
				const result = await run([...format, "read", url]);
				assert.equal(result.isError, false);
				const output = parseJsonRecord(getFirstText(result.content));
				const data = format.length === 1 ? output.data : output;
				assert.deepEqual(data, {
					confirmation_required: true,
					confirmation_id: id,
					action: "tab_new",
				});
			}
			assert.equal(readFileSync(log, "utf8").includes(url), false);
			assert.equal(await park(), id);
			const approved = await run(["--json", "confirm", id]);
			assert.equal(approved.isError, false);
			assert.equal(record().targetId, "T2");
			assert.equal(record().pendingApproval, undefined);

			const read = await run(["--json", "read", url]);
			assert.equal(read.isError, false);
			const data = expectRecord(parseJsonRecord(getFirstText(read.content)).data);
			assert.equal(data.action, "read");
			assert.equal(data.confirmation_required, true);
			const state = parseJsonRecord(readFileSync(join(cwd, `${sessionName}.fixture.json`), "utf8"));
			assert.equal(state.readLocked, true);
			assert.equal((await run(["deny", String(data.confirmation_id)])).isError, false);
		},
	);

	nodeIt("enforces the root's action policy on a later URL read without reattaching", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-policy-read-"));
		tempDirs.push(cwd);
		const { port } = await startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const env = {
			...process.env,
			AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
			...fakeRootEnv(cwd, log, port),
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
			PI_AGENT_BROWSER_MODE: "shared",
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		};
		const rootId = "policy-root";
		const ctx = await createTestToolContext(cwd, rootId);
		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const policy = join(cwd, "policy.json");
		writeFileSync(policy, JSON.stringify({ default: "allow", deny: ["read"] }));
		const setPolicy = await tool.execute(
			"policy",
			{ args: ["--action-policy", policy, "get", "title"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(setPolicy.isError, false);
		const beforeRead = readFileSync(log, "utf8").length;
		const url = "https://example.com/docs";
		const read = await tool.execute("read", { args: ["read", url] }, undefined, undefined, ctx);
		assert.equal(read.isError, true);
		assert.match(getFirstText(read.content), /denied by policy/u);
		const readCall = readFileSync(log, "utf8").slice(beforeRead).trim();
		assert.deepEqual(parseJsonRecord(readCall).args, [
			"--session",
			buildRootSessionName(rootId),
			"--json",
			"read",
			url,
		]);
	});

	nodeIt(
		"resolves URL read confirmations and attaches later without replacing the root daemon",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-cold-read-"));
			tempDirs.push(cwd);
			const { port } = await startMockCdpServer();
			const log = join(cwd, "calls.jsonl");
			const env = {
				...process.env,
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
				...fakeRootEnv(cwd, log, port),
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			};
			const ctx = await createTestToolContext(cwd, "cold-root");
			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const run = (args: string[]) => tool.execute("read", { args }, undefined, undefined, ctx);
			const url = "https://example.com/docs";
			for (const resolution of ["confirm", "deny"]) {
				const request = await run(["--confirm-actions", "read", "read", url]);
				const output = expectRecord(request.structuredContent, "read");
				const data = expectRecord(output.data, "read approval");
				assert.equal(data.confirmation_required, true);
				assert.match(String(data.confirmation_id), /^fixture-read-/u);
				const response = await run([resolution, String(data.confirmation_id)]);
				assert.equal(response.isError, false);
				assert.match(JSON.stringify(response.structuredContent), /"action":"read"/u);
			}
			assert.doesNotMatch(readFileSync(log, "utf8"), /"--cdp"|"open"/u);

			assert.equal((await run(["get", "title"])).isError, false);
			const calls = readFileSync(log, "utf8");
			assert.match(calls, /"--cdp".*"tab","new","about:blank"/u);
			const root = buildRootSessionName("cold-root");
			const rootCalls = calls
				.split("\n")
				.filter((line) => line.includes(root))
				.join("\n");
			assert.doesNotMatch(rootCalls, /,"close"\]/u);

			assert.equal((await run(["close"])).isError, false);
			assert.equal((await run(["read", url])).isError, false);
			const daemonState = join(cwd, `${root}.fixture.json`);
			assert.equal(existsSync(daemonState), true);
			assert.equal((await run(["close"])).isError, false);
			assert.equal(existsSync(daemonState), false);
		},
	);

	nodeIt(
		"replaces stale CDP metadata and passes the verified browser ID when attaching",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-cdp-identity-"));
			tempDirs.push(dir);
			const cdp = await startMockCdpServer();
			const profile = join(dir, "profile");
			mkdirSync(profile);
			const portFile = join(profile, "DevToolsActivePort");
			writeFileSync(portFile, `${cdp.port}\n/devtools/browser/old-owner\n`);
			const log = join(dir, "calls.jsonl");
			const env = {
				...process.env,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_BIN: makeFakeAgentBrowser(dir, log, cdp.port),
			};
			const host = await ensureSharedHost({
				config: { mode: "shared", idleTimeoutMs: 10_000 },
				cwd: dir,
				env,
			});
			assert.equal(host.browserId, "/devtools/browser/fixture");
			assert.match(readFileSync(log, "utf8"), /"open","about:blank"/u);
			assert.match(readFileSync(portFile, "utf8"), /\/devtools\/browser\/fixture/u);
			await assert.rejects(
				ensureSessionAttachedToSharedHost({
					host: { ...host, browserId: "/devtools/browser/old-owner" },
					sessionName: "old",
					cwd: dir,
					env,
				}),
				/Shared browser endpoint changed/u,
			);
			cdp.versionOverride = { Browser: "Similar server, but no browser WebSocket" };
			await assert.rejects(
				ensureSessionAttachedToSharedHost({ host, sessionName: "http-only", cwd: dir, env }),
				/Shared browser endpoint changed/u,
			);
			assert.doesNotMatch(readFileSync(log, "utf8"), /"--cdp"/u);
			cdp.versionOverride = undefined;
			await ensureSessionAttachedToSharedHost({ host, sessionName: "verified", cwd: dir, env });
			assert.ok(
				readFileSync(log, "utf8").includes(`"--cdp","ws://127.0.0.1:${cdp.port}${host.browserId}"`),
			);
		},
	);
	nodeIt("retains shared tab ownership until endpoint cleanup can be verified", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-cleanup-"));
		tempDirs.push(cwd);
		const cdp = await startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const sessionName = "retry-cleanup";
		const env = {
			...process.env,
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			...fakeRootEnv(cwd, log, cdp.port),
		};
		writeFileSync(join(cwd, `${sessionName}.pid`), env.FAKE_DAEMON_PID);
		const options = { sessionName, cwd, env };
		const marker = join(cwd, ".pi-tabs", `${sessionName}.json`);
		const record = {
			port: cdp.port,
			browserId: "/devtools/browser/fixture",
			owners: [process.pid],
			targetId: "T_ORPHAN",
			ownedTargetIds: ["T_ORPHAN"],
		};
		mkdirSync(join(cwd, ".pi-tabs"));
		writeFileSync(marker, JSON.stringify(record));

		cdp.versionStatus = "timeout";
		const timedOut = await closeSharedAttachedSession(options);
		assert.equal(timedOut.closed, false);
		assert.match(timedOut.stderr, /retry cleanup/u);
		assert.deepEqual(parseJsonRecord(readFileSync(marker, "utf8")), record);

		cdp.versionStatus = 503;
		const released = await closeSharedAttachedSession({ ...options, ownerPid: process.pid });
		assert.equal(released.closed, false);
		const releasedRecord = { ...record, owners: [] };
		assert.deepEqual(parseJsonRecord(readFileSync(marker, "utf8")), releasedRecord);

		const replacementBrowserId = "/devtools/browser/replacement";
		const host = {
			port: cdp.port,
			browserId: replacementBrowserId,
			profileDir: join(cwd, "profile"),
			hostSession: "pi-shared-browser",
			profileLabel: "profile",
		};
		await assert.rejects(
			ensureSessionAttachedToSharedHost({ ...options, host, forceReattach: true }),
			/retry cleanup/u,
		);
		assert.deepEqual(parseJsonRecord(readFileSync(marker, "utf8")), releasedRecord);
		assert.deepEqual(cdp.closedTargets, []);
		assert.equal(existsSync(log), false);

		cdp.versionStatus = 200;
		cdp.versionOverride = {
			webSocketDebuggerUrl: `ws://127.0.0.1:${cdp.port}${replacementBrowserId}`,
		};
		assert.equal((await closeSharedAttachedSession(options)).closed, true);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(cdp.closedTargets, []);

		// Empty ownedTargetIds skips CDP verification even when /json/version is inconclusive.
		const emptyOwnedRecord = { ...record, owners: [], ownedTargetIds: [] };
		writeFileSync(marker, JSON.stringify(emptyOwnedRecord));
		cdp.versionStatus = "timeout";
		assert.equal((await closeSharedAttachedSession(options)).closed, true);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(cdp.closedTargets, []);
	});

	nodeIt(
		"holds a root tab across worker replacement and until the last live consumer quits",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "piab-owner-"));
			tempDirs.push(cwd);
			const log = join(cwd, "calls.jsonl");
			const cdp = await startMockCdpServer();
			const fakeBin = makeFakeAgentBrowser(cwd, log, cdp.port);
			const fakeDaemonPid = spawnFakeDaemonProcess(fakeBin);
			const env = {
				...process.env,
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
				PI_AGENT_BROWSER_BIN: fakeBin,
				AGENT_BROWSER_SOCKET_DIR: cwd,
				FAKE_DAEMON_PID: String(fakeDaemonPid),
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				PI_INTERCOM_ROOT_SESSION_ID: "",
				PI_INTERCOM_PARENT_SESSION_ID: "",
				PI_SUBAGENT_CHILD: "0",
			};
			const host = await ensureSharedHost({
				config: { mode: "shared", idleTimeoutMs: 0 },
				cwd,
				env,
			});
			const id = "working-session",
				sessionName = buildRootSessionName(id);
			const marker = join(cwd, ".pi-tabs", sessionName + ".json");
			function worker(): ShutdownTestHandler {
				const harness = createTestExtensionHarness();
				agentBrowserExtension(harness.pi, { env });
				const shutdown = harness.shutdownHandlers[0];
				assert.ok(shutdown !== undefined);
				return shutdown;
			}
			const root = await createTestExtensionContext(cwd, id, process.ppid);
			const child = await createTestExtensionContext(cwd, id);
			const attach = (pid: number) =>
				ensureSessionAttachedToSharedHost({ sessionName, host, cwd, env, ownerPid: pid });
			mkdirSync(join(cwd, ".pi-tabs"), { recursive: true });
			writeFileSync(marker, "{");
			writeFileSync(marker + ".lock", "");
			utimesSync(marker + ".lock", new Date(0), new Date(0));
			await Promise.all([attach(process.pid), attach(process.ppid)]);
			assert.equal(readFileSync(log, "utf8").split('"tab","new"').length - 1, 1);
			const readOwners = (): unknown[] => {
				const parsed = parseJsonRecord(readFileSync(marker, "utf8"));
				assert.ok(Array.isArray(parsed.owners));
				return parsed.owners;
			};
			const kept = async (event: Parameters<ShutdownTestHandler>[0]) => {
				await worker()(event, root);
				assert.deepEqual(new Set(readOwners()), new Set([process.pid, process.ppid]));
			};
			await kept({ type: "session_shutdown", reason: "reload" });
			await kept({ type: "session_shutdown", reason: "quit", disposition: "handoff" });
			await kept({ type: "session_shutdown", reason: "quit", disposition: "provisional" });
			await worker()({ type: "session_shutdown", reason: "quit", disposition: "release" }, root);
			assert.deepEqual(readOwners(), [process.pid]);
			assert.deepEqual(cdp.closedTargets, []);
			await worker()({ type: "session_shutdown", reason: "quit" }, child);
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(existsSync(marker), false);
			const daemonCloses = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.filter((line) => line.includes(sessionName) && line.includes('"close"'));
			assert.equal(daemonCloses.length, 1);
			assert.ok(daemonCloses[0] !== undefined && !daemonCloses[0].includes('"tab","close"'));
		},
	);

	nodeIt(
		"launches host once, fast-paths subsequent calls, allocates private pinned tabs, and closes only agent tab",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-unit-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const cdp = await startMockCdpServer();
			const { port } = cdp;
			const fakeBin = makeFakeAgentBrowser(dir, logPath, port);
			const fakeDaemonPid = spawnFakeDaemonProcess(fakeBin);
			const { AGENT_BROWSER_BACKGROUND: _ignoredBg, ...cleanProcessEnv } = process.env;
			const env: NodeJS.ProcessEnv = {
				...cleanProcessEnv,
				AGENT_BROWSER_ARGS: "--disable-gpu",
				AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
				PI_AGENT_BROWSER_BIN: fakeBin,
				AGENT_BROWSER_SOCKET_DIR: dir,
				FAKE_DAEMON_PID: String(fakeDaemonPid),
				PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles-root"),
			};
			const config = { mode: "shared" as const, idleTimeoutMs: 60_000 };

			const host1 = await ensureSharedHost({ config, cwd: dir, env });
			assert.equal(host1.port, port);
			assert.equal(host1.hostSession, "pi-shared-browser");
			const launchLines = readFileSync(logPath, "utf8").trim().split("\n");
			assert.ok(launchLines.some((line) => line.includes('"--idle-timeout","60000"')));
			assert.ok(!launchLines.some((line) => line.includes('"--args"')));

			const callsAfterLaunch = readFileSync(logPath, "utf8").trim().split("\n").length;

			// Second call hits fast path (DevToolsActivePort + /json/version) with ZERO subprocesses.
			const host2 = await ensureSharedHost({ config, cwd: dir, env });
			assert.equal(host2.port, port);
			assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, callsAfterLaunch);

			// First attach opens a new pinned tab on the shared CDP port with an explicit positive idle timeout.
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-aaa",
				host: host1,
				cwd: dir,
				env,
			});
			const callsAfterAttach = readFileSync(logPath, "utf8").trim().split("\n");
			assert.ok(
				callsAfterAttach.some(
					(line) =>
						line.includes(`"--cdp","ws://127.0.0.1:${port}/devtools/browser/fixture"`) &&
						line.includes('"--pin-tab"') &&
						line.includes('"--idle-timeout","1800000"') &&
						line.includes('"backgroundEnv":"1"'),
				),
			);

			// A live recorded daemon avoids any subprocess on subsequent attaches.
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-aaa",
				host: host1,
				cwd: dir,
				env,
			});
			assert.equal(
				readFileSync(logPath, "utf8").trim().split("\n").length,
				callsAfterAttach.length,
			);

			// Recover a legacy profile-local marker after its daemon exits.
			mkdirSync(join(host1.profileDir, ".pi-tabs"), { recursive: true });

			writeFileSync(
				join(host1.profileDir, ".pi-tabs", "pi-root-dead.json"),
				JSON.stringify({
					port,
					browserId: host1.browserId,
					pid: 99_999_999,
					targetId: "T_ORPHAN",
					updatedAt: Date.now(),
				}),
			);
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-dead",
				host: host1,
				cwd: dir,
				env,
			});
			const callsAfterDeadReattach = readFileSync(logPath, "utf8").trim().split("\n");
			const reattachCalls = callsAfterDeadReattach.slice(callsAfterAttach.length);
			assert.ok(
				!cdp.closedTargets.includes("T_ORPHAN"),
				"reattach must preserve the existing target",
			);
			assert.ok(
				!reattachCalls.some((l) => l.includes('"tab","close"')),
				"dead-daemon reattach must never spawn tab close against dead or uncached daemons",
			);
			assert.ok(
				reattachCalls.some(
					(l) =>
						l.includes('"pi-root-dead"') &&
						l.includes('"--pin-tab"') &&
						l.includes('"tab","T_ORPHAN"'),
				),
				"reattach must select the recorded tab",
			);

			// When CDP close fails on a live host, closeSharedAttachedSession reports closed:false and preserves marker.
			cdp.failTarget = "T_FAIL";
			const failMarkerPath = join(host1.profileDir, ".pi-tabs", "pi-root-fail.json");
			writeFileSync(
				failMarkerPath,
				JSON.stringify({
					port,
					browserId: host1.browserId,
					pid: 99_999_999,
					targetId: "T_FAIL",
					updatedAt: Date.now(),
				}),
			);
			const failedClose = await closeSharedAttachedSession({
				sessionName: "pi-root-fail",
				config,
				cwd: dir,
				env,
			});
			assert.equal(failedClose.closed, false);
			assert.equal(
				existsSync(failMarkerPath),
				true,
				"marker must remain when live CDP close fails",
			);
			cdp.failTarget = undefined;

			// Closing a dead session while the host CDP port is down spawns ZERO subprocesses and cleans the stale marker.
			const downMarkerPath = join(host1.profileDir, ".pi-tabs", "pi-root-down.json");
			const unusedPortServer = createServer();
			const deadPort = await listenOnLoopback(unusedPortServer);
			await closeServer(unusedPortServer);
			writeFileSync(
				join(host1.profileDir, "DevToolsActivePort"),
				`${deadPort}\n/devtools/browser/fixture\n`,
			);
			writeFileSync(
				downMarkerPath,
				JSON.stringify({
					port: deadPort,
					browserId: host1.browserId,
					pid: 99_999_999,
					targetId: "T_GONE",
					updatedAt: Date.now(),
				}),
			);
			const callsBeforeDownClose = readFileSync(logPath, "utf8").trim().split("\n").length;
			const downClose = await closeSharedAttachedSession({
				sessionName: "pi-root-down",
				config,
				cwd: dir,
				env,
			});
			assert.equal(downClose.closed, true);
			assert.equal(
				existsSync(downMarkerPath),
				false,
				"stale marker must be removed when host is down",
			);
			assert.equal(
				readFileSync(logPath, "utf8").trim().split("\n").length,
				callsBeforeDownClose,
				"closing a dead session when host is down must spawn zero subprocesses",
			);
			// Restore live DevToolsActivePort for remaining subtests.
			writeFileSync(
				join(host1.profileDir, "DevToolsActivePort"),
				`${port}\n/devtools/browser/fixture\n`,
			);

			// Defense-in-depth detector matches upstream 0.45.0 `data.lifecycle`:
			// healthy reused attached sessions report `browserLaunched: true, launched: false, reused: true`,
			// and intentional relaunches report `relaunchedBrowser: true`.
			assert.equal(
				didUnexpectedlyLaunchLocalBrowser(
					JSON.stringify({
						success: true,
						data: {
							lifecycle: {
								effectiveLaunch: { browserLaunched: true, engine: "chrome" },
								launched: false,
								reused: true,
							},
							title: "",
						},
						error: null,
					}),
				),
				false,
			);
			assert.equal(
				didUnexpectedlyLaunchLocalBrowser(
					JSON.stringify({
						success: true,
						data: {
							lifecycle: {
								effectiveLaunch: { browserLaunched: true, engine: "chrome" },
								launched: true,
								reused: false,
								relaunchedBrowser: true,
							},
							title: "ProbeTitle",
						},
						error: null,
					}),
				),
				false,
			);
			assert.equal(
				didUnexpectedlyLaunchLocalBrowser(
					JSON.stringify({
						success: true,
						data: {
							lifecycle: {
								effectiveLaunch: { browserLaunched: true, engine: "chrome" },
								launched: true,
								reused: false,
							},
							title: "",
						},
						error: null,
					}),
				),
				true,
			);

			// A second consumer can reuse the recorded daemon without a subprocess.

			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-aaa",
				host: host1,
				cwd: dir,
				env,
			});
			const callsAfterSubagent = readFileSync(logPath, "utf8").trim().split("\n");
			const subagentCalls = callsAfterSubagent.slice(callsAfterDeadReattach.length);
			assert.equal(subagentCalls.length, 0);

			// Closing agent session closes ONLY its tab + daemon, NEVER pi-shared-browser.
			const closeRes = await closeSharedAttachedSession({
				sessionName: "pi-root-aaa",
				config,
				cwd: dir,
				env,
			});
			assert.equal(closeRes.closed, true);
			const closeCalls = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.slice(callsAfterSubagent.length);
			assert.ok(!closeCalls.some((l) => l.includes('"tab","close"')));
			assert.ok(cdp.closedTargets.includes("T2"));
			assert.ok(closeCalls.some((l) => l.includes('"pi-root-aaa"') && l.includes('"close"')));
			assert.ok(!closeCalls.some((l) => l.includes('"pi-shared-browser"')));

			// Headed `/browser-auth` explicitly clears background mode so the sign-in window appears in front.
			const callsBeforeAuth = readFileSync(logPath, "utf8").trim().split("\n").length;
			await openSharedAuthWindow({
				config,
				cwd: dir,
				env: { ...env, AGENT_BROWSER_BACKGROUND: "1" },
				url: "https://example.com/login",
			});
			const authCalls = readFileSync(logPath, "utf8").trim().split("\n").slice(callsBeforeAuth);
			assert.ok(
				authCalls.some((l) => l.includes('"--headed"') && l.includes('"backgroundEnv":"0"')),
				"headed auth launch must pass AGENT_BROWSER_BACKGROUND=0",
			);

			// Shared attach respects `background: false` opt-out and explicit `AGENT_BROWSER_BACKGROUND=0`.
			const callsBeforeOptOut = readFileSync(logPath, "utf8").trim().split("\n").length;
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-optout",
				host: host1,
				cwd: dir,
				env,
				background: false,
			});
			await ensureSessionAttachedToSharedHost({
				sessionName: "pi-root-envzero",
				host: host1,
				cwd: dir,
				env: { ...env, AGENT_BROWSER_BACKGROUND: "0" },
			});
			const optOutCalls = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.slice(callsBeforeOptOut)
				.map((line) => parseJsonRecord(line));
			const optOutAttach = optOutCalls.find(
				(c) => Array.isArray(c.args) && c.args.includes("pi-root-optout") && c.args.includes("new"),
			);
			const envZeroAttach = optOutCalls.find(
				(c) =>
					Array.isArray(c.args) && c.args.includes("pi-root-envzero") && c.args.includes("new"),
			);
			assert.equal(optOutAttach?.backgroundEnv, undefined);
			assert.equal(envZeroAttach?.backgroundEnv, "0");
		},
	);

	nodeIt(
		"syncs tab new/switch/close/batch, ignores recycled daemon PIDs, honors close outputPath/errors, and retries failed/spilled/batch rogue launches",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-shared-audit-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const stateFile = join(dir, "rogue-state.json");
			const cdp = await startMockCdpServer();
			const fakeBin = join(dir, "fake-agent-browser");
			writeFileSync(
				fakeBin,
				`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--fake-daemon") {
	setInterval(() => {}, 60_000);
	process.on("SIGTERM", () => process.exit(0));
	return;
}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
const profileIdx = args.indexOf("--profile");
if (profileIdx !== -1 && args.includes("open")) {
	const pdir = args[profileIdx + 1];
	fs.mkdirSync(pdir, { recursive: true });
	fs.writeFileSync(path.join(pdir, "DevToolsActivePort"), "${cdp.port}\\n/devtools/browser/fixture\\n");
	console.log(JSON.stringify({ success: true, data: { url: "about:blank" }, error: null }));
	process.exit(0);
}
const pidPath = path.join(${JSON.stringify(dir)}, args[args.indexOf("--session") + 1] + ".pid");
if (args.includes("--cdp")) fs.writeFileSync(pidPath, process.env.FAKE_DAEMON_PID);
if (args.includes("close") && !args.includes("tab")) fs.rmSync(pidPath, { force: true });
if (args.includes("tab") && args.includes("new")) {
	if (args.includes("https://third.example") && process.env.FAULT_MARKER_PATH) {
		fs.rmSync(process.env.FAULT_MARKER_PATH, { force: true });
		fs.mkdirSync(process.env.FAULT_MARKER_PATH, { recursive: true });
	}
	if (args.includes("https://spill-new.example")) {
		console.log(JSON.stringify({ success: true, data: { snapshot: "S".repeat(270 * 1024), tabId: "t5", targetId: "T5", url: "https://spill-new.example" }, error: null }));
		return;
	}
	const targetId = args.includes("https://second.example") ? "T3" : "T2";
	console.log(JSON.stringify({ success: true, data: { tabId: targetId.toLowerCase(), targetId, url: "about:blank" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("close")) {
	if (args.includes("t5")) {
		console.log(JSON.stringify({ success: true, data: { snapshot: "S".repeat(270 * 1024), closed: true, targetId: "T5" }, error: null }));
		return;
	}
	console.log(JSON.stringify({ success: true, data: { closed: true, targetId: "T2" }, error: null }));
	process.exit(0);
}
if (args.includes("tab") && args.includes("switch") && args.includes("t-other-spill")) {
	console.log(JSON.stringify({ success: true, data: { snapshot: "S".repeat(270 * 1024), tabId: "t1", targetId: "T_OTHER" }, error: null }));
	return;
}
if (args.includes("tab") && args.includes("t-other")) {
	console.log(JSON.stringify({ success: true, data: { tabId: "t1", targetId: "T_OTHER" }, error: null }));
	process.exit(0);
}
if (args.includes("batch") && args.includes("tab-batch")) {
	console.log(JSON.stringify([
		{ command: ["tab", "new", "https://fourth.example"], success: true, result: { targetId: "T4" } },
	]));
	process.exit(0);
}
if (args.includes("rogue-fail") || args.includes("rogue-spill") || args.includes("rogue-batch")) {
	const count = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
	fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
	const isFirst = count % 2 === 0;
	if (args.includes("rogue-fail")) {
		if (isFirst) {
			console.log(JSON.stringify({ success: false, error: "Not logged in", data: { lifecycle: { launched: true, reused: false } } }));
			process.exit(1);
		}
		console.log(JSON.stringify({ success: true, data: { title: "RecoveredAfterFail", lifecycle: { launched: false, reused: true } }, error: null }));
		process.exit(0);
	}
	if (args.includes("rogue-batch")) {
		if (isFirst) {
			console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { title: "Wrong", lifecycle: { launched: true, reused: false } } }]));
			process.exit(0);
		}
		console.log(JSON.stringify([{ command: ["get", "title"], success: true, result: { title: "RecoveredAfterBatch", lifecycle: { launched: false, reused: true } } }]));
		process.exit(0);
	}
	if (isFirst) {
		console.log(JSON.stringify({ success: true, data: { text: "R".repeat(270 * 1024), lifecycle: { launched: true, reused: false } }, error: null }));
		return;
	}
	console.log(JSON.stringify({ success: true, data: { text: "RecoveredAfterSpill", lifecycle: { launched: false, reused: true } }, error: null }));
	return;
}
console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
`,
			);
			chmodSync(fakeBin, 0o755);
			const fakeDaemonPid = spawnFakeDaemonProcess(fakeBin);
			const profileRoot = join(dir, "profiles-root");
			const env: NodeJS.ProcessEnv = {
				...process.env,
				AGENT_BROWSER_EXECUTABLE_PATH: join(dir, "no-local-browser"),
				PI_AGENT_BROWSER_BIN: fakeBin,
				AGENT_BROWSER_SOCKET_DIR: dir,
				FAKE_DAEMON_PID: String(fakeDaemonPid),
				PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config.json"),
				PI_AGENT_BROWSER_MODE: "shared",
				PI_INTERCOM_ROOT_SESSION_ID: "",
				PI_INTERCOM_PARENT_SESSION_ID: "",
				PI_SUBAGENT_CHILD: "0",
			};

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir, "tab-sync-session");
			const sessionName = buildRootSessionName("tab-sync-session");
			const marker = join(profileRoot, ".pi-tabs", `${sessionName}.json`);

			// 1) Tab sync: attach creates T2 -> tab new adds T3 -> switch moves active to T_OTHER -> close removes T2 -> batch adds T4.
			await tool.execute(
				"s1",
				{ args: ["tab", "new", "https://second.example"] },
				undefined,
				undefined,
				ctx,
			);
			let rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T3");
			assert.deepEqual(rec.ownedTargetIds, ["T2", "T3"]);

			await tool.execute("s2", { args: ["tab", "t-other"] }, undefined, undefined, ctx);
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T2", "T3"]);

			await tool.execute("s3", { args: ["tab", "close", "t2"] }, undefined, undefined, ctx);
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T3"]);

			await tool.execute("s4", { args: ["batch", "tab-batch"] }, undefined, undefined, ctx);
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T4");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4"]);

			// Oversized (>256 KiB) single-command tab new / tab switch / tab close spills must still sync .pi-tabs/<session>.json.
			const spillNewRes = await tool.execute(
				"s4-spill-new",
				{ args: ["tab", "new", "https://spill-new.example"] },
				undefined,
				undefined,
				ctx,
			);
			if (typeof spillNewRes.details.outputPath === "string") {
				rmSync(spillNewRes.details.outputPath, { force: true });
			}
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T5");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4", "T5"]);

			const spillSwitchRes = await tool.execute(
				"s4-spill-switch",
				{ args: ["tab", "switch", "t-other-spill"] },
				undefined,
				undefined,
				ctx,
			);
			if (typeof spillSwitchRes.details.outputPath === "string") {
				rmSync(spillSwitchRes.details.outputPath, { force: true });
			}
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4", "T5"]);

			const spillCloseRes = await tool.execute(
				"s4-spill-close",
				{ args: ["tab", "close", "t5"] },
				undefined,
				undefined,
				ctx,
			);
			if (typeof spillCloseRes.details.outputPath === "string") {
				rmSync(spillCloseRes.details.outputPath, { force: true });
			}
			rec = parseJsonRecord(readFileSync(marker, "utf8"));
			assert.equal(rec.targetId, "T_OTHER");
			assert.deepEqual(rec.ownedTargetIds, ["T3", "T4"]);

			// Post-run tab-marker sync failures must not turn a completed command into a tool error.
			env.FAULT_MARKER_PATH = marker;
			try {
				const syncFailRes = await tool.execute(
					"s4b",
					{ args: ["tab", "new", "https://third.example"] },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(syncFailRes.isError, false);
				assert.equal(typeof syncFailRes.details.tabSyncWarning, "string");
				assert.match(syncFailRes.details.tabSyncWarning ?? "", /Tab state sync skipped:/u);
			} finally {
				delete env.FAULT_MARKER_PATH;
				rmSync(marker, { recursive: true, force: true });
			}

			// 2) Rogue local browser recovery on failed calls, batch calls, and >256 KiB spills.
			const failRecover = await tool.execute(
				"s5",
				{ args: ["rogue-fail"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(failRecover.isError, false);
			assert.equal(getFirstText(failRecover.content), "RecoveredAfterFail");

			const batchRecover = await tool.execute(
				"s5b",
				{ args: ["batch", "rogue-batch"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(batchRecover.isError, false);
			assert.match(getFirstText(batchRecover.content), /RecoveredAfterBatch/u);

			const spillRecover = await tool.execute(
				"s6",
				{ args: ["rogue-spill"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(spillRecover.isError, false);
			assert.equal(getFirstText(spillRecover.content), "RecoveredAfterSpill");

			// 3) Recycled non-agent-browser PID in .pi-tabs marker is NOT trusted as live.
			writeFileSync(marker, JSON.stringify({ ...rec, pid: process.pid }));
			const callsBeforeRecycled = readFileSync(logPath, "utf8").trim().split("\n").length;
			assert.equal(
				(await tool.execute("s7", { args: ["get", "title"] }, undefined, undefined, ctx)).isError,
				false,
			);
			const callsAfterRecycled = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.slice(callsBeforeRecycled);
			assert.ok(
				callsAfterRecycled.some((line) => line.includes('"--cdp"')),
				"recycled unrelated PID must reattach instead of fast-pathing",
			);
			assert.doesNotMatch(callsAfterRecycled.join("\n"), /"session","info"/u);

			// 4) Failed shared close omits structuredContent and honors outputPath; successful close closes T3 & T4 (never T_OTHER).
			cdp.failTarget = "T3";
			const closeErrOut = join(dir, "close-err.txt");
			const failedClose = await tool.execute(
				"s8",
				{ args: ["close"], outputPath: closeErrOut },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(failedClose.isError, true);
			assert.equal(failedClose.structuredContent, undefined);
			assert.equal(failedClose.details.outputPath, closeErrOut);
			assert.match(readFileSync(closeErrOut, "utf8"), /T3/u);
			cdp.failTarget = undefined;

			const closeOkOut = join(dir, "close-ok.txt");
			const okClose = await tool.execute(
				"s9",
				{ args: ["close"], outputPath: closeOkOut },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(okClose.isError, false);
			assert.equal(okClose.details.outputPath, closeOkOut);
			assert.ok(cdp.closedTargets.includes("T3"));
			assert.ok(cdp.closedTargets.includes("T4"));
			assert.ok(!cdp.closedTargets.includes("T_OTHER"), "shutdown must never close unowned tabs");
		},
	);
});
