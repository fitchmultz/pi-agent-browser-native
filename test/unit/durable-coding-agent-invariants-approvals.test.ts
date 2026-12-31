import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getLocalMachineId } from "../../extensions/agent-browser/lib/machine-id.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import { createInitialLogicalState, parseLogicalState } from "../../src/portable/logical-state.js";
import { logicalMarker } from "../../src/env/browser-session.js";
import type { Marker, Pending } from "../../src/env/markers.js";
import { expectRecord, parseJsonRecord } from "../helpers.js";
import {
	createInvariantHarness,
	injectReply,
	INVARIANT_ROOT as root,
	INVARIANT_SESSION_NAME as sessionName,
	stateEntry,
	type InvariantEnv,
} from "../durable-coding-agent-invariants-fixtures.js";

async function parkReadApproval(t: TestContext) {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
	await a.run(["--confirm-actions", "read", "read", "https://example.org"]);
	const state = a.latest();
	const approval = state.approval;
	assert.ok(approval);
	return { harness, f, a, state, approval };
}

async function waitForProfileLockContention(f: InvariantEnv, timeoutMs: number): Promise<void> {
	const signal = AbortSignal.timeout(timeoutMs);
	while (!readdirSync(f.cwd).some((name) => name.startsWith("profile.lock.pending-"))) {
		await delay(5, undefined, { signal });
	}
}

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
			{ ...initial, approval: { ...pending, sessionName: marker.sessionName } },
			parsed,
			false,
		),
		{},
	);
});

for (const mode of ["shared", "fresh"]) {
	await it(`round-trips a published ${mode} approval using the extension's supplied machine ID`, async (t) => {
		const harness = createInvariantHarness(t);
		const f = await harness.setup();
		const machineId = `${getLocalMachineId()}:extension`;
		f.env["PI_AGENT_BROWSER_MACHINE_ID"] = machineId;
		const first = await harness.worker(f);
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

		const next = await harness.worker(f, { branch: [...first.branch], trusted: true });
		await next.emit("session_start", { reason: "resume" });
		await next.emit("working_session_save", { appendEntry: next.appendEntry });
		const restored = next.latest();
		assert.deepEqual(restored.approval, published.approval);
		assert.equal(restored.expiredApprovalId, undefined);
		assert.equal(restored.lastMachineId, machineId);
	});
}

for (const scenario of ["read", "mutation", "partial", "unknown", "spill", "aborted"]) {
	await it("invalidates tab_gone and replays only safe reads: " + scenario, async (t) => {
		const harness = createInvariantHarness(t);
		const f = await harness.setup();
		const a = await harness.worker(f);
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

await it("a partial batch invalidates only the old tab when a later step opens a replacement", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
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
	assert.equal((await a.run(["batch", "get title", "tab new"]))["isError"], true);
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
		async (t) => {
			const harness = createInvariantHarness(t);
			const f = await harness.setup();
			const a = await harness.worker(f);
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
			assert.equal((await a.run(["batch", "tab switch T3", "get title"]))["isError"], true);
			const record = readSessionMarker(f.marker);
			assert.ok(record?.port !== undefined);
			assert.equal(record.targetId, undefined);
			assert.deepEqual(record.ownedTargetIds, ["T2"]);
			assert.equal(existsSync(binding), false);
			assert.equal(readFileSync(f.log, "utf8").split('"batch"').length - 1, 1);
		},
	);
}

await it("updates tab ownership on approved replay including spills, but never on denial, re-approval, or failure", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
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

await it("rejects a same-machine restored ID whose action changed, even after redisplay", async (t) => {
	const { harness, f, state, approval } = await parkReadApproval(t);
	const resumed = await harness.worker(f, {
		branch: [stateEntry({ ...state, approval: { ...approval, action: "click" } })],
	});
	await resumed.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	const blocked = await resumed.run(["confirm", approval.id]);
	assert.equal(blocked["isError"], true);
	assert.match(JSON.stringify(blocked["content"]), /approval expired/iu);
	await resumed.run(["get", "title"]);
	assert.equal((await resumed.run(["confirm", approval.id]))["isError"], true);
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(resumed.latest().expiredApprovalId, approval.id);
	assert.equal((await resumed.run(["deny", approval.id]))["isError"], false);
	assert.equal(resumed.latest().expiredApprovalId, undefined);
});

await it("will not confirm a roamed approval even when an unrelated live local daemon has the same slot", async (t) => {
	const { harness, f, a, state, approval } = await parkReadApproval(t);
	const branch = [stateEntry({ ...state, approval: { ...approval, machineId: "foreign" } })];
	const b = await harness.worker(f, { branch });
	await b.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	// Redisplaying an already parked local slot does not make the roamed ID valid.
	assert.equal((await b.run(["get", "title"]))["isError"], false);
	const rejected = await b.run(["confirm", approval.id]);
	assert.equal(rejected["isError"], true);
	assert.match(JSON.stringify(rejected["content"]), /approval expired/iu);
	assert.equal(b.latest().approval, undefined);
	assert.equal(b.latest().expiredApprovalId, approval.id);
	assert.equal(parseLogicalState({ ...b.latest(), expiredApprovalId: " " }), undefined);
	const resumed = await harness.worker(f, { branch: [...branch] });
	await resumed.emit("session_start", { reason: "resume" });
	assert.equal((await resumed.run(["confirm", approval.id]))["isError"], true);
	await resumed.emit("session_tree");
	assert.equal((await resumed.run(["confirm", approval.id]))["isError"], true);
	assert.equal(readFileSync(f.log, "utf8"), before);
	// The resumed worker may cancel the verified local slot, never approve it.
	assert.equal((await resumed.run(["deny", approval.id]))["isError"], false);
	assert.equal(resumed.latest().expiredApprovalId, undefined);
	assert.equal(resumed.latest().approval, undefined);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
	assert.equal((await resumed.run(["read", "https://example.org"]))["isError"], false);
	const replacement = resumed.latest().approval;
	assert.ok(replacement !== undefined && replacement.id !== approval.id);
	assert.equal((await resumed.run(["confirm", replacement.id]))["isError"], false);
	await a.run(["read", "https://example.org"]);
	const fresh = a.latest().approval;
	assert.ok(fresh !== undefined && fresh.id !== approval.id);
	const c = await harness.worker(f, { branch: branch.slice(0, 1) });
	await c.emit("session_start", { reason: "resume" });
	assert.equal((await c.run(["confirm", fresh.id]))["isError"], false);
});

await it("retains a roamed expiry across unrelated commands without a new local approval", async (t) => {
	const { harness, f, state, approval } = await parkReadApproval(t);
	const next = await harness.worker(f, {
		branch: [stateEntry({ ...state, approval: { ...approval, machineId: "foreign" } })],
	});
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

async function parkClickApprovalWithHeldLock(t: TestContext) {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
	await a.run(["--confirm-actions", "click", "read", "https://example.org"]);
	await a.run(["click", "#control"]);
	const pending = readSessionMarker(f.marker)?.pendingApproval;
	assert.ok(pending);
	const lock = `${f.profileDir}.lock`;
	mkdirSync(lock);
	writeFileSync(join(lock, "owner-held"), String(process.pid));
	return { harness, f, a, pending, lock, before: readFileSync(f.log, "utf8") };
}

await it("cancels confirmation dispatch while the profile lock is still held", async (t) => {
	const { f, a, pending, lock, before } = await parkClickApprovalWithHeldLock(t);
	const controller = new AbortController();
	const finished = new AbortController();
	const result = a.run(["confirm", pending.id], controller.signal);
	try {
		await waitForProfileLockContention(f, 10_000);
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

await it("rechecks the parked daemon after waiting for the profile lock before confirm", async (t) => {
	const { harness, f, a, pending, lock, before } = await parkClickApprovalWithHeldLock(t);
	const replacement = await harness.fixtures.spawnFakeDaemonProcess(f.bin);
	const result = a.run(["confirm", pending.id]);
	try {
		await waitForProfileLockContention(f, 2500);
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
});

await it("does not dispatch to a reused daemon PID with a different process creation time", async (t) => {
	const { f, a } = await parkReadApproval(t);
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

await it("parks wrapped batch approvals from result and data in order", async (t) => {
	const harness = createInvariantHarness(t);
	const f = await harness.setup();
	const a = await harness.worker(f);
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

await it("settles a successful confirmation that retired its own daemon", async (t) => {
	const { f, a, approval } = await parkReadApproval(t);
	injectReply(
		f.bin,
		`
 if(args.includes("confirm")){
  fs.rmSync(${JSON.stringify(join(f.cwd, sessionName + ".pid"))});
  const result={id:args.at(-1),success:true,data:{closed:true}};
  console.log(JSON.stringify({success:true,data:{action:"read",confirmed:true,result}}));return;
 }`,
	);
	const result = await a.run(["confirm", approval.id]);
	assert.equal(result["isError"], false);
	assert.match(JSON.stringify(result["structuredContent"]), /"closed":true/u);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
});

await it("expires a restored approval when its local daemon has exited", async (t) => {
	const { harness, f, a, approval } = await parkReadApproval(t);
	rmSync(join(f.cwd, sessionName + ".pid"));
	const b = await harness.worker(f, { branch: a.branch });
	await b.emit("session_start", { reason: "resume" });
	const before = readFileSync(f.log, "utf8");
	assert.equal((await b.run(["confirm", approval.id]))["isError"], true);
	assert.equal(readFileSync(f.log, "utf8"), before);
	assert.equal(b.latest().approval, undefined);
	assert.equal(readSessionMarker(f.marker)?.pendingApproval, undefined);
});
