import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	HOST_WATCH_SCRIPT,
	hostWatchShell,
	startHostWatch,
} from "../../extensions/agent-browser/lib/host-watch.js";

function watchFixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "piab-watch-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const profile = join(root, "profile");
	const tabs = join(root, ".pi-tabs");
	const cli = join(root, "scripts", "config-cli.mjs");
	mkdirSync(profile);
	mkdirSync(tabs);
	mkdirSync(join(root, "scripts"));
	mkdirSync(join(root, "dist", "cli"), { recursive: true });
	writeFileSync(join(root, "dist", "cli", "config.js"), "");
	const pidFile = join(profile, ".pi-host-watch.pid");
	function start(source: string): ChildProcess {
		writeFileSync(cli, source);
		const watcher = spawn(
			"/bin/sh",
			[
				"-c",
				HOST_WATCH_SCRIPT,
				`pi-agent-browser-watch:${process.pid}:${profile}`,
				String(process.pid),
				profile,
				"watch-test",
				"0.02",
				"1",
				tabs,
				JSON.stringify(profile),
				process.execPath,
				cli,
			],
			{ stdio: "ignore" },
		);
		assert.ok(watcher.pid !== undefined);
		writeFileSync(pidFile, String(watcher.pid));
		t.after(() => {
			if (watcher.exitCode === null && watcher.signalCode === null) {
				watcher.kill("SIGTERM");
			}
		});
		return watcher;
	}
	return { root, profile, tabs, pidFile, start };
}

async function waitForFile(path: string): Promise<void> {
	for (let i = 0; i < 150; i++) {
		if (existsSync(path)) {
			return;
		}
		await sleep(10);
	}
	assert.fail(`watcher did not create ${path}`);
}

nodeIt(
	"ignores numeric values outside a well-formed owners field",
	{
		skip: process.platform === "win32",
		timeout: 3_000,
	},
	async (t) => {
		const { root, profile, tabs, pidFile, start } = watchFixture(t);
		writeFileSync(
			join(tabs, "malformed.json"),
			JSON.stringify({ profileDir: profile, values: [42, process.pid, 43] }),
		);
		const marker = join(root, "reaped");
		const watcher = start(
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`,
		);
		assert.deepEqual(await once(watcher, "exit"), [0, null]);
		assert.equal(existsSync(marker), true);
		assert.equal(existsSync(pidFile), false);
	},
);

for (const replaced of [true, false]) {
	nodeIt(
		`terminates the reaper child on TERM and ${replaced ? "preserves a replacement" : "removes its own"} PID file`,
		{
			skip: process.platform === "win32",
			timeout: 3_000,
		},
		async (t) => {
			const { root, pidFile, start } = watchFixture(t);
			const ready = join(root, "ready");
			const stopped = join(root, "stopped");
			const watcher = start(`
import { renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
	writeFileSync(${JSON.stringify(stopped)}, "");
	process.exit(0);
});
const ready = ${JSON.stringify(ready)};
writeFileSync(ready + ".tmp", String(process.pid));
renameSync(ready + ".tmp", ready);
setInterval(() => {}, 1000);
`);
			await waitForFile(ready);
			const child = Number(readFileSync(ready, "utf8"));
			assert.ok(Number.isSafeInteger(child) && child > 0 && child !== process.pid);
			let childStopped = false;
			t.after(() => {
				if (!childStopped) {
					try {
						process.kill(child, "SIGTERM");
					} catch {
						/* Child already exited. */
					}
				}
			});
			const exited = once(watcher, "exit");
			if (replaced) {
				writeFileSync(pidFile, String(process.pid));
			}
			watcher.kill("SIGTERM");
			await waitForFile(stopped);
			childStopped = true;
			assert.deepEqual(await exited, [0, null]);
			if (replaced) {
				assert.equal(readFileSync(pidFile, "utf8"), String(process.pid));
			} else {
				assert.equal(existsSync(pidFile), false);
			}
		},
	);
}

nodeIt("selects an executable Android shell in fallback order", () => {
	const prefix = "/termux/usr";
	const env = { PREFIX: prefix };
	const paths = [`${prefix}/bin/sh`, "/system/bin/sh", "/bin/sh"];
	for (const expected of [...paths, "sh"]) {
		const available = new Set(
			paths.slice(paths.indexOf(expected) < 0 ? paths.length : paths.indexOf(expected)),
		);
		assert.equal(
			hostWatchShell("android", env, (path) => available.has(path)),
			expected,
		);
	}
	assert.equal(
		hostWatchShell("darwin", env, () => false),
		"/bin/sh",
	);
});

nodeIt(
	"does not fail startup or leave a watcher running when its PID file cannot be written",
	{
		skip: process.platform === "win32",
		timeout: 3_000,
	},
	async (t) => {
		const { root, profile, pidFile } = watchFixture(t);
		mkdirSync(pidFile);
		const kill = t.mock.method(ChildProcess.prototype, "kill");
		assert.doesNotThrow(() =>
			startHostWatch(
				{
					profileDir: profile,
					hostSession: "host",
					cwd: root,
					env: { PI_AGENT_BROWSER_PROFILE_ROOT: root },
					enabled: true,
				},
				process.pid,
			),
		);
		assert.equal(kill.mock.callCount(), 1);
		const watcher = kill.mock.calls[0]?.this;
		assert.ok(watcher instanceof ChildProcess);
		assert.deepEqual(kill.mock.calls[0]?.arguments, ["SIGTERM"]);
		await once(watcher, "exit");
		assert.deepEqual(
			readdirSync(profile),
			[".pi-host-watch.pid"],
			"no partial PID file was left behind",
		);
	},
);

nodeIt(
	"matches ownerCreationTimes without crossing into later JSON fields",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-watch-regex-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const tabs = join(dir, ".pi-tabs");
		const profile = join(dir, "profile");
		mkdirSync(tabs, { recursive: true });
		mkdirSync(profile, { recursive: true });
		const host = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			stdio: "ignore",
		});
		const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			stdio: "ignore",
		});
		t.after(() => {
			for (const child of [host, owner]) {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			}
		});
		const hostPid = host.pid;
		const ownerPid = owner.pid;
		assert.ok(hostPid !== undefined && ownerPid !== undefined);
		writeFileSync(
			join(tabs, "live.json"),
			JSON.stringify({
				sessionName: "watch-regex",
				owners: [ownerPid],
				ownerCreationTimes: {},
				profileDir: profile,
				trap: { [String(ownerPid)]: "bogus-start-time" },
			}),
		);
		const root = join(dir, "root");
		mkdirSync(join(root, "scripts"), { recursive: true });
		mkdirSync(join(root, "dist", "cli"), { recursive: true });
		const fakeCli = join(root, "scripts", "config-cli.mjs");
		writeFileSync(fakeCli, "");
		writeFileSync(join(root, "dist", "cli", "config.js"), "");
		const invocationLog = join(dir, "cli-invoked");
		const fakeNode = join(dir, "fake-node");
		writeFileSync(
			fakeNode,
			`#!/bin/sh
printf invoked >> ${JSON.stringify(invocationLog)}
exit 1
`,
			{ mode: 0o755 },
		);
		const watcher = spawn(
			"/bin/sh",
			[
				"-c",
				HOST_WATCH_SCRIPT,
				`pi-agent-browser-watch:${hostPid}:${profile}`,
				String(hostPid),
				profile,
				"watch-regex",
				"0.1",
				"1",
				tabs,
				JSON.stringify(profile),
				fakeNode,
				fakeCli,
			],
			{ stdio: "ignore" },
		);
		t.after(() => {
			if (watcher.exitCode === null) {
				watcher.kill("SIGTERM");
			}
		});
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 450);
		});
		assert.equal(
			existsSync(invocationLog),
			false,
			"a live legacy owner must keep the watcher from invoking CLI cleanup",
		);
	},
);
