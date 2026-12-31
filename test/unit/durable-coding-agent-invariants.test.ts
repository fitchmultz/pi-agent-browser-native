import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { getProjectConfigPath } from "../../extensions/agent-browser/lib/config-layers.js";
import { watcherPid } from "../../extensions/agent-browser/lib/host-watch.js";
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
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
import {
	createInitialLogicalState,
	LOGICAL_STATE_CUSTOM_TYPE,
	parseLogicalState,
} from "../../src/portable/logical-state.js";
import { parseArgv } from "../../src/portable/argv.js";
import { logicalMarker } from "../../src/env/browser-session.js";
import type { Marker, Pending } from "../../src/env/markers.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());
const root = "durable-session";
const sessionName = buildRootSessionName(root);
const browserId = "/devtools/browser/fixture";
const config = { mode: "shared" as const, idleTimeoutMs: 1000 };

await it("a fresh route records expiry for a matching slot from a different session", () => {
	const pending: Pending = { id: "approval", action: "click", machineId: "fixture" };
	const initial = createInitialLogicalState({ sessionNamespace: root, rootId: sessionName });
	const marker: Marker = {
		machineId: "fixture",
		rootId: initial.rootId,
		sessionName: "pi-fresh-fixture",
		ownerInstanceId: "worker",
		leases: [],
		ownedTargetIds: [],
		pendingApproval: pending,
	};
	const result = {
		marker,
		previousApproval: pending,
		proc: { stdout: "", stderr: "", timedOut: false, aborted: false, exitCode: 0 },
	};
	const parsed = parseArgv(["get", "title"]);
	assert.deepEqual(logicalMarker(result, { ...initial, approval: pending }, parsed, false), {
		expiredApprovalId: pending.id,
	});
	assert.deepEqual(
		logicalMarker(
			result,
			{
				...initial,
				approval: { ...pending, sessionName: marker.sessionName },
			},
			parsed,
			false,
		),
		{},
	);
});

function tempDir() {
	const cwd = mkdtempSync(join(tmpdir(), "piab-invariants-"));
	fixtures.tempDirs.push(cwd);
	return cwd;
}

async function setup() {
	const cwd = tempDir();
	const cdp = await fixtures.startMockCdpServer();
	const log = join(cwd, "calls.jsonl");
	const daemon = await fixtures.fakeRootEnv(cwd, log, cdp.port);
	const env = createIsolatedTestEnv({
		...daemon,
		HOME: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
		AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing"),
		PI_AGENT_BROWSER_MODE: "shared",
	});
	const marker = sessionPath(sessionName, cwd, env);
	return {
		cwd,
		env,
		cdp,
		log,
		marker,
		bin: daemon.PI_AGENT_BROWSER_BIN,
		profileDir: join(cwd, "profile"),
	};
}

async function worker(
	{ cwd, env }: Pick<Awaited<ReturnType<typeof setup>>, "cwd" | "env">,
	options: {
		append?: boolean;
		ready?: Promise<boolean>;
		ownerPid?: number;
		trusted?: boolean;
		branch?: unknown[];
	} = {},
) {
	const ctx = await createTestToolContext(cwd, root);
	const branch = options.branch ?? [];
	const entries: unknown[] = [];
	const appendEntry = (customType: string, data: unknown) => {
		assert.equal(customType, LOGICAL_STATE_CUSTOM_TYPE);
		entries.push(data);
		branch.push({ type: "custom", customType, data });
	};
	Object.defineProperties(ctx, {
		managedHost: {
			value: { owner: { pid: options.ownerPid ?? process.pid }, ready: options.ready },
		},
		isProjectTrusted: { value: () => options.trusted === true },
	});
	Object.defineProperty(ctx.sessionManager, "getBranch", { value: () => branch });
	const handlers = new Map<string, unknown>();
	const { events } = createTestEventsPi();
	agentBrowserExtension(
		{
			events,
			...(options.append === false ? {} : { appendEntry }),
			on(event: string, handler: unknown) {
				handlers.set(event, handler);
				return () => undefined;
			},
			registerTool(tool) {
				handlers.set(tool.name, tool.execute.bind(tool));
			},
			registerCommand(name, command) {
				handlers.set(name, command.handler);
			},
		},
		{ env },
	);
	const invoke = async (name: string, ...args: unknown[]): Promise<unknown> => {
		const fn = handlers.get(name);
		assert.ok(typeof fn === "function", "Missing handler: " + name);
		return await Reflect.apply(fn, undefined, args);
	};
	const emit = (type: string, event: Record<string, unknown> = {}) =>
		invoke(type, { type, ...event }, ctx);
	const run = async (args: string[], signal?: AbortSignal) =>
		expectRecord(await invoke("agent_browser", "id", { args }, signal, undefined, ctx));
	const named = async (profile: string) => {
		const result = expectRecord(
			await invoke(
				"agent_browser",
				"named",
				{ args: ["get", "title"], profile },
				undefined,
				undefined,
				ctx,
			),
		);
		assert.equal(result["isError"], false);
	};
	const fresh = async (args = ["get", "title"]) => {
		const result = expectRecord(
			await invoke(
				"agent_browser",
				"fresh",
				{ sessionMode: "fresh", args },
				undefined,
				undefined,
				ctx,
			),
		);
		assert.equal(result["isError"], false);
		return expectRecord(result["details"])["session"];
	};
	const latest = () => {
		const value = entries.at(-1);
		const state = parseLogicalState(value);
		assert.ok(state);
		assert.deepEqual(state, value);
		return state;
	};
	return { ctx, branch, entries, emit, run, fresh, named, invoke, latest, appendEntry, events };
}

await it("journals only logical changes, rebuilds the selected branch, and saves without touching the browser", async () => {
	const f = await setup();
	const a = await worker(f, { trusted: true });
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
	const b = await worker(f, { append: false, branch: [...a.branch] });
	await b.emit("session_start", { reason: "resume" });
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	assert.equal(b.latest().surfaceGating?.projectTrusted, false);
	b.branch.splice(0, b.branch.length, {
		type: "custom",
		customType: LOGICAL_STATE_CUSTOM_TYPE,
		data: { ...state, routeGeneration: 17 },
	});
	await b.emit("session_tree");
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	assert.equal(b.latest().routeGeneration, 17);
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	assert.equal(b.entries.length, 2);
	assert.equal(readFileSync(f.marker, "utf8"), before);
});

for (const mode of ["shared", "fresh"]) {
	await it(`round-trips a published ${mode} approval using the extension's supplied machine ID`, async () => {
		const f = await setup();
		const machineId = `${getLocalMachineId()}:extension`;
		f.env["PI_AGENT_BROWSER_MACHINE_ID"] = machineId;
		const first = await worker(f);
		const args = ["--confirm-actions", "read", "read", "https://example.org"];
		const fresh = mode === "fresh" ? await first.fresh(args) : undefined;
		if (mode === "shared") {
			assert.equal((await first.run(args))["isError"], false);
		}
		const published = first.latest();
		assert.equal(published.lastMachineId, machineId);
		assert.ok(published.approval);
		assert.equal(published.approval.machineId, machineId);
		assert.equal(published.approval.action, "read");
		assert.equal(published.approval.sessionName, fresh);

		const next = await worker(f, { branch: [...first.branch], trusted: true });
		await next.emit("session_start", { reason: "resume" });
		await next.emit("working_session_save", { appendEntry: next.appendEntry });
		const restored = next.latest();
		assert.deepEqual(restored.approval, published.approval);
		assert.equal(restored.expiredApprovalId, undefined);
		assert.equal(restored.lastMachineId, machineId);
	});
}

await it("reuses only verified live fresh sessions in the original machine and root", async () => {
	const f = await setup();
	const first = await worker(f);
	const name = await first.fresh();
	const state = first.latest();
	assert.equal(name, state.activeFreshSession);
	assert.ok(typeof name === "string");
	const saved = [...first.branch];
	const second = await worker(f, { branch: [...saved] });
	await second.emit("session_start", { reason: "resume" });
	assert.equal(await second.fresh(), name);
	assert.equal(await second.fresh(), name);
	const moved = await worker(f, {
		branch: [
			{
				type: "custom",
				customType: LOGICAL_STATE_CUSTOM_TYPE,
				data: { ...state, lastMachineId: "other" },
			},
		],
	});
	await moved.emit("session_start", { reason: "resume" });
	assert.notEqual(await moved.fresh(), name);
	rmSync(join(f.cwd, name + ".pid"));
	const closing = await worker(f, { branch: [...saved] });
	await closing.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	await closing.fresh(["close"]);
	assert.equal(closing.latest().activeFreshSession, undefined);
	assert.equal(readFileSync(f.log, "utf8"), before);
	const third = await worker(f, { branch: saved });
	await third.emit("session_start", { reason: "resume" });
	const replacement = await third.fresh();
	assert.notEqual(replacement, name);
	assert.equal(third.latest().activeFreshSession, replacement);
});

await it("does not await readiness at startup, or adopt a predecessor on failed readiness", async () => {
	const f = await setup();
	const first = await worker(f);
	await first.run(["get", "title"]);
	await first.emit("session_shutdown", { reason: "quit", disposition: "handoff" });
	const before = readFileSync(f.marker, "utf8");
	const gate = Promise.withResolvers<boolean>();
	const next = await worker(f, { ready: gate.promise, branch: first.branch });
	await next.emit("session_start", { reason: "resume", restoredFromWorkingSession: true });
	const result = next.run(["get", "title"]);
	await delay(20);
	assert.equal(readFileSync(f.marker, "utf8"), before);
	gate.resolve(false);
	assert.equal((await result)["isError"], true);
	await next.emit("session_shutdown", { reason: "quit", disposition: "provisional" });
	assert.equal(readFileSync(f.marker, "utf8"), before);
});

for (const mode of ["ephemeral", "shared"]) {
	for (const path of ["adopt", "release", "unready"]) {
		await it(`transfers ${mode} ownership across launcher PIDs on ${path}`, async () => {
			const f = await setup();
			f.env["PI_AGENT_BROWSER_MODE"] = mode;
			const previous = await worker(f, {
				ownerPid: path === "unready" ? process.pid : process.ppid,
			});
			await previous.run(["get", "title"]);
			await previous.emit("session_shutdown", { reason: "quit", disposition: "handoff" });
			const next = await worker(f, {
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
}

await it("retains managed handoffs across a rejected worker and repeated session starts", async () => {
	const f = await setup();
	f.env["PI_AGENT_BROWSER_MODE"] = "ephemeral";
	const first = await worker(f);
	await first.run(["get", "title"]);
	await first.emit("session_shutdown", { reason: "reload" });
	const before = readFileSync(f.marker, "utf8");
	await first.emit("session_shutdown", { reason: "quit" });
	assert.equal(readFileSync(f.marker, "utf8"), before);
	const failed = await worker(f, { ready: Promise.resolve(false) });
	await failed.emit("session_start", { reason: "reload" });
	assert.equal((await failed.run(["get", "title"]))["isError"], true);
	await failed.emit("session_shutdown", { reason: "quit", disposition: "provisional" });
	assert.equal(readFileSync(f.marker, "utf8"), before);
	const next = await worker(f, { ready: Promise.resolve(true), branch: first.branch });
	await next.emit("session_start", { reason: "reload" });
	await next.emit("session_start", { reason: "resume" });
	await next.emit("session_shutdown", { reason: "quit", disposition: "release" });
	assert.equal(existsSync(f.marker), false);
});

await it("fences foreign owners before probing PIDs, including a copied lock with a colliding PID", async (t) => {
	const cwd = tempDir();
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

await it("rechecks inconclusive CDP under lock without closing or launching a browser", async () => {
	const f = await setup();
	await ensureSharedHost({ ...f, config });
	const calls = readFileSync(f.log, "utf8");
	f.cdp.versionStatus = 503;
	await assert.rejects(ensureSharedHost({ ...f, config }), /CDP.*retry/iu);
	assert.equal(readFileSync(f.log, "utf8"), calls);
	f.cdp.versionStatus = 200;
	assert.equal((await ensureSharedHost({ ...f, config })).port, f.cdp.port);
});

await it("adopts handoffs per instance and ignores duplicate predecessor shutdown under the same PID", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["get", "title"]);
	const original = readSessionMarker(f.marker)?.sharedClaims?.[0];
	assert.ok(original?.instanceId !== undefined);
	assert.ok(original.machineId !== undefined);
	const sibling = await worker(f);
	await sibling.run(["get", "title"]);
	await a.emit("session_shutdown", { reason: "reload" });
	await sibling.run(["get", "title"]);
	assert.equal(readSessionMarker(f.marker)?.sharedClaims?.length, 2);
	await sibling.emit("session_shutdown", { reason: "quit" });
	assert.equal(readSessionMarker(f.marker)?.sharedClaims?.[0]?.handoff, true);
	await a.emit("session_shutdown", { reason: "quit" });
	assert.equal(readSessionMarker(f.marker)?.sharedClaims?.[0]?.handoff, true);
	assert.deepEqual(f.cdp.closedTargets, []);
	const b = await worker(f, { ready: Promise.resolve(true) });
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

await it("never closes a delegated host by name alone from another profile root", async () => {
	const f = await setup();
	const host = await ensureSharedHost({ ...f, config });
	const path = join(f.profileDir, ".pi-delegated.json");
	const delegated = parseJsonRecord(readFileSync(path, "utf8"));
	writeFileSync(join(f.cwd, host.hostSession + ".pid"), String(f.env["FAKE_DAEMON_PID"]));
	const other = tempDir();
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

function injectReply(bin: string, source: string) {
	const original = readFileSync(bin, "utf8");
	const pivot = "if (process.env.FAKE_TRACK_ROOT_STATE";
	assert.ok(original.includes(pivot));
	writeFileSync(bin, original.replace(pivot, source + "\n" + pivot));
}

for (const scenario of ["read", "mutation", "partial", "unknown", "spill", "aborted"]) {
	await it("invalidates tab_gone and replays only safe reads: " + scenario, async () => {
		const f = await setup();
		const a = await worker(f);
		await a.run(["get", "title"]);
		const binding = join(f.cwd, sessionName + ".target");
		writeFileSync(binding, JSON.stringify({ targetId: "T2", pinned: true }));
		const once = join(f.cwd, "once");
		injectReply(
			f.bin,
			`
   if(args.join(" ").includes("probe")&&!fs.existsSync(${JSON.stringify(once)})){
    const scenario=${JSON.stringify(scenario)};
    const failure={success:false,code:"tab_gone",error:"lost pinned tab"};
    let value=failure;
    if(scenario==="partial") value=[{success:true,result:{title:"ok"}},failure];
    if(scenario==="unknown") value={success:false,code:"outcome_unknown",error:"tab_gone"};
    if(scenario==="spill") value={success:false,error:"x".repeat(280000)+" tab_gone"};
    process.stdout.write(JSON.stringify(value),()=>{
     fs.writeFileSync(${JSON.stringify(once)},"");
     if(scenario==="aborted")setInterval(()=>{},1000);else process.exit(1);
    });return;
   }`,
		);
		let args = ["get", "title", "probe"];
		if (scenario === "mutation") {
			args = ["click", "#probe"];
		}
		if (scenario === "partial") {
			args = ["batch", "get title", "get title probe"];
		}
		const abort = new AbortController();
		const result = a.run(args, abort.signal);
		if (scenario === "aborted") {
			const signal = AbortSignal.timeout(2500);
			while (!existsSync(once)) {
				await delay(10, undefined, { signal });
			}
			abort.abort();
		}
		const res = await result;
		const retry = scenario === "read" || scenario === "spill";
		assert.equal(res["isError"], !retry);
		assert.equal(readFileSync(f.log, "utf8").split("probe").length - 1, retry ? 2 : 1);
		const record = readSessionMarker(f.marker);
		assert.ok(record?.port !== undefined);
		assert.equal(record.targetId, retry ? "T2" : undefined);
		assert.deepEqual(record.ownedTargetIds, retry ? ["T2"] : []);
		assert.equal(existsSync(binding), false);
	});
}

await it("a partial batch invalidates only the old tab when a later step opens a replacement", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["get", "title"]);
	const binding = join(f.cwd, sessionName + ".target");
	injectReply(
		f.bin,
		`
 if(args.includes("batch")){
  fs.writeFileSync(${JSON.stringify(binding)},JSON.stringify({targetId:"T3",pinned:true}));
  console.log(JSON.stringify([
    {command:["get","title"],success:false,code:"tab_gone",error:"lost pinned tab"},
    {command:["tab","new"],success:true,result:{targetId:"T3"}}
  ]));
  process.exit(1);
 }`,
	);
	const result = await a.run(["batch", "get title", "tab new"]);
	assert.equal(result["isError"], true);
	const record = readSessionMarker(f.marker);
	assert.ok(record?.port !== undefined);
	assert.equal(record.targetId, "T3");
	assert.deepEqual(record.ownedTargetIds, ["T3"]);
	assert.equal(parseJsonRecord(readFileSync(binding, "utf8"))["targetId"], "T3");
	assert.equal(readFileSync(f.log, "utf8").split('"batch"').length - 1, 1);
});

for (const spilled of [false, true]) {
	await it(
		"preserves the old owned tab after a switch followed by tab_gone" + (spilled ? " (spill)" : ""),
		async () => {
			const f = await setup();
			const a = await worker(f);
			await a.run(["get", "title"]);
			const binding = join(f.cwd, sessionName + ".target");
			injectReply(
				f.bin,
				`
  if(args.includes("batch")){
   fs.writeFileSync(${JSON.stringify(binding)},JSON.stringify({targetId:"T3",pinned:true}));
   const results=[
    {command:["tab","switch","T3"],success:true,result:{targetId:"T3"}},
    {command:["get","title"],success:false,code:"tab_gone",error:"lost pinned tab"},
   ];
   process.exitCode=1;
   process.stdout.write(JSON.stringify({success:false,data:{results}})+" ".repeat(${spilled ? 280000 : 0}));
   return;
  }`,
			);
			const result = await a.run(["batch", "tab switch T3", "get title"]);
			assert.equal(result["isError"], true);
			const record = readSessionMarker(f.marker);
			assert.ok(record?.port !== undefined);
			assert.equal(record.targetId, undefined);
			assert.deepEqual(record.ownedTargetIds, ["T2"]);
			assert.equal(existsSync(binding), false);
			assert.equal(readFileSync(f.log, "utf8").split('"batch"').length - 1, 1);
		},
	);
}

await it("updates tab ownership on approved replay including spills, but never on denial, re-approval, or failure", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["get", "title"]);
	injectReply(
		f.bin,
		`
  if(args.includes("tab")&&!args.includes("--cdp")){
   console.log(JSON.stringify({success:true,data:{confirmation_required:true,confirmation_id:"p",action:"tab_new"}}));return;
  }
  if(args.includes("confirm")||args.includes("deny")){
   const kind=process.env.REPLAY;
   const action=kind==="spill"?"navigate":"tab_new";
   const data=kind==="nested"?{confirmation_required:true,confirmation_id:"p",action:"navigate"}:{targetId:"T3"};
   const result={id:"p",success:kind!=="failed",data};
   const response=args.includes("deny")?{denied:true}:{confirmed:true,result};
   process.stdout.write(JSON.stringify({success:true,data:{action,...response}})+(kind==="spill"?" ".repeat(280000):""));return;
  }`,
	);
	for (const kind of ["deny", "failed", "nested"]) {
		await a.run(["tab", "new", "https://example.org"]);
		const state = a.latest();
		assert.deepEqual(state.approval, {
			id: "p",
			action: "tab_new",
			machineId: state.lastMachineId,
			tabAction: "new",
		});
		f.env["REPLAY"] = kind;
		await a.run([kind === "deny" ? "deny" : "confirm", "p"]);
		const record = readSessionMarker(f.marker);
		assert.ok(record?.port !== undefined);
		assert.deepEqual(record.ownedTargetIds, ["T2"]);
		assert.equal(record.targetId, "T2");
	}
	const chained = a.latest();
	assert.equal(chained.approval?.action, "navigate");
	assert.equal(chained.approval.id, "p");
	assert.equal(chained.approval.tabAction, "new");
	assert.equal(chained.expiredApprovalId, undefined);
	f.env["REPLAY"] = "spill";
	assert.equal((await a.run(["confirm", "p"]))["isError"], false);
	const settled = readSessionMarker(f.marker);
	assert.ok(settled?.port !== undefined);
	assert.deepEqual(settled.ownedTargetIds, ["T2", "T3"]);
	assert.equal(settled.targetId, "T3");
	assert.equal(a.latest().approval, undefined);
	assert.equal(a.latest().tabMarker?.tabCount, 2);
});

await it("keeps the selected shared profile and active fresh session across temporary routes", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.named("work");
	const fresh = await a.fresh();
	assert.equal(a.latest().mode, "shared");
	assert.equal(a.latest().profile, "work");
	const b = await worker(f, { branch: a.branch });
	await b.emit("session_start", { reason: "resume" });
	assert.equal((await b.run(["--headed", "get", "title"]))["isError"], false);
	await b.emit("working_session_save", { appendEntry: b.appendEntry });
	const latest = expectRecord(expectRecord(a.branch.at(-1))["data"]);
	assert.equal(latest["activeFreshSession"], fresh);
	assert.equal(latest["profile"], "work");
	assert.equal(await b.fresh(), fresh);
});

await it("treats whitespace-only profile overrides as unset", async () => {
	const f = await setup();
	const a = await worker(f);
	for (const profile of ["", "   "]) {
		await a.named(profile);
		assert.equal(a.latest().profile, undefined);
	}
	await a.run(["get", "title"]);
	assert.equal(existsSync(join(f.cwd, "profiles", "default")), false);
});

await it("restores a named shared profile ahead of the destination default until explicitly changed", async () => {
	const source = await setup();
	const a = await worker(source);
	await a.named("work");
	const state = a.latest();
	assert.equal(state.profile, "work");
	const dest = await setup();
	dest.env["PI_AGENT_BROWSER_GLOBAL_CONFIG"] = join(dest.cwd, "config.json");
	writeFileSync(
		dest.env["PI_AGENT_BROWSER_GLOBAL_CONFIG"],
		JSON.stringify({ browser: { sharedProfile: "destination" } }),
	);
	const b = await worker(dest, {
		branch: [
			{
				type: "custom",
				customType: LOGICAL_STATE_CUSTOM_TYPE,
				data: { ...state, lastMachineId: "foreign" },
			},
		],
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

await it("rejects a same-machine restored ID whose action changed, even after redisplay", async () => {
	const f = await setup();
	const first = await worker(f);
	await first.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const state = first.latest();
	const pending = state.approval;
	assert.ok(pending);
	const branch = [
		{
			type: "custom",
			customType: LOGICAL_STATE_CUSTOM_TYPE,
			data: { ...state, approval: { ...pending, action: "click" } },
		},
	];
	const resumed = await worker(f, { branch });
	await resumed.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	const blocked = await resumed.run(["confirm", pending.id]);
	assert.equal(blocked["isError"], true);
	assert.match(JSON.stringify(blocked["content"]), /approval expired/iu);
	await resumed.run(["get", "title"]);
	assert.equal((await resumed.run(["confirm", pending.id]))["isError"], true);
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(resumed.latest().expiredApprovalId, pending.id);
	assert.equal((await resumed.run(["deny", pending.id]))["isError"], false);
	assert.equal(resumed.latest().expiredApprovalId, undefined);
});

await it("will not confirm a roamed approval even when an unrelated live local daemon has the same slot", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const state = a.latest();
	const approval = state.approval;
	assert.ok(approval);
	const branch = [
		{
			type: "custom",
			customType: LOGICAL_STATE_CUSTOM_TYPE,
			data: { ...state, approval: { ...approval, machineId: "foreign" } },
		},
	];
	const b = await worker(f, { branch });
	await b.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	// Redisplaying an already parked local slot does not make the roamed ID valid.
	assert.equal((await b.run(["get", "title"]))["isError"], false);
	for (let attempt = 0; attempt < 3; attempt++) {
		const result = await b.run(["confirm", approval.id]);
		assert.equal(result["isError"], true);
		assert.match(JSON.stringify(result["content"]), /approval expired/iu);
	}
	assert.equal(b.latest().approval, undefined);
	const resumed = await worker(f, { branch: [...branch] });
	await resumed.emit("session_start", { reason: "resume" });
	assert.equal((await resumed.run(["confirm", approval.id]))["isError"], true);
	await resumed.emit("session_tree");
	assert.equal((await resumed.run(["confirm", approval.id]))["isError"], true);
	assert.equal(b.latest().expiredApprovalId, approval.id);
	assert.equal(parseLogicalState({ ...b.latest(), expiredApprovalId: " " }), undefined);
	assert.equal(readFileSync(f.log, "utf8"), before);
	// The resumed worker may cancel the verified local slot, never approve it.
	assert.equal((await resumed.run(["deny", approval.id]))["isError"], false);
	assert.equal(resumed.latest().expiredApprovalId, undefined);
	assert.equal(resumed.latest().approval, undefined);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
	const local = await resumed.run(["read", "https://example.org"]);
	assert.equal(local["isError"], false);
	const replacement = resumed.latest().approval;
	assert.ok(replacement);
	assert.notEqual(replacement.id, approval.id);
	assert.equal((await resumed.run(["confirm", replacement.id]))["isError"], false);
	await a.run(["read", "https://example.org"]);
	const fresh = a.latest().approval;
	assert.ok(fresh !== undefined);
	assert.notEqual(fresh.id, approval.id);
	const c = await worker(f, { branch: branch.slice(0, 1) });
	await c.emit("session_start", { reason: "resume" });
	assert.equal((await c.run(["confirm", fresh.id]))["isError"], false);
});

await it("retains a roamed expiry across unrelated commands without a new local approval", async () => {
	const f = await setup();
	const first = await worker(f);
	await first.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const state = first.latest();
	const approval = state.approval;
	assert.ok(approval);
	const branch = [
		{
			type: "custom",
			customType: LOGICAL_STATE_CUSTOM_TYPE,
			data: { ...state, approval: { ...approval, machineId: "foreign" } },
		},
	];
	const next = await worker(f, { branch });
	await next.emit("session_start", { reason: "resume" });
	const slot = readSessionMarker(f.marker)?.pendingApproval;
	assert.ok(slot);
	rmSync(f.marker);
	const before = readFileSync(f.log, "utf8");
	const denied = await next.run(["deny", approval.id]);
	assert.equal(denied["isError"], true);
	assert.match(JSON.stringify(denied["content"]), /approval expired/iu);
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(next.latest().expiredApprovalId, approval.id);
	await next.run(["get", "title"]);
	const local = readSessionMarker(f.marker);
	assert.ok(local);
	writeSessionMarker(f.marker, { ...local, pendingApproval: slot });
	assert.equal((await next.run(["confirm", approval.id]))["isError"], true);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval?.id, approval.id);
});

await it("cancels confirmation dispatch while the profile lock is still held", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["--confirm-actions", "click", "read", "https://example.org"]);
	await a.run(["click", "#control"]);
	const pending = readSessionMarker(f.marker)?.pendingApproval;
	assert.ok(pending);
	const before = readFileSync(f.log, "utf8");
	const lock = `${f.profileDir}.lock`;
	mkdirSync(lock);
	writeFileSync(join(lock, "owner-held"), String(process.pid));

	const controller = new AbortController();
	const finished = new AbortController();
	const result = a.run(["confirm", pending.id], controller.signal);
	try {
		const ready = AbortSignal.timeout(10_000);
		while (!readdirSync(f.cwd).some((name) => name.startsWith("profile.lock.pending-"))) {
			await delay(5, undefined, { signal: ready });
		}
		controller.abort();
		const response = await Promise.race([
			result,
			delay(5_000, undefined, { signal: finished.signal }),
		]);
		assert.ok(response, "cancellation must finish before the profile lock is released");
		assert.equal(response["isError"], true);
		assert.equal(expectRecord(response["details"])["aborted"], true);
		assert.deepEqual(readdirSync(lock), ["owner-held"]);
		assert.equal(readFileSync(f.log, "utf8"), before);
		assert.equal(readSessionMarker(f.marker)?.pendingApproval?.id, pending.id);
	} finally {
		finished.abort();
		controller.abort();
		rmSync(lock, { recursive: true, force: true });
		await result;
	}
});

for (const decision of ["confirm", "deny"]) {
	await it(
		"rechecks the parked daemon after waiting for the profile lock before " + decision,
		async () => {
			const f = await setup();
			const a = await worker(f);
			await a.run(["--confirm-actions", "click", "read", "https://example.org"]);
			await a.run(["click", "#control"]);
			const pending = readSessionMarker(f.marker)?.pendingApproval;
			assert.ok(pending);
			const replacement = await fixtures.spawnFakeDaemonProcess(f.bin);
			const before = readFileSync(f.log, "utf8");
			const lock = f.profileDir + ".lock";
			mkdirSync(lock);
			writeFileSync(join(lock, "owner-held"), String(process.pid));
			const result = a.run([decision, pending.id]);
			try {
				const signal = AbortSignal.timeout(2500);
				while (!readdirSync(f.cwd).some((name) => name.startsWith("profile.lock.pending-"))) {
					await delay(5, undefined, { signal });
				}
				writeFileSync(join(f.cwd, sessionName + ".pid"), String(replacement));
			} finally {
				rmSync(lock, { recursive: true, force: true });
			}
			const response = await result;
			assert.equal(response["isError"], true);
			assert.match(JSON.stringify(response["content"]), /approval expired/iu);
			assert.equal(readFileSync(f.log, "utf8"), before);
			assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
			assert.equal(a.latest().approval, undefined);
		},
	);
}

await it("does not dispatch to a reused daemon PID with a different process creation time", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const record = readSessionMarker(f.marker);
	const pending = record?.pendingApproval;
	assert.ok(record && pending);
	assert.equal(typeof pending.daemonCreationTime, "string");
	assert.doesNotMatch(JSON.stringify(a.latest()), /daemonCreationTime/u);
	writeSessionMarker(f.marker, {
		...record,
		pendingApproval: { ...pending, daemonCreationTime: "previous-generation" },
	});
	const before = readFileSync(f.log, "utf8");
	const response = await a.run(["confirm", pending.id]);
	assert.equal(response["isError"], true);
	assert.match(JSON.stringify(response["content"]), /approval expired/iu);
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
});

await it("parks wrapped batch approvals from result and data in order", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["get", "title"]);
	injectReply(
		f.bin,
		`
 if(args.includes("batch")){
  const pending={confirmation_required:true,confirmation_id:"first",action:"click"};
  const results=[{command:["click","x"],success:true,result:pending},
    {command:["tab","new"],success:true,data:{...pending,confirmation_id:"last",action:"tab_new"}}];
  console.log(JSON.stringify({success:true,data:{results}}));return;
 }`,
	);
	await a.run(["batch", "click x", "tab new"]);
	assert.equal(a.latest().approval?.id, "last");
	assert.equal(readSessionMarker(f.marker)?.pendingApproval?.tabAction, "new");
});

await it("settles a successful confirmation that retired its own daemon", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const pending = a.latest().approval;
	assert.ok(pending);
	injectReply(
		f.bin,
		`
 if(args.includes("confirm")){
  fs.rmSync(${JSON.stringify(join(f.cwd, sessionName + ".pid"))});
  const result={id:args.at(-1),success:true,data:{closed:true}};
  console.log(JSON.stringify({success:true,data:{action:"read",confirmed:true,result}}));return;
 }`,
	);
	const result = await a.run(["confirm", pending.id]);
	assert.equal(result["isError"], false);
	assert.match(JSON.stringify(result["structuredContent"]), /"closed":true/u);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
});

await it("expires a restored approval when its local daemon has exited", async () => {
	const f = await setup();
	const a = await worker(f);
	await a.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const { approval } = a.latest();
	assert.ok(approval);
	rmSync(join(f.cwd, sessionName + ".pid"));
	const b = await worker(f, { branch: a.branch });
	await b.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	assert.equal((await b.run(["confirm", approval.id]))["isError"], true);
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(b.latest().approval, undefined);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
});

await it("fails closed when browser-auth cwd is deleted and honors change_dir without trusting it", async (t) => {
	const f = await setup();
	const fallback = tempDir();
	const projectFile = getProjectConfigPath(fallback);
	mkdirSync(dirname(projectFile), { recursive: true });
	writeFileSync(projectFile, JSON.stringify({ browser: { sharedProfile: "not-trusted" } }));
	const a = await worker(f, { trusted: true });
	const gone = tempDir();
	rmSync(gone, { recursive: true });
	t.mock.method(process, "cwd", () => fallback);
	const notices: Array<{ message: string; level: string }> = [];
	await a.invoke("browser-auth", "--headless", {
		cwd: gone,
		sessionManager: a.ctx.sessionManager,
		isProjectTrusted: () => true,
		ui: {
			notify: (message: string, level: string) => {
				notices.push({ message, level });
			},
		},
	});
	assert.equal(existsSync(join(f.profileDir, ".pi-delegated.json")), false);
	assert.equal(existsSync(join(f.cwd, "profiles", "not-trusted")), false);
	assert.equal(notices.length, 1);
	const initialNotice = notices.at(0);
	assert.ok(initialNotice);
	assert.equal(initialNotice.level, "error");
	assert.match(initialNotice.message, /Execution directory does not exist/u);

	const movedDir = tempDir();
	const movedProjectFile = getProjectConfigPath(movedDir);
	mkdirSync(dirname(movedProjectFile), { recursive: true });
	writeFileSync(movedProjectFile, JSON.stringify({ browser: { sharedProfile: "not-trusted" } }));
	let executionCwd = movedDir;
	a.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
		expectRecord(request)["result"] = { cwd: executionCwd };
	});
	notices.length = 0;
	await a.invoke("browser-auth", "--headless", {
		cwd: f.cwd,
		sessionManager: a.ctx.sessionManager,
		isProjectTrusted: () => true,
		ui: {
			notify: (message: string, level: string) => {
				notices.push({ message, level });
			},
		},
	});
	const movedNotice = notices.at(0);
	assert.equal(movedNotice?.level, "info");
	assert.ok(existsSync(join(f.profileDir, ".pi-delegated.json")));
	assert.equal(existsSync(join(f.cwd, "profiles", "not-trusted")), false);

	executionCwd = gone;
	notices.length = 0;
	await a.invoke("browser-auth", "--headless", {
		cwd: f.cwd,
		sessionManager: a.ctx.sessionManager,
		isProjectTrusted: () => true,
		ui: {
			notify: (message: string, level: string) => {
				notices.push({ message, level });
			},
		},
	});
	const goneNotice = notices.at(0);
	assert.ok(goneNotice);
	assert.equal(goneNotice.level, "error");
	assert.match(goneNotice.message, /Execution directory does not exist/u);
});

await it("guards session_shutdown ui.notify with ctx.hasUI for headless/RPC runs", async () => {
	const f = await setup();
	const a = await worker(f);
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

await it("serializes peer pin publication with the final target close decision", async () => {
	const f = await setup();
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
		async () => {
			const f = await setup();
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
	async () => {
		const f = await setup();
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

await it("scopes trusted project config to canonical launch cwd, not change_dir destinations", async () => {
	const f = await setup();
	delete f.env["PI_AGENT_BROWSER_MODE"];
	const other = tempDir();
	const alias = join(f.cwd, "alias");
	symlinkSync(f.cwd, alias, "dir");
	for (const cwd of [f.cwd, other]) {
		const path = getProjectConfigPath(cwd);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ browser: { mode: "ephemeral" } }));
	}
	const a = await worker(f, { trusted: true });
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
