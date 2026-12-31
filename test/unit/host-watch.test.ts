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
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	HOST_WATCH_SCRIPT,
	hostWatchShell,
	startHostWatch,
} from "../../extensions/agent-browser/lib/host-watch.js";

function watchFixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "piab-watch-"));
	const profile = join(root, "profile");
	const tabs = join(root, ".pi-tabs");
	const cli = join(root, "scripts", "config-cli.mjs");
	let watcher: ChildProcess | undefined;
	t.after(async () => {
		if (watcher?.exitCode === null && watcher.signalCode === null) {
			const exited = once(watcher, "exit");
			watcher.kill();
			await exited;
		}
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(profile);
	mkdirSync(tabs);
	mkdirSync(join(root, "scripts"));
	mkdirSync(join(root, "dist", "cli"), { recursive: true });
	writeFileSync(join(root, "dist", "cli", "config.js"), "");
	const pidFile = join(profile, ".pi-host-watch.pid");
	return {
		root,
		profile,
		tabs,
		pidFile,
		start: (source: string) => {
			writeFileSync(cli, source);
			watcher = spawn(
				"/bin/sh",
				[
					"-c",
					HOST_WATCH_SCRIPT,
					"pi-agent-browser-watch-test",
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
			return watcher;
		},
	};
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

const unixWatcher = { skip: process.platform === "win32", timeout: 3_000 };

await it("ignores live PIDs outside the owners array", unixWatcher, async (t) => {
	const { root, profile, tabs, start } = watchFixture(t);
	writeFileSync(
		join(tabs, "malformed.json"),
		JSON.stringify({ profileDir: profile, values: [42, process.pid, 43] }),
	);
	const marker = join(root, "reaped");
	const watcher = start(
		`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`,
	);
	assert.deepEqual(await once(watcher, "exit"), [0, null]);
	assert.ok(existsSync(marker));
});

await it(
	"keeps a live legacy owner when a later JSON field contains an unrelated creation time",
	unixWatcher,
	async (t) => {
		const { profile, tabs, start } = watchFixture(t);
		const marker = join(tabs, "live.json");
		writeFileSync(
			marker,
			JSON.stringify({
				profileDir: profile,
				owners: [process.pid],
				ownerCreationTimes: {},
				trap: { [String(process.pid)]: "bogus-start-time" },
			}),
		);
		const exited = once(start(""), "exit");
		assert.equal(await Promise.race([exited.then(() => "reaped"), sleep(250, "live")]), "live");
		rmSync(marker);
		assert.deepEqual(await exited, [0, null]);
	},
);

for (const replacePidFile of [false, true]) {
	await it(
		`terminates an active reaper on TERM without deleting ${replacePidFile ? "a replacement" : "its own"} PID file`,
		unixWatcher,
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
			const reaperPid = Number(readFileSync(ready, "utf8"));
			assert.ok(Number.isSafeInteger(reaperPid) && reaperPid > 0 && reaperPid !== process.pid);
			try {
				const exited = once(watcher, "exit");
				if (replacePidFile) {
					writeFileSync(pidFile, String(process.pid));
				}
				watcher.kill();
				await waitForFile(stopped);
				assert.deepEqual(await exited, [0, null]);
				assert.equal(
					readFileSync(pidFile, "utf8"),
					String(replacePidFile ? process.pid : watcher.pid),
				);
			} finally {
				if (!existsSync(stopped)) {
					try {
						process.kill(reaperPid, "SIGKILL");
					} catch {
						// The fixture may already have exited.
					}
				}
			}
		},
	);
}

await it("selects executable Android shells in fallback order", () => {
	const env = { PREFIX: "/termux/usr" };
	const shells = ["/termux/usr/bin/sh", "/system/bin/sh", "/bin/sh"];
	for (const [index, expected] of [...shells, "sh"].entries()) {
		assert.equal(
			hostWatchShell("android", env, (path) => shells.slice(index).includes(path)),
			expected,
		);
	}
	assert.equal(
		hostWatchShell("darwin", env, () => false),
		"/bin/sh",
	);
});

await it(
	"does not fail startup or leak the watcher when writing its PID file fails",
	unixWatcher,
	async (t) => {
		const { root, profile, pidFile } = watchFixture(t);
		mkdirSync(pidFile);
		const kill = t.mock.method(ChildProcess.prototype, "kill");
		startHostWatch(
			{
				profileDir: profile,
				hostSession: "host",
				cwd: root,
				env: { PI_AGENT_BROWSER_PROFILE_ROOT: root },
				enabled: true,
			},
			process.pid,
		);
		const watcher = kill.mock.calls[0]?.this;
		assert.ok(watcher instanceof ChildProcess);
		watcher.ref();
		await once(watcher, "exit");
		assert.deepEqual(readdirSync(profile), [".pi-host-watch.pid"]);
	},
);
