import assert from "node:assert/strict";
import { rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import * as adapter from "../../src/durable/index.js";
import { parseArgv } from "../../src/portable/argv.js";
import { plan, routeApproval, runSession } from "../../src/env/browser-session.js";
import { daemonIdentity } from "../../src/env/browser-daemon.js";
import type { Marker } from "../../src/env/markers.js";
import {
	argument,
	createFixtures,
	liveMarker,
	markerFixture,
	ok,
	plain,
	Remote,
	result,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";
import { Local, seedMarker } from "./durable-adapter-local-fixture.js";

await describe("Durable browser approvals", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

	async function approvalExecution(env: Local, rootId: string, sessionName: string) {
		const pidFile = join(env.cwd, sessionName + ".pid");
		await writeFile(pidFile, "42");
		const info = await stat(pidFile);
		await seedMarker(env, rootId, {
			sessionName,
			pendingApproval: {
				id: "choice",
				action: "click",
				machineId: env.id,
				daemonPid: 42,
				daemonStamp: `${info.mtimeMs}:${info.size}`,
			},
		});
		const runner: adapter.BrowserProcessRunner = {
			run: async (...args) => {
				if (args[1].argv.includes("info")) {
					return ok({ active: true, pid: 42, socketDir: env.cwd });
				}
				return env.runner.run(...args);
			},
		};
		return {
			...env.context,
			capabilities: { ...env.context.capabilities, processRunner: runner },
		};
	}

	await test("bare non-JSON confirmation follows its bypass daemon rather than the shared default", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		const sessionName = "pi-bypass-approval";
		const execution = await approvalExecution(env, await r.resolveRootId(1), sessionName);
		env.response = () => ok({ action: "click", approved: true });
		success(await r.executeBrowser({ args: ["--json", "false", "confirm", "choice"] }, execution));
		assert.equal(argument(env.calls[0]?.argv ?? [], "--session"), sessionName);
		const shared = await r.executeBrowser({ args: ["--json", "false", "get", "title"] }, execution);
		assert.match(plain(shared), /require JSON/u);
	});

	await test("fresh confirm or deny without a pending approval does not invent an active daemon", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		for (const verb of ["confirm", "deny"]) {
			const reply = await r.executeBrowser(
				{ args: [verb, "missing"], sessionMode: "fresh" },
				env.context,
			);
			assert.ok(reply.isError);
			assert.match(plain(reply), /No pending confirmation/u);
			assert.equal(r.getLogicalState()?.activeFreshSession, undefined);
			assert.deepEqual(env.calls, []);
		}
	});

	await test("a real fresh confirmation stays tracked even when its error matches the synthetic response", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		const rootId = await r.resolveRootId(1);
		const sessionName = "pi-fresh-" + rootId.replace(/^pi-root-/u, "");
		const execution = await approvalExecution(env, rootId, sessionName);
		env.response = () =>
			result(
				{
					success: false,
					error: "No pending confirmation on this machine. Retry the original command.",
				},
				1,
			);
		const reply = await r.executeBrowser(
			{ args: ["confirm", "choice"], sessionMode: "fresh" },
			execution,
		);
		assert.ok(reply.isError);
		assert.equal(env.calls[0]?.argv.includes("confirm"), true);
		assert.equal(r.getLogicalState()?.activeFreshSession, sessionName);
	});

	await test("a failed --omit-command batch still tracks opened tabs, screenshots, and parked approvals", async (t) => {
		const env = new Remote(await temp(t));
		const r = runtime(t);
		await writeFile(join(env.cwd, (await r.resolveRootId(1)) + ".pid"), "1234");
		await writeFile(join(env.cwd, "shot.png"), new Uint8Array([1, 2, 3]));
		env.response = () =>
			result(
				[
					{ index: 0, success: false, error: "No such element" },
					{ index: 1, success: true, result: { targetId: "new-tab" } },
					{ index: 2, success: true, result: { path: "shot.png" } },
					{
						index: 3,
						success: true,
						result: { confirmation_required: true, confirmation_id: "p", action: "tab_close" },
					},
				],
				1,
			);
		const batch = await r.executeBrowser(
			{
				args: [
					"batch",
					"--omit-command",
					"get text #missing",
					"tab new",
					"screenshot shot.png",
					"tab close",
				],
			},
			env.context,
		);
		assert.equal(batch.isError, true);
		assert.deepEqual(batch.output.slice(1), [
			{ type: "image", data: "AQID", mimeType: "image/png" },
		]);
		assert.ok(adapter.isRecord(batch.details));
		assert.equal(batch.details["confirmationRequired"], true);
		assert.equal(batch.details["confirmationId"], "p");
		assert.equal(batch.details["confirmationAction"], "tab_close");
		const message = batch.details["confirmationMessage"];
		assert.ok(typeof message === "string");
		assert.match(message, /confirm p.*deny p/u);
		assert.equal(r.getLogicalState()?.tabMarker?.tabCount, 2);
		assert.equal(r.getLogicalState()?.approval?.tabAction, "close");
	});

	await test("a parked attachment does not publish an attached daemon stamp", async (t) => {
		const env = new Remote(await temp(t));
		const r = runtime(t);
		const root = await r.resolveRootId(1);
		await writeFile(join(env.cwd, root + ".pid"), "1234");
		const processRunner: adapter.BrowserProcessRunner = {
			run: (machine, options, ctx) =>
				options.argv.includes("--cdp")
					? Promise.resolve(
							ok({
								confirmation_required: true,
								confirmation_id: "attach",
								action: "tab_new",
							}),
						)
					: env.runner.run(machine, options, ctx),
		};
		success(
			await r.executeBrowser(
				{ args: ["get", "title"] },
				{
					...env.context,
					capabilities: { ...env.context.capabilities, processRunner },
				},
			),
		);
		const marker = await liveMarker(env, root);
		assert.equal(marker?.pendingApproval?.id, "attach");
		assert.equal(marker.attachedBy, undefined);
		assert.equal(marker.daemonStamp, undefined);
	});

	await test("approval replay is daemon-bound and uncertain confirmation preserves the pending command", async (t) => {
		const env = new Remote(await temp(t));
		const r = runtime(t, { env: { AGENT_BROWSER_SOCKET_DIR: env.cwd } });
		success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
		const pidPath = join(env.cwd, (await r.resolveRootId(1)) + ".pid");
		await writeFile(pidPath, "1234");
		const parked = ok({ confirmation_required: true, confirmation_id: "abc", action: "tab_new" });
		env.response = () => parked;
		success(await r.executeBrowser({ args: ["tab", "new", "https://example.org"] }, env.context));
		assert.deepEqual(r.getLogicalState()?.approval, {
			action: "tab_new",
			id: "abc",
			machineId: env.id,
			tabAction: "new",
		});
		const replay = success(await r.executeBrowser({ args: ["click", "@e1"] }, env.context));
		assert.ok(adapter.isRecord(replay["data"]) && replay["data"]["confirmation_id"] === "abc");
		assert.equal(env.calls.filter((c) => c.argv.includes("click")).length, 0);
		const nested = ok({
			action: "tab_new",
			confirmed: true,
			result: {
				id: "abc",
				success: true,
				data: {
					confirmation_required: true,
					confirmation_id: "abc",
					action: "navigate",
					targetId: "",
				},
			},
		});
		const confirm = () => r.executeBrowser({ args: ["confirm", "abc"] }, env.context);
		env.refuse = true;
		assert.match(plain(await confirm()), /inconclusive/iu);
		env.refuse = false;
		env.response = () => ({ ...nested, timedOut: true });
		assert.ok((await confirm()).isError);
		assert.equal(r.getLogicalState()?.approval?.id, "abc");
		env.response = () => result({ success: true, error: "No pending confirmation" });
		await confirm();
		assert.equal(r.getLogicalState()?.approval?.id, "abc");
		env.response = () => nested;
		success(await confirm());
		assert.deepEqual(r.getLogicalState()?.approval, {
			id: "abc",
			action: "navigate",
			machineId: env.id,
			tabAction: "new",
		});
		assert.deepEqual((await liveMarker(env, await r.resolveRootId(1)))?.ownedTargetIds, ["T1"]);
		env.tabs.add("approved");
		env.response = () =>
			ok({
				action: "navigate",
				confirmed: true,
				result: { id: "abc", success: true, data: { targetId: "approved" } },
			});
		success(await confirm());
		assert.equal(r.getLogicalState()?.approval, undefined);
		assert.equal(r.getLogicalState()?.tabMarker?.tabCount, 2);
		assert.equal(r.getLogicalState()?.tabMarker?.tabAction, "new");
		env.response = () => parked;
		success(await r.executeBrowser({ args: ["tab", "new"] }, env.context));
		await utimes(pidPath, new Date(0), new Date(0));
		assert.match(plain(await confirm()), /No pending confirmation/u);
		assert.equal(r.getLogicalState()?.approval, undefined);
		assert.equal(env.calls.filter((c) => c.argv.includes("confirm")).length, 4);
	});

	await test("fresh approval cleanup survives a machine move and a dead daemon", async (t) => {
		const env = new Remote(await temp(t));
		const other = new Remote(await temp(t), "other");
		const socketEnv = { env: { AGENT_BROWSER_SOCKET_DIR: env.cwd } };
		const r = runtime(t, socketEnv);
		const fresh = (args: string[]) => r.executeBrowser({ args, sessionMode: "fresh" }, env.context);
		const title = ["get", "title"];
		success(await fresh(title));
		success(
			await runtime(t, socketEnv).executeBrowser(
				{ args: title, sessionMode: "fresh" },
				env.context,
			),
		);
		const session = r.getLogicalState()?.activeFreshSession;
		assert.ok(session !== undefined);
		const pid = join(env.cwd, session + ".pid");
		await writeFile(pid, "1234");
		const park = async () => {
			env.response = () =>
				ok({ confirmation_required: true, confirmation_id: "fresh-id", action: "click" });
			success(await fresh(["click", "@e1"]));
			assert.equal(r.getLogicalState()?.approval?.id, "fresh-id");
		};
		await park();
		env.response = () => ok({ title: "New process" });
		await utimes(pid, new Date(0), new Date(0));
		success(await fresh(title));
		assert.equal(r.getLogicalState()?.approval, undefined);
		await park();
		success(await r.executeBrowser({ args: ["--version"] }, other.context));
		assert.equal(r.getLogicalState()?.expiredApprovalId, "fresh-id");
		assert.equal(r.getLogicalState()?.approval, undefined);
		env.response = () => ok({ denied: true, action: "click" });
		success(await fresh(["deny", "fresh-id"]));
		assert.equal(r.getLogicalState()?.expiredApprovalId, undefined);
	});

	const approvalConfig = { mode: "profile", idleTimeoutMs: 1000 } as const;

	async function parkApproval(
		env: Remote,
		session: string,
		id: string,
		overrides: Partial<Marker> = {},
	) {
		const { address, marker } = await markerFixture(env, session, overrides);
		await writeFile(join(env.cwd, session + ".pid"), "1234");
		const identity = await daemonIdentity(address.machine, marker);
		assert.ok(identity);
		const approval = { id, action: "click", machineId: env.id };
		await writeFile(
			address.path,
			JSON.stringify({ ...marker, pendingApproval: { ...approval, ...identity } }),
		);
		return { address, approval };
	}

	await test("a valid local confirmation still dispatches if another marker cannot be read", async (t) => {
		const env = new Remote(await temp(t));
		const { address, approval } = await parkApproval(env, "local", "local-id");
		const { machine, rootId } = address;
		const { address: peer } = await markerFixture(env, "unrelated", { rootId });
		const read = env.readTextFile.bind(env);
		t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) =>
			args[0] === peer.path
				? Promise.resolve({ ok: false, error: { code: "EACCES", message: "Peer unreadable" } })
				: read(...args),
		);
		env.response = () =>
			ok({ action: "click", confirmed: true, result: { id: approval.id, success: true } });
		const params = { args: ["confirm", approval.id] };
		const call = { machine, rootId, params, parsed: parseArgv(params.args) };
		const routed = await routeApproval(call, plan(call, approvalConfig), address);
		const confirmed = await runSession({
			...call,
			address: routed.address,
			plan: routed.route,
			config: approvalConfig,
			profileRoot: env.profileRoot,
			onLeaseAcquired() {},
			logicalState: adapter.createInitialLogicalState({ sessionNamespace: "fixture", rootId }),
		});
		assert.ok(env.calls.some(({ argv }) => argv.includes("confirm") && argv.includes(approval.id)));
		assert.equal(confirmed.marker.pendingApproval, undefined);
	});

	await test("an inconclusive local approval checks peer routes and retains its error when none can be verified", async (t) => {
		const env = new Remote(await temp(t));
		const { address, approval } = await parkApproval(env, "local", "potential", {
			endpoint: env.endpoint,
		});
		const { machine, rootId } = address;
		env.refuse = true;
		const params = { args: ["deny", approval.id] };
		const call = { machine, rootId, params, parsed: parseArgv(params.args) };
		const route = plan(call, approvalConfig);
		const resolve = () => routeApproval(call, route, address);
		await assert.rejects(resolve(), /Browser confirmation check inconclusive/u);

		const { address: peer } = await parkApproval(env, "peer", approval.id, { rootId });
		assert.equal((await resolve()).address.sessionName, peer.sessionName);

		const read = env.readTextFile.bind(env);
		t.mock.method(env, "readTextFile", (...args: Parameters<typeof read>) =>
			args[0] === peer.path
				? Promise.resolve({ ok: false, error: { code: "EACCES", message: "Peer unreadable" } })
				: read(...args),
		);
		await assert.rejects(resolve(), /Browser confirmation check inconclusive/u);
	});

	await test("confirmation refuses a colliding foreign slot and reports known expiry without a local slot", async (t) => {
		const env = new Remote(await temp(t));
		const { address, approval } = await parkApproval(env, "approval-root", "abc");
		const { machine, rootId } = address;
		const params = { args: ["confirm", approval.id] };
		const call = { machine, parsed: parseArgv(params.args), params, rootId };
		const initial = adapter.createInitialLogicalState({ sessionNamespace: "fixture", rootId });
		const run = (logicalState: adapter.AgentBrowserLogicalState) =>
			runSession({
				...call,
				config: approvalConfig,
				address,
				onLeaseAcquired() {},
				plan: plan(call, approvalConfig),
				logicalState,
				profileRoot: env.profileRoot,
			});
		await assert.rejects(
			run({
				...initial,
				approval: { ...approval, sessionName: "a-different-session" },
			}),
			/expired.*Deny it/u,
		);
		await rm(await env.marker());
		await assert.rejects(
			run({ ...initial, expiredApprovalId: approval.id }),
			/expired.*Retry the original/u,
		);
		assert.ok(!env.calls.some(({ argv }) => argv.includes("confirm")));
	});
});
