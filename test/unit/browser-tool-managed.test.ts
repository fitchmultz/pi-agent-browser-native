import assert from "node:assert/strict";
import { once } from "node:events";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdtempDisposableSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import {
	initRuntime,
	runManaged,
	shutdownManaged,
} from "../../extensions/agent-browser/lib/managed-sessions.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import {
	buildFreshSessionName,
	daemonInventory,
} from "../../extensions/agent-browser/lib/session.js";
import { maybeStopUnusedSharedHost } from "../../extensions/agent-browser/lib/shared-reap.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestExtensionContext,
	createTestExtensionHarness,
	createTestToolContext,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker, FAKE_DAEMON } from "../shared-fixtures.js";

async function managedFixture(t: TestContext) {
	const temp = mkdtempDisposableSync(join(tmpdir(), "piab-managed-"));
	const dir = temp.path;
	const fixtures = createSharedFixtureTracker();
	t.after(async () => {
		await fixtures.cleanup();
		temp.remove();
	});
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
const sessionIdx=args.indexOf("--session");
const name=sessionIdx < 0 ? undefined : args[sessionIdx+1];
const config=args.includes("--config")?JSON.parse(fs.readFileSync(args[args.indexOf("--config")+1])):{};
const ns=args.includes("--namespace")?args[args.indexOf("--namespace")+1]:process.env.AGENT_BROWSER_NAMESPACE??config.namespace;
const base=process.env.AGENT_BROWSER_SOCKET_DIR;
const inventory=ns?path.join(base,"namespaces",ns,"run"):base;
fs.mkdirSync(inventory,{recursive:true});
if (name !== undefined) {
 const pidFile=path.join(inventory,name+".pid");
 if(!close || process.env.FAIL)fs.writeFileSync(pidFile,process.env.FAKE_DAEMON_PID);
 else fs.rmSync(pidFile,{force:true});
 // agent-browser keeps the binding after daemon close.
 if(args.includes("get"))fs.writeFileSync(path.join(inventory,name+".target"),JSON.stringify({targetId:process.env.FAKE_DAEMON_PID,url:"",pinned:false}));
} else if (close && args.includes("--all")) {
 for (const file of fs.readdirSync(inventory)) {
  if (file.endsWith(".pid")) fs.rmSync(path.join(inventory, file));
 }
}
fs.appendFileSync(log,JSON.stringify({name,close,namespace:process.env.AGENT_BROWSER_NAMESPACE,dir:process.env.AGENT_BROWSER_SOCKET_DIR})+"\\n");
if (process.env.OVERLAP) {
 const wait = new Int32Array(new SharedArrayBuffer(4));
 while (fs.readFileSync(log,"utf8").trim().split("\\n").length < 2) {
  Atomics.wait(wait, 0, 0, 10);
 }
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
		const runtime = initRuntime({});
		const tool = createBrowserTool(createTestEventsPi(), runtime, { env });
		const run = (args: string[], fresh = false, signal?: AbortSignal, timeoutMs?: number) =>
			tool.execute(
				"managed",
				{
					args,
					...(timeoutMs === undefined ? {} : { timeoutMs }),
					...(fresh ? { sessionMode: "fresh" } : {}),
				},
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
	return { dir, root, worker, calls, env, bin, fixtures };
}

function trackSpawnLock(t: TestContext, base: string): () => void {
	const path = `${base}.lock`;
	// Keep the original inode open, as an agent-browser command waiting for the lock would.
	const fd = openSync(path, "wx", 0o600);
	t.after(() => closeSync(fd));
	return () => assert.equal(statSync(path, { throwIfNoEntry: false })?.ino, fstatSync(fd).ino);
}

await describe("managed daemon ownership", { skip: process.platform === "win32" }, async () => {
	for (const operation of ["close", "shutdown", "reap"]) {
		await it(`clears retired fresh files but preserves the spawn lock on ${operation} in the original namespace`, async (t) => {
			const { worker, env, dir } = await managedFixture(t);
			const { run, quit, runtime } = worker();
			env["AGENT_BROWSER_NAMESPACE"] = "isolated";
			const started = await run(["get", "title"], true);
			assert.equal(started.isError, false, getFirstText(started.content));
			const [name] = runtime.activeFreshSessions.values();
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
				env["AGENT_BROWSER_NAMESPACE"] = "other";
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
		});
	}

	await it("leaves an aged explicit session with a fresh-looking name alone", async (t) => {
		const { worker, dir, env } = await managedFixture(t);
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

	for (const replacement of ["live", "closed"]) {
		await it(`retires a crashed fresh daemon without deleting the ${replacement} replacement's binding`, async (t) => {
			const { worker, dir, env, calls, bin, fixtures } = await managedFixture(t);
			const { run, runtime, quit } = worker();
			const reap = () => maybeStopUnusedSharedHost({ cwd: dir, env });
			assert.equal((await run(["get", "title"], true)).isError, false);
			const [name] = runtime.activeFreshSessions.values();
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
			assert.equal(runtime.activeFreshSessions.size, 0);
			assert.equal(existsSync(marker), false);
			writeSessionMarker(marker, {
				daemonOnly: true,
				fresh: "pendingCleanup",
				owners: [],
				sessionName: name,
				socketDir: join(dir, "run"),
				namespace: "",
			});

			env["FAKE_DAEMON_PID"] = String(await fixtures.spawnFakeDaemonProcess(bin));
			assert.equal((await run(["--session", name, "get", "title"])).isError, false);
			if (replacement === "closed") {
				assert.equal((await run(["--session", name, "close"])).isError, false);
			}
			await reap();
			const binding = parseJsonRecord(readFileSync(base + ".target", "utf8"));
			assert.equal(binding["targetId"], env["FAKE_DAEMON_PID"]);
			assert.equal(existsSync(marker), false);
			assert.equal(calls().length, replacement === "live" ? 2 : 3);
			assertSameLock();
		});
	}

	await it("leaves native files in place when a transport or restart is still present", async (t) => {
		const { worker, dir, env } = await managedFixture(t);
		const { run, runtime } = worker();
		for (const suffix of [".sock", ".port", ".restart"]) {
			await run(["get", "title"], true);
			const [name] = runtime.activeFreshSessions.values();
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
		await it(`retains the ${mode} root across a child exit and ${reason}, then closes on replacement quit`, async (t) => {
			const { worker, env, calls } = await managedFixture(t);
			env["PI_AGENT_BROWSER_MODE"] = mode;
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
			assert.equal(calls()[2]?.["close"], true);
			assert.equal(calls()[2]?.["name"], calls()[0]?.["name"]);
		});
	}

	await it("retains unverifiable leases and discards dead fresh, bypass and root leases without dispatching close", async (t) => {
		const { worker, calls, dir, env } = await managedFixture(t);
		const { run, runtime, quit } = worker();
		await run(["get", "title"], true);
		await run(["get", "title"]);
		await run(["--headed", "get", "title"]);
		const paths = [...runtime.managed.keys()];
		assert.equal(paths.length, 3);
		if (process.platform === "darwin") {
			const previous = env["PATH"];
			env["PATH"] = dir;
			assert.equal((await quit()).length, 3);
			assert.equal(runtime.managed.size, 3);
			assert.ok(paths.every((path) => existsSync(path)));
			env["PATH"] = previous;
		}
		rmSync(join(dir, "run"), { recursive: true });
		env["AGENT_BROWSER_CONFIRM_ACTIONS"] = "close";
		assert.deepEqual(await quit(), []);
		assert.equal(calls().length, 3);
		assert.equal(runtime.managed.size, 0);
		assert.ok(paths.every((path) => !existsSync(path)));
	});

	await it("does not let an older close discard a concurrent reopen", async (t) => {
		const { worker, env, dir, root, calls } = await managedFixture(t);
		const { quit, runtime } = worker();
		const name = buildFreshSessionName(root);
		const request = {
			runtime,
			env,
			inventory: daemonInventory(dir, env),
			sessionName: name,
			root,
			sessionId: root,
			ownerPid: process.pid,
			freshKey: "fresh",
			isClose: false,
		};
		const native = async (...args: string[]) => ({
			proc: await runAgentBrowser({
				args: ["--session", name, ...args],
				cwd: dir,
				env,
				timeoutMs: 5000,
			}),
		});
		assert.equal((await runManaged(request, () => native("get", "title"))).proc.exitCode, 0);
		const closeReady = Promise.withResolvers<undefined>();
		const releaseClose = Promise.withResolvers<undefined>();
		const closing = runManaged({ ...request, isClose: true }, async () => {
			closeReady.resolve(undefined);
			await releaseClose.promise;
			return native("close");
		});
		await Promise.race([closeReady.promise, closing]);
		const reopening = runManaged(request, () => native("open", "about:blank"));
		releaseClose.resolve(undefined);
		const results = await Promise.all([closing, reopening]);
		assert.ok(results.every(({ proc }) => proc.exitCode === 0));
		// The delayed close must not unlink the binding the queued reopen needs.
		assert.ok(existsSync(join(dir, "run", `${name}.target`)));
		assert.deepEqual(await quit(), []);
		assert.deepEqual(
			calls().map((call) => call["close"]),
			[false, true, false, true],
		);
		assert.equal(new Set(calls().map((call) => call["name"])).size, 1);
	});

	await it("adopts failed reload cleanup for both bypass and fresh sessions in the replacement instance", async (t) => {
		const { worker, env, calls } = await managedFixture(t);
		const old = worker();
		await old.run(["--headed", "get", "title"]);
		await old.run(["get", "title"], true);
		const paths = [...old.runtime.managed.keys()];
		env["FAIL"] = "exit";
		assert.equal((await old.quit("reload")).length, 2);
		assert.ok(paths.every((path) => existsSync(path)));
		delete env["FAIL"];
		assert.deepEqual(await worker().quit(), []);
		assert.equal(calls().filter((call) => call["close"] === true).length, 4);
		assert.ok(paths.every((path) => !existsSync(path)));
	});

	await it("retains a plain-text close confirmation until the daemon really closes", async (t) => {
		const { worker, env, calls } = await managedFixture(t);
		const { run, runtime, quit } = worker();
		await run(["get", "title"], true);
		env["FAIL"] = "plain";
		const parked = await run(["--json", "false", "close"], true);
		assert.match(getFirstText(parked.content), /Confirmation required:/u);
		assert.equal(runtime.activeFreshSessions.size, 1);
		delete env["FAIL"];
		await quit();
		assert.equal(calls().length, 3);
	});

	await it("reuses a fresh browser for reads and rotates its session after close", async (t) => {
		const { worker, calls } = await managedFixture(t);
		const { run } = worker();
		const opened = await run(["open", "about:blank"], true);
		const read = await run(["read", "https://example.com/docs"], true);
		const closed = await run(["close"], true);
		const reopened = await run(["open", "about:blank"], true);
		assert.ok([opened, read, closed, reopened].every((result) => result.isError === false));
		assert.match(opened.details.session ?? "", /^pi-fresh-[0-9a-f]{8}-[0-9a-f]{8}$/u);
		assert.equal(read.details.session, opened.details.session);
		assert.equal(closed.details.session, opened.details.session);
		assert.notEqual(reopened.details.session, opened.details.session);
		assert.equal((await run(["close", "--all"], true)).isError, false);
		assert.equal(calls().at(-1)?.["name"], undefined);
		const afterCloseAll = await run(["get", "title"], true);
		assert.equal(afterCloseAll.isError, false);
		assert.notEqual(afterCloseAll.details.session, reopened.details.session);
	});

	await it("resolves --config namespace relative to the launching cwd and honors explicit overrides", async (t) => {
		const { worker, env, dir, calls } = await managedFixture(t);
		writeFileSync(join(dir, "other.json"), JSON.stringify({ namespace: "configured" }));
		const { run, quit } = worker();
		const missing = await run(["--config", "missing.json", "get", "title"]);
		assert.equal(missing.isError, true);
		assert.match(getFirstText(missing.content), /config not found: .*missing\.json/u);
		const command = ["--config", "other.json", "get", "title"];
		await run(command, true);
		env["AGENT_BROWSER_NAMESPACE"] = "environment";
		await run(command, true);
		await run(["--namespace", "argument", ...command], true);
		env["AGENT_BROWSER_NAMESPACE"] = "replacement";
		await quit();
		assert.deepEqual(
			calls()
				.filter((call) => call["close"] === true)
				.map((call) => String(call["namespace"]))
				.sort((a, b) => a.localeCompare(b)),
			["argument", "configured", "environment"],
		);
	});
	await it("keeps fresh sessions isolated by namespace and shuts down direct modes in their original inventory", async (t) => {
		const { worker, env, calls, dir } = await managedFixture(t);
		const { run, quit, runtime } = worker();
		for (const namespace of ["first", "second", "first"]) {
			await run(["--namespace", namespace, "open", "about:blank"], true);
		}
		const [a, b, c] = calls();
		assert.ok(a && b && c);
		assert.notEqual(a["name"], b["name"]);
		assert.equal(a["name"], c["name"]);
		for (const mode of ["ephemeral", "profile", "auto-connect"]) {
			env["PI_AGENT_BROWSER_MODE"] = mode;
			env["AGENT_BROWSER_NAMESPACE"] = mode;
			assert.equal((await run(["get", "title"])).isError, false);
		}
		await run(["--session", "user", "get", "title"]);
		env["AGENT_BROWSER_NAMESPACE"] = "other";
		env["AGENT_BROWSER_SOCKET_DIR"] = "elsewhere";
		assert.deepEqual(await quit(), []);
		const closes = calls().filter((call) => call["close"] === true);
		assert.deepEqual(
			closes
				.map((call) => String(call["namespace"]))
				.sort((left, right) => left.localeCompare(right)),
			["auto-connect", "ephemeral", "first", "profile", "second"],
		);
		assert.ok(closes.every((call) => call["dir"] === join(dir, "run") && call["name"] !== "user"));
		assert.equal(runtime.managed.size, 0);
	});

	await it("retains ownership on failed, interrupted, timed out, missing and approval-pending closes and retries shutdown", async (t) => {
		const { env, worker, bin } = await managedFixture(t);
		const { run, quit, runtime } = worker();
		await run(["open", "about:blank"], true);
		const [name] = runtime.activeFreshSessions.values();
		for (const fail of ["exit", "abort", "missing", "hang", "confirm"]) {
			env["FAIL"] = fail;
			env["PI_AGENT_BROWSER_BIN"] = fail === "missing" ? bin + "-missing" : bin;
			const result = await run(
				["close"],
				true,
				fail === "abort" ? AbortSignal.abort() : undefined,
				fail === "hang" ? 2000 : undefined,
			);
			if (fail === "hang") {
				assert.equal(result.details.timedOut, true);
			}
			if (fail === "abort") {
				assert.equal(result.details.aborted, true);
			}
			assert.deepEqual([...runtime.activeFreshSessions.values()], [name]);
		}
		await run(["--headed", "close"]);
		await run(["close"]);
		assert.equal(runtime.managed.size, 3);
		assert.equal((await quit()).length, 3);
		assert.equal(runtime.managed.size, 3);
		delete env["FAIL"];
		assert.deepEqual(await quit(), []);
		assert.equal(runtime.managed.size, 0);
	});

	await it("lets simultaneous bypass calls enter the CLI together and releases only the final instance", async (t) => {
		const { worker, calls, env } = await managedFixture(t);
		const first = worker(),
			second = worker();
		const args = ["--namespace", "browser", "get", "title"];
		env["OVERLAP"] = "1";
		const results = await Promise.all([
			first.run(args, false, undefined, 6000),
			second.run(args, false, undefined, 6000),
		]);
		assert.ok(results.every((result) => result.isError === false));
		delete env["OVERLAP"];
		await first.quit();
		assert.equal(calls().length, 2);
		await second.quit();
		assert.equal(calls().length, 3);
		assert.equal(calls()[2]?.["close"], true);
		assert.equal(calls()[2]?.["namespace"], "browser");
	});

	for (const disposition of ["handoff", "provisional"] as const) {
		await it(`releases a ${disposition} bypass lease on replacement quit without another command`, async (t) => {
			const { worker, calls, env, dir, root } = await managedFixture(t);
			const first = worker();
			const started = await first.run(["--headed", "get", "title"]);
			assert.equal(started.isError, false, getFirstText(started.content));
			assert.deepEqual(await first.quit(disposition), []);
			assert.equal(calls().length, 1);
			const harness = createTestExtensionHarness();
			agentBrowserExtension(harness.pi, { env });
			const shutdown = harness.shutdownHandlers[0];
			assert.ok(shutdown);
			const replacement = await createTestExtensionContext(dir, root, process.pid);
			await shutdown({ type: "session_shutdown", reason: "quit" }, replacement);
			assert.equal(calls().length, 2);
			assert.equal(calls()[1]?.["close"], true);
			assert.equal(calls()[1]?.["name"], calls()[0]?.["name"]);
		});
	}
});
