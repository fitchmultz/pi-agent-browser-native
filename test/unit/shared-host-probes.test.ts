import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import fs, {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { authFollowUpCommand } from "../../extensions/agent-browser/lib/auth-messages.js";
import {
	closeHostViaCdp,
	closeTargetViaCdp,
	listPageTargets,
} from "../../extensions/agent-browser/lib/browser-cdp.js";
import { CDP_CLOSE_TIMEOUT_MS } from "../../extensions/agent-browser/lib/browser-timing.js";
import {
	classifyDarwinAuthWindowOutput,
	probeDarwinAuthWindowState,
} from "../../extensions/agent-browser/lib/darwin-auth-window.js";
import { closeSharedAttachedSession } from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	hasHeadedOrDebugHold,
	probeProfileEndpoint,
} from "../../extensions/agent-browser/lib/shared-host-probe.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import {
	countLiveOwnersReadOnlyAsync,
	maybeStopUnusedSharedHost,
	reapWatchedHost,
} from "../../extensions/agent-browser/lib/shared-reap.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { closeServer, listenOnLoopback } from "../helpers.js";
import { fixtureBrowserId, newSharedProfile } from "../shared-fixtures.js";

const sharedConfig = { mode: "shared", idleTimeoutMs: 0 } as const;

async function startWsCdpServer(
	t: TestContext,
	browserId: string,
	onConnection: (peer: WebSocket) => void,
) {
	const server = createServer((req, res) => {
		res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}${browserId}` }));
	});
	const wsServer = new WebSocketServer({ server });
	wsServer.on("connection", onConnection);
	t.after(async () => {
		for (const peer of wsServer.clients) {
			peer.terminate();
		}
		wsServer.close();
		await closeServer(server);
	});
	const port = await listenOnLoopback(server);
	return { port, wsServer };
}

await describe("CDP transport safety", async () => {
	for (const outcome of [
		"peer close",
		"CDP timeout",
		"caller abort",
		"abort after timeout",
	] as const) {
		await it(
			`cleans up the CDP socket and abort listener after ${outcome}`,
			{ timeout: 8_000 },
			async (t) => {
				const browserId = "/devtools/browser/close-fixture";
				const request = Promise.withResolvers<string>();
				const peerClosed = Promise.withResolvers<number>();
				const caller = new AbortController();
				const reason = new Error("Caller cancelled CDP close");
				const deadline = new AbortController();
				if (outcome === "CDP timeout" || outcome === "abort after timeout") {
					const timeout = AbortSignal.timeout.bind(AbortSignal);
					t.mock.method(AbortSignal, "timeout", (ms: number) =>
						ms === CDP_CLOSE_TIMEOUT_MS ? deadline.signal : timeout(ms),
					);
				}
				const { port, wsServer } = await startWsCdpServer(t, browserId, (peer) => {
					peer.once("close", peerClosed.resolve);
					peer.once("message", (message) => {
						assert.ok(Buffer.isBuffer(message));
						request.resolve(message.toString("utf8"));
						if (outcome === "peer close") {
							peer.close(1000);
							return;
						}
						peer.pause();
						if (outcome === "CDP timeout") {
							deadline.abort(new DOMException("CDP deadline", "TimeoutError"));
						} else if (outcome === "caller abort") {
							caller.abort(reason);
						} else {
							deadline.abort(new DOMException("CDP deadline", "TimeoutError"));
							caller.abort(reason);
						}
					});
				});

				const closing = closeHostViaCdp({ port, browserId }, caller.signal);
				if (outcome === "caller abort" || outcome === "abort after timeout") {
					await assert.rejects(closing, (error) => error === reason);
				} else {
					assert.equal(await closing, true);
				}
				assert.deepEqual(JSON.parse(await request.promise), { id: 1, method: "Browser.close" });
				for (const peer of wsServer.clients) {
					peer.resume();
				}
				assert.equal(await peerClosed.promise, outcome === "peer close" ? 1000 : 1006);
				assert.deepEqual(getEventListeners(caller.signal, "abort"), []);
			},
		);
	}

	await it("does not follow redirects from local CDP or leave HTTP error bodies unread", async (t) => {
		let redirected = 0;
		const server = createServer((req, res) => {
			if (req.url === "/redirected") {
				redirected += 1;
				res.end("[]");
				return;
			}
			res.writeHead(307, { location: "/redirected" }).end();
		});
		t.after(() => closeServer(server));
		const port = await listenOnLoopback(server);
		await assert.rejects(listPageTargets(port));
		assert.equal(await closeTargetViaCdp(port, "T3"), "failed");
		assert.equal(redirected, 0);
		const cancel = t.mock.fn();
		t.mock.method(
			globalThis,
			"fetch",
			async () => new Response(new ReadableStream({ cancel }), { status: 503 }),
		);
		await assert.rejects(listPageTargets(port), /HTTP 503/u);
		assert.equal(cancel.mock.callCount(), 1);
	});
});

await describe("shared host probes, holds, and watchers", async () => {
	for (const code of ["EACCES", "EIO"] as const) {
		await it(`does not close a live shared host when the tab scan encounters ${code}`, async (t) => {
			const { cwd, profileDir, tabs, env } = newSharedProfile(t);
			const messages: string[] = [];
			const { port } = await startWsCdpServer(t, fixtureBrowserId, (peer) => {
				peer.on("message", (message) => {
					assert.ok(Buffer.isBuffer(message));
					messages.push(message.toString("utf8"));
					peer.close(1000);
				});
			});
			const candidate = { port, browserId: fixtureBrowserId, profileDir, hostSession: "host" };
			const endpointFile = join(profileDir, "DevToolsActivePort");
			writeFileSync(endpointFile, `${port}\n${fixtureBrowserId}\n`);
			const marker = sessionPath("live", cwd, env);
			writeSessionMarker(marker, { ...candidate, owners: [process.pid] });
			assert.equal(await countLiveOwnersReadOnlyAsync(env, profileDir, candidate), 1);
			if (code === "EACCES") {
				const read = fs.readdirSync;
				t.mock.method(fs, "readdirSync", (...args: Parameters<typeof read>) => {
					if (args[0] === tabs) {
						throw Object.assign(new Error("Cannot read active tab leases"), { code });
					}
					return read(...args);
				});
			} else {
				const stat = fs.statSync;
				t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
					if (args[0] === marker) {
						throw Object.assign(new Error("I/O error statting the live marker"), { code });
					}
					return stat(...args);
				});
			}
			syncBuiltinESMExports();
			const stop = () => maybeStopUnusedSharedHost({ cwd, env, released: [candidate] });
			try {
				assert.equal(await stop(), false);
				assert.deepEqual(messages, []);
				assert.equal(existsSync(endpointFile), true);
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.equal(await stop(), false);
			rmSync(tabs, { recursive: true });
			assert.equal(await stop(), true);
			assert.deepEqual(messages, ['{"id":1,"method":"Browser.close"}']);
		});
	}

	await it("keeps the tab reserved by a live daemon-only approval and ignores non-file tab markers", async (t) => {
		const { fixtures, cwd, profileDir, tabs, env } = newSharedProfile(t);
		const { port, closedTargets } = await fixtures.startMockCdpServer();
		const endpoint = { port, browserId: fixtureBrowserId };
		mkdirSync(join(tabs, "unrelated.json"));
		symlinkSync(join(tabs, "missing"), join(tabs, "dangling.json"));
		const sessionName = "owner";
		mkdirSync(join(tabs, `${sessionName}.json`));
		writeSessionMarker(sessionPath(sessionName, cwd, env), {
			...endpoint,
			owners: [process.pid],
			profileDir,
			ownedTargetIds: ["T3", "T4", "T_ORPHAN"],
		});
		for (const [name, existingTarget, owners, browserId] of [
			["live", "T3", [process.pid], fixtureBrowserId],
			["other-host", "T4", [process.pid], "/devtools/browser/other"],
			["dead", "T_ORPHAN", [], fixtureBrowserId],
		] as const) {
			writeSessionMarker(sessionPath(name, cwd, env), {
				daemonOnly: true,
				owners: [...owners],
				pendingApproval: {
					id: name,
					action: "tab_switch",
					attachment: { port, browserId, profileDir, existingTarget },
				},
			});
		}
		assert.equal(await countLiveOwnersReadOnlyAsync(env, profileDir, endpoint), 2);
		assert.equal((await closeSharedAttachedSession({ cwd, env, sessionName })).closed, true);
		assert.deepEqual(closedTargets, ["T4", "T_ORPHAN"]);
	});

	await it("keeps questionable generation and auth holds without reporting an invalid PID", async (t) => {
		const { fixtures, profileDir, env } = newSharedProfile(t);
		const { port } = await fixtures.startMockCdpServer();
		const hold = join(profileDir, ".pi-headed-hold.json");
		const host = join(profileDir, ".pi-host.json");
		const auth = join(profileDir, ".pi-auth.json");
		writeFileSync(join(profileDir, "DevToolsActivePort"), `${port}\n${fixtureBrowserId}\n`);
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), false);
		mkdirSync(hold);
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		rmSync(hold, { recursive: true });
		writeFileSync(hold, "{");
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		const generation = { port, browserId: fixtureBrowserId };
		for (const pid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			writeFileSync(hold, JSON.stringify({ ...generation, pid }));
			assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
			assert.equal(
				(await inspectSharedHostStatus(sharedConfig, undefined, env)).headedHoldPid,
				undefined,
			);
		}
		writeFileSync(hold, JSON.stringify({ ...generation, pid: process.pid }));
		writeFileSync(host, "{");
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		assert.deepEqual(await probeProfileEndpoint(profileDir, { env }), {
			kind: "inconclusive",
			error: `Cannot verify shared browser process marker ${host}.`,
		});
		rmSync(hold);
		writeFileSync(auth, "{");
		assert.equal(await hasHeadedOrDebugHold(profileDir, env), true);
		const status = await inspectSharedHostStatus(sharedConfig, undefined, env);
		assert.equal(status.running, false);
		assert.equal(status.authWindowPid, undefined);
		assert.equal(status.hostPid, undefined);
		assert.equal(readFileSync(auth, "utf8"), "{");
		assert.equal(readFileSync(host, "utf8"), "{");
	});

	await it(
		"uses the caller environment for process probes and keeps unknown watcher generations",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { cwd, profileDir, env } = newSharedProfile(t);
			t.mock.property(process, "platform", "darwin");
			const marker = join(profileDir, ".pi-host.json");
			const auth = join(profileDir, ".pi-auth.json");
			const watch = { profileDir, hostSession: "pi-shared-browser" };
			const watchEnv = {
				...env,
				PATH: cwd,
				PI_AGENT_BROWSER_WATCH_HOST_PID: String(process.pid),
				PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
			};
			const creationTime = "Tue Jan  1 01:02:03 2030";
			const ps = (command: string) =>
				writeFileSync(join(cwd, "ps"), `#!/bin/sh\nprintf '%s\\n' '${creationTime} ${command}'\n`, {
					mode: 0o755,
				});
			writeFileSync(marker, JSON.stringify({ pid: process.pid, creationTime }));
			writeFileSync(join(profileDir, ".pi-host-watch.pid"), String(process.pid));
			assert.deepEqual(await probeProfileEndpoint(profileDir, { env: watchEnv }), {
				kind: "inconclusive",
			});
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			ps(`/opt/chromium/chromium --user-data-dir=${profileDir}`);
			assert.equal(
				(await inspectSharedHostStatus(sharedConfig, undefined, watchEnv)).hostPid,
				process.pid,
			);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			ps("/opt/chromium/chromium --user-data-dir=/unrelated-profile");
			writeFileSync(auth, readFileSync(marker));
			assert.deepEqual(await probeProfileEndpoint(profileDir, { env: watchEnv }), {
				kind: "absent",
			});
			assert.equal(await hasHeadedOrDebugHold(profileDir, watchEnv), false);
			writeFileSync(marker, "{");
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			const reason = new Error("probe cancelled");
			await assert.rejects(
				probeProfileEndpoint(profileDir, { signal: AbortSignal.abort(reason) }),
				(error) => error === reason,
			);
		},
	);

	await it(
		"preserves the unverified marker diagnosis when the browser endpoint responds inconclusively",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { fixtures, cwd, profileDir, env } = newSharedProfile(t);
			const cdp = await fixtures.startMockCdpServer();
			cdp.versionStatus = 503;
			const marker = join(profileDir, ".pi-host.json");
			const body = JSON.stringify({
				port: cdp.port,
				browserId: fixtureBrowserId,
				pid: process.pid,
			});
			writeFileSync(marker, body);
			writeFileSync(join(profileDir, "DevToolsActivePort"), `${cdp.port}\n${fixtureBrowserId}\n`);
			t.mock.property(process, "platform", "darwin");
			const options = { cwd, env: { ...env, PATH: cwd }, config: sharedConfig };
			await assert.rejects(
				ensureSharedHost(options),
				new RegExp(
					`points to PID ${process.pid}, but its process identity could not be verified`,
					"u",
				),
			);
			assert.equal(readFileSync(marker, "utf8"), body);
			rmSync(marker);
			await assert.rejects(ensureSharedHost(options), /CDP endpoint did not respond cleanly/u);
		},
	);

	await it("retries an unreadable watcher registration and removes it only if it matches", async (t) => {
		const { cwd, profileDir, env } = newSharedProfile(t);
		const file = join(profileDir, ".pi-host-watch.pid");
		const watch = { profileDir, hostSession: "pi-shared-browser" };
		const watchEnv = {
			...env,
			PI_AGENT_BROWSER_WATCH_HOST_PID: String(process.pid),
			PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
		};
		writeFileSync(file, String(process.pid));
		const read = fs.readFileSync;
		t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
			if (args[0] === file) {
				throw Object.assign(new Error("I/O error reading the watcher registration"), {
					code: "EIO",
				});
			}
			return read(...args);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert.equal(readFileSync(file, "utf8"), String(process.pid));
		assert.equal(
			await reapWatchedHost(watch, cwd, {
				...watchEnv,
				PI_AGENT_BROWSER_WATCH_PID: String(process.pid + 1),
			}),
			true,
		);
		assert.equal(readFileSync(file, "utf8"), String(process.pid));
		assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
		assert.equal(existsSync(file), false);
		assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
	});

	await it(
		"retries a watched host if a root marker arrives after the reap snapshot",
		{ skip: process.platform === "win32" },
		async (t) => {
			const { fixtures, cwd, profileDir, env } = newSharedProfile(t);
			const { port } = await fixtures.startMockCdpServer();
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			t.after(async () => {
				if (child.exitCode === null && child.signalCode === null) {
					const exited = once(child, "exit");
					child.kill("SIGTERM");
					await exited;
				}
			});
			const pid = child.pid;
			assert.ok(pid !== undefined);
			t.mock.property(process, "platform", "darwin");
			const creationTime = "Tue Jan  1 01:02:03 2030";
			const hostSession = "pi-shared-browser";
			const endpoint = { port, browserId: fixtureBrowserId };
			const path = sessionPath("late", cwd, env);
			const lateMarker = { ...endpoint, profileDir, hostSession, sessionName: "late", owners: [] };
			const seen = join(cwd, "first-probe");
			writeFileSync(join(profileDir, "DevToolsActivePort"), `${port}\n${fixtureBrowserId}\n`);
			writeFileSync(
				join(profileDir, ".pi-host.json"),
				JSON.stringify({ ...endpoint, pid, creationTime }),
			);
			writeFileSync(join(profileDir, ".pi-host-watch.pid"), String(process.pid));
			writeFileSync(
				join(cwd, "ps"),
				`#!/bin/sh
if [ ! -f "${seen}" ]; then
  printf '%s\\n' '${JSON.stringify(lateMarker)}' > "${path}"
  printf done > "${seen}"
fi
printf '%s\\n' '${creationTime} /opt/chromium/chromium --user-data-dir=${profileDir}'
`,
				{ mode: 0o755 },
			);
			const watch = { profileDir, hostSession };
			const watchEnv = {
				...env,
				PATH: cwd,
				PI_AGENT_BROWSER_WATCH_HOST_PID: String(pid),
				PI_AGENT_BROWSER_WATCH_PID: String(process.pid),
			};
			const stat = fs.statSync;
			const unavailable = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
				if (args[0] === path) {
					throw Object.assign(new Error("I/O error statting the late marker"), { code: "EIO" });
				}
				return stat(...args);
			});
			syncBuiltinESMExports();
			try {
				assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			} finally {
				unavailable.mock.restore();
				syncBuiltinESMExports();
			}
			assert.equal(existsSync(path), true);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), true);
			rmSync(path);
			rmSync(seen);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), false);
			assert.equal(existsSync(path), true);
			assert.equal(await reapWatchedHost(watch, cwd, watchEnv), true);
			assert.equal(existsSync(path), false);
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), false);
		},
	);
});

await describe("platform auth window and follow-up helpers", async () => {
	await it("classifies macOS window output and rejects with the caller's abort reason", async () => {
		assert.equal(classifyDarwinAuthWindowOutput(" open\n"), "open");
		assert.equal(classifyDarwinAuthWindowOutput("none\n"), "none");
		assert.equal(classifyDarwinAuthWindowOutput("open\nextra"), "unknown");
		const caller = new AbortController();
		const reason = new Error("window probe cancelled");
		const env = { PATH: "/test" };
		await assert.rejects(
			probeDarwinAuthWindowState(123, env, caller.signal, async (pid, actualEnv, signal) => {
				assert.equal(pid, 123);
				assert.equal(env, actualEnv);
				assert.equal(signal, caller.signal);
				caller.abort(reason);
				throw new Error("child was interrupted");
			}),
			(error) => error === reason,
		);
		assert.equal(
			await probeDarwinAuthWindowState(0, env, undefined, async () => assert.fail("invalid pid")),
			"unknown",
		);
		assert.equal(
			await probeDarwinAuthWindowState(123, env, undefined, async () => {
				throw new Error("probe unavailable");
			}),
			"unknown",
		);
	});

	await it("quotes Windows auth profiles as PowerShell literals", (t) => {
		const win32 = t.mock.property(process, "platform", "win32");
		assert.equal(
			authFollowUpCommand("cli", "%USERNAME%"),
			"pi-agent-browser.ps1 auth --profile '%USERNAME%' --headless",
		);
		assert.equal(
			authFollowUpCommand("cli", "O'Brien $name"),
			"pi-agent-browser.ps1 auth --profile 'O''Brien $name' --headless",
		);
		assert.equal(
			authFollowUpCommand("cli", "-O’Brien"),
			"pi-agent-browser.ps1 auth '--profile=-O’’Brien' --headless",
		);
		assert.equal(
			authFollowUpCommand("slash", "O'Brien $name"),
			`/browser-auth --profile "O'Brien $name" --headless`,
		);
		win32.mock.restore();
		t.mock.property(process, "platform", "darwin");
		assert.equal(
			authFollowUpCommand("cli", "%PROFILE%"),
			"pi-agent-browser auth --profile %PROFILE% --headless",
		);
	});
});
