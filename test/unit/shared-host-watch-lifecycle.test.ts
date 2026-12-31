import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildSync } from "esbuild";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { watcherPid } from "../../extensions/agent-browser/lib/host-watch.js";
import {
	probeProcess,
	readProcessCreationTimeSync,
} from "../../extensions/agent-browser/lib/process-observation.js";
import {
	ensureSharedHost,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { markerPath, writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { parseJsonRecord } from "../helpers.js";
import {
	createDirectResourceFixture,
	resourceBrowserId,
	resourceRoot,
	resourceTempDir,
	stopResourceProcess,
	waitForResource,
} from "./perf-resource-fixtures.js";

await describe("shared Chrome watcher", { skip: process.platform === "win32" }, async () => {
	for (const change of ["update", "uninstall"] as const) {
		await it(`retires a detached watcher after a Pi Git package ${change}`, async (t) => {
			const cwd = resourceTempDir(t, "piab-watch-git-");
			const packageName = "pi-agent-browser-native";
			const selector = join(cwd, packageName);
			const reaped = join(cwd, "reaped");
			const owner = markerPath(cwd, "watch");
			writeSessionMarker(owner, {
				daemonOnly: true,
				attachingProfileDir: cwd,
				owners: [process.pid],
			});
			function install(): string {
				const root = mkdtempSync(join(cwd, ".pi-git-"));
				mkdirSync(`${root}.state`);
				writeFileSync(join(`${root}.state`, "owner"), packageName);
				mkdirSync(join(root, "scripts"));
				mkdirSync(join(root, "dist", "cli"), { recursive: true });
				writeFileSync(join(root, "dist", "cli", "config.js"), "");
				writeFileSync(
					join(root, "scripts", "config-cli.mjs"),
					`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(reaped)}, process.argv[2]);`,
				);
				return root;
			}
			const generation = install();
			symlinkSync(basename(generation), selector);
			const replacement = join(cwd, "replacement");
			if (change === "update") {
				symlinkSync(basename(install()), replacement);
			}
			const entry = "dist/extensions/agent-browser/watch.mjs";
			buildSync({
				stdin: {
					resolveDir: process.cwd(),
					contents: `import { startHostWatch } from "./extensions/agent-browser/lib/host-watch.ts";
startHostWatch({profileDir: process.cwd(), cwd: process.cwd(), hostSession: "watch", env: process.env,
intervalMs: 30, graceMs: 90}, process.ppid);`,
				},
				bundle: true,
				format: "esm",
				platform: "node",
				outfile: join(generation, entry),
			});
			execFileSync(process.execPath, [join(selector, entry)], { cwd, env: resourceRoot(cwd) });
			const watcher = watcherPid(cwd);
			assert.ok(watcher !== undefined);
			try {
				if (change === "update") {
					renameSync(replacement, selector);
				} else {
					rmSync(selector);
				}
				rmSync(generation, { recursive: true });
				writeSessionMarker(owner, { daemonOnly: true, attachingProfileDir: cwd, owners: [] });
				await waitForResource(() => probeProcess(watcher) === "dead", "watcher to retire");
				assert.equal(existsSync(reaped), change === "update");
				if (change === "update") {
					assert.equal(readFileSync(reaped, "utf8"), "_reap-host");
				}
			} finally {
				await stopResourceProcess(watcher);
			}
		});
	}

	await it("starts and stops a direct host without launching an approval daemon", async (t) => {
		const { browser, cwd, env } = createDirectResourceFixture(t);
		const chrome = await browser();
		const calls = join(cwd, "calls");
		const agent = join(cwd, "agent-browser");
		writeFileSync(
			agent,
			`#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(calls)}, "called");
console.log(JSON.stringify({success:true,data:{confirmation_required:true}}));
`,
			{ mode: 0o755 },
		);
		const options = {
			...chrome.options,
			env: { ...env, PI_AGENT_BROWSER_BIN: agent, AGENT_BROWSER_CONFIRM_ACTIONS: "close" },
		};
		try {
			await ensureSharedHost(options);
			const watcher = watcherPid(chrome.profileDir);
			assert.ok(watcher !== undefined);
			assert.equal(probeProcess(watcher), "live");
			assert.equal(existsSync(calls), false);
			await stopSharedHost(options);
			await waitForResource(() => probeProcess(watcher) === "dead", "watcher to stop");
			assert.equal(watcherPid(chrome.profileDir), undefined);
			assert.equal(existsSync(calls), false);
		} finally {
			await stopResourceProcess(watcherPid(chrome.profileDir));
		}
	});

	for (const held of [false, true]) {
		await it(
			held
				? "retires without closing a headed hold after owner death"
				: "reaps orphaned Chrome after SIGKILL without another Pi session",
			async (t) => {
				const { browser, cwd } = createDirectResourceFixture(t);
				const chrome = await browser();
				const checks = join(cwd, "checks");
				const ready = join(cwd, "ready");
				const preload = join(cwd, "observe.cjs");
				writeFileSync(
					preload,
					`if (process.argv.includes("_reap-host")) {
const { AGENT_BROWSER_CONFIG, AGENT_BROWSER_SOCKET_DIR, PI_AGENT_BROWSER_BIN } = process.env;
require("node:fs").appendFileSync(${JSON.stringify(checks)}, JSON.stringify({AGENT_BROWSER_CONFIG, AGENT_BROWSER_SOCKET_DIR, PI_AGENT_BROWSER_BIN}) + "\\n");
}`,
				);
				const env = resourceRoot(cwd, {
					AGENT_BROWSER_CONFIG: "agent.json",
					AGENT_BROWSER_SOCKET_DIR: "run",
					PI_AGENT_BROWSER_BIN: "bin/missing",
					NODE_OPTIONS: `--require=${preload}`,
				});
				writeFileSync(join(cwd, "agent.json"), "{}");
				const owner = spawn(
					process.execPath,
					[
						"--import",
						"tsx",
						"--input-type=module",
						"-e",
						`
import { writeFileSync } from "node:fs";
import { browserTiming } from "./extensions/agent-browser/lib/browser-timing.ts";
import { withSharedSessionOwner } from "./extensions/agent-browser/lib/shared-browser.ts";
import { ensureSharedHost } from "./extensions/agent-browser/lib/shared-profile-host.ts";
Object.assign(browserTiming, {hostWatchIntervalMs: 100, hostWatchGraceMs: 200});
const options = { ...${JSON.stringify({ cwd, config: chrome.options.config })}, env: process.env };
await withSharedSessionOwner({...options,sessionName:"watch",ownerPid:process.pid,reserveProfileHost:true}, async ({path}) => {
 const host = await ensureSharedHost(options);
 writeFileSync(path,JSON.stringify({...host,owners:[process.pid]}));
});
writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`,
					],
					{ env, stdio: ["ignore", "ignore", "inherit"] },
				);
				const exited = once(owner, "exit");
				try {
					await waitForResource(
						() => {
							assert.equal(owner.exitCode, null, "owner must stay alive until SIGKILL");
							return existsSync(ready);
						},
						"owner to publish its lease",
						10_000,
					);
					const watcher = watcherPid(chrome.profileDir);
					const pid = chrome.pid();
					assert.ok(watcher !== undefined && pid !== undefined);
					await sleep(350); // Allow several watcher ticks while the lease is live.
					assert.equal(existsSync(checks), false, "live owners must not start a Node reap");
					if (held) {
						writeFileSync(
							join(chrome.profileDir, ".pi-headed-hold.json"),
							JSON.stringify({ port: chrome.port, browserId: resourceBrowserId, pid }),
						);
					}
					owner.kill("SIGKILL");
					await exited;
					await waitForResource(
						() => probeProcess(watcher) === "dead",
						"watcher to finish cleanup",
					);
					assert.deepEqual(parseJsonRecord(readFileSync(checks, "utf8")), {
						AGENT_BROWSER_CONFIG: join(cwd, "agent.json"),
						AGENT_BROWSER_SOCKET_DIR: join(cwd, "run"),
						PI_AGENT_BROWSER_BIN: join(cwd, "bin", "missing"),
					});
					assert.equal(probeProcess(pid), held ? "live" : "dead");
					assert.equal(chrome.closeRequests(), held ? 0 : 1);
				} finally {
					if (owner.exitCode === null && owner.signalCode === null) {
						owner.kill("SIGKILL");
					}
					await exited;
					await stopResourceProcess(watcherPid(chrome.profileDir));
				}
			},
		);
	}

	await it("reaps the host when a live PID no longer matches the recorded owner identity", async (t) => {
		const { browser, cwd, env } = createDirectResourceFixture(t);
		const chrome = await browser();
		t.mock.property(browserTiming, "hostWatchIntervalMs", 100);
		t.mock.property(browserTiming, "hostWatchGraceMs", 5000);
		try {
			const host = await ensureSharedHost(chrome.options);
			const watcher = watcherPid(chrome.profileDir);
			const pid = chrome.pid();
			const creationTime = readProcessCreationTimeSync(process.pid);
			assert.ok(watcher !== undefined && pid !== undefined && creationTime !== undefined);
			const marker = sessionPath("recycled", cwd, env);
			const mark = (started: string) =>
				writeSessionMarker(marker, {
					...host,
					owners: [process.pid],
					sharedOwners: [process.pid],
					ownerCreationTimes: { [String(process.pid)]: started },
					sharedClaims: [{ pid: process.pid, sessionId: "root", creationTime: started }],
				});
			mark(creationTime);
			await sleep(350);
			assert.equal(probeProcess(pid), "live");
			mark("stale-start-time");
			await waitForResource(
				() => probeProcess(watcher) === "dead",
				"watcher to reap the recycled owner",
			);
			assert.equal(chrome.closeRequests(), 1);
			assert.equal(existsSync(marker), false);
		} finally {
			await stopResourceProcess(watcherPid(chrome.profileDir));
		}
	});
});
