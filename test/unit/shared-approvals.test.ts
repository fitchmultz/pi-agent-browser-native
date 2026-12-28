import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	ensureSharedHost,
	closeSharedAttachedSession,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	readActiveDaemonPid,
	sessionPath,
} from "../../extensions/agent-browser/lib/shared-session.js";
import { resolveUpstreamNamespace } from "../../extensions/agent-browser/lib/upstream-launch-flags.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";
import {
	createSharedFixtureTracker,
	ensureSessionAttachedToSharedHost,
	makeFakeAgentBrowser,
} from "../shared-fixtures.js";

const fixtures = createSharedFixtureTracker();
afterEach(() => fixtures.cleanup());

nodeDescribe("shared session approvals & native inventory", () => {
	nodeIt(
		"uses the Unix account home for native inventory when HOME is empty or unset",
		{ skip: process.platform === "win32" },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "piab-account-home-"));
			fixtures.tempDirs.push(dir);
			// Inventory only inspects a PID. Use the running test host, never a child mid-startup.
			const { pid, execPath: bin } = process;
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
		},
	);

	nodeIt(
		"follows symlinks before resolving parent components in native socket and config paths",
		{ skip: process.platform === "win32" },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-inventory-"));
			fixtures.tempDirs.push(dir);
			const cwd = join(dir, "cwd");
			const { pid, execPath: bin } = process;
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
		const rootId = "approval-root";
		const ctx = await createTestToolContext(cwd, rootId);
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
		const run = (args: string[], signal?: AbortSignal) =>
			tool.execute("approval", { args }, signal, undefined, ctx);
		const sessionName = buildRootSessionName(rootId);
		const marker = sessionPath(sessionName, cwd, env);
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

	nodeIt("routes approval instructions back to bypass and explicitly named daemons", async () => {
		const { cwd, run } = await setupTabApproval("click");
		const cfgPath = join(cwd, "custom-ns.json");
		writeFileSync(cfgPath, JSON.stringify({ namespace: "from-cfg" }), "utf8");
		for (const flags of [
			["--headed"],
			["--session", "named"],
			["--namespace", "work", "--session", "demo"],
			["--config", cfgPath, "--session", "cfgdemo"],
		]) {
			const parked = await run([...flags, "--confirm-actions", "click", "click", "@e1"]);
			const data = expectRecord(expectRecord(parked.structuredContent).data);
			const name = parked.details.session;
			assert.ok(name !== undefined);
			if (flags.includes("--headed")) {
				assert.match(name, /^pi-bypass-/u);
			} else {
				const sessionIdx = flags.indexOf("--session");
				assert.equal(name, flags[sessionIdx + 1]);
			}
			const id = data.confirmation_id;
			assert.ok(typeof id === "string");
			const expectedPrefix = flags.includes("--headed") ? `--session ${name}` : flags.join(" ");
			assert.equal(data.confirm, `${expectedPrefix} confirm ${id}`);
			assert.equal(data.deny, `${expectedPrefix} deny ${id}`);
			const resolveWith = flags.includes("--namespace") ? data.confirm : data.deny;
			const resolved = await run(resolveWith.split(" "));
			assert.equal(resolved.isError, false);
			const resolvedData = expectRecord(expectRecord(resolved.structuredContent).data);
			if (flags.includes("--namespace")) {
				assert.equal(resolvedData.confirmed, true);
			} else {
				assert.equal(resolvedData.denied, true);
			}
		}
	});

	nodeIt("never replaces a read approval with a policy-gated daemon info probe", async () => {
		const { cdp, log, run } = await setupTabApproval("read,session_info");
		const url = `http://127.0.0.1:${cdp.port}/original-read`;
		const read = await run(["read", url]);
		const data = expectRecord(expectRecord(read.structuredContent).data);
		assert.equal(data.action, "read");
		const approval = String(data.confirmation_id);
		const replacement = expectRecord(
			expectRecord((await run(["read", `${url}/replacement`])).structuredContent).data,
		);
		assert.equal(replacement.action, "read");
		assert.equal(replacement.confirmation_id, approval);
		assert.equal(
			replacement.message,
			`Previous command pending (read ${url}); this command did not run. Run "confirm ${approval}" to execute it or "deny ${approval}" to cancel.`,
		);
		assert.equal(replacement.confirm, `confirm ${approval}`);
		assert.equal(replacement.deny, `deny ${approval}`);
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
		const firstId = String(first.confirmation_id);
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

	nodeIt("tracks approvals from ordinary shared commands without replacing their tab", async () => {
		const { cdp, log, run, record } = await setupTabApproval("click");
		const url = `http://127.0.0.1:${cdp.port}/next`;
		const parked = await run(["click", "--", "#control"]);
		const approval = parseJsonRecord(getFirstText(parked.content));
		assert.equal(approval.action, "click");
		assert.equal(approval.confirmation_required, true);
		assert.equal(record().targetId, "T2");
		const approvalId = String(approval.confirmation_id);
		assert.deepEqual(parseJsonRecord(getFirstText((await run(["read", url])).content)), {
			confirmation_required: true,
			confirmation_id: approvalId,
			action: "click",
			message: `Previous command pending (click -- #control); this command did not run. Run "confirm ${approvalId}" to execute it or "deny ${approvalId}" to cancel.`,
			confirm: `confirm ${approvalId}`,
			deny: `deny ${approvalId}`,
		});
		assert.equal((await run(["confirm", String(approval.confirmation_id)])).isError, false);
		assert.equal((await run(["get", "title"])).isError, false);
		assert.equal(record().targetId, "T2");
		const calls = readFileSync(log, "utf8");
		assert.equal(calls.match(/"--cdp"/gu)?.length, 1);
		assert.match(calls, /"click","--","#control"/u);
	});

	nodeIt("releases pending attachment hosts on shutdown and crash recovery", async () => {
		for (const crash of [false, true]) {
			const { cwd, env, sessionName, park, record, ctx } = await setupTabApproval();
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

		const activePort = join(cwd, "profile", "DevToolsActivePort");
		assert.ok(existsSync(activePort));
		const denied = await run(["deny", firstId]);
		assert.equal(denied.isError, false);
		assert.equal(existsSync(activePort), false);
		assert.equal(record().pendingApproval, undefined);
		assert.equal(record().port, undefined);

		const staleId = await park();
		const statePath = join(cwd, `${sessionName}.fixture.json`);
		// Simulate the root daemon being replaced while a marker survives on disk.
		writeFileSync(statePath, JSON.stringify({ active: true, confirm: "tab_new" }));
		rmSync(join(cwd, `${sessionName}.pid`));
		assert.ok(existsSync(activePort));
		assert.equal((await run(["confirm", staleId])).isError, true);
		assert.equal(existsSync(activePort), false);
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
					message: `Previous command pending (--json get title); this command did not run. Run "confirm ${id}" to execute it or "deny ${id}" to cancel.`,
					confirm: `confirm ${id}`,
					deny: `deny ${id}`,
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
		fixtures.tempDirs.push(cwd);
		const { port } = await fixtures.startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const env = createIsolatedTestEnv({
			AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
			...(await fixtures.fakeRootEnv(cwd, log, port)),
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
			PI_AGENT_BROWSER_MODE: "shared",
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		});
		const rootId = "policy-root";
		const ctx = await createTestToolContext(cwd, rootId);
		const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
			fixtures.tempDirs.push(cwd);
			const { port } = await fixtures.startMockCdpServer();
			const log = join(cwd, "calls.jsonl");
			const env = createIsolatedTestEnv({
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "no-local-browser"),
				...(await fixtures.fakeRootEnv(cwd, log, port)),
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config"),
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			});
			const ctx = await createTestToolContext(cwd, "cold-root");
			const tool = createBrowserTool(createTestEventsPi(), {}, { env });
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
			fixtures.tempDirs.push(dir);
			const cdp = await fixtures.startMockCdpServer();
			const profile = join(dir, "profile");
			mkdirSync(profile);
			const portFile = join(profile, "DevToolsActivePort");
			writeFileSync(portFile, `${cdp.port}\n/devtools/browser/old-owner\n`);
			const log = join(dir, "calls.jsonl");
			const env = createIsolatedTestEnv({
				PI_AGENT_BROWSER_PROFILE_ROOT: dir,
				PI_AGENT_BROWSER_BIN: makeFakeAgentBrowser(dir, log, cdp.port),
			});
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
});
