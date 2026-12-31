import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { readLiveProcessMarker } from "../../extensions/agent-browser/lib/browser-profile-markers.js";
import { inspectProfileBrowserProcess } from "../../extensions/agent-browser/lib/process-identity.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { createIsolatedTestEnv } from "../helpers.js";
import { fakeProcessQuery, PS_START } from "./process-identity-fixtures.js";

const config = { mode: "shared", idleTimeoutMs: 0 } as const;
const chromeImage = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

function windowsProcess(
	profile: string,
	creation: string,
	image = chromeImage,
	command = `"${chromeImage}" --user-data-dir="${profile}"`,
) {
	return JSON.stringify({ ExecutablePath: image, CreationDate: creation, CommandLine: command });
}

await it("rejects malformed process markers without pruning them", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-malformed-marker-"));
	const marker = join(dir.path, ".pi-host.json");
	for (const contents of ['{"pid":', '{"pid":"123"}']) {
		writeFileSync(marker, contents);
		await assert.rejects(
			readLiveProcessMarker(marker),
			/Cannot verify shared browser process marker/u,
		);
		assert.equal(readFileSync(marker, "utf8"), contents);
	}
});

await it(
	"reads status while the profile is locked without pruning a stale auth marker",
	{ skip: process.platform === "win32", timeout: 2_000 },
	async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-marker-status-"));
		const profile = join(dir.path, "profile");
		mkdirSync(profile);
		const authPath = join(profile, ".pi-auth.json");
		const record = JSON.stringify({ pid: 2_000_000_000 });
		const env = createIsolatedTestEnv({ PI_AGENT_BROWSER_PROFILE_ROOT: dir.path });
		writeFileSync(authPath, record);
		await withProfileLock(`${profile}.lock`, async () => {
			const status = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(status.authWindowPid, undefined);
			assert.equal(readFileSync(authPath, "utf8"), record);
		});
	},
);

await it(
	"preserves inconclusive Unix browser markers but prunes a recycled PID even with the exact profile argv",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		const profile = join(query.dir, "profile");
		mkdirSync(profile);
		const marker = join(profile, ".pi-host.json");
		const lock = join(profile, "SingletonLock");
		const pid = 2_000_000_000;
		const owner = pid - 1;
		t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | number) => {
			assert.equal(signal, 0);
			if (target === owner) {
				throw Object.assign(new Error("Owner probe failed"), { code: "EINVAL" });
			}
			assert.equal(target, pid);
			return true;
		});
		const read = () => readLiveProcessMarker(marker, { env: query.env });
		const record = JSON.stringify({ pid });
		writeFileSync(marker, record);
		const linux = t.mock.property(process, "platform", "linux");
		assert.equal((await read())?.identity, "unknown", "unreadable procfs is not ESRCH");
		linux.mock.restore();
		t.mock.property(process, "platform", "darwin");
		assert.equal((await read())?.identity, "unknown", "missing ps is not ESRCH");

		query.install('exec /bin/cat "$QUERY_OUTPUT"');
		query.reply(`${PS_START} /opt/chromium/chromium --headless`);
		symlinkSync(`${hostname()}-${pid}`, lock);
		assert.equal(
			(await read())?.identity,
			"unknown",
			"a bare browser title and lock do not establish identity",
		);
		writeFileSync(marker, JSON.stringify({ pid, creationTime: PS_START }));
		assert.equal((await read())?.identity, "match");
		rmSync(lock);

		query.reply(`${PS_START} /opt/chromium/chromium --user-data-dir=${profile}`);
		writeFileSync(lock, "not a symlink");
		assert.equal((await read())?.identity, "unknown");
		rmSync(lock);
		symlinkSync(`${hostname()}-${owner}`, lock);
		assert.equal((await read())?.identity, "unknown");
		assert.equal(existsSync(marker), true);
		rmSync(lock);

		writeFileSync(marker, JSON.stringify({ pid, creationTime: "previous browser" }));
		assert.equal(await read(), undefined);
		assert.equal(existsSync(marker), false);
	},
);

await it(
	"treats a shell launcher with the recorded executable and profile as transient",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		query.install('exec /bin/cat "$QUERY_OUTPUT"');
		t.mock.property(process, "platform", "darwin");
		const profile = join(query.dir, "profile");
		const launcher = join(query.dir, "google-chrome");
		const record = { pid: process.pid, executablePath: launcher };
		query.reply(`${PS_START} /usr/bin/env bash ${launcher} --user-data-dir=${profile}`);
		assert.equal((await inspectProfileBrowserProcess(record, profile, query.env)).kind, "unknown");
		const recycled = { ...record, creationTime: "previous browser" };
		assert.equal(
			(await inspectProfileBrowserProcess(recycled, profile, query.env)).kind,
			"mismatch",
		);
		for (const [script, path] of [
			[launcher, `${profile}-other`],
			[`${launcher}-other`, profile],
		] as const) {
			query.reply(`${PS_START} /bin/bash ${script} --user-data-dir=${path}`);
			assert.equal(
				(await inspectProfileBrowserProcess(record, profile, query.env)).kind,
				"mismatch",
			);
		}
	},
);

for (const { file, statusKey, livenessDenied } of [
	{ file: ".pi-auth.json", statusKey: "unverifiedAuthWindowPid", livenessDenied: true },
	{ file: ".pi-host.json", statusKey: "unverifiedHostPid", livenessDenied: false },
] as const) {
	await it(
		`keeps the Windows profile and marker intact when ${file} cannot be verified`,
		{ skip: process.platform === "win32" },
		async (t) => {
			const query = fakeProcessQuery(t, "powershell.exe");
			query.install('echo "Access denied" >&2\nexit 1');
			const profile = join(query.dir, "profile");
			mkdirSync(profile);
			const browser = join(query.dir, "browser.exe");
			const launchLog = join(query.dir, "launch");
			writeFileSync(browser, '#!/bin/sh\n: > "$LAUNCH_LOG"\nexit 1\n', { mode: 0o755 });
			const env = {
				...query.env,
				PI_AGENT_BROWSER_PROFILE_ROOT: query.dir,
				PI_AGENT_BROWSER_BIN: browser,
				LAUNCH_LOG: launchLog,
			};
			const marker = join(profile, file);
			const portFile = join(profile, "DevToolsActivePort");
			const pid = 987_654;
			const record = JSON.stringify({ pid, executablePath: browser });
			writeFileSync(marker, record);
			writeFileSync(portFile, "unreachable endpoint");
			const probe = process.kill.bind(process);
			const signals: (NodeJS.Signals | number | undefined)[] = [];
			t.mock.property(process, "platform", "win32");
			t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | number) => {
				if (target !== pid) {
					return probe(target, signal);
				}
				if (signal !== 0) {
					signals.push(signal);
				}
				if (livenessDenied) {
					throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
				}
				return true;
			});
			const status = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(status.running, false);
			assert.equal(status[statusKey], pid);
			const options = { config, cwd: query.dir, env };
			const expected = /points to PID 987654, but its process identity could not be verified/u;
			await assert.rejects(ensureSharedHost(options), expected);
			await assert.rejects(openSharedAuthWindow(options), expected);
			await assert.rejects(stopSharedHost(options), expected);
			assert.equal(readFileSync(marker, "utf8"), record);
			assert.equal(readFileSync(portFile, "utf8"), "unreachable endpoint");
			assert.deepEqual(signals, []);
			assert.equal(existsSync(launchLog), false);
		},
	);
}

await it(
	"requires a Windows browser image and an exact profile argument",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "powershell.exe");
		query.install('exec /bin/cat "$QUERY_OUTPUT"');
		t.mock.property(process, "platform", "win32");
		const profile = join(query.dir, "profile with spaces");
		const record = { pid: process.pid };
		for (const [reply, kind] of [
			[windowsProcess(profile, "original"), "match"],
			[windowsProcess(profile, "original", "C:\\other.exe"), "mismatch"],
			[
				windowsProcess(
					profile,
					"original",
					chromeImage,
					`"${chromeImage}" "--notes=--user-data-dir ${profile}"`,
				),
				"mismatch",
			],
			[windowsProcess(`${profile} suffix`, "original"), "mismatch"],
		] as const) {
			query.reply(reply);
			assert.equal((await inspectProfileBrowserProcess(record, profile, query.env)).kind, kind);
		}
	},
);

await it(
	"rechecks the auth birth after headless host preflight before signaling the browser",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "powershell.exe");
		const profile = join(query.dir, "profile");
		mkdirSync(profile);
		const auth = join(profile, ".pi-auth.json");
		const host = join(profile, ".pi-host.json");
		const authPid = 987_012;
		const hostPid = 987_013;
		writeFileSync(auth, JSON.stringify({ pid: authPid, creationTime: "original" }));
		writeFileSync(host, JSON.stringify({ pid: hostPid, creationTime: "host" }));
		const env = {
			...query.env,
			PI_AGENT_BROWSER_PROFILE_ROOT: query.dir,
			ORIGINAL_AUTH: windowsProcess(profile, "original"),
			RECYCLED_AUTH: windowsProcess(profile, "recycled"),
			HOST_PROCESS: windowsProcess(profile, "host"),
		};
		query.install(`
case "$*" in
  *${authPid}*) if [ -e "$QUERY_OUTPUT" ]; then printf '%s\\n' "$RECYCLED_AUTH"; else printf '%s\\n' "$ORIGINAL_AUTH"; fi;;
  *${hostPid}*) if [ -e "$QUERY_OUTPUT" ]; then exit 1; fi; : > "$QUERY_OUTPUT"; printf '%s\\n' "$HOST_PROCESS";;
esac`);
		t.mock.property(process, "platform", "win32");
		const probe = process.kill.bind(process);
		const signals: (NodeJS.Signals | number | undefined)[] = [];
		t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
			if (pid !== authPid && pid !== hostPid) {
				return probe(pid, signal);
			}
			if (signal !== 0) {
				signals.push(signal);
			}
			return true;
		});
		await assert.rejects(
			openSharedAuthWindow({ config, cwd: query.dir, env, headless: true }),
			/\.pi-host\.json points to PID .* identity could not be verified/u,
		);
		assert.deepEqual(signals, []);
		assert.equal(existsSync(auth), false);
		assert.equal(existsSync(host), true);
	},
);
