import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import {
	readLiveProcessMarker,
	readProcessMarker,
} from "../../extensions/agent-browser/lib/browser-profile-markers.js";
import {
	startDirectHeadlessHost,
	stopSharedHostLocked,
} from "../../extensions/agent-browser/lib/direct-browser.js";
import {
	probeProcess,
	readProcessCreationTime,
} from "../../extensions/agent-browser/lib/process-observation.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { browserFixture, readLaunches, waitFor } from "./direct-browser-fixture.js";

const unix = { skip: process.platform === "win32" };

await it(
	"waits for Chrome's SingletonLock to prove ownership before capturing it and again before publishing an endpoint",
	unix,
	async (t) => {
		const fixture = browserFixture(t);
		const { cwd, profileDir, env } = fixture;
		const lock = join(profileDir, "SingletonLock");
		const marker = join(profileDir, ".pi-host.json");
		let probes = 0;
		const port = await fixture.cdp(
			createServer((req, res) => {
				probes++;
				res.end(
					JSON.stringify({
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/fixture`,
					}),
				);
			}),
		);
		const source =
			process.platform === "linux"
				? 'process.title = "chrome --user-data-dir=" + dataDir + " --headless=new";'
				: "";
		const { executablePath, log } = fixture.browser(undefined, source);
		const removeLock = () => {
			rmSync(lock, { force: true });
			if (process.platform !== "linux") {
				writeFileSync(lock, "not a symlink yet");
			}
		};
		removeLock();
		const abort = new AbortController();
		const options = { cwd, profileDir, executablePath, env };
		const started = startDirectHeadlessHost({ ...options, signal: abort.signal });
		const settled = Promise.allSettled([started]);
		try {
			const { pid } = await waitFor(() => readLaunches(log)[0]);
			const restoreLock = () => {
				rmSync(lock, { force: true });
				symlinkSync(`${hostname()}-${pid}`, lock);
			};
			assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown");
			restoreLock();
			await waitFor(() => readProcessMarker(marker)?.creationTime);
			removeLock();
			writeFileSync(join(profileDir, "DevToolsActivePort"), `${port}\n/devtools/browser/fixture\n`);
			await waitFor(() => (probes >= 2 ? true : undefined));
			assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown");
			restoreLock();
			assert.equal((await started).port, port);
			assert.equal((await readLiveProcessMarker(marker))?.identity, "match");
		} finally {
			abort.abort();
			await settled;
		}
	},
);

await it(
	"keeps live ownership when the host ignores TERM and never sends CDP to a reused port",
	unix,
	async (t) => {
		const fixture = browserFixture(t);
		const { cwd, env, profileDir } = fixture;
		let id = "fixture";
		let upgrades = 0;
		const server = createServer((req, res) => {
			res.end(
				JSON.stringify({
					webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/${id}`,
				}),
			);
		});
		server.on("upgrade", (_req, socket) => {
			upgrades++;
			socket.destroy();
		});
		const port = await fixture.cdp(server);
		const { executablePath, log } = fixture.browser(port, 'process.on("SIGTERM", () => {});');
		const config = { mode: "shared", idleTimeoutMs: 0, executablePath } as const;
		const options = { config, cwd, env };
		await ensureSharedHost(options);
		const { pid } = await waitFor(() => readLaunches(log)[0]);
		const marker = join(profileDir, ".pi-host.json");
		const portFile = join(profileDir, "DevToolsActivePort");
		const birth = await readProcessCreationTime(pid);
		assert.ok(birth !== undefined);
		assert.equal(readProcessMarker(marker)?.creationTime, birth);
		id = "replacement";
		writeFileSync(portFile, `${port}\n/devtools/browser/${id}\n`);
		const status = await inspectSharedHostStatus(config, undefined, env);
		assert.equal(status.port, undefined);
		assert.equal(status.hostPid, pid);
		t.mock.property(browserTiming, "sigtermGraceMs", 120);
		await assert.rejects(stopSharedHost(options), /Shared browser .* is still running/u);
		assert.equal(upgrades, 0);
		assert.equal(readProcessMarker(marker)?.pid, pid);
		assert.ok(existsSync(portFile));
	},
);

await it("treats recycled auth and host PIDs as stale without terminating the unrelated process", async (t) => {
	const { cwd, profileDir, env } = browserFixture(t);
	const child = spawn(
		process.execPath,
		["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${profileDir}`],
		{ stdio: "ignore" },
	);
	const closed = once(child, "close");
	try {
		const pid = child.pid;
		assert.ok(pid !== undefined);
		symlinkSync(`${hostname()}-${pid}`, join(profileDir, "SingletonLock"));
		for (const file of [".pi-auth.json", ".pi-host.json"]) {
			writeFileSync(
				join(profileDir, file),
				JSON.stringify({ pid, executablePath: "/usr/bin/chromium" }),
			);
		}
		const config = { mode: "shared", idleTimeoutMs: 0 } as const;
		assert.equal((await inspectSharedHostStatus(config, undefined, env)).authWindowPid, undefined);
		await stopSharedHost({ config, cwd, env });
		assert.equal(existsSync(join(profileDir, ".pi-host.json")), false);
		assert.equal(probeProcess(pid), "live");
	} finally {
		child.kill();
		await closed;
	}
});

function mockDarwinPs(
	t: TestContext,
	cwd: string,
	profileDir: string,
	executable: string,
	preamble = "",
): string {
	t.mock.property(process, "platform", "darwin");
	const dir = join(cwd, "bin");
	mkdirSync(dir);
	writeFileSync(
		join(dir, "ps"),
		`#!/bin/sh\n${preamble}\nprintf '%s %s --user-data-dir=%s --headless=new\\n' 'Tue Jan  1 01:02:03 2030' ${JSON.stringify(executable)} ${JSON.stringify(profileDir)}\n`,
		{ mode: 0o755 },
	);
	return `${dir}:${process.env["PATH"] ?? ""}`;
}

for (const failure of ["ownership changes", "aborted ownership check"] as const) {
	await it(`never publishes a CDP endpoint after ${failure}`, unix, async (t) => {
		const fixture = browserFixture(t);
		const { cwd, profileDir, env } = fixture;
		const verified = join(cwd, "cdp-responded");
		const inspecting = join(cwd, "inspecting");
		const release = join(cwd, "release");
		const port = await fixture.cdp(
			createServer((req, res) => {
				writeFileSync(verified, "");
				res.end(
					JSON.stringify({
						webSocketDebuggerUrl: `ws://${req.headers.host ?? ""}/devtools/browser/fixture`,
					}),
				);
			}),
		);
		const { executablePath, log } = fixture.browser(port);
		const afterVerification =
			failure === "ownership changes"
				? "printf '%s\\n' 'Tue Jan  1 01:02:03 2030 /usr/bin/unrelated --other'; exit 0"
				: `: > ${JSON.stringify(inspecting)}; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.02; done`;
		env["PATH"] = mockDarwinPs(
			t,
			cwd,
			profileDir,
			executablePath,
			`if [ -f ${JSON.stringify(verified)} ]; then ${afterVerification}; fi`,
		);
		const abort = new AbortController();
		const started = startDirectHeadlessHost({
			cwd,
			profileDir,
			env,
			executablePath,
			signal: abort.signal,
		});
		const settled = Promise.allSettled([started]);
		try {
			if (failure === "ownership changes") {
				await assert.rejects(started, /lost profile ownership/u);
			} else {
				await waitFor(() => (existsSync(inspecting) ? true : undefined));
				abort.abort();
				writeFileSync(release, "");
				await assert.rejects(started, { name: "AbortError" });
				const [entry] = readLaunches(log);
				assert.ok(entry);
				assert.equal(probeProcess(entry.pid), "dead");
			}
			assert.equal(existsSync(join(profileDir, ".pi-host.json")), false);
		} finally {
			abort.abort();
			writeFileSync(release, "");
			await settled;
		}
	});
}

await it(
	"cancels a hanging CDP probe before its own timeout",
	{ ...unix, timeout: 5_000 },
	async (t) => {
		const fixture = browserFixture(t);
		const { cwd, profileDir, env } = fixture;
		const abort = new AbortController();
		const port = await fixture.cdp(
			createServer(() => {
				abort.abort();
			}),
		);
		const { executablePath, log } = fixture.browser(port);
		t.mock.property(browserTiming, "cdpProbeMs", 10_000);
		await assert.rejects(
			startDirectHeadlessHost({ cwd, profileDir, executablePath, env, signal: abort.signal }),
			{ name: "AbortError" },
		);
		const [entry] = readLaunches(log);
		assert.ok(entry);
		assert.equal(probeProcess(entry.pid), "dead");
	},
);

await it("identifies the corrupt delegated marker when stopping the host", unix, async (t) => {
	const { cwd, profileDir, env } = browserFixture(t);
	const marker = join(profileDir, ".pi-delegated.json");
	writeFileSync(marker, "{not-valid-json");
	await assert.rejects(
		stopSharedHostLocked({ cwd, profileDir, hostSession: "bad-delegation", env }),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			return error.message.includes(marker);
		},
	);
});
