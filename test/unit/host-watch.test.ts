import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as nodeIt } from "node:test";
import { HOST_WATCH_SCRIPT } from "../../extensions/agent-browser/lib/host-watch.js";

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
