import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { probeProcess } from "../../extensions/agent-browser/lib/process-observation.js";
import {
	closeSharedAttachedSession,
	ensureSessionAttachedLocked,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { ensureSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import { writeSessionMarker } from "../../extensions/agent-browser/lib/tab-sync.js";
import { createDirectResourceFixture, resourceBrowserId } from "./perf-resource-fixtures.js";

const deadPid = 999_999_999;

function sharedChromeFixture(t: TestContext) {
	t.mock.property(browserTiming, "hostWatchEnabled", false);
	return createDirectResourceFixture(t);
}

await describe(
	"direct shared Chrome lifetime",
	{ skip: process.platform === "win32" },
	async () => {
		await it("reaps every recorded dead target without touching live or untracked blank tabs", async (t) => {
			const { browser, cwd, env } = sharedChromeFixture(t);
			const chrome = await browser(undefined, [
				{ id: "old-first", url: "https://old.example/first" },
				{ id: "old-second", url: "https://old.example/second" },
				{ id: "live", url: "about:blank" },
				{ id: "untracked", url: "about:blank" },
			]);
			const dead = sessionPath("dead", cwd, env);
			const live = sessionPath("live", cwd, env);
			const endpoint = { port: chrome.port, browserId: resourceBrowserId };
			writeSessionMarker(dead, {
				...endpoint,
				owners: [deadPid],
				targetId: "old-first",
				ownedTargetIds: ["old-first", "old-second"],
			});
			writeSessionMarker(live, { ...endpoint, owners: [process.pid], targetId: "live" });

			await ensureSharedHost(chrome.options);

			assert.deepEqual(chrome.closedTargets.toSorted(), ["old-first", "old-second"]);
			assert.equal(existsSync(dead), false);
			assert.equal(existsSync(live), true);
		});

		await it("starts headless Chrome with background services disabled", async (t) => {
			const chrome = await sharedChromeFixture(t).browser();
			await ensureSharedHost(chrome.options);
			const args = chrome.args();
			assert.ok(Array.isArray(args));
			for (const flag of [
				"--mute-audio",
				"--disable-background-networking",
				"--disable-component-update",
				"--disable-default-apps",
				"--disable-sync",
				"--metrics-recording-only",
			]) {
				assert.ok(args.includes(flag), `expected Chromium flag ${flag}`);
			}
		});

		for (const hold of ["another tab", "an in-flight attachment", "the debug hold"] as const) {
			await it(`keeps the last closing tab's host alive for ${hold}`, async (t) => {
				const { browser, cwd, env } = sharedChromeFixture(t);
				const chrome = await browser();
				const host = await ensureSharedHost(chrome.options);
				const mark = (sessionName: string) =>
					writeSessionMarker(sessionPath(sessionName, cwd, env), {
						...host,
						owners: [process.pid],
						targetId: sessionName,
					});
				mark("closing");
				const close = () =>
					closeSharedAttachedSession({
						cwd,
						env: hold === "the debug hold" ? { ...env, PI_AGENT_BROWSER_KEEP_HOST: "1" } : env,
						sessionName: "closing",
						ownerPid: process.pid,
					});
				if (hold === "another tab") {
					mark("peer");
				}
				const result =
					hold === "an in-flight attachment"
						? await withSharedSessionOwner(
								{
									...chrome.options,
									sessionName: "attaching",
									ownerPid: process.pid,
									reserveProfileHost: true,
								},
								close,
							)
						: await close();
				assert.equal(result.closed, true);
				assert.equal(chrome.closeRequests(), 0);
				const pid = chrome.pid();
				assert.ok(pid !== undefined);
				assert.equal(probeProcess(pid), "live");
			});
		}

		await it("stops only the closing tab's profile host even when a daemon-only reader remains", async (t) => {
			const { browser, cwd, env } = sharedChromeFixture(t);
			const defaultChrome = await browser();
			const workChrome = await browser("work");
			await ensureSharedHost(defaultChrome.options);
			const work = await ensureSharedHost(workChrome.options);
			writeSessionMarker(sessionPath("reader", cwd, env), {
				daemonOnly: true,
				owners: [process.pid],
			});
			writeSessionMarker(sessionPath("work-tab", cwd, env), {
				...work,
				owners: [process.pid],
				targetId: "work",
			});

			const result = await closeSharedAttachedSession({
				cwd,
				env,
				sessionName: "work-tab",
				ownerPid: process.pid,
			});

			assert.equal(result.hostStopped, true);
			assert.equal(workChrome.closeRequests(), 1);
			assert.equal(defaultChrome.closeRequests(), 0);
			assert.equal(existsSync(join(work.profileDir, "DevToolsActivePort")), false);
			const workPid = workChrome.pid();
			const defaultPid = defaultChrome.pid();
			assert.ok(workPid !== undefined && defaultPid !== undefined);
			assert.equal(probeProcess(workPid), "dead");
			assert.equal(probeProcess(defaultPid), "live");
		});

		await it("reaps another profile's crashed host without stopping the profile being ensured", async (t) => {
			const { browser, cwd, env } = sharedChromeFixture(t);
			const defaultChrome = await browser();
			const workChrome = await browser("work");
			const previous = await ensureSharedHost(defaultChrome.options);
			const dead = sessionPath("crashed", cwd, env);
			writeSessionMarker(dead, { ...previous, owners: [deadPid], targetId: "crashed" });

			await ensureSharedHost(workChrome.options);

			assert.equal(existsSync(dead), false);
			assert.equal(defaultChrome.closeRequests(), 1);
			assert.equal(workChrome.closeRequests(), 0);
			const workPid = workChrome.pid();
			assert.ok(workPid !== undefined);
			assert.equal(probeProcess(workPid), "live");
		});

		for (const outcome of ["fails", "is cancelled"] as const) {
			await it(`stops an unowned host when attachment ${outcome} after launch`, async (t) => {
				const chrome = await sharedChromeFixture(t).browser();
				const options = {
					...chrome.options,
					sessionName: "unattached",
					ownerPid: process.pid,
					reserveProfileHost: true,
				};
				const reason = new Error("attachment cancelled");
				await assert.rejects(
					withSharedSessionOwner(options, async () => {
						const host = await ensureSharedHost(options);
						await ensureSessionAttachedLocked({
							...options,
							host,
							...(outcome === "is cancelled" ? { signal: AbortSignal.abort(reason) } : {}),
						});
					}),
					(error) =>
						outcome === "is cancelled" ? error === reason : /no-agent-browser/u.test(String(error)),
				);
				assert.equal(chrome.closeRequests(), 1);
				assert.equal(existsSync(join(chrome.profileDir, "DevToolsActivePort")), false);
			});
		}
	},
);
