import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getProjectConfigPath } from "../../extensions/agent-browser/lib/config-layers.js";
import { watcherPid } from "../../extensions/agent-browser/lib/host-watch.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	ensureSharedHost,
	openSharedAuthWindow,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import {
	collectSharedRecordPids,
	isLiveOwnerPid,
	liveLeases,
} from "../../extensions/agent-browser/lib/shared-ownership.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
	type SharedSessionRecord,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { expectRecord, parseJsonRecord } from "../helpers.js";
import {
	createInvariantHarness,
	INVARIANT_BROWSER_ID as browserId,
	INVARIANT_CONFIG as config,
	INVARIANT_ROOT as root,
	INVARIANT_SESSION_NAME as sessionName,
	stateEntry,
} from "../durable-coding-agent-invariants-fixtures.js";

await it("journals only logical changes, rebuilds the selected branch, and saves without touching the browser", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f, { trusted: true });
	await a.emit("session_start", { reason: "new" });
	await a.run(["get", "title"]);
	const state = a.latest();
	assert.equal(state.rootId, root);
	assert.equal(state.sessionNamespace, root);
	assert.deepEqual(state.surfaceGating, { projectTrusted: true, searchVisible: false });
	assert.equal(state.tabMarker?.sessionName, sessionName);
	assert.equal(state.tabMarker.hasAttachedTab, true);
	assert.equal(state.tabMarker.tabCount, 1);
	assert.doesNotMatch(
		JSON.stringify(state),
		/T2|fixture|\.pi-tabs|profileDir|daemonPid|ownerPid|targetId|credentials|socketDir|browserId|"port"/u,
	);
	const count = a.entries.length;
	await a.run(["get", "title"]);
	assert.equal(a.entries.length, count);
	const before = readFileSync(f.marker, "utf8");
	assert.deepEqual(await a.emit("working_session_save", { appendEntry: a.appendEntry }), {});
	assert.equal(a.entries.length, count);
	const b = await harness.worker(f, { append: false, branch: [...a.branch] });
	await b.emit("session_start", { reason: "resume" });
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	assert.equal(b.latest().surfaceGating?.projectTrusted, false);
	b.branch.splice(0, b.branch.length, stateEntry({ ...state, routeGeneration: 17 }));
	await b.emit("session_tree");
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	assert.equal(b.latest().routeGeneration, 17);
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	assert.equal(b.entries.length, 2);
	assert.equal(readFileSync(f.marker, "utf8"), before);
});

await it("reuses only verified live fresh sessions in the original machine and root", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const first = await harness.worker(f);
	const name = await first.fresh();
	const state = first.latest();
	assert.equal(name, state.activeFreshSession);
	assert.ok(typeof name === "string");
	const saved = [...first.branch];
	const second = await harness.worker(f, { branch: [...saved] });
	await second.emit("session_start", { reason: "resume" });
	assert.equal(await second.fresh(), name);
	assert.equal(await second.fresh(), name);
	const moved = await harness.worker(f, {
		branch: [stateEntry({ ...state, lastMachineId: "other" })],
	});
	await moved.emit("session_start", { reason: "resume" });
	assert.notEqual(await moved.fresh(), name);
	rmSync(join(f.cwd, name + ".pid"));
	const closing = await harness.worker(f, { branch: [...saved] });
	await closing.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	await closing.fresh(["close"]);
	assert.equal(closing.latest().activeFreshSession, undefined);
	assert.equal(readFileSync(f.log, "utf8"), before);
	const third = await harness.worker(f, { branch: saved });
	await third.emit("session_start", { reason: "resume" });
	const replacement = await third.fresh();
	assert.notEqual(replacement, name);
	assert.equal(third.latest().activeFreshSession, replacement);
});

await it("does not await readiness at startup, or adopt a predecessor on failed readiness", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const first = await harness.worker(f);
	await first.run(["get", "title"]);
	await first.emit("session_shutdown", { reason: "quit", disposition: "handoff" });
	const before = readFileSync(f.marker, "utf8");
	const gate = Promise.withResolvers<boolean>();
	const next = await harness.worker(f, { ready: gate.promise, branch: first.branch });
	await next.emit("session_start", { reason: "resume", restoredFromWorkingSession: true });
	const result = next.run(["get", "title"]);
	await delay(20);
	assert.equal(readFileSync(f.marker, "utf8"), before);
	gate.resolve(false);
	assert.equal((await result)["isError"], true);
	await next.emit("session_shutdown", { reason: "quit", disposition: "provisional" });
	assert.equal(readFileSync(f.marker, "utf8"), before);
});

for (const { mode, path } of [
	{ mode: "ephemeral", path: "adopt" },
	{ mode: "shared", path: "adopt" },
	{ mode: "shared", path: "release" },
	{ mode: "ephemeral", path: "unready" },
] as const) {
	await it(`transfers ${mode} ownership across launcher PIDs on ${path}`, async (t) => {
		const harness = createInvariantHarness(t);
		const f = await harness.setup();
		f.env["PI_AGENT_BROWSER_MODE"] = mode;
		const previous = await harness.worker(f, {
			ownerPid: path === "unready" ? process.pid : process.ppid,
		});
		await previous.run(["get", "title"]);
		await previous.emit("session_shutdown", { reason: "quit", disposition: "handoff" });
		const next = await harness.worker(f, {
			branch: previous.branch,
			ready: Promise.resolve(path !== "unready"),
		});
		await next.emit("session_start", { reason: "resume", restoredFromWorkingSession: true });
		if (path === "adopt") {
			assert.equal((await next.run(["get", "title"]))["isError"], false);
			assert.deepEqual(readSessionMarker(f.marker)?.owners, [process.pid]);
		}
		await next.emit("session_shutdown", { reason: "quit", disposition: "release" });
		assert.equal(existsSync(f.marker), false);
		assert.equal(existsSync(join(f.cwd, sessionName + ".pid")), false);
		assert.deepEqual(f.cdp.closedTargets, mode === "shared" ? ["T2"] : []);
	});
}

await it("retains managed handoffs across a rejected worker and repeated session starts", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	f.env["PI_AGENT_BROWSER_MODE"] = "ephemeral";
	const first = await harness.worker(f);
	await first.run(["get", "title"]);
	await first.emit("session_shutdown", { reason: "reload" });
	const before = readFileSync(f.marker, "utf8");
	await first.emit("session_shutdown", { reason: "quit" });
	assert.equal(readFileSync(f.marker, "utf8"), before);
	const failed = await harness.worker(f, { ready: Promise.resolve(false) });
	await failed.emit("session_start", { reason: "reload" });
	assert.equal((await failed.run(["get", "title"]))["isError"], true);
	await failed.emit("session_shutdown", { reason: "quit", disposition: "provisional" });
	assert.equal(readFileSync(f.marker, "utf8"), before);
	const next = await harness.worker(f, { ready: Promise.resolve(true), branch: first.branch });
	await next.emit("session_start", { reason: "reload" });
	await next.emit("session_start", { reason: "resume" });
	await next.emit("session_shutdown", { reason: "quit", disposition: "release" });
	assert.equal(existsSync(f.marker), false);
});

await it("fences foreign owners before probing PIDs, including a copied lock with a colliding PID", async (t) => {
	const harness = createInvariantHarness(t);
	const cwd = harness.tempDir();
	const pid = process.pid;
	const machineId = "foreign:linux:x64";
	const record: SharedSessionRecord = {
		daemonOnly: true,
		owners: [pid],
		sharedOwners: [pid],
		sharedClaims: [{ pid, sessionId: root, machineId }],
		leases: [{ id: "foreign", pid, sessionId: root, machineId }],
	};
	const kill = t.mock.method(process, "kill");
	assert.equal(isLiveOwnerPid(record, pid), false);
	assert.deepEqual(liveLeases(record), []);
	assert.deepEqual(collectSharedRecordPids(record), []);
	assert.equal(isLiveOwnerPid({ ...record, machineId, sharedClaims: [], leases: [] }, pid), false);
	const profile = join(cwd, "profile");
	mkdirSync(profile);
	const singleton = join(profile, "SingletonLock");
	symlinkSync(`foreign-host-${pid}`, singleton);
	const lock = join(cwd, "profile.lock");
	mkdirSync(lock);
	writeFileSync(join(lock, "owner-copy"), `${pid}\n\n${machineId}\n`);
	await withProfileLock(
		lock,
		async () => {
			const [file] = readdirSync(lock);
			assert.ok(file !== undefined);
			const lines = readFileSync(join(lock, file), "utf8").trim().split("\n");
			assert.equal(lines.length, 3);
			assert.notEqual(lines[2], machineId);
		},
		AbortSignal.timeout(1200),
	);
	assert.equal(kill.mock.calls.filter((c) => c.arguments[0] === pid).length, 0);
	rmSync(singleton);
	symlinkSync(`${hostname()}-${pid}`, singleton);
	mkdirSync(lock);
	writeFileSync(join(lock, "owner-copy"), `${pid}\n\n${machineId}\n`);
	await assert.rejects(
		withProfileLock(lock, async () => assert.fail("stole a live lock"), AbortSignal.timeout(50)),
		{ name: "TimeoutError" },
	);
	assert.ok(existsSync(join(lock, "owner-copy")));
});

await it("rechecks inconclusive CDP under lock without closing or launching a browser", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	await ensureSharedHost({ ...f, config });
	const calls = readFileSync(f.log, "utf8");
	f.cdp.versionStatus = 503;
	await assert.rejects(ensureSharedHost({ ...f, config }), /CDP.*retry/iu);
	assert.equal(readFileSync(f.log, "utf8"), calls);
	f.cdp.versionStatus = 200;
	assert.equal((await ensureSharedHost({ ...f, config })).port, f.cdp.port);
});

await it("adopts handoffs per instance and ignores duplicate predecessor shutdown under the same PID", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
	await a.run(["get", "title"]);
	const original = readSessionMarker(f.marker)?.sharedClaims?.[0];
	assert.ok(original?.instanceId !== undefined && original.machineId !== undefined);
	const sibling = await harness.worker(f);
	await sibling.run(["get", "title"]);
	await a.emit("session_shutdown", { reason: "reload" });
	await sibling.run(["get", "title"]);
	assert.equal(readSessionMarker(f.marker)?.sharedClaims?.length, 2);
	await sibling.emit("session_shutdown", { reason: "quit" });
	assert.equal(readSessionMarker(f.marker)?.sharedClaims?.[0]?.handoff, true);
	await a.emit("session_shutdown", { reason: "quit" });
	assert.equal(readSessionMarker(f.marker)?.sharedClaims?.[0]?.handoff, true);
	assert.deepEqual(f.cdp.closedTargets, []);
	const b = await harness.worker(f, { ready: Promise.resolve(true) });
	await b.emit("session_start", { reason: "reload" });
	await b.run(["get", "title"]);
	const adopted = readSessionMarker(f.marker)?.sharedClaims;
	assert.equal(adopted?.length, 1);
	assert.notEqual(adopted[0]?.instanceId, original.instanceId);
	await a.emit("session_shutdown", { reason: "quit" });
	assert.deepEqual(readSessionMarker(f.marker)?.sharedClaims, adopted);
	assert.deepEqual(f.cdp.closedTargets, []);
	await b.emit("session_shutdown", { reason: "quit" });
	assert.deepEqual(f.cdp.closedTargets, ["T2"]);
});

await it("never closes a delegated host by name alone from another profile root", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const host = await ensureSharedHost({ ...f, config });
	const delegated = parseJsonRecord(readFileSync(join(f.profileDir, ".pi-delegated.json"), "utf8"));
	writeFileSync(join(f.cwd, host.hostSession + ".pid"), String(f.env["FAKE_DAEMON_PID"]));
	const other = harness.tempDir();
	const env = { ...f.env, PI_AGENT_BROWSER_PROFILE_ROOT: other };
	const before = readFileSync(f.log, "utf8");
	await stopSharedHost({ config, cwd: f.cwd, env });
	const target = join(other, "profile");
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, ".pi-delegated.json"), JSON.stringify(delegated));
	await stopSharedHost({ config, cwd: f.cwd, env });
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(delegated["profileDir"], f.profileDir);
});

await it("ignores whitespace-only profile overrides and keeps the selected shared profile and fresh session across temporary routes", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
	await a.named("   ");
	assert.equal(a.latest().profile, undefined);
	assert.equal(existsSync(join(f.cwd, "profiles", "default")), false);
	await a.named("work");
	const fresh = await a.fresh();
	assert.equal(a.latest().mode, "shared");
	assert.equal(a.latest().profile, "work");
	const b = await harness.worker(f, { branch: a.branch });
	await b.emit("session_start", { reason: "resume" });
	assert.equal((await b.run(["--headed", "get", "title"]))["isError"], false);
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	const latest = expectRecord(expectRecord(a.branch.at(-1))["data"]);
	assert.equal(latest["activeFreshSession"], fresh);
	assert.equal(latest["profile"], "work");
	assert.equal(await b.fresh(), fresh);
});

await it("restores a named shared profile ahead of the destination default until explicitly changed", async (t) => {
	const harness = createInvariantHarness(t);
	const source = await harness.setup();
	const a = await harness.worker(source);
	await a.named("work");
	const state = a.latest();
	assert.equal(state.profile, "work");
	const dest = await harness.setup();
	dest.env["PI_AGENT_BROWSER_GLOBAL_CONFIG"] = join(dest.cwd, "config.json");
	writeFileSync(
		dest.env["PI_AGENT_BROWSER_GLOBAL_CONFIG"],
		JSON.stringify({ browser: { sharedProfile: "destination" } }),
	);
	const b = await harness.worker(dest, {
		branch: [stateEntry({ ...state, lastMachineId: "foreign" })],
	});
	await b.emit("session_start", { reason: "resume" });
	assert.equal((await b.run(["get", "title"]))["isError"], false);
	assert.equal(b.latest().profile, "work");
	const workMarker = sessionPath(buildRootSessionName(root, "work"), dest.cwd, dest.env);
	const record = readSessionMarker(workMarker);
	assert.ok(record?.port !== undefined);
	assert.equal(record.profileDir, join(dest.cwd, "profiles", "work"));
	assert.equal(existsSync(join(dest.cwd, "profiles", "destination")), false);
	await b.named("personal");
	assert.equal(b.latest().profile, "personal");
	const personalMarker = sessionPath(buildRootSessionName(root, "personal"), dest.cwd, dest.env);
	assert.ok(readSessionMarker(workMarker)?.port !== undefined);
	assert.ok(readSessionMarker(personalMarker)?.port !== undefined);
	await b.emit("session_shutdown", { reason: "quit" });
	assert.equal(existsSync(workMarker), false);
	assert.equal(existsSync(personalMarker), false);
});

await it("fails closed when browser-auth cwd is deleted and honors change_dir without trusting it", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const writeUntrusted = (dir: string) => {
		const path = getProjectConfigPath(dir);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ browser: { sharedProfile: "not-trusted" } }));
	};
	const fallback = harness.tempDir();
	writeUntrusted(fallback);
	const a = await harness.worker(f, { trusted: true });
	const gone = harness.tempDir();
	rmSync(gone, { recursive: true });
	t.mock.method(process, "cwd", () => fallback);
	const auth = async (cwd: string) => {
		const notices: Array<{ message: string; level: string }> = [];
		await a.invoke("browser-auth", "--headless", {
			cwd,
			sessionManager: a.ctx.sessionManager,
			isProjectTrusted: () => true,
			ui: {
				notify: (message: string, level: string) => {
					notices.push({ message, level });
				},
			},
		});
		return notices;
	};

	const [initialNotice, ...initialExtra] = await auth(gone);
	assert.equal(existsSync(join(f.profileDir, ".pi-delegated.json")), false);
	assert.equal(existsSync(join(f.cwd, "profiles", "not-trusted")), false);
	assert.equal(initialExtra.length, 0);
	assert.ok(initialNotice);
	assert.equal(initialNotice.level, "error");
	assert.match(initialNotice.message, /Execution directory does not exist/u);

	const movedDir = harness.tempDir();
	writeUntrusted(movedDir);
	let executionCwd = movedDir;
	a.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
		expectRecord(request)["result"] = { cwd: executionCwd };
	});
	assert.equal((await auth(f.cwd))[0]?.level, "info");
	assert.ok(existsSync(join(f.profileDir, ".pi-delegated.json")));
	assert.equal(existsSync(join(f.cwd, "profiles", "not-trusted")), false);

	executionCwd = gone;
	const [goneNotice] = await auth(f.cwd);
	assert.ok(goneNotice);
	assert.equal(goneNotice.level, "error");
	assert.match(goneNotice.message, /Execution directory does not exist/u);
});

await it("guards session_shutdown ui.notify with ctx.hasUI for headless/RPC runs", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
	await a.run(["get", "title"]);
	const failBin = join(f.cwd, "fail-close-bin");
	writeFileSync(failBin, "#!/usr/bin/env node\nconsole.error('close failed'); process.exit(1);\n", {
		mode: 0o755,
	});
	f.env["PI_AGENT_BROWSER_BIN"] = failBin;
	let notifyCalls = 0;
	Object.defineProperties(a.ctx, {
		hasUI: { value: false, configurable: true },
		ui: {
			value: {
				notify: () => {
					notifyCalls += 1;
					throw new Error("notify must not be called when hasUI is false");
				},
			},
			configurable: true,
		},
	});
	await a.emit("session_shutdown", { reason: "quit" });
	assert.equal(notifyCalls, 0);
});

await it("serializes peer pin publication with the final target close decision", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const base = { browserId, port: f.cdp.port, profileDir: f.profileDir };
	mkdirSync(dirname(f.marker), { recursive: true });
	writeSessionMarker(f.marker, { ...base, owners: [], ownedTargetIds: ["pinned"] });
	let releasing: Promise<unknown> | undefined;
	await withProfileLock(f.profileDir + ".lock", async () => {
		releasing = closeSharedAttachedSession({ ...f, sessionName });
		const signal = AbortSignal.timeout(2000);
		while (!existsSync(f.marker + ".lock")) {
			await delay(1, undefined, { signal });
		}
		await delay(30);
		assert.deepEqual(f.cdp.closedTargets, []);
		writeSessionMarker(sessionPath("peer", f.cwd, f.env), {
			...base,
			owners: [process.pid],
			targetId: "pinned",
		});
	});
	await releasing;
	assert.ok(!existsSync(f.marker));
	assert.deepEqual(f.cdp.closedTargets, []);
});

for (const operation of ["close", "reap"]) {
	await it(
		"protects both pinned and owned targets held by another root on " + operation,
		async (t) => {
			const harness = createInvariantHarness(t);
			const f = await harness.setup();
			const base = { browserId, port: f.cdp.port, profileDir: f.profileDir };
			mkdirSync(dirname(f.marker), { recursive: true });
			writeSessionMarker(f.marker, {
				...base,
				owners: [],
				ownedTargetIds: ["private", "owned", "pinned"],
			});
			writeSessionMarker(sessionPath("peer", f.cwd, f.env), {
				...base,
				owners: [process.pid],
				targetId: "pinned",
				ownedTargetIds: ["owned"],
			});
			await closeSharedAttachedSession({
				...f,
				sessionName: operation === "close" ? sessionName : "missing",
			});
			assert.deepEqual(f.cdp.closedTargets, ["private"]);
			assert.equal(existsSync(f.marker), false);
		},
	);
}

await it(
	"keeps direct browser-auth headless hosts unwatched and blocks relaunch while DevToolsActivePort is missing",
	{ skip: process.platform === "win32" },
	async (t) => {
		const harness = createInvariantHarness(t);
		const f = await harness.setup();
		const executablePath = join(f.cwd, "chrome");
		writeFileSync(
			executablePath,
			`#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(join(f.profileDir, "DevToolsActivePort"))},"${f.cdp.port}\\n${browserId}\\n");
setInterval(()=>{},10000);`,
			{ mode: 0o755 },
		);
		const options = {
			cwd: f.cwd,
			env: f.env,
			config: { ...config, idleTimeoutMs: 0, executablePath },
		};
		try {
			await openSharedAuthWindow({ ...options, headless: true });
			assert.equal(watcherPid(f.profileDir), undefined);
			const port = join(f.profileDir, "DevToolsActivePort");
			const original = readFileSync(port, "utf8");
			try {
				for (const content of ["12", undefined]) {
					if (content === undefined) {
						rmSync(port);
					} else {
						writeFileSync(port, content);
					}
					await assert.rejects(ensureSharedHost(options), /CDP.*retry/iu);
				}
			} finally {
				writeFileSync(port, original);
			}
		} finally {
			await stopSharedHost(options);
		}
	},
);

await it("scopes trusted project config to canonical launch cwd, not change_dir destinations", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	delete f.env["PI_AGENT_BROWSER_MODE"];
	const other = harness.tempDir();
	const alias = join(f.cwd, "alias");
	symlinkSync(f.cwd, alias, "dir");
	for (const cwd of [f.cwd, other]) {
		const path = getProjectConfigPath(cwd);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ browser: { mode: "ephemeral" } }));
	}
	const a = await harness.worker(f, { trusted: true });
	let cwd = alias;
	// Native selection takes precedence over the optional extension event on Fitch Pi.
	if ("executionCwd" in a.ctx) {
		Object.defineProperty(a.ctx, "executionCwd", { get: () => cwd });
	}
	a.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
		expectRecord(request)["result"] = { cwd };
	});
	const mode = async () => expectRecord((await a.run(["get", "title"]))["details"])["mode"];
	assert.equal(await mode(), "ephemeral");
	cwd = other;
	assert.equal(await mode(), "shared");
	assert.equal(a.latest().surfaceGating?.projectTrusted, false);
});
