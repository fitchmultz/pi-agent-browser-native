import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
	type AgentSession,
	SessionManager,
	type SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import { ensureSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { readSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { LOGICAL_STATE_CUSTOM_TYPE } from "../../src/portable/logical-state.js";
import { createIsolatedTestEnv } from "../helpers.js";
import {
	createSharedFixtureTracker,
	ensureSessionAttachedToSharedHost,
} from "../shared-fixtures.js";
import { callBrowser, openExtensionSession } from "./extension-session-fixture.js";

const posix = { skip: process.platform === "win32" };

async function createLifecycleFixture(t: TestContext, mode = "shared") {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const fixtures = createSharedFixtureTracker();
	cleanup.defer(fixtures.cleanup);
	const cwd = mkdtempSync(join(tmpdir(), "piab-extension-lifecycle-"));
	fixtures.tempDirs.push(cwd);
	const cdp = await fixtures.startMockCdpServer();
	const fake = await fixtures.fakeRootEnv(cwd, join(cwd, "calls.jsonl"), cdp.port);
	const env = createIsolatedTestEnv({
		...fake,
		HOME: cwd,
		PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
		PI_AGENT_BROWSER_MODE: mode,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
		AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing-browser"),
	});

	return {
		cwd,
		env,
		cdp,
		fake,
		open: async (sessionId: string, sessionEnv = env) => {
			const session = await openExtensionSession(
				cwd,
				sessionEnv,
				SessionManager.inMemory(cwd, { id: sessionId }),
			);
			cleanup.defer(() => session.dispose());
			return session;
		},
	};
}

function quit(session: AgentSession) {
	return session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
}

for (const childUsesBrowser of [false, true]) {
	await it(
		childUsesBrowser
			? "keeps a reloaded direct parent's lease when a same-PID child opens the browser and quits"
			: "keeps a reloaded direct parent's lease when a same-PID child quits unused",
		posix,
		async (t) => {
			const { cwd, env, fake, open } = await createLifecycleFixture(t, "ephemeral");
			const root = "direct-parent";
			const sessionName = buildRootSessionName(root);
			const marker = sessionPath(sessionName, cwd, env);
			const pidFile = join(cwd, `${sessionName}.pid`);
			const parent = await open(root);
			await parent.bindExtensions({});
			await callBrowser(parent, "parent");
			await parent.reload();
			assert.partialDeepStrictEqual(readSessionMarker(marker), {
				leases: [{ handoff: true, sessionId: root }],
			});

			const child = await open("direct-child", {
				...env,
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_ROOT_SESSION_ID: root,
			});
			await child.bindExtensions({});
			if (childUsesBrowser) {
				await callBrowser(child, "child");
				assert.equal(readSessionMarker(marker)?.leases?.length, 2);
			}
			await quit(child);
			assert.deepEqual(
				readSessionMarker(marker)?.leases?.map(({ sessionId, handoff }) => ({
					sessionId,
					handoff,
				})),
				[{ sessionId: root, handoff: true }],
			);
			assert.equal(readFileSync(pidFile, "utf8"), fake.FAKE_DAEMON_PID);
			await quit(parent);
			assert.equal(existsSync(pidFile), false);
			assert.equal(existsSync(marker), false);
		},
	);
}

for (const [state, ownerPid] of [
	["active", process.pid],
	["reloaded", process.pid],
	["active", process.ppid],
] as const) {
	await it(
		`keeps the ${state} shared parent's tab and approval when a ${ownerPid === process.pid ? "same" : "different"}-PID direct child quits`,
		posix,
		async (t) => {
			const { cwd, env, cdp, fake, open } = await createLifecycleFixture(t);
			const root = "shared-parent";
			const sessionName = buildRootSessionName(root);
			const marker = sessionPath(sessionName, cwd, env);
			const pidFile = join(cwd, `${sessionName}.pid`);
			const parent = await open(root);
			await parent.bindExtensions({});
			const params = {
				args: ["--confirm-actions", "click", "click", "@e1"],
			};
			if (ownerPid === process.pid) {
				await callBrowser(parent, "approve", params);
			} else {
				const tool = parent.getToolDefinition("agent_browser");
				assert.ok(tool);
				const ctx = {
					...parent.extensionRunner.createToolContext("approve", undefined),
					managedHost: { owner: { pid: ownerPid }, ready: Promise.resolve(true) },
				};
				const result = await tool.execute("approve", params, undefined, undefined, ctx);
				assert.notEqual(result.isError, true, JSON.stringify(result));
			}
			const approval = readSessionMarker(marker)?.pendingApproval;
			assert.ok(approval?.id !== undefined);
			if (state === "reloaded") {
				await parent.reload();
				assert.equal(readSessionMarker(marker)?.sharedClaims?.[0]?.handoff, true);
			}

			const child = await open("direct-child", {
				...env,
				PI_AGENT_BROWSER_MODE: "ephemeral",
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_ROOT_SESSION_ID: root,
			});
			await child.bindExtensions({});
			await callBrowser(child, "child");
			assert.equal(readSessionMarker(marker)?.leases?.length, 1);
			await quit(child);
			const remaining = readSessionMarker(marker);
			assert.deepEqual(remaining?.pendingApproval, approval);
			assert.deepEqual(remaining.sharedOwners, [ownerPid]);
			assert.equal(remaining.leases, undefined);
			assert.deepEqual(cdp.closedTargets, []);
			assert.equal(readFileSync(pidFile, "utf8"), fake.FAKE_DAEMON_PID);
			if (ownerPid === process.pid) {
				await quit(parent);
			} else {
				await closeSharedAttachedSession({ cwd, env, sessionName, ownerPid, sessionId: root });
			}
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(existsSync(pidFile), false);
			assert.equal(existsSync(marker), false);
		},
	);
}

for (const sibling of [false, true]) {
	await it(
		sibling
			? "releases only the reloaded worker's shared claim when another PID still owns the tab"
			: "releases the last shared claim after a reload switches to direct mode",
		posix,
		async (t) => {
			const { cwd, env, cdp, open } = await createLifecycleFixture(t);
			const sessionId = "reload-root";
			const sessionName = buildRootSessionName(sessionId);
			const marker = sessionPath(sessionName, cwd, env);
			const pidFile = join(cwd, `${sessionName}.pid`);
			const session = await open(sessionId);
			await session.bindExtensions({});
			await callBrowser(session, "shared");
			const siblingOwner = { cwd, env, sessionName, ownerPid: process.ppid };
			if (sibling) {
				const host = await ensureSharedHost({
					cwd,
					env,
					config: { mode: "shared", idleTimeoutMs: 0 },
				});
				await ensureSessionAttachedToSharedHost({ ...siblingOwner, host });
			}
			env["PI_AGENT_BROWSER_MODE"] = "ephemeral";
			await session.reload();
			await callBrowser(session, "direct");
			await quit(session);
			if (sibling) {
				const remaining = readSessionMarker(marker);
				assert.deepEqual(remaining?.owners, [process.ppid]);
				assert.equal(remaining.leases, undefined);
				assert.deepEqual(cdp.closedTargets, []);
				assert.equal(existsSync(pidFile), true);
				await closeSharedAttachedSession(siblingOwner);
			}
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(existsSync(marker), false);
			assert.equal(existsSync(pidFile), false);
		},
	);
}

await it(
	"hands off the attached tab and restores its named profile from a reopened Pi transcript",
	posix,
	async (t) => {
		const { cwd, env, cdp } = await createLifecycleFixture(t);
		const sessionsDir = join(cwd, "sessions");
		mkdirSync(sessionsDir);
		const manager = SessionManager.create(cwd, sessionsDir);
		const rootId = manager.getSessionId();
		const sessionName = buildRootSessionName(rootId, "work");
		const marker = sessionPath(sessionName, cwd, env);
		const workProfileDir = join(cwd, "profiles", "work");
		const first = await openExtensionSession(cwd, env, manager);
		try {
			await first.bindExtensions({});
			manager.appendMessage({
				role: "user",
				content: "Inspect the work tab",
				timestamp: Date.now(),
			});
			await callBrowser(first, "work", { args: ["get", "title"], profile: "work" });
			const entry = manager
				.getBranch()
				.findLast(
					(item) => item.type === "custom" && item.customType === LOGICAL_STATE_CUSTOM_TYPE,
				);
			assert.ok(entry?.type === "custom");
			assert.partialDeepStrictEqual(entry.data, {
				rootId,
				profile: "work",
				tabMarker: { sessionName, hasAttachedTab: true },
			});
			assert.doesNotMatch(
				JSON.stringify(entry.data),
				/"(?:daemonPid|ownerPid|targetId|browserId|port)"\s*:/u,
			);
			assert.partialDeepStrictEqual(readSessionMarker(marker), {
				port: cdp.port,
				profileDir: workProfileDir,
			});

			const handoff: SessionShutdownEvent & { disposition: "handoff" } = {
				type: "session_shutdown",
				reason: "quit",
				disposition: "handoff",
			};
			await first.extensionRunner.emit(handoff);
			assert.equal(readSessionMarker(marker)?.sharedClaims?.[0]?.handoff, true);
			assert.deepEqual(cdp.closedTargets, []);
		} finally {
			await Promise.try(() => first.dispose());
		}

		// Discard local recovery data: the reopened transcript must supply the profile.
		rmSync(marker);
		rmSync(workProfileDir, { recursive: true, force: true });
		const sessionFile = manager.getSessionFile();
		assert.ok(sessionFile !== undefined);
		const resumed = await openExtensionSession(cwd, env, SessionManager.open(sessionFile));
		try {
			await resumed.bindExtensions({});
			await callBrowser(resumed, "resume");
			assert.partialDeepStrictEqual(readSessionMarker(marker), {
				port: cdp.port,
				profileDir: workProfileDir,
			});
			assert.equal(existsSync(join(cwd, "profile")), false);
			await quit(resumed);
			assert.deepEqual(cdp.closedTargets, ["T2"]);
			assert.equal(existsSync(marker), false);
		} finally {
			await Promise.try(() => resumed.dispose());
		}
	},
);

await it("warns when shared daemon close fails with blank CLI output", posix, async (t) => {
	const { open, fake } = await createLifecycleFixture(t);
	const session = await open("empty-warning");
	const ui = session.extensionRunner.getUIContext();
	const notify = t.mock.fn<typeof ui.notify>();
	await session.bindExtensions({ uiContext: { ...ui, notify } });
	await callBrowser(session, "shared");
	writeFileSync(
		fake.PI_AGENT_BROWSER_BIN,
		'#!/usr/bin/env node\nprocess.stdout.write("  \\n");\nprocess.stderr.write("  \\n");\nprocess.exit(1);\n',
		{ mode: 0o755 },
	);
	await quit(session);
	assert.ok(
		notify.mock.calls.some(
			({ arguments: [message, level] }) =>
				level === "warning" &&
				typeof message === "string" &&
				/Failed to close (?:shared browser session|browser daemon)/u.test(message),
		),
	);
});
