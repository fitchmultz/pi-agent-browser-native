import assert from "node:assert/strict";
import { once } from "node:events";
import {
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import {
	initRuntime,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { setTimeout as sleep } from "node:timers/promises";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";
import { parseArgv } from "../../src/portable/argv.js";
import { buildJsonEnvelopeResult } from "../../extensions/agent-browser/lib/browser-output.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	resolveWatchdogTimeoutMs,
	runAgentBrowser,
} from "../../extensions/agent-browser/lib/process.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { maybeStopUnusedSharedHost } from "../../extensions/agent-browser/lib/shared-reap.js";
import { recordCommandApproval } from "../../extensions/agent-browser/lib/shared-session.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	extractParsedTabSyncUpdates,
	reportsUnexpectedLaunch,
	parseProcessJson,
} from "../../src/portable/tab-sync.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestExtensionContext,
	createTestExtensionHarness,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";

const tempDirs: string[] = [];
const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

async function managedFixture() {
	const dir = mkdtempSync(join(tmpdir(), "piab-managed-"));
	tempDirs.push(dir);
	const log = join(dir, "calls");
	const bin = join(dir, "agent-browser-fixture");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs=require("node:fs"),path=require("node:path");
const args=process.argv.slice(2);
${FAKE_DAEMON}
const log=${JSON.stringify(log)};
const close=args.includes("close");
const name=args[args.indexOf("--session")+1];
const config=args.includes("--config")?JSON.parse(fs.readFileSync(args[args.indexOf("--config")+1])):{};
const ns=args.includes("--namespace")?args[args.indexOf("--namespace")+1]:process.env.AGENT_BROWSER_NAMESPACE??config.namespace;
const base=process.env.AGENT_BROWSER_SOCKET_DIR;
const inventory=ns?path.join(base,"namespaces",ns,"run"):base;
const pidFile=path.join(inventory,name+".pid");
fs.mkdirSync(inventory,{recursive:true});
if(!close || process.env.FAIL)fs.writeFileSync(pidFile,process.env.FAKE_DAEMON_PID);
else fs.rmSync(pidFile,{force:true});
// agent-browser 0.45.1 persists the binding after browser commands and keeps it on daemon close.
if(args.includes("get"))fs.writeFileSync(path.join(inventory,name+".target"),JSON.stringify({targetId:process.env.FAKE_DAEMON_PID,url:"",pinned:false}));
fs.appendFileSync(log,JSON.stringify({name,close,namespace:process.env.AGENT_BROWSER_NAMESPACE,dir:process.env.AGENT_BROWSER_SOCKET_DIR})+"\\n");
if(process.env.OVERLAP){
 const end=Date.now()+1200;
 while(fs.readFileSync(log,"utf8").trim().split("\\n").length<2){
 if(Date.now()>end)process.exit(3);
 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
 }
}
if(close && process.env.DELAY_CLOSE){
 const started=process.env.DELAY_CLOSE;
 fs.writeFileSync(started,"");
 const end=Date.now()+900;
 while(!fs.existsSync(started+".release") && Date.now()<end)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
}
if(close && process.env.FAIL==="plain"){console.log(" Confirmation required: close");return;}
if(close && process.env.FAIL==="exit")process.exit(1);
if(close && process.env.FAIL==="hang")setInterval(()=>{},1000);
console.log(JSON.stringify({success:true,data:close && process.env.FAIL==="confirm"?{confirmation_required:true,confirmation_id:"c",action:"close"}:{name}}));
`,
		{ mode: 0o755 },
	);
	const env = createIsolatedTestEnv({
		HOME: dir,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-config"),
		PI_AGENT_BROWSER_BIN: bin,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir,
		AGENT_BROWSER_SOCKET_DIR: "run",
		FAKE_DAEMON_PID: String(await fixtures.spawnFakeDaemonProcess(bin)),
		PI_AGENT_BROWSER_MODE: "ephemeral",
	});
	const root = "managed-root";
	const ctx = await createTestToolContext(dir, root);
	function worker() {
		const runtime = initRuntime({ freshSessions: new Set() });
		const tool = createBrowserTool(createTestEventsPi(), runtime, { env });
		const run = (args: string[], fresh = false, signal?: AbortSignal) =>
			tool.execute(
				"managed",
				{ args, timeoutMs: 1000, ...(fresh ? { sessionMode: "fresh" } : {}) },
				signal,
				undefined,
				ctx,
			);
		const quit = (disposition: "handoff" | "provisional" | "release" | "reload" = "release") =>
			shutdownManaged({
				sessionId: ctx.sessionManager.getSessionId(),
				runtime,
				cwd: dir,
				env,
				root,
				ownerPid: process.pid,
				event:
					disposition === "reload"
						? { type: "session_shutdown", reason: "reload" }
						: { type: "session_shutdown", reason: "quit", disposition },
			});
		return { runtime, run, quit };
	}
	const calls = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => parseJsonRecord(line));
	return { dir, root, worker, calls, env, bin };
}

function trackSpawnLock(t: TestContext, base: string): () => void {
	const path = `${base}.lock`;
	// Keep the original inode open, as an agent-browser command waiting for the lock would.
	const fd = openSync(path, "wx", 0o600);
	t.after(() => closeSync(fd));
	return () => assert.equal(statSync(path, { throwIfNoEntry: false })?.ino, fstatSync(fd).ino);
}

nodeDescribe("managed daemon ownership", { skip: process.platform === "win32" }, () => {
	for (const operation of ["close", "shutdown", "reap"]) {
		nodeIt(
			`clears retired fresh files but preserves the spawn lock on ${operation} in the original namespace`,
			async (t) => {
				const { worker, env, dir } = await managedFixture();
				const { run, quit, runtime } = worker();
				env.AGENT_BROWSER_NAMESPACE = "isolated";
				await run(["get", "title"], true);
				const [name] = runtime.freshSessions;
				const [marker] = runtime.managed.keys();
				assert.ok(name !== undefined && marker !== undefined);
				const base = join(dir, "run", "namespaces", "isolated", "run", name);
				const assertSameLock = trackSpawnLock(t, base);
				const files = [".target", ".config"].map((ext) => base + ext);
				for (const file of files) {
					writeFileSync(file, "stale");
				}
				if (operation === "close") {
					await run(["close"], true);
				} else if (operation === "shutdown") {
					env.AGENT_BROWSER_NAMESPACE = "other";
					assert.deepEqual(await quit(), []);
				} else {
					const record = parseJsonRecord(readFileSync(marker, "utf8"));
					writeFileSync(marker, JSON.stringify({ ...record, owners: [], leases: [] }));
					rmSync(`${base}.pid`);
					await maybeStopUnusedSharedHost({ cwd: dir, env });
				}
				assert.equal(existsSync(marker), false);
				assert.deepEqual(files.filter(existsSync), []);
				assertSameLock();
			},
		);
	}

	nodeIt("leaves an aged explicit session with a fresh-looking name alone", async () => {
		const { worker, dir, env } = await managedFixture();
		const { run, runtime } = worker();
		const name = "pi-fresh-12345678-abcdef01";
		const stale = new Date(Date.now() - 120_000);
		assert.equal((await run(["--session", name, "get", "title"])).isError, false);
		assert.equal(runtime.managed.size, 0);
		const files = [".lock", ".target", ".config"].map((suffix) => join(dir, "run", name + suffix));
		for (const file of files) {
			writeFileSync(file, "named");
			utimesSync(file, stale, stale);
		}
		assert.equal((await run(["--session", name, "close"])).isError, false);
		assert.equal(existsSync(join(dir, "run", name + ".pid")), false);
		await maybeStopUnusedSharedHost({ cwd: dir, env });
		assert.ok(files.every(existsSync));
	});

	for (const [scenario, legacy, live] of [
		["after a crash", false, false],
		["with a legacy marker and a live replacement", true, true],
		["with a legacy marker after replacement close", true, false],
	] as const) {
		nodeIt(
			`retires the fresh marker without deleting a reused session's binding ${scenario}`,
			async (t) => {
				const { worker, dir, env, calls, bin } = await managedFixture();
				const { run, runtime, quit } = worker();
				const reap = () => maybeStopUnusedSharedHost({ cwd: dir, env });
				assert.equal((await run(["get", "title"], true)).isError, false);
				const [name] = runtime.freshSessions;
				const [marker] = runtime.managed.keys();
				const [daemon] = fixtures.spawnedDaemons;
				assert.ok(name !== undefined && marker !== undefined && daemon !== undefined);
				const base = join(dir, "run", name);
				const assertSameLock = trackSpawnLock(t, base);
				const exited = once(daemon, "exit");
				daemon.kill("SIGKILL");
				await exited;
				await reap();
				assert.ok(existsSync(marker), "the Pi owner still holds its lease");
				assert.deepEqual(await quit(), []);
				assert.ok(existsSync(base + ".pid"));
				assert.equal(runtime.managed.size, 0);
				assert.equal(runtime.freshSessions.size, 0);
				const retained = existsSync(marker);
				if (legacy) {
					writeSessionMarker(marker, {
						daemonOnly: true,
						fresh: "pendingCleanup",
						owners: [],
						sessionName: name,
						socketDir: join(dir, "run"),
						namespace: "",
					});
				}

				env.FAKE_DAEMON_PID = String(await fixtures.spawnFakeDaemonProcess(bin));
				assert.equal((await run(["--session", name, "get", "title"])).isError, false);
				if (!live) {
					assert.equal((await run(["--session", name, "close"])).isError, false);
				}
				await reap();
				const binding = parseJsonRecord(readFileSync(base + ".target", "utf8"));
				assert.equal(binding.targetId, env.FAKE_DAEMON_PID);
				assert.equal(existsSync(marker), false);
				assert.equal(retained, false);
				assert.equal(calls().length, live ? 2 : 3);
				assertSameLock();
			},
		);
	}

	nodeIt("leaves native files in place when a transport or restart is still present", async () => {
		const { worker, dir, env } = await managedFixture();
		const { run, runtime } = worker();
		for (const suffix of [".sock", ".port", ".restart"]) {
			await run(["get", "title"], true);
			const [name] = runtime.freshSessions;
			const [marker] = runtime.managed.keys();
			assert.ok(name !== undefined && marker !== undefined);
			const base = join(dir, "run", name);
			const files = [".target", ".config", suffix].map((ext) => base + ext);
			for (const file of files) {
				writeFileSync(file, "active");
			}
			assert.equal((await run(["close"], true)).isError, false);
			await maybeStopUnusedSharedHost({ cwd: dir, env });
			assert.ok(files.every(existsSync));
			assert.equal(existsSync(marker), false);
		}
	});

	for (const [mode, reason] of [
		["ephemeral", "reload"],
		["profile", "handoff"],
		["auto-connect", "provisional"],
	] as const) {
		nodeIt(
			`retains the ${mode} root across a child exit and ${reason}, then closes on replacement quit`,
			async () => {
				const { worker, env, calls } = await managedFixture();
				env.PI_AGENT_BROWSER_MODE = mode;
				const parent = worker(),
					child = worker();
				await parent.run(["get", "title"]);
				await child.run(["get", "title"]);
				if (reason === "reload") {
					await parent.quit(reason);
					await child.quit();
				} else {
					await child.quit();
					await parent.quit(reason);
				}
				assert.equal(calls().length, 2);
				await worker().quit();
				assert.equal(calls().length, 3);
				assert.equal(calls()[2]?.close, true);
				assert.equal(calls()[2]?.name, calls()[0]?.name);
			},
		);
	}

	nodeIt(
		"retains unverifiable leases and discards dead fresh, bypass and root leases without dispatching close",
		async () => {
			const { worker, calls, dir, env } = await managedFixture();
			const { run, runtime, quit } = worker();
			await run(["get", "title"], true);
			await run(["get", "title"]);
			await run(["--headed", "get", "title"]);
			const paths = [...runtime.managed.keys()];
			assert.equal(paths.length, 3);
			if (process.platform === "darwin") {
				const previous = env.PATH;
				env.PATH = dir;
				assert.equal((await quit()).length, 3);
				assert.equal(runtime.managed.size, 3);
				assert.ok(paths.every((path) => existsSync(path)));
				env.PATH = previous;
			}
			rmSync(join(dir, "run"), { recursive: true });
			env.AGENT_BROWSER_CONFIRM_ACTIONS = "close";
			assert.deepEqual(await quit(), []);
			assert.equal(calls().length, 3);
			assert.equal(runtime.managed.size, 0);
			assert.ok(paths.every((path) => !existsSync(path)));
		},
	);

	nodeIt("does not let an older close discard a concurrent reopen", async () => {
		const { worker, env, dir, calls } = await managedFixture();
		const { run, quit, runtime } = worker();
		await run(["get", "title"], true);
		const start = join(dir, "close-start");
		env.DELAY_CLOSE = start;
		const closing = run(["close"], true);
		try {
			for (let i = 0; i < 80 && !existsSync(start); i++) {
				await sleep(10);
			}
			assert.ok(existsSync(start));
			await run(["open", "about:blank"], true);
		} finally {
			writeFileSync(start + ".release", "");
			await closing;
		}
		assert.equal((await closing).isError, false);
		assert.equal(runtime.managed.size, 1);
		assert.equal(runtime.freshSessions.size, 1);
		assert.ok([...runtime.managed.keys()].every((path) => existsSync(path)));
		delete env.DELAY_CLOSE;
		await quit();
		assert.deepEqual(
			calls().map((call) => call.close),
			[false, true, false, true],
		);
		assert.equal(new Set(calls().map((call) => call.name)).size, 1);
	});

	nodeIt(
		"adopts failed reload cleanup for both bypass and fresh sessions in the replacement instance",
		async () => {
			const { worker, env, calls } = await managedFixture();
			const old = worker();
			await old.run(["--headed", "get", "title"]);
			await old.run(["get", "title"], true);
			const paths = [...old.runtime.managed.keys()];
			env.FAIL = "exit";
			assert.equal((await old.quit("reload")).length, 2);
			assert.ok(paths.every((path) => existsSync(path)));
			delete env.FAIL;
			assert.deepEqual(await worker().quit(), []);
			assert.equal(calls().filter((call) => call.close === true).length, 4);
			assert.ok(paths.every((path) => !existsSync(path)));
		},
	);

	nodeIt("retains a plain-text close confirmation until the daemon really closes", async () => {
		const { worker, env, calls } = await managedFixture();
		const { run, runtime, quit } = worker();
		await run(["get", "title"], true);
		env.FAIL = "plain";
		const parked = await run(["--json", "false", "close"], true);
		assert.match(getFirstText(parked.content), /Confirmation required:/u);
		assert.equal(runtime.freshSessions.size, 1);
		delete env.FAIL;
		await quit();
		assert.equal(calls().length, 3);
	});

	nodeIt(
		"resolves --config namespace relative to the launching cwd and honors explicit overrides",
		async () => {
			const { worker, env, dir, calls } = await managedFixture();
			writeFileSync(join(dir, "other.json"), JSON.stringify({ namespace: "configured" }));
			const { run, quit } = worker();
			const command = ["--config", "other.json", "get", "title"];
			await run(command, true);
			env.AGENT_BROWSER_NAMESPACE = "environment";
			await run(command, true);
			await run(["--namespace", "argument", ...command], true);
			env.AGENT_BROWSER_NAMESPACE = "replacement";
			await quit();
			assert.deepEqual(
				calls()
					.filter((call) => call.close === true)
					.map((call) => String(call.namespace))
					.sort((a, b) => a.localeCompare(b)),
				["argument", "configured", "environment"],
			);
		},
	);
	nodeIt(
		"keeps fresh sessions isolated by namespace and shuts down direct modes in their original inventory",
		async () => {
			const { worker, env, calls, dir } = await managedFixture();
			const { run, quit, runtime } = worker();
			for (const namespace of ["first", "second", "first"]) {
				await run(["--namespace", namespace, "open", "about:blank"], true);
			}
			const [a, b, c] = calls();
			assert.ok(a && b && c);
			assert.notEqual(a.name, b.name);
			assert.equal(a.name, c.name);
			for (const mode of ["ephemeral", "profile", "auto-connect"]) {
				env.PI_AGENT_BROWSER_MODE = mode;
				env.AGENT_BROWSER_NAMESPACE = mode;
				assert.equal((await run(["get", "title"])).isError, false);
			}
			await run(["--session", "user", "get", "title"]);
			env.AGENT_BROWSER_NAMESPACE = "other";
			env.AGENT_BROWSER_SOCKET_DIR = "elsewhere";
			assert.deepEqual(await quit(), []);
			const closes = calls().filter((call) => call.close === true);
			assert.deepEqual(
				closes
					.map((call) => String(call.namespace))
					.sort((left, right) => left.localeCompare(right)),
				["auto-connect", "ephemeral", "first", "profile", "second"],
			);
			assert.ok(closes.every((call) => call.dir === join(dir, "run") && call.name !== "user"));
			assert.equal(runtime.managed.size, 0);
		},
	);

	nodeIt(
		"retains ownership on failed, interrupted, timed out, missing and approval-pending closes and retries shutdown",
		async () => {
			const { env, worker, bin } = await managedFixture();
			const { run, quit, runtime } = worker();
			await run(["open", "about:blank"], true);
			const [name] = runtime.freshSessions;
			for (const fail of ["exit", "abort", "missing", "hang", "confirm"]) {
				env.FAIL = fail;
				env.PI_AGENT_BROWSER_BIN = fail === "missing" ? bin + "-missing" : bin;
				const result = await run(
					["close"],
					true,
					fail === "abort" ? AbortSignal.abort() : undefined,
				);
				if (fail === "hang") {
					assert.equal(result.details.timedOut, true);
				}
				if (fail === "abort") {
					assert.equal(result.details.aborted, true);
				}
				assert.deepEqual([...runtime.freshSessions], [name]);
			}
			await run(["--headed", "close"]);
			await run(["close"]);
			assert.equal(runtime.managed.size, 3);
			assert.equal((await quit()).length, 3);
			assert.equal(runtime.managed.size, 3);
			delete env.FAIL;
			assert.deepEqual(await quit(), []);
			assert.equal(runtime.managed.size, 0);
		},
	);

	nodeIt(
		"lets simultaneous bypass calls enter the CLI together and releases only the final instance",
		async () => {
			const { worker, calls, env } = await managedFixture();
			const first = worker(),
				second = worker();
			const args = ["--namespace", "browser", "get", "title"];
			env.OVERLAP = "1";
			const results = await Promise.all([first.run(args), second.run(args)]);
			assert.ok(results.every((result) => result.isError === false));
			delete env.OVERLAP;
			await first.quit();
			assert.equal(calls().length, 2);
			await second.quit();
			assert.equal(calls().length, 3);
			assert.equal(calls()[2]?.close, true);
			assert.equal(calls()[2]?.namespace, "browser");
		},
	);

	for (const disposition of ["handoff", "provisional"] as const) {
		nodeIt(
			`releases a ${disposition} bypass lease on replacement quit without another command`,
			async () => {
				const { worker, calls, env, dir, root } = await managedFixture();
				const first = worker();
				await first.run(["--headed", "get", "title"]);
				await first.quit(disposition);
				assert.equal(calls().length, 1);
				const harness = createTestExtensionHarness();
				agentBrowserExtension(harness.pi, { env });
				const shutdown = harness.shutdownHandlers[0];
				assert.ok(shutdown);
				await shutdown(
					{ type: "session_shutdown", reason: "quit" },
					await createTestExtensionContext(dir, root),
				);
				assert.equal(calls().length, 2);
				assert.equal(calls()[1]?.close, true);
				assert.equal(calls()[1]?.name, calls()[0]?.name);
			},
		);
	}
});

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function makeFakeBinary(dir: string, logPath: string): string {
	const bin = join(dir, "fake-ab");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin, backgroundEnv: process.env.AGENT_BROWSER_BACKGROUND }) + "\\n");

	if (args.includes("--version")) {
		console.log("agent-browser 0.45.0-fake");
		process.exit(0);
	}
	if (args.includes("snapshot")) {
		console.log(JSON.stringify({ success: true, data: JSON.parse(stdin) }));
		process.exit(0);
	}
	if (args.includes("batch")) {
		process.stdout.write(stdin);
		return;
	}
	if (args.includes("read")) {
		const data = { url: args[args.indexOf("read") + 1], source: "accept-markdown", content: "# Fixture page" };
		console.log(args.includes("--json") ? JSON.stringify({ success: true, data, error: null }) : data.content);
		process.exit(0);
	}
	if (args.includes("screenshot")) {
		const changedFalse = args.includes("--unchanged");
		if (changedFalse) {
			console.log(JSON.stringify({ success: true, data: { changed: false }, error: null }));
			process.exit(0);
		}
		const target = args[args.length - 1];
		fs.writeFileSync(target, Buffer.from(${JSON.stringify(TINY_PNG.toString("base64"))}, "base64"));
		console.log(JSON.stringify({
			success: true,
			data: {
				path: target,
				lifecycle: { effectiveLaunch: { browserLaunched: true, engine: "chrome" } },
			},
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("cookies")) {
		console.log(JSON.stringify({
			success: true,
			data: {
				cookies: [{ name: "auth", value: "super-secret-token", domain: "example.com" }],
				lifecycle: { reused: true },
			},
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("streamed")) {
		const fd = args.includes("fail") ? 2 : 1;
		const write = text => fs.writeSync(fd, text);
		if (fd === 1) write('{"success":true,"data":{"token":"field-secret","text":"');
		for (let i=0;i<32;i++) write("x".repeat(32764) + " ");
		write("Bea"); write("rer split-secret-credential");
		if (fd === 1) write('","lifecycle":{"unused":true}}}');
		else write("\\nCookie: session=private-value\\nlast line\\n");
		process.exit(fd === 1 ? 0 : 1);
	}
	if (args.includes("huge")) {
		console.log(JSON.stringify({
			success: true,
			data: { text: "X".repeat(60000) },
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("empty-title")) {
		console.log(JSON.stringify({
			success: true,
			data: { title: "" },
			error: null,
		}));
		process.exit(0);
	}
	if (args.includes("fill")) {
		console.log(JSON.stringify({
			success: true,
			data: { filled: args[args.length - 1], lifecycle: { reused: true } },
			error: null,
		}));
		process.exit(0);
	}
	console.log(JSON.stringify({
		success: true,
		data: { title: "Example Domain", lifecycle: { reused: true } },
		error: null,
	}));
});
`;
	writeFileSync(bin, script);
	chmodSync(bin, 0o755);
	return bin;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d !== undefined) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});

nodeDescribe("agent_browser tool execution", () => {
	nodeIt(
		"parses each shared response once without stripping metadata from the cached value",
		async (t) => {
			const cwd = tmpdir();
			const args = ["tab", "new"];
			const parsed = parseArgv(args);
			const context = {
				cwd,
				parsed,
				redactedArgs: args,
				timeoutMs: 1000,
				route: {
					kind: "shared",
					sessionName: "test",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
			} as const;
			const data = { targetId: "tab-2", lifecycle: { launched: true }, token: "secret" };
			const stdout = JSON.stringify({ success: true, data });
			const proc = { stdout, stderr: "", exitCode: 0, timedOut: false, aborted: false };
			const parse = t.mock.method(JSON, "parse");
			assert.equal(
				await recordCommandApproval({
					path: join(cwd, "unused"),
					cwd,
					env: {},
					sessionName: "test",
					proc,
				}),
				false,
			);
			const rendered = buildJsonEnvelopeResult(proc, context);
			assert.doesNotMatch(getFirstText(rendered.content), /lifecycle|secret/u);
			assert.equal(reportsUnexpectedLaunch(parseProcessJson(proc)), true);
			assert.deepEqual(extractParsedTabSyncUpdates(parsed, parseProcessJson(proc)), [
				{ action: "new", targetId: "tab-2" },
			]);
			assert.deepEqual(parseProcessJson(proc), { success: true, data });
			assert.equal(parse.mock.callCount(), 1);

			const malformed = { ...proc, stdout: '{"success":' };
			assert.equal(parseProcessJson(malformed), undefined);
			assert.equal(
				getFirstText(buildJsonEnvelopeResult(malformed, context).content),
				malformed.stdout,
			);
			assert.equal(parse.mock.callCount(), 2);
		},
	);

	nodeIt(
		"runs single spawn with zero hidden probes, strips lifecycle noise, and returns structuredContent",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-test-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);
			const res = await tool.execute("c1", { args: ["get", "title"] }, undefined, undefined, ctx);

			assert.equal(res.isError, false);
			const calls = readFileSync(logPath, "utf8").trim().split("\n");
			assert.equal(
				calls.length,
				1,
				"Must invoke agent-browser exactly once with zero hidden probes",
			);
			const text = getFirstText(res.content);
			assert.equal(text, "Example Domain");
			assert.ok(!text.includes("lifecycle"));
			assert.equal(expectRecord(res.structuredContent, "structuredContent").ok, true);
		},
	);

	nodeIt(
		"fails explicitly when a selected working directory vanishes instead of using the launch cwd",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-vanished-cwd-"));
			tempDirs.push(dir);
			const launchDir = join(dir, "launch");
			const vanishedDir = join(dir, "vanished");
			mkdirSync(launchDir);
			mkdirSync(vanishedDir);
			const logPath = join(launchDir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});
			const ctx = await createTestToolContext(vanishedDir);
			rmSync(vanishedDir, { recursive: true, force: true });
			const originalCwd = process.cwd.bind(process);
			process.cwd = () => launchDir;
			try {
				const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
				const res = await tool.execute(
					"vanished",
					{ args: ["get", "title"], outputPath: "artifact.txt" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(res.isError, true);
				assert.match(getFirstText(res.content), /Execution directory does not exist/u);
				assert.ok(getFirstText(res.content).includes(vanishedDir));
				assert.equal(existsSync(logPath), false);
				assert.equal(existsSync(join(launchDir, "artifact.txt")), false);
			} finally {
				process.cwd = originalCwd;
			}
		},
	);

	nodeIt(
		"fails explicitly when pi-change-working-dir selects a vanished working directory",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-selected-vanished-"));
			tempDirs.push(dir);
			const launchDir = join(dir, "launch");
			mkdirSync(launchDir);
			const vanishedDir = join(dir, "selected-worktree");
			const logPath = join(launchDir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});
			const pi = createTestEventsPi();
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
				expectRecord(request, "working-dir request").result = { cwd: vanishedDir };
			});
			const tool = createBrowserTool(pi, { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(launchDir);
			const res = await tool.execute(
				"selected-vanished",
				{ args: ["get", "title"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(res.isError, true);
			assert.match(getFirstText(res.content), /Execution directory does not exist/u);
			assert.ok(getFirstText(res.content).includes(vanishedDir));
			assert.equal(existsSync(logPath), false);
		},
	);

	nodeIt(
		"fails explicitly when the selected working directory vanishes before spawn, output write, or relative cwd resolution",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-cwd-toctou-"));
			tempDirs.push(dir);
			const launchDir = join(dir, "launch");
			const spawnDir = join(dir, "spawn-vanished");
			const outputDir = join(dir, "output-vanished");
			mkdirSync(launchDir);
			mkdirSync(spawnDir);
			mkdirSync(outputDir);
			const logPath = join(launchDir, "calls.jsonl");
			const fakeBin = join(dir, "toctou-browser.cjs");
			writeFileSync(
				fakeBin,
				`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("remove-cwd")) {
	fs.rmSync(process.cwd(), { recursive: true, force: true });
	console.log(JSON.stringify({ success: true, data: { clicked: true }, error: null }));
	process.exit(0);
}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args }) + "\\n");
console.log(JSON.stringify({ success: true, data: { title: "ok" }, error: null }));
`,
				{ mode: 0o755 },
			);
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: fakeBin,
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});
			rmSync(spawnDir, { recursive: true, force: true });
			const spawnResult = await runAgentBrowser({
				args: ["--version"],
				cwd: spawnDir,
				env,
			});
			assert.ok(
				spawnResult.spawnError?.includes(`Working directory does not exist: ${spawnDir}`) === true,
			);
			assert.equal(existsSync(logPath), false);

			const originalCwd = process.cwd.bind(process);
			process.cwd = () => launchDir;
			try {
				const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
				const ctx = await createTestToolContext(outputDir);
				const result = await tool.execute(
					"output-vanished",
					{ args: ["click", "remove-cwd"], outputPath: "artifact.txt" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(result.isError, false);
				assert.equal(result.details.exitCode, 0);
				assert.equal(result.details.outputPath, undefined);
				const resultText = getFirstText(result.content);
				assert.match(
					resultText,
					/Warning: Failed to save output to artifact\.txt after command execution/u,
				);
				assert.match(resultText, /Working directory does not exist/u);
				assert.ok(resultText.includes(outputDir));
				assert.ok(resultText.includes("clicked"));
				assert.equal(expectRecord(result.structuredContent).outputPath, undefined);
				assert.equal(existsSync(join(launchDir, "artifact.txt")), false);

				const relativeCtx = await createTestToolContext(launchDir);
				Object.defineProperty(relativeCtx, "cwd", {
					value: "selected-relative-vanished-xyz",
					configurable: true,
				});
				const dotCtx = await createTestToolContext(launchDir);
				Object.defineProperty(dotCtx, "cwd", { value: ".", configurable: true });
				process.cwd = () => {
					const error = Object.assign(new Error("ENOENT: uv_cwd"), { code: "ENOENT" });
					throw error;
				};
				const relativeResult = await tool.execute(
					"relative-cwd-vanished",
					{ args: ["get", "title"] },
					undefined,
					undefined,
					relativeCtx,
				);
				assert.equal(relativeResult.isError, true);
				assert.equal(
					getFirstText(relativeResult.content),
					"Execution directory does not exist: selected-relative-vanished-xyz",
				);
				const dotResult = await tool.execute(
					"relative-dot-cwd-vanished",
					{ args: ["get", "title"] },
					undefined,
					undefined,
					dotCtx,
				);
				assert.equal(dotResult.isError, true);
				assert.equal(getFirstText(dotResult.content), "Execution directory does not exist: .");
				assert.equal(existsSync(logPath), false);
			} finally {
				process.cwd = originalCwd;
			}
		},
	);

	nodeIt(
		"preserves batch errorCode and bounded preview when outputPath cannot be written",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-save-outcome-"));
			tempDirs.push(dir);
			const bin = join(dir, "fake-save-outcome.cjs");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("outcome-batch")) {
	console.log(JSON.stringify([
		{ command: ["click", "#buy"], success: false, code: "outcome_unknown", error: "Lost daemon response" },
	]));
	process.exit(2);
}
console.log(JSON.stringify({
	success: true,
	data: { text: "PREVIEW-MARKER " + "Y".repeat(80_000) },
	error: null,
}));
`,
				{ mode: 0o755 },
			);
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});
			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);
			const unwritableDir = join(dir, "existing-dir");
			mkdirSync(unwritableDir);

			const failed = await tool.execute(
				"save-batch",
				{ args: ["batch", "outcome-batch"], outputPath: unwritableDir },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(failed.isError, true);
			assert.equal(failed.details.exitCode, 2);
			assert.equal(failed.details.errorCode, "outcome_unknown");
			assert.equal(failed.details.outputPath, undefined);
			assert.equal(failed.structuredContent, undefined);
			const failedText = getFirstText(failed.content);
			assert.match(
				failedText,
				/Warning: Failed to save output to .*existing-dir after command execution/u,
			);
			assert.match(failedText, /outcome_unknown/u);
			assert.match(failedText, /Lost daemon response/u);

			const huge = await tool.execute(
				"save-huge",
				{ args: ["get", "text"], outputPath: unwritableDir },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(huge.isError, false);
			assert.equal(huge.details.exitCode, 0);
			assert.equal(huge.details.outputPath, undefined);
			const hugeText = getFirstText(huge.content);
			assert.match(
				hugeText,
				/Warning: Failed to save output to .*existing-dir after command execution/u,
			);
			assert.ok(hugeText.includes("PREVIEW-MARKER"));
			assert.match(hugeText, /Output truncated/u);
			assert.ok(Buffer.byteLength(hugeText, "utf8") < 60_000);
			const hugeStructured = expectRecord(huge.structuredContent, "huge.structuredContent");
			assert.equal(hugeStructured.outputPath, undefined);
			assert.equal(hugeStructured.data, undefined);
			assert.equal(hugeStructured.text, undefined);
		},
	);

	nodeIt("reuses a fresh browser session until it is closed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-fresh-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const runtime = { freshSessions: new Set<string>() };
		const tool = createBrowserTool(createTestEventsPi(), runtime, { env });
		const ctx = await createTestToolContext(dir);
		const runFresh = async (args: string[]) => {
			const result = await tool.execute(
				"fresh",
				{ args, sessionMode: "fresh" },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(result.isError, false);
			const line = readFileSync(logPath, "utf8").trim().split("\n").at(-1) ?? "";
			const logged = parseJsonRecord(line);
			assert.ok(Array.isArray(logged.args));
			const index = logged.args.indexOf("--session");
			if (index === -1) {
				return null;
			}
			const name: unknown = logged.args[index + 1];
			assert.ok(typeof name === "string");
			assert.match(name, /^pi-fresh-[0-9a-f]{8}-[0-9a-f]{8}$/u);
			return name;
		};

		const opened = await runFresh(["open", "https://example.com"]);
		assert.ok(opened !== null);
		assert.equal(await runFresh(["get", "title"]), opened);
		assert.equal(await runFresh(["read", "https://example.com/docs"]), opened);
		assert.deepEqual([...runtime.freshSessions], [opened]);

		assert.equal(await runFresh(["close"]), opened);
		assert.equal(runtime.freshSessions.size, 0);
		const reopened = await runFresh(["read", "https://example.com/docs"]);
		assert.ok(reopened !== null);
		assert.notEqual(reopened, opened);
		assert.deepEqual([...runtime.freshSessions], [reopened]);

		assert.equal(await runFresh(["close", "--all"]), null);
		assert.equal(runtime.freshSessions.size, 0);
	});

	nodeIt("keeps the URL read JSON contract on the root daemon", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-read-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const bin = makeFakeBinary(dir, logPath);
		const configPath = join(dir, "config.json");
		writeFileSync(configPath, JSON.stringify({ browser: { executablePath: bin } }));
		const runtime = { freshSessions: new Set<string>(), bypassSessions: new Set<string>() };
		const tool = createBrowserTool(createTestEventsPi(), runtime, {
			env: createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: configPath,
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
			}),
		});
		const ctx = await createTestToolContext(dir);
		const url = "https://example.com/docs";
		const data = { url, source: "accept-markdown", content: "# Fixture page" };
		const outputPath = join(dir, "read.json");
		const saved = await tool.execute(
			"read",
			{ args: ["read", url, "--json"], outputPath },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(saved.isError, false);
		assert.deepEqual(parseJsonRecord(getFirstText(saved.content)), { success: true, outputPath });
		assert.deepEqual(parseJsonRecord(readFileSync(outputPath, "utf8")), {
			success: true,
			data,
			error: null,
		});
		assert.deepEqual(expectRecord(saved.structuredContent, "saved read").data, data);

		const inline = await tool.execute("read", { args: ["read", url] }, undefined, undefined, ctx);
		assert.deepEqual(expectRecord(inline.structuredContent, "inline read").data, data);
		const session = buildRootSessionName(ctx.sessionManager.getSessionId());
		assert.deepEqual(
			readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseJsonRecord(line).args),
			[
				["--session", session, "read", url, "--json"],
				["--session", session, "--json", "read", url],
			],
		);
		assert.equal(runtime.bypassSessions.size, 0);
	});

	nodeIt(
		"passes literal shell chars (fill #field '|') and -- operands through untouched",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-pipe-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const sentinel = join(dir, "shell-expanded-sentinel");
			const payloads = [
				"|",
				`$(touch ${sentinel})`,
				`\`touch ${sentinel}\``,
				`; touch ${sentinel}`,
			];
			const res = await tool.execute(
				"c2",
				{ args: ["fill", "#field", ...payloads, "--", "--flag-operand"] },
				undefined,
				undefined,
				await createTestToolContext(dir),
			);
			assert.equal(res.isError, false);
			assert.equal(existsSync(sentinel), false, "spawn must never invoke a shell on args");
			const logged = parseJsonRecord(readFileSync(logPath, "utf8").trim());
			assert.ok(Array.isArray(logged.args));
			assert.deepEqual(logged.args.slice(-8), [
				"fill",
				"#field",
				...payloads,
				"--",
				"--flag-operand",
			]);
		},
	);

	nodeIt("attaches screenshots natively and skips conditional unchanged screenshots", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-shot-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const ctx = await createTestToolContext(dir);
		const shotPath = join(dir, "page.png");
		const res = await tool.execute(
			"c3",
			{ args: ["screenshot", shotPath] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(res.isError, false);
		const imageBlock = res.content.find((b) => b.type === "image");
		assert.ok(imageBlock !== undefined);
		assert.equal(imageBlock.mimeType, "image/png");
		assert.equal(imageBlock.data, TINY_PNG.toString("base64"));

		const unchanged = await tool.execute(
			"c4",
			{ args: ["screenshot", "--unchanged"] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(
			unchanged.content.some((b) => b.type === "image"),
			false,
		);
	});

	nodeIt("keeps explicit --json parseable and reports ENOENT clearly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-tool-json-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});

		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const ctx = await createTestToolContext(dir);
		const jsonRes = await tool.execute(
			"c8",
			{ args: ["--json", "get", "title"] },
			undefined,
			undefined,
			ctx,
		);
		const parsed = parseJsonRecord(getFirstText(jsonRes.content));
		assert.equal(parsed.success, true);
		assert.equal(expectRecord(parsed.data, "parsed data").title, "Example Domain");

		env.PI_AGENT_BROWSER_BIN = join(dir, "does-not-exist-binary");
		const missing = await tool.execute("c9", { args: ["--version"] }, undefined, undefined, ctx);
		assert.equal(missing.isError, true);
		const missingText = getFirstText(missing.content);
		assert.ok(missingText.includes("npm install -g agent-browser"));
	});

	nodeIt(
		"defaults AGENT_BROWSER_BACKGROUND=1 on non-headed calls and respects opt-outs",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-bg-"));
			tempDirs.push(dir);
			const logPath = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: makeFakeBinary(dir, logPath),
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);

			await tool.execute(
				"bg1",
				{ args: ["--cdp", "9222", "tab", "new", "https://example.com"] },
				undefined,
				undefined,
				ctx,
			);
			await tool.execute(
				"bg2",
				{ args: ["--headed", "open", "https://example.com"] },
				undefined,
				undefined,
				ctx,
			);
			await tool.execute(
				"bg3",
				{ args: ["--background", "false", "tab", "new"] },
				undefined,
				undefined,
				ctx,
			);
			env.AGENT_BROWSER_BACKGROUND = "0";
			await tool.execute("bg4", { args: ["get", "title"] }, undefined, undefined, ctx);

			const records = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseJsonRecord(line));
			assert.equal(records[0]?.backgroundEnv, "1");
			assert.equal(records[1]?.backgroundEnv, undefined);
			assert.equal(records[2]?.backgroundEnv, undefined);
			assert.equal(records[3]?.backgroundEnv, "0");
		},
	);

	nodeIt("analyzes stdin batch steps once across validation and watchdog setup", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-batch-single-parse-"));
		tempDirs.push(dir);
		const logPath = join(dir, "calls.jsonl");
		const bin = join(dir, "fake-batch-once.cjs");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n");
	console.log(JSON.stringify({ success: true, data: { ok: true }, error: null }));
});
`,
			{ mode: 0o755 },
		);
		const env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_BIN: bin,
			PI_AGENT_BROWSER_MODE: "ephemeral",
		});
		const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
		const ctx = await createTestToolContext(dir);
		const stdin = '[["get","title"],["wait","40000"]]';
		const parse = t.mock.method(JSON, "parse");
		const result = await tool.execute(
			"batch-once",
			{ args: ["batch"], stdin },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(result.isError, false);
		const stdinParses = parse.mock.calls.filter((call) => call.arguments[0] === stdin).length;
		assert.equal(stdinParses, 1);
		assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, 1);
	});

	nodeIt(
		"preserves upstream error code in --json output and clarifies wrapper watchdog timeout",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-tool-timeout-"));
			tempDirs.push(dir);
			const bin = join(dir, "fake-timeout-browser.mjs");
			writeFileSync(
				bin,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("sleep-long")) {
  setTimeout(() => {}, 5000);
} else {
  console.log(JSON.stringify({
    success: false,
    data: null,
    code: "outcome_unknown",
    error: "Timed out after 30s waiting for daemon response (the command reached the daemon but no response came back; it may or may not have run, so it was not retried)",
  }));
  process.exit(1);
}
`,
			);
			chmodSync(bin, 0o755);
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_BIN: bin,
				PI_AGENT_BROWSER_MODE: "ephemeral",
			});

			const tool = createBrowserTool(createTestEventsPi(), { freshSessions: new Set() }, { env });
			const ctx = await createTestToolContext(dir);

			const jsonErr = await tool.execute(
				"t1",
				{ args: ["--json", "eval", "1+1"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(jsonErr.isError, true);
			const payloadText = getFirstText(jsonErr.content);
			const payload = parseJsonRecord(payloadText.length > 0 ? payloadText : "{}");
			assert.equal(payload.code, "outcome_unknown");
			assert.match(
				typeof payload.error === "string" ? payload.error : "",
				/may or may not have run/u,
			);
			assert.equal(jsonErr.details.errorCode, "outcome_unknown");

			const watchdog = await tool.execute(
				"t2",
				{ args: ["eval", "--timeout", "90000", "sleep-long"], timeoutMs: 120 },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(watchdog.isError, true);
			assert.equal(watchdog.details.timedOut, true);
			const watchdogText = getFirstText(watchdog.content);
			assert.match(watchdogText, /Browser wrapper timed out after 120ms/u);
			assert.match(watchdogText, /may still have run in the daemon/u);

			assert.equal(resolveWatchdogTimeoutMs(undefined, undefined), 60_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 45_000), 60_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 300_000), 315_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 585_000), 600_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 600_000), 615_000);
			assert.equal(resolveWatchdogTimeoutMs(undefined, 700_000), 615_000);
			assert.equal(resolveWatchdogTimeoutMs(25_000, 600_000), 25_000);
			assert.equal(parseArgv(["wait", "90000"]).evalTimeoutMs, 90_000);
			assert.equal(
				resolveWatchdogTimeoutMs(undefined, parseArgv(["wait", "90000"]).evalTimeoutMs),
				105_000,
			);
		},
	);
});
