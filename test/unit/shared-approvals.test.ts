import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { splitBatchCommand } from "../../src/portable/argv-tables.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";

async function createApprovalSession(t: TestContext, rootId = "approval-root") {
	const fixtures = createSharedFixtureTracker();
	t.after(() => fixtures.cleanup());
	const cwd = mkdtempSync(join(tmpdir(), "piab-tab-approval-"));
	fixtures.tempDirs.push(cwd);
	const cdp = await fixtures.startMockCdpServer();
	const log = join(cwd, "calls.jsonl");
	const env = createIsolatedTestEnv({
		AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
		...(await fixtures.fakeRootEnv(cwd, log, cdp.port)),
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
		PI_AGENT_BROWSER_MODE: "shared",
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
	});
	const ctx = await createTestToolContext(cwd, rootId);
	const tool = createBrowserTool(createTestEventsPi(), {}, { env });
	const run = (args: string[], signal?: AbortSignal) =>
		tool.execute("approval", { args }, signal, undefined, ctx);
	const sessionName = buildRootSessionName(rootId);
	const marker = sessionPath(sessionName, cwd, env);
	const record = () => parseJsonRecord(readFileSync(marker, "utf8"));
	const park = async () => {
		const parked = await run(["--json", "get", "title"]);
		const data = expectRecord(expectRecord(parked.structuredContent, "parked")["data"], "approval");
		assert.equal(data["confirmation_required"], true);
		assert.equal(typeof data["confirmation_id"], "string");
		return String(data["confirmation_id"]);
	};
	return { cwd, cdp, log, env, sessionName, ctx, tool, run, record, park };
}

async function setupTabApproval(t: TestContext, confirmActions = "tab_new") {
	const session = await createApprovalSession(t);
	const initial = await session.run([
		"--json",
		"--confirm-actions",
		confirmActions,
		"read",
		`http://127.0.0.1:${session.cdp.port}/initial`,
	]);
	assert.equal(initial.isError, false);
	const initialData = expectRecord(parseJsonRecord(getFirstText(initial.content))["data"]);
	if (initialData["confirmation_required"] === true) {
		assert.equal(initialData["action"], "read");
		assert.equal(
			(await session.run(["deny", String(initialData["confirmation_id"])])).isError,
			false,
		);
	}
	return session;
}

await describe("shared session approvals", async () => {
	await it("routes approval instructions back to bypass and explicitly named daemons", async (t) => {
		const { cwd, run } = await setupTabApproval(t, "click");
		const cfgPath = join(cwd, "custom-ns.json");
		writeFileSync(cfgPath, JSON.stringify({ namespace: "from-cfg" }), "utf8");
		for (const flags of [
			["--headed"],
			["--namespace", "work", "--session", "demo"],
			["--config", cfgPath, "--session", "cfgdemo"],
		]) {
			const parked = await run([...flags, "--confirm-actions", "click", "click", "@e1"]);
			const data = expectRecord(expectRecord(parked.structuredContent)["data"]);
			const name = parked.details.session;
			assert.ok(name !== undefined);
			if (flags.includes("--headed")) {
				assert.match(name, /^pi-bypass-/u);
			} else {
				assert.equal(name, flags[flags.indexOf("--session") + 1]);
			}
			const id = data["confirmation_id"];
			assert.ok(typeof id === "string");
			const expectedPrefix = flags.includes("--headed") ? `--session ${name}` : flags.join(" ");
			assert.equal(data["confirm"], `${expectedPrefix} confirm ${id}`);
			assert.equal(data["deny"], `${expectedPrefix} deny ${id}`);
			const resolveWith = flags.includes("--namespace") ? data["confirm"] : data["deny"];
			const resolved = await run(splitBatchCommand(resolveWith));
			assert.equal(resolved.isError, false);
			const resolvedData = expectRecord(expectRecord(resolved.structuredContent)["data"]);
			assert.equal(resolvedData[flags.includes("--namespace") ? "confirmed" : "denied"], true);
		}
	});

	await it("never replaces a read approval with a policy-gated daemon info probe", async (t) => {
		const { cdp, log, run } = await setupTabApproval(t, "read,session_info");
		const url = `http://127.0.0.1:${cdp.port}/original-read`;
		const read = await run(["read", url]);
		const data = expectRecord(expectRecord(read.structuredContent)["data"]);
		assert.equal(data["action"], "read");
		const approval = String(data["confirmation_id"]);
		const replacement = expectRecord(
			expectRecord((await run(["read", `${url}/replacement`])).structuredContent)["data"],
		);
		assert.equal(replacement["action"], "read");
		assert.equal(replacement["confirmation_id"], approval);
		assert.equal(
			replacement["message"],
			`Previous command pending (read ${url}); this command did not run. Run "confirm ${approval}" to execute it or "deny ${approval}" to cancel.`,
		);
		assert.equal(replacement["confirm"], `confirm ${approval}`);
		assert.equal(replacement["deny"], `deny ${approval}`);
		const confirmed = await run(["confirm", approval]);
		assert.equal(confirmed.isError, false);
		const result = expectRecord(expectRecord(confirmed.structuredContent)["data"]);
		assert.deepEqual(result["result"], { id: approval, success: true, data: { url } });
		assert.doesNotMatch(readFileSync(log, "utf8"), /"session","info"/u);
	});

	await it("keeps native bounded plain reads intact with an explicit session", async (t) => {
		const { cdp, log, run } = await setupTabApproval(t);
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

	await it("protects a parked read from another URL and from tab attachment", async (t) => {
		const { cdp, cwd, log, run, record, sessionName } = await setupTabApproval(t, "read");
		const firstUrl = `http://127.0.0.1:${cdp.port}/first`;
		const secondUrl = `http://127.0.0.1:${cdp.port}/second`;
		const read = async (url: string) =>
			expectRecord(
				parseJsonRecord(getFirstText((await run(["--json", "read", url])).content))["data"],
			);
		const first = await read(firstUrl);
		assert.equal(first["action"], "read");
		assert.equal(first["confirmation_required"], true);
		const firstId = String(first["confirmation_id"]);
		const expectedReplay = {
			confirmation_required: true,
			confirmation_id: firstId,
			action: "read",
			message: `Previous command pending (--json read ${firstUrl}); this command did not run. Run "confirm ${firstId}" to execute it or "deny ${firstId}" to cancel.`,
			confirm: `confirm ${firstId}`,
			deny: `deny ${firstId}`,
		};
		assert.deepEqual(await read(secondUrl), expectedReplay);
		assert.deepEqual(
			parseJsonRecord(getFirstText((await run(["get", "title"])).content)),
			expectedReplay,
		);
		assert.equal(readFileSync(log, "utf8").includes(secondUrl), false);
		assert.doesNotMatch(readFileSync(log, "utf8"), /"--cdp"|"get","title"/u);
		assert.equal((await run(["confirm", "wrong-read-id"])).isError, true);
		assert.equal((await run(["deny", "wrong-read-id"])).isError, true);
		assert.doesNotMatch(readFileSync(log, "utf8"), /"wrong-read-id"/u);
		const resolution = await run(["--json", "confirm", firstId]);
		assert.equal(resolution.isError, false);
		const confirmed = expectRecord(parseJsonRecord(getFirstText(resolution.content))["data"]);
		assert.deepEqual(confirmed["result"], { id: firstId, success: true, data: { url: firstUrl } });

		const second = await read(secondUrl);
		assert.notEqual(second["confirmation_id"], firstId);
		assert.equal((await run(["deny", firstId])).isError, true);
		writeFileSync(
			join(cwd, `${sessionName}.fixture.json`),
			JSON.stringify({ active: true, confirm: "read" }),
		);
		writeFileSync(join(cwd, `${sessionName}.pid`), String(process.pid));
		const expired = await run(["deny", String(second["confirmation_id"])]);
		assert.equal(expired.isError, true);
		assert.match(getFirstText(expired.content), /expired/u);
		assert.doesNotMatch(
			readFileSync(log, "utf8"),
			new RegExp(`"deny","${String(second["confirmation_id"])}"`, "u"),
		);
		assert.equal(record()["targetId"], undefined);
		assert.notEqual((await read(secondUrl))["confirmation_id"], second["confirmation_id"]);
	});

	await it("cancels a queued URL read while the root lock is still held", async (t) => {
		const { cwd, cdp, env, log, run } = await setupTabApproval(t);
		const holdUrl = `http://127.0.0.1:${cdp.port}/hold`;
		const queuedUrl = `http://127.0.0.1:${cdp.port}/queued`;
		env["FAKE_HOLD_READ"] = holdUrl;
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
			await waitFor(() => getEventListeners(controller.signal, "abort").length > 0);
			assert.equal(
				readdirSync(join(cwd, ".pi-tabs")).some((entry) => entry.includes(".lock.pending-")),
				false,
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

	await it("tracks approvals from ordinary shared commands without replacing their tab", async (t) => {
		const { cdp, log, run, record } = await setupTabApproval(t, "click");
		const url = `http://127.0.0.1:${cdp.port}/next`;
		const parked = await run(["click", "--", "#control"]);
		const approval = parseJsonRecord(getFirstText(parked.content));
		assert.equal(approval["action"], "click");
		assert.equal(approval["confirmation_required"], true);
		assert.equal(record()["targetId"], "T2");
		const approvalId = String(approval["confirmation_id"]);
		assert.deepEqual(parseJsonRecord(getFirstText((await run(["read", url])).content)), {
			confirmation_required: true,
			confirmation_id: approvalId,
			action: "click",
			message: `Previous command pending (click -- #control); this command did not run. Run "confirm ${approvalId}" to execute it or "deny ${approvalId}" to cancel.`,
			confirm: `confirm ${approvalId}`,
			deny: `deny ${approvalId}`,
		});
		assert.equal((await run(["confirm", approvalId])).isError, false);
		assert.equal((await run(["get", "title"])).isError, false);
		assert.equal(record()["targetId"], "T2");
		const calls = readFileSync(log, "utf8");
		assert.equal(calls.match(/"--cdp"/gu)?.length, 1);
		assert.match(calls, /"click","--","#control"/u);
	});

	await it("releases pending attachment hosts on shutdown and crash recovery", async (t) => {
		for (const crash of [false, true]) {
			const { cwd, env, sessionName, park, record, ctx } = await setupTabApproval(t);
			await park();
			const activePort = join(cwd, "profile", "DevToolsActivePort");
			assert.ok(existsSync(activePort));
			if (crash) {
				writeFileSync(
					sessionPath(sessionName, cwd, env),
					JSON.stringify({ ...record(), owners: [] }),
				);
				await closeSharedAttachedSession({ sessionName: "other", cwd, env });
			} else {
				await closeSharedAttachedSession({
					sessionName,
					cwd,
					env,
					ownerPid: process.pid,
					sessionId: ctx.sessionManager.getSessionId(),
				});
			}
			assert.equal(existsSync(activePort), false);
		}
	});

	await it("retries an outstanding attachment without replacing its approval", async (t) => {
		const { cwd, log, sessionName, run, record, park } = await setupTabApproval(t);
		const firstId = await park();
		assert.equal(await park(), firstId);
		assert.equal((await run(["--json", "false", "get", "title"])).isError, true);
		for (const resolution of ["deny", "confirm"]) {
			assert.equal((await run([resolution, "wrong-id"])).isError, true);
		}
		const firstCalls = readFileSync(log, "utf8");
		assert.equal(firstCalls.match(/"tab","new","about:blank"/gu)?.length, 1);
		assert.doesNotMatch(firstCalls, /"get","title"|"wrong-id"/u);
		assert.equal(record()["port"], undefined);

		const activePort = join(cwd, "profile", "DevToolsActivePort");
		assert.ok(existsSync(activePort));
		const denied = await run(["deny", firstId]);
		assert.equal(denied.isError, false);
		assert.deepEqual(parseJsonRecord(getFirstText(denied.content)), {
			action: "tab_new",
			denied: true,
		});
		assert.equal(existsSync(activePort), false);
		assert.equal(record()["pendingApproval"], undefined);
		assert.equal(record()["port"], undefined);

		const staleId = await park();
		writeFileSync(
			join(cwd, `${sessionName}.fixture.json`),
			JSON.stringify({ active: true, confirm: "tab_new" }),
		);
		rmSync(join(cwd, `${sessionName}.pid`));
		assert.ok(existsSync(activePort));
		assert.equal((await run(["confirm", staleId])).isError, true);
		assert.equal(existsSync(activePort), false);
		assert.doesNotMatch(readFileSync(log, "utf8"), new RegExp(`"confirm","${staleId}"`, "u"));
		const currentId = await park();
		assert.notEqual(currentId, staleId);
		assert.equal((await run(["confirm", staleId])).isError, true);
		const resolved = await run(["--json", "deny", currentId]);
		assert.deepEqual(parseJsonRecord(getFirstText(resolved.content)), {
			success: true,
			data: { action: "tab_new", denied: true },
			error: null,
		});
	});

	await it("preserves the tab approval when plain output is rejected and settles a spilled replay", async (t) => {
		const { cwd, cdp, log, env, ctx, tool, run, record, park } = await setupTabApproval(t);
		const id = await park();
		assert.equal((await run(["--json", "false", "deny", id])).isError, true);
		assert.equal(await park(), id);

		env["FAKE_APPROVAL_OVERFLOW"] = "1";
		const outputPath = join(cwd, "approved.txt");
		const approved = await tool.execute(
			"approval",
			{ args: ["confirm", id], outputPath },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(approved.isError, false);
		assert.deepEqual(parseJsonRecord(readFileSync(outputPath, "utf8")), {
			confirmed: true,
			action: "tab_new",
			result: { id, success: true, data: { targetId: "T2" } },
		});
		assert.equal(record()["port"], cdp.port);
		assert.equal(record()["targetId"], "T2");
		assert.deepEqual(record()["ownedTargetIds"], ["T2"]);
		const beforeRetry = readFileSync(log, "utf8").length;
		assert.equal((await run(["get", "title"])).isError, false);
		assert.doesNotMatch(readFileSync(log, "utf8").slice(beforeRetry), /"--cdp"/u);
		assert.equal((await run(["close"])).isError, false);
		assert.deepEqual(cdp.closedTargets, ["T2"]);
	});

	await it("keeps a parked tab approval intact when a URL read would also require approval", async (t) => {
		const { cwd, cdp, log, sessionName, run, record, park } = await setupTabApproval(
			t,
			"tab_new,read",
		);
		const id = await park();
		const url = `http://127.0.0.1:${cdp.port}/protected-read`;
		for (const format of [["--json"], []]) {
			const result = await run([...format, "read", url]);
			assert.equal(result.isError, false);
			const output = parseJsonRecord(getFirstText(result.content));
			const data = format.length === 1 ? output["data"] : output;
			assert.deepEqual(data, {
				confirmation_required: true,
				confirmation_id: id,
				action: "tab_new",
				message: `Previous command pending (--json get title); this command did not run. Run "confirm ${id}" to execute it or "deny ${id}" to cancel.`,
				confirm: `confirm ${id}`,
				deny: `deny ${id}`,
			});
		}
		assert.equal(readFileSync(log, "utf8").includes(url), false);
		assert.equal(await park(), id);
		assert.equal((await run(["--json", "confirm", id])).isError, false);
		assert.equal(record()["targetId"], "T2");
		assert.equal(record()["pendingApproval"], undefined);

		const read = await run(["--json", "read", url]);
		assert.equal(read.isError, false);
		const data = expectRecord(parseJsonRecord(getFirstText(read.content))["data"]);
		assert.equal(data["action"], "read");
		assert.equal(data["confirmation_required"], true);
		const state = parseJsonRecord(readFileSync(join(cwd, `${sessionName}.fixture.json`), "utf8"));
		assert.equal(state["readLocked"], true);
		assert.equal((await run(["deny", String(data["confirmation_id"])])).isError, false);
	});

	await it("enforces the root's action policy on a later URL read without reattaching", async (t) => {
		const { cwd, log, sessionName, run } = await createApprovalSession(t, "policy-root");
		const policy = join(cwd, "policy.json");
		writeFileSync(policy, JSON.stringify({ default: "allow", deny: ["read"] }));
		assert.equal((await run(["--action-policy", policy, "get", "title"])).isError, false);
		const beforeRead = readFileSync(log, "utf8").length;
		const url = "https://example.com/docs";
		const read = await run(["read", url]);
		assert.equal(read.isError, true);
		assert.match(getFirstText(read.content), /denied by policy/u);
		const readCall = readFileSync(log, "utf8").slice(beforeRead).trim();
		assert.deepEqual(parseJsonRecord(readCall)["args"], [
			"--session",
			sessionName,
			"--json",
			"read",
			url,
		]);
	});

	await it("resolves URL read confirmations and attaches later without replacing the root daemon", async (t) => {
		const { cwd, log, sessionName, run } = await createApprovalSession(t, "cold-root");
		const url = "https://example.com/docs";
		for (const resolution of ["confirm", "deny"]) {
			const request = await run(["--confirm-actions", "read", "read", url]);
			const output = expectRecord(request.structuredContent, "read");
			const data = expectRecord(output["data"], "read approval");
			assert.equal(data["confirmation_required"], true);
			assert.match(String(data["confirmation_id"]), /^fixture-read-/u);
			const response = await run([resolution, String(data["confirmation_id"])]);
			assert.equal(response.isError, false);
			assert.match(JSON.stringify(response.structuredContent), /"action":"read"/u);
		}
		assert.doesNotMatch(readFileSync(log, "utf8"), /"--cdp"|"open"/u);

		assert.equal((await run(["get", "title"])).isError, false);
		const calls = readFileSync(log, "utf8");
		assert.match(calls, /"--cdp".*"tab","new","about:blank"/u);
		const rootCalls = calls
			.split("\n")
			.filter((line) => line.includes(sessionName))
			.join("\n");
		assert.doesNotMatch(rootCalls, /,"close"\]/u);

		assert.equal((await run(["close"])).isError, false);
		assert.equal((await run(["read", url])).isError, false);
		const daemonState = join(cwd, `${sessionName}.fixture.json`);
		assert.equal(existsSync(daemonState), true);
		assert.equal((await run(["close"])).isError, false);
		assert.equal(existsSync(daemonState), false);
	});
});
