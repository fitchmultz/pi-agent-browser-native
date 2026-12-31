import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	inspectDaemonProcess,
	isHostWatcher,
	matchesProfileBrowserArgv,
	matchesWindowsDaemonExecutable,
} from "../../extensions/agent-browser/lib/process-identity.js";
import { fakeProcessQuery, PS_START } from "./process-identity-fixtures.js";

const chromium = "/opt/chromium/chromium";

await it(
	"requires the owning SingletonLock to disambiguate a flattened Linux profile ending in a switch",
	{ skip: process.platform === "win32" },
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab profiles-"));
		const prefix = join(dir.path, "main");
		const profile = `${prefix} --work`;
		mkdirSync(prefix);
		mkdirSync(profile);
		const flattened = [`${chromium} --user-data-dir=${profile} --headless`];
		assert.equal(matchesProfileBrowserArgv(flattened, profile, process.pid), false);

		symlinkSync(`${hostname()}-${process.pid}`, join(profile, "SingletonLock"));
		symlinkSync(`${hostname()}-${process.ppid}`, join(prefix, "SingletonLock"));
		assert.equal(matchesProfileBrowserArgv(flattened, profile, process.pid), true);
		assert.equal(matchesProfileBrowserArgv(flattened, prefix, process.pid), false);
		assert.equal(matchesProfileBrowserArgv([chromium], profile, process.pid), false);
	},
);

await it(
	"matches exact Unix browser argv, including macOS bundle names and symlinked overrides",
	{ skip: process.platform === "win32" },
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-canonical-browser-"));
		const profile = join(dir.path, "profile with spaces");
		const flag = `--user-data-dir=${profile}`;
		const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
		const brave = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
		mkdirSync(profile);
		symlinkSync(`${hostname()}-${process.pid}`, join(profile, "SingletonLock"));
		for (const argv of [
			[`${chrome} ${flag} --headless`],
			[`${brave} --user-data-dir ${profile} --headless`],
			["/opt/chromium/chrome-headless-shell", flag],
			[chromium, "--user-data-dir", profile],
		]) {
			assert.equal(matchesProfileBrowserArgv(argv, profile, process.pid), true);
		}
		for (const argv of [
			[`/usr/bin/python3 ${chrome} ${flag}`],
			[`${chromium} ${flag}-other --headless`],
			[`${chromium} --not-${flag}`],
			[chromium, `--notes=${flag}`],
			[chromium, flag, "--user-data-dir=/tmp/other"],
			[`${chromium} ${flag} --user-data-dir=/tmp/other`],
		]) {
			assert.equal(matchesProfileBrowserArgv(argv, profile, process.pid), false);
		}

		const executable = join(dir.path, "actual-browser");
		const link = join(dir.path, "configured-browser");
		writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
		symlinkSync(executable, link);
		assert.equal(matchesProfileBrowserArgv([executable, flag], profile, process.pid, link), true);
		assert.equal(
			matchesProfileBrowserArgv([`${executable} ${flag}`], profile, process.pid, link),
			true,
		);
	},
);

await it("compares the full Windows daemon image path without case or slash sensitivity", () => {
	const daemon = "C:\\Program Files\\agent-browser.exe";
	assert.equal(matchesWindowsDaemonExecutable("c:/program files/AGENT-BROWSER.EXE", daemon), true);
	assert.equal(matchesWindowsDaemonExecutable("C:\\Tools\\agent-browser.exe", daemon), false);
});

await it(
	"requires a whole host watcher label in flattened ps output",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		query.install('exec /bin/cat "$QUERY_OUTPUT"');
		t.mock.property(process, "platform", "darwin");
		const label = "pi-agent-browser-watch:42:/tmp/my profile";
		for (const [token, matches] of [
			[label, true],
			[`${label}-other`, false],
			[`x${label}`, false],
		] as const) {
			query.reply(`${PS_START} /bin/sh -c script ${token} 42`);
			assert.equal(await isHostWatcher(process.pid, label, query.env), matches);
		}
	},
);

await it(
	"recognizes stacked daemon interpreters without matching Node eval text or a daemon that just exited",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		query.install('exec /bin/cat "$QUERY_OUTPUT"');
		const pid = 987_222;
		const bin = join(query.dir, "bin with spaces", "my-ab");
		const env = { ...query.env, PI_AGENT_BROWSER_BIN: bin };
		const daemon = `/usr/bin/env FOO=1 NODE_ENV=test /usr/bin/node --import tsx ${bin} daemon`;
		let probesUntilExit = Infinity;
		t.mock.method(process, "kill", (candidate: number, signal: NodeJS.Signals | number) => {
			assert.equal(candidate, pid);
			assert.equal(signal, 0);
			if (probesUntilExit-- <= 0) {
				throw Object.assign(new Error("No such process"), { code: "ESRCH" });
			}
			return true;
		});

		query.reply(`${PS_START} ${daemon}`);
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "live");
		query.reply(`${PS_START} /usr/bin/node -e ${bin}`);
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "dead");
		query.reply(`${PS_START} ${daemon}`);
		probesUntilExit = 1;
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "dead");
	},
);
