import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { withDefaultIdleTimeoutEnv } from "../../extensions/agent-browser/lib/process.js";
import { matchesAgentBrowserDaemonProcess } from "../../extensions/agent-browser/lib/process-identity.js";
import { planSessionRoute } from "../../extensions/agent-browser/lib/session.js";
import {
	ensureSessionAttachedLocked,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { ensureSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import {
	reapDeadSessionsForEnsure,
	reapDeadTabMarkers,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import { parseArgv } from "../../src/portable/argv.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";
import {
	publishResourceEndpoint,
	resourceBrowserId,
	resourceRoot,
	resourceTempDir,
	sharedResourceConfig,
} from "./perf-resource-fixtures.js";

async function warmProfile(t: TestContext) {
	const fixtures = createSharedFixtureTracker();
	t.after(fixtures.cleanup);
	const cwd = resourceTempDir(t, "piab-warm-resource-");
	const cdp = await fixtures.startMockCdpServer();
	const profileDir = join(cwd, "profile");
	publishResourceEndpoint(profileDir, cdp.port);
	const env = resourceRoot(cwd);
	const options = { cwd, env, config: sharedResourceConfig };
	function deadMarker(targetId: string) {
		const path = sessionPath(targetId, cwd, env);
		writeSessionMarker(path, {
			port: cdp.port,
			browserId: resourceBrowserId,
			owners: [999_999_999],
			targetId,
		});
		return path;
	}
	return { fixtures, cdp, profileDir, options, deadMarker };
}

await describe(
	"shared attachment resource use",
	{ skip: process.platform === "win32" },
	async () => {
		for (const override of [undefined, "0"]) {
			await it(`passes ${override ?? "the default"} as the internal CLI version-check setting`, async (t) => {
				const {
					cdp,
					profileDir,
					options: { cwd },
				} = await warmProfile(t);
				const bin = join(cwd, "fake-agent-browser");
				writeFileSync(
					bin,
					`#!/usr/bin/env node
console.log(JSON.stringify({success:true, data:{targetId: process.env.AGENT_BROWSER_NO_VERSION_CHECK ?? "unset"}}));
`,
					{ mode: 0o755 },
				);
				const env = resourceRoot(cwd, {
					PI_AGENT_BROWSER_BIN: bin,
					AGENT_BROWSER_NO_VERSION_CHECK: override,
				});
				const options = {
					cwd,
					env,
					config: sharedResourceConfig,
					sessionName: "attach",
					ownerPid: process.pid,
					reserveProfileHost: true,
				};
				const host = {
					port: cdp.port,
					browserId: resourceBrowserId,
					profileDir,
					hostSession: "host",
					profileLabel: "default",
				};
				await withSharedSessionOwner(options, async ({ path }) => {
					await ensureSessionAttachedLocked({ ...options, host });
					const marker = readSessionMarker(path);
					assert.ok(marker?.port !== undefined);
					assert.equal(marker.targetId, override ?? "1");
				});
			});
		}

		await it("reuses a live daemon but reattaches if its prechecked PID file disappears", async (t) => {
			const { fixtures, cdp, profileDir, options: base } = await warmProfile(t);
			const { cwd } = base;
			const log = join(cwd, "calls");
			const env = { ...base.env, ...(await fixtures.fakeRootEnv(cwd, log, cdp.port)) };
			const sessionName = "pi-root-warm";
			const options = {
				...base,
				env,
				sessionName,
				ownerPid: process.pid,
				reserveProfileHost: true,
			};
			const pid = Number(env.FAKE_DAEMON_PID);
			const pidFile = join(cwd, `${sessionName}.pid`);
			writeFileSync(pidFile, String(pid));
			writeSessionMarker(sessionPath(sessionName, cwd, env), {
				port: cdp.port,
				browserId: resourceBrowserId,
				profileDir,
				pid,
				owners: [process.pid],
			});
			await withSharedSessionOwner(options, async ({ path, precheckDaemonPid }) => {
				assert.ok(precheckDaemonPid);
				const precheckedDaemonPid = await precheckDaemonPid();
				assert.equal(precheckedDaemonPid, pid);
				const host = await ensureSharedHost(options);
				await ensureSessionAttachedLocked({ ...options, host, precheckedDaemonPid });
				assert.equal(existsSync(log), false, "warm reuse must avoid a CLI invocation");
				rmSync(pidFile);
				await ensureSessionAttachedLocked({ ...options, host, precheckedDaemonPid });
				const marker = readSessionMarker(path);
				assert.ok(marker?.port !== undefined);
				assert.equal(marker.targetId, "T2");
			});
		});

		await it("reaps on new attachment after a warm ensure skipped housekeeping", async (t) => {
			const { fixtures, cdp, options: base, deadMarker } = await warmProfile(t);
			const env = {
				...base.env,
				...(await fixtures.fakeRootEnv(base.cwd, join(base.cwd, "calls"), cdp.port)),
			};
			const options = { ...base, env };
			const host = await ensureSharedHost(options);
			const marker = deadMarker("late-dead-tab");
			const attach = (sessionName: string, attachedHost: typeof host) => {
				const owned = { ...options, sessionName, ownerPid: process.pid, reserveProfileHost: true };
				return withSharedSessionOwner(owned, () =>
					ensureSessionAttachedLocked({ ...owned, host: attachedHost }),
				);
			};
			await attach("first", host);
			assert.equal(
				existsSync(marker),
				true,
				"the first attachment must not duplicate the completed scan",
			);
			const warmHost = await ensureSharedHost(options);
			assert.equal(existsSync(marker), true, "a warm ensure can reuse the completed scan");
			await attach("second", warmHost);
			assert.equal(
				existsSync(marker),
				false,
				"a new attachment must reap after a skipped warm scan",
			);
		});

		await it("rejects a recycled daemon PID and does not query ps after it dies", async (t) => {
			const cwd = resourceTempDir(t, "piab-ps-async-");
			const log = join(cwd, "ps-log");
			const output = join(cwd, "ps-output");
			const daemon = join(cwd, "agent-browser-fake");
			writeFileSync(daemon, "setInterval(() => {}, 60_000);\n");
			writeFileSync(
				join(cwd, "ps"),
				`#!/bin/sh
printf x >> ${JSON.stringify(log)}
cat ${JSON.stringify(output)}
`,
				{ mode: 0o755 },
			);
			const env = resourceRoot(cwd, {
				PATH: [cwd, process.env["PATH"] ?? ""].join(delimiter),
				PI_AGENT_BROWSER_BIN: daemon,
			});
			const child = spawn(process.execPath, [daemon], { stdio: "ignore" });
			const exited = once(child, "exit");
			t.after(async () => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGTERM");
				}
				await exited;
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			writeFileSync(output, `Tue Jan  1 01:02:03 2030 ${process.execPath} ${daemon}\n`);
			assert.equal(await matchesAgentBrowserDaemonProcess(pid, env, "darwin"), true);
			writeFileSync(output, "Tue Jan  1 01:02:04 2030 /usr/bin/unrelated-process --flag\n");
			assert.equal(await matchesAgentBrowserDaemonProcess(pid, env, "darwin"), false);
			const logBeforeDeath = readFileSync(log, "utf8");
			child.kill("SIGTERM");
			await exited;
			assert.equal(await matchesAgentBrowserDaemonProcess(pid, env, "darwin"), false);
			assert.equal(readFileSync(log, "utf8"), logBeforeDeath);
		});
	},
);

await it("throttles warm marker scans per profile root and reaps again after expiry", async (t) => {
	t.mock.property(browserTiming, "hostWatchEnabled", false);
	const a = await warmProfile(t);
	const b = await warmProfile(t);
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const marker = a.deadMarker("cold-a");
	await ensureSharedHost(a.options);
	assert.equal(existsSync(marker), false);
	const delayed = a.deadMarker("warm-a");
	const otherRoot = b.deadMarker("cold-b");
	now += 5_000;
	await ensureSharedHost(a.options);
	await ensureSharedHost(b.options);
	assert.equal(existsSync(delayed), true);
	assert.equal(existsSync(otherRoot), false);
	now += 20_000;
	await ensureSharedHost(a.options);
	assert.equal(existsSync(delayed), false);
});

await it("does not let concurrent failed force scans suppress a subsequent warm reap", async (t) => {
	const cwd = resourceTempDir(t, "piab-failed-reap-");
	const options = { cwd, env: resourceRoot(cwd), profileDir: join(cwd, "profile"), force: true };
	const gate = Promise.withResolvers<undefined>();
	const error = new Error("simulated tab close failure");
	const runReap = async () => {
		await gate.promise;
		throw error;
	};
	const first = reapDeadSessionsForEnsure({ ...options, runReap });
	const second = reapDeadSessionsForEnsure({ ...options, runReap });
	gate.resolve(undefined);
	await Promise.all([
		assert.rejects(first, (reason) => reason === error),
		assert.rejects(second, (reason) => reason === error),
	]);
	assert.equal(
		await reapDeadSessionsForEnsure({ ...options, force: false, runReap: async () => {} }),
		true,
	);
});

await it("closes independent dead tabs in parallel and retires both markers", async (t) => {
	const cwd = resourceTempDir(t, "piab-parallel-reap-");
	const env = resourceRoot(cwd);
	const targets = ["first", "second"];
	const markers = targets.map((targetId) => {
		const path = sessionPath(targetId, cwd, env);
		writeSessionMarker(path, { port: 9222, owners: [], targetId });
		return path;
	});
	const overlap = Promise.withResolvers<undefined>();
	const started = new Set<string>();
	const timeout = setTimeout(
		() => overlap.reject(new Error("Independent closes did not overlap")),
		2_000,
	);
	t.after(() => clearTimeout(timeout));
	const result = await reapDeadTabMarkers({
		cwd,
		env,
		callbacks: {
			async closeRecordedTarget(record) {
				assert.ok(record.targetId !== undefined);
				started.add(record.targetId);
				if (started.size === targets.length) {
					overlap.resolve(undefined);
				}
				await overlap.promise;
				return { closed: true };
			},
			inspectActiveDaemonPid: async () => ({ status: "dead" }),
			disconnectDaemon: async () => assert.fail("no daemon to disconnect"),
		},
	});
	assert.equal(result.reapedRecords.length, targets.length);
	assert.equal(markers.some(existsSync), false);
});

await it("defaults to a five-minute idle timeout only for headless ephemeral sessions without an override", () => {
	function idle(...flags: string[]) {
		return planSessionRoute({
			parsed: parseArgv([...flags, "open", "https://example.com"]),
			config: sharedResourceConfig,
			rootSessionId: "root",
			freshSessionName: "pi-fresh-test",
		}).defaultIdleTimeoutMs;
	}
	assert.equal(idle(), "300000");
	assert.equal(idle("--ignore-https-errors"), "300000");
	assert.equal(idle("--headed"), undefined);
	assert.equal(idle("--idle-timeout", "60000"), undefined);
	const timeout = "AGENT_BROWSER_IDLE_TIMEOUT_MS";
	assert.equal(withDefaultIdleTimeoutEnv({}, idle())[timeout], "300000");
	assert.equal(withDefaultIdleTimeoutEnv({ [timeout]: "900000" }, idle())[timeout], "900000");
});
