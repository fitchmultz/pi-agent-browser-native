import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { it as nodeIt } from "node:test";
import {
	readLiveProcessMarker,
	runSharedAuthWindowLocked,
} from "../../extensions/agent-browser/lib/direct-browser.js";
import {
	inspectProfileBrowserProcess,
	matchesProfileBrowserArgv,
	matchesWindowsDaemonExecutable,
	readProcessCreationTimeSync,
	runWithProcessIdentityPass,
	runWithProcessIdentityPassAsync,
} from "../../extensions/agent-browser/lib/process-identity.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { createIsolatedTestEnv } from "../helpers.js";

nodeIt(
	"suppresses sync ps stderr and deduplicates process identity reads only within one pass",
	{ skip: process.platform === "win32" },
	(t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-identity-pass-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const countFile = join(dir, "ps-count");
		const startFile = join(dir, "ps-start");
		const startOne = "Tue Jan  1 01:02:03 2030";
		const startTwo = "Wed Jan  2 04:05:06 2031";
		writeFileSync(startFile, startOne);
		const ps = join(dir, "ps");
		writeFileSync(
			ps,
			`#!/bin/sh
printf x >> ${JSON.stringify(countFile)}
cat ${JSON.stringify(startFile)}
printf '%s\\n' 'ps diagnostic leak' >&2
`,
			{ mode: 0o755 },
		);
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			stdio: "ignore",
		});
		const childPid = child.pid;
		assert.ok(childPid !== undefined);
		t.after(() => {
			if (child.exitCode === null) {
				child.kill("SIGTERM");
			}
		});
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env.PATH ?? ""}` });
		const psCalls = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);

		assert.equal(readProcessCreationTimeSync(childPid, env, "darwin"), startOne);
		assert.equal(psCalls(), 1);
		writeFileSync(startFile, startTwo);
		assert.equal(readProcessCreationTimeSync(childPid, env, "darwin"), startTwo);
		assert.equal(psCalls(), 2, "separate calls must not reuse another PID's cached identity");
		const inPass = runWithProcessIdentityPass(() => [
			readProcessCreationTimeSync(childPid, env, "darwin"),
			readProcessCreationTimeSync(childPid, env, "darwin"),
			readProcessCreationTimeSync(childPid, env, "darwin"),
		]);
		assert.deepEqual(inPass, [startTwo, startTwo, startTwo]);
		assert.equal(psCalls(), 3, "one pass must reuse its cached identity lookup");

		const moduleUrl = new URL(
			"../../extensions/agent-browser/lib/process-identity.ts",
			import.meta.url,
		).href;
		const script = `import { readProcessCreationTimeSync } from ${JSON.stringify(moduleUrl)};
const value = readProcessCreationTimeSync(${childPid}, process.env, "darwin");
process.stdout.write(value ?? "undefined");
`;
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{
				cwd: process.cwd(),
				env,
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, startTwo);
		assert.equal(result.stderr, "", "ps stderr must never leak");
	},
);

nodeIt(
	"falls back to per-PID ps lookups when a batch contains an invalid PID and filters non-PIDs",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-identity-invalid-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const countFile = join(dir, "ps-count");
		const startFile = join(dir, "ps-start");
		const startTime = "Tue Jan  1 01:02:03 2030";
		writeFileSync(startFile, startTime);
		const ps = join(dir, "ps");
		writeFileSync(
			ps,
			`#!/bin/sh
printf x >> ${JSON.stringify(countFile)}
case "$*" in *99999999*) printf 'ps: process id too large\\n' >&2; exit 1;; esac
cat ${JSON.stringify(startFile)}
`,
			{ mode: 0o755 },
		);
		const children = [0, 1].map(() =>
			spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
		);
		t.after(() => {
			for (const child of children) {
				if (child.exitCode === null) {
					child.kill("SIGTERM");
				}
			}
		});
		const [first, second] = children;
		const firstPid = first?.pid;
		const secondPid = second?.pid;
		assert.ok(firstPid !== undefined && secondPid !== undefined);
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env.PATH ?? ""}` });
		const psCalls = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);

		const values = await runWithProcessIdentityPassAsync(
			[firstPid, 99_999_999, secondPid],
			() => [
				readProcessCreationTimeSync(firstPid, env, "darwin"),
				readProcessCreationTimeSync(99_999_999, env, "darwin"),
				readProcessCreationTimeSync(secondPid, env, "darwin"),
			],
			env,
			"darwin",
		);
		assert.deepEqual(values, [startTime, undefined, startTime]);
		assert.equal(psCalls(), 4, "one batch attempt plus three per-PID fallbacks");

		const callsBeforeInvalid = psCalls();
		const filtered = await runWithProcessIdentityPassAsync(
			[0, -1, 1.5, Number.NaN, 2_147_483_648],
			() =>
				[0, -1, 1.5, Number.NaN, 2_147_483_648].map((pid) =>
					readProcessCreationTimeSync(pid, env, "darwin"),
				),
			env,
			"darwin",
		);
		assert.deepEqual(filtered, [undefined, undefined, undefined, undefined, undefined]);
		assert.equal(psCalls(), callsBeforeInvalid, "invalid PIDs must not invoke ps");
	},
);

nodeIt(
	"matches the full Linux Chromium profile even when part of its name looks like a switch",
	{ skip: process.platform === "win32" },
	(t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab profiles-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const prefix = join(dir, "main");
		const profile = `${prefix} --work`;
		const pid = process.pid;
		const title = "/opt/chromium/chromium";
		const matches = (argv: readonly string[], candidate = profile) =>
			matchesProfileBrowserArgv(argv, candidate, pid);

		mkdirSync(profile);
		mkdirSync(prefix);
		assert.equal(matches([title]), false, "a browser command alone needs the lock");
		assert.equal(matches([title, `--user-data-dir=${profile}`]), true);
		for (const separator of ["=", " "]) {
			const flattened = [`${title} --user-data-dir${separator}${profile} --headless`];
			assert.equal(matches(flattened, prefix), false, "the shorter profile has no lock");
			assert.equal(matches(flattened), false, "a switch boundary without a lock is ambiguous");
			assert.equal(matches([`${title} --user-data-dir${separator}${profile}`]), true);
		}

		symlinkSync(`${hostname()}-${pid}`, join(profile, "SingletonLock"));
		symlinkSync(`${hostname()}-${pid + 1}`, join(prefix, "SingletonLock"));
		assert.equal(matches([title]), false, "a stale lock does not identify a bare browser title");
		assert.equal(matches([title, "--headless"]), false);
		assert.equal(matches(["/usr/bin/node", `--user-data-dir=${profile}`]), false);
		assert.equal(matches([`/usr/bin/node --user-data-dir=${profile}`]), false);
		assert.equal(matches(["/usr/bin/node"]), false);
		assert.equal(matches([title, `--user-data-dir=${prefix}`], prefix), false);
		assert.equal(
			matches([title, `--user-data-dir=${profile}`, `--user-data-dir=${prefix}`]),
			false,
		);
		for (const separator of ["=", " "]) {
			const arg = `--user-data-dir${separator}${profile}`;
			const flattened = [`${title} ${arg} --headless`];
			assert.equal(matches(flattened), true);
			assert.equal(
				matches(flattened, prefix),
				false,
				"the shorter profile is owned by another PID",
			);
			assert.equal(matches([`${title} ${arg}`]), true);
			assert.equal(matches([`${title} ${arg}-other --headless`]), false);
			assert.equal(matches([`${title} ${arg} other --headless`]), false);
			assert.equal(matches([`${title} ${arg} --user-data-dir=${prefix}`]), false);
			assert.equal(matches([`${title} --not-${arg} --headless`]), false);
			assert.equal(matches([title, `description: ${arg}`, "--headless"]), false);
		}
		assert.equal(matches([`${title} --user-data-dir=${prefix}`], prefix), false);
		assert.equal(matches([title, `--user-data-dir=${profile}`]), true);
		assert.equal(matches([title, "--user-data-dir", profile]), true);
		assert.equal(matches([title, "--user-data-dir", "", profile]), false);

		rmSync(join(profile, "SingletonLock"));
		writeFileSync(join(profile, "SingletonLock"), `${hostname()}-${pid}`);
		assert.equal(
			matches([title, `--user-data-dir=${profile}`]),
			false,
			"a non-symlink lock is not a missing lock",
		);
	},
);

nodeIt(
	"matches macOS Chrome/Brave names and symlinked recorded executable paths without deleting markers on status",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-canonical-browser-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const profile = join(dir, "profile");
		mkdirSync(profile);
		const pid = process.pid;
		symlinkSync(`${hostname()}-${pid}`, join(profile, "SingletonLock"));

		for (const macBrowser of [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		]) {
			assert.equal(
				matchesProfileBrowserArgv([macBrowser, `--user-data-dir=${profile}`], profile, pid),
				true,
			);
			assert.equal(
				matchesProfileBrowserArgv(
					[`${macBrowser} --user-data-dir=${profile} --headless`],
					profile,
					pid,
				),
				true,
			);
			assert.equal(matchesProfileBrowserArgv([macBrowser], profile, pid), false);
		}
		assert.equal(
			matchesProfileBrowserArgv(
				[
					`/usr/bin/python3 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${profile}`,
				],
				profile,
				pid,
			),
			false,
		);

		assert.equal(
			matchesProfileBrowserArgv(
				["/opt/chromium/chrome-headless-shell", `--user-data-dir=${profile}`],
				profile,
				pid,
			),
			true,
		);
		assert.equal(
			matchesProfileBrowserArgv(
				[`/opt/chromium/chrome-headless-shell --user-data-dir=${profile}`],
				profile,
				pid,
			),
			true,
		);

		const realBin = join(dir, "custom-browser-real");
		const linkBin = join(dir, "custom-browser-link");
		writeFileSync(realBin, "#!/bin/sh\n", { mode: 0o755 });
		symlinkSync(realBin, linkBin);
		assert.equal(
			matchesProfileBrowserArgv([realBin, `--user-data-dir=${profile}`], profile, pid, linkBin),
			true,
		);
		assert.equal(
			matchesProfileBrowserArgv([`${realBin} --user-data-dir=${profile}`], profile, pid, linkBin),
			true,
		);
		assert.equal(
			matchesProfileBrowserArgv(
				["/bin/sh", "/tmp/unrelated/chrome", `--user-data-dir=${profile}`],
				profile,
				pid,
				linkBin,
			),
			false,
		);

		// inspectSharedHostStatus reads stale auth markers without waiting on the profile lock or deleting them.
		const profileRoot = join(dir, "profiles");
		const profileDir = join(profileRoot, "profile");
		mkdirSync(profileDir, { recursive: true });
		const authPath = join(profileDir, ".pi-auth.json");
		const lockPath = `${profileDir}.lock`;
		writeFileSync(authPath, JSON.stringify({ pid: 999_999, launchedAt: Date.now() }));
		await withProfileLock(lockPath, async () => {
			const contents = readdirSync(lockPath);
			assert.equal(contents.length, 1);
			const owner = join(lockPath, contents[0] ?? "");
			const token = readFileSync(owner, "utf8");
			assert.equal(Number(token.split("\n")[0]), process.pid);
			let timeout: ReturnType<typeof setTimeout> | undefined;
			try {
				const status = await Promise.race([
					inspectSharedHostStatus({ mode: "shared", idleTimeoutMs: 0 }, undefined, {
						...process.env,
						PI_AGENT_BROWSER_PROFILE_ROOT: profileRoot,
					}),
					new Promise<never>((_, reject) => {
						timeout = setTimeout(
							() => reject(new Error("Status waited on the profile lock")),
							2_000,
						);
					}),
				]);
				assert.equal(status.authWindowPid, undefined);
				assert.equal(
					existsSync(authPath),
					true,
					"read-only status must not delete stale auth markers",
				);
				assert.deepEqual(readdirSync(lockPath), contents);
				assert.equal(readFileSync(owner, "utf8"), token);
			} finally {
				clearTimeout(timeout);
			}
		});
	},
);

nodeIt(
	"identifies a Windows daemon by its executable, never by a path mentioned in arguments",
	() => {
		const daemon = "C:\\Program Files\\agent-browser.exe";
		const unrelated = "C:\\Tools\\other.exe";
		assert.equal(
			matchesWindowsDaemonExecutable("c:/program files/AGENT-BROWSER.EXE", daemon),
			true,
		);
		assert.equal(matchesWindowsDaemonExecutable(unrelated, daemon), false);
		assert.equal(
			matchesWindowsDaemonExecutable(`"${unrelated}" --input "${daemon}"`, daemon),
			false,
		);
		assert.equal(matchesWindowsDaemonExecutable("C:\\Tools\\agent-browser.exe", daemon), false);
	},
);

nodeIt(
	"keeps Windows profiles occupied when a live browser marker cannot be verified",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-unknown-marker-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const powershell = join(dir, "powershell.exe");
		writeFileSync(powershell, '#!/bin/sh\nprintf "Access denied\\n" >&2\nexit 1\n', {
			mode: 0o755,
		});
		const browser = join(dir, "browser.exe");
		const launchLog = join(dir, "launch.log");
		writeFileSync(browser, '#!/bin/sh\nprintf "called\\n" >> "$LAUNCH_LOG"\nexit 1\n', {
			mode: 0o755,
		});
		const profileDir = join(dir, "profiles", "profile");
		mkdirSync(profileDir, { recursive: true });
		const portFile = join(profileDir, "DevToolsActivePort");
		writeFileSync(portFile, "unreachable endpoint");
		const env = createIsolatedTestEnv({
			HOME: dir,
			USERPROFILE: dir,
			PATH: [dir, process.env.PATH].filter(Boolean).join(delimiter),
			PI_AGENT_BROWSER_PROFILE_ROOT: join(dir, "profiles"),
			PI_AGENT_BROWSER_BIN: browser,
			LAUNCH_LOG: launchLog,
		});
		const pid = 987_654;
		const record = JSON.stringify({ pid, executablePath: browser });
		let denyLiveness = false;
		const signals: (number | NodeJS.Signals | undefined)[] = [];
		const realKill = process.kill.bind(process);
		t.mock.property(process, "platform", "win32");
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			if (candidate !== pid) {
				return realKill(candidate, signal);
			}
			if (signal !== 0) {
				signals.push(signal);
			}
			if (denyLiveness) {
				throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
			}
			return true;
		});

		for (const markerName of [".pi-auth.json", ".pi-host.json"]) {
			denyLiveness = markerName === ".pi-auth.json";
			const marker = join(profileDir, markerName);
			writeFileSync(marker, record);
			const config = { mode: "shared", idleTimeoutMs: 0 } as const;
			const status = await inspectSharedHostStatus(config, undefined, env);
			assert.equal(status.running, false);
			assert.equal(status.authWindowPid, undefined);
			assert.equal(
				status.unverifiedAuthWindowPid,
				markerName === ".pi-auth.json" ? pid : undefined,
			);
			assert.equal(status.unverifiedHostPid, markerName === ".pi-host.json" ? pid : undefined);
			const options = { config, cwd: dir, env };
			const expected = /points to PID 987654, but its process identity could not be verified/;
			await assert.rejects(ensureSharedHost(options), expected);
			await assert.rejects(
				ensureSharedHost({ ...options, config: { ...config, idleTimeoutMs: 1_000 } }),
				expected,
			);
			await assert.rejects(openSharedAuthWindow(options), expected);
			await assert.rejects(openSharedAuthWindow({ ...options, headless: true }), expected);
			await assert.rejects(stopSharedHost(options), expected);
			assert.equal(readFileSync(marker, "utf8"), record);
			assert.equal(readFileSync(portFile, "utf8"), "unreachable endpoint");
			assert.deepEqual(signals, []);
			assert.equal(existsSync(launchLog), false);
			rmSync(marker);
		}

		// A successful lookup for an unrelated live process is a mismatch, not unknown.
		writeFileSync(
			powershell,
			`#!/bin/sh
printf '%s\\n' '${JSON.stringify({ ExecutablePath: "C:\\other.exe", CreationDate: "earlier", CommandLine: "other.exe --other-flag" })}'
`,
		);
		const marker = join(profileDir, ".pi-host.json");
		writeFileSync(marker, record);
		assert.equal(await readLiveProcessMarker(marker, { env }), undefined);
		assert.equal(existsSync(marker), false);
	},
);

nodeIt(
	"keeps live markers when ps, procfs, or SingletonLock inspection fails, and rejects recycled browser PIDs",
	{
		skip: process.platform === "win32",
	},
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-inspection-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const profile = join(dir, "profile");
		mkdirSync(profile);
		const marker = join(profile, ".pi-host.json");
		const ps = join(dir, "ps");
		const pid = 2_000_000_000;
		t.mock.method(process, "kill", (candidate: number, signal: NodeJS.Signals | number) => {
			assert.equal(candidate, pid);
			assert.equal(signal, 0);
			return true;
		});
		const psEnv = createIsolatedTestEnv({ PATH: dir });
		const platform = t.mock.property(process, "platform", "linux");
		writeFileSync(marker, JSON.stringify({ pid }));
		assert.equal(
			(await readLiveProcessMarker(marker, { env: psEnv }))?.identity,
			"unknown",
			"unreadable /proc is not ESRCH",
		);
		assert.equal(existsSync(marker), true);
		platform.mock.restore();
		t.mock.property(process, "platform", "darwin");
		assert.equal(
			(await readLiveProcessMarker(marker, { env: psEnv }))?.identity,
			"unknown",
			"missing ps",
		);
		const start = "Tue Jan  1 01:02:03 2030";
		const mockPs = (command: string) =>
			writeFileSync(ps, `#!/bin/sh\nprintf '%s\\n' '${start} ${command}'\n`, { mode: 0o755 });
		mockPs("/opt/chromium/chromium --headless");
		const lock = join(profile, "SingletonLock");
		symlinkSync(`${hostname()}-${pid}`, lock);
		assert.equal(
			(await readLiveProcessMarker(marker, { env: psEnv }))?.identity,
			"unknown",
			"bare browser plus old singleton",
		);
		writeFileSync(marker, JSON.stringify({ pid, creationTime: start }));
		assert.equal((await readLiveProcessMarker(marker, { env: psEnv }))?.identity, "match");
		rmSync(lock);
		writeFileSync(lock, "not a symlink");
		mockPs(`/opt/chromium/chromium --user-data-dir=${profile}`);
		assert.equal(
			(await readLiveProcessMarker(marker, { env: psEnv }))?.identity,
			"unknown",
			"SingletonLock EINVAL",
		);
		assert.equal(existsSync(marker), true);
		rmSync(lock);
		writeFileSync(marker, JSON.stringify({ pid, creationTime: "previous browser" }));
		assert.equal(await readLiveProcessMarker(marker, { env: psEnv }), undefined);
		assert.equal(
			existsSync(marker),
			false,
			"exact browser and profile do not override a different birth",
		);
	},
);

nodeIt("retains a malformed process marker without treating it as confirmed dead", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-malformed-marker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const marker = join(dir, ".pi-host.json");
	writeFileSync(marker, '{"pid":');
	await assert.rejects(
		readLiveProcessMarker(marker),
		/Cannot verify shared browser process marker/u,
	);
	assert.equal(readFileSync(marker, "utf8"), '{"pid":');
});

nodeIt(
	"Windows requires a browser image and an exact profile argv; headless rechecks the auth birth after host preflight",
	{
		skip: process.platform === "win32",
	},
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-auth-recheck-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const profileDir = join(dir, "profile with spaces");
		mkdirSync(profileDir);
		const auth = join(profileDir, ".pi-auth.json");
		const host = join(profileDir, ".pi-host.json");
		const query = join(dir, "powershell.exe");
		const sequence = join(dir, "sequence");
		const authPid = 987_012;
		const hostPid = 987_013;
		const image = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
		const reply = (
			creation: string,
			executable = image,
			command = `"${image}" --user-data-dir="${profileDir}" --headless`,
		) =>
			JSON.stringify({ ExecutablePath: executable, CreationDate: creation, CommandLine: command });
		const emit = (response: string) => `printf '%s\\n' '${response}'`;
		writeFileSync(query, `#!/bin/sh\n${emit(reply("original"))}\n`, { mode: 0o755 });
		const winEnv = createIsolatedTestEnv({ PATH: dir });
		t.mock.property(process, "platform", "win32");
		t.mock.method(process, "kill", (_pid: number, signal: NodeJS.Signals | number) => {
			assert.equal(signal, 0, "must not signal a recycled auth PID");
			return true;
		});
		assert.equal(
			(await inspectProfileBrowserProcess({ pid: authPid }, profileDir, winEnv)).kind,
			"match",
		);
		for (const response of [
			reply("original", "C:\\other.exe"),
			reply("original", image, `"${image}" "--notes=--user-data-dir ${profileDir}"`),
			reply("original", image, `"${image}" "--user-data-dir=${profileDir} suffix"`),
		]) {
			writeFileSync(query, `#!/bin/sh\n${emit(response)}\n`);
			assert.equal(
				(await inspectProfileBrowserProcess({ pid: authPid }, profileDir, winEnv)).kind,
				"mismatch",
			);
		}
		writeFileSync(auth, JSON.stringify({ pid: authPid, creationTime: "original" }));
		writeFileSync(host, JSON.stringify({ pid: hostPid, creationTime: "host" }));
		writeFileSync(
			query,
			`#!/bin/sh
case "$*" in
*${authPid}*) if [ -e '${sequence}' ]; then ${emit(reply("recycled"))}; else ${emit(reply("original"))}; fi ;;
*${hostPid}*) if [ -e '${sequence}' ]; then exit 1; fi; : > '${sequence}'; ${emit(reply("host"))} ;;
esac
`,
		);
		await assert.rejects(
			runSharedAuthWindowLocked({
				config: { mode: "shared", idleTimeoutMs: 0 },
				hostSession: "fixture",
				profileDir,
				headed: false,
				requestedUrl: undefined,
				cwd: dir,
				env: winEnv,
			}),
			/\.pi-host\.json points to PID .* identity could not be verified/u,
		);
		assert.equal(existsSync(auth), false);
		assert.equal(existsSync(host), true);
	},
);
