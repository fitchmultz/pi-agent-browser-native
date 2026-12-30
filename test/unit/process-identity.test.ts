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
import { it } from "node:test";
import { readLiveProcessMarker } from "../../extensions/agent-browser/lib/browser-profile-markers.js";
import { runSharedAuthWindowLocked } from "../../extensions/agent-browser/lib/direct-browser.js";
import {
	inspectDaemonProcess,
	inspectProfileBrowserProcess,
	isHostWatcher,
	matchesProfileBrowserArgv,
	matchesWindowsDaemonExecutable,
} from "../../extensions/agent-browser/lib/process-identity.js";
import {
	readProcessCreationTimeSync,
	runWithProcessIdentityPass,
	runWithProcessIdentityPassAsync,
} from "../../extensions/agent-browser/lib/process-observation.js";
import { readPsCreationTimesAsync } from "../../extensions/agent-browser/lib/process-identity-ps.js";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { createIsolatedTestEnv } from "../helpers.js";

await it(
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
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env["PATH"] ?? ""}` });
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
			"../../extensions/agent-browser/lib/process-observation.ts",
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

await it(
	"falls back to per-PID ps lookups after a batch fails, skips confirmed dead PIDs, and filters non-PIDs",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-identity-invalid-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const logFile = join(dir, "ps.log");
		const startFile = join(dir, "ps-start");
		const startTime = "Tue Jan  1 01:02:03 2030";
		writeFileSync(startFile, startTime);
		const ps = join(dir, "ps");
		writeFileSync(
			ps,
			`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
case "$*" in *"-o pid=,lstart="*) exit 1;; esac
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
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env["PATH"] ?? ""}` });
		const psLines = () =>
			existsSync(logFile)
				? readFileSync(logFile, "utf8")
						.trim()
						.split("\n")
						.filter((line) => line.length > 0)
				: [];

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
		const lines = psLines();
		assert.equal(lines.length, 3, "one batch attempt plus two live per-PID fallbacks");
		assert.match(lines[0] ?? "", /-o pid=,lstart=/u);
		assert.equal(
			lines.some((line) => line.includes("99999999")),
			false,
			"confirmed dead PIDs must be skipped before querying ps",
		);
		for (const pid of [firstPid, secondPid]) {
			assert.equal(
				lines.slice(1).filter((line) => line.includes(`-p ${pid} `)).length,
				1,
				`live PID ${pid} must be retried individually`,
			);
		}

		const callsBeforeInvalid = psLines().length;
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
		assert.equal(psLines().length, callsBeforeInvalid, "invalid PIDs must not invoke ps");
	},
);

await it(
	"bounds concurrent per-PID ps fallbacks after a failed batch",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-identity-bounded-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const logFile = join(dir, "ps.log");
		const startFile = join(dir, "ps-start");
		const startTime = "Tue Jan  1 01:02:03 2030";
		writeFileSync(startFile, startTime);
		writeFileSync(logFile, "");
		const ps = join(dir, "ps");
		writeFileSync(
			ps,
			`#!/bin/sh
case "$*" in *"-o pid=,lstart="*) exit 1;; esac
printf 'start\\n' >> ${JSON.stringify(logFile)}
sleep 0.3
printf 'end\\n' >> ${JSON.stringify(logFile)}
cat ${JSON.stringify(startFile)}
`,
			{ mode: 0o755 },
		);
		const fakePids = Array.from({ length: 8 }, (_, index) => 900_001 + index);
		const livePids = new Set(fakePids);
		const realKill = process.kill.bind(process);
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			if (livePids.has(candidate)) {
				assert.equal(signal, 0);
				return true;
			}
			return realKill(candidate, signal);
		});
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env["PATH"] ?? ""}` });

		const values = await runWithProcessIdentityPassAsync(
			fakePids,
			() => fakePids.map((pid) => readProcessCreationTimeSync(pid, env, "darwin")),
			env,
			"darwin",
		);
		assert.deepEqual(
			values,
			fakePids.map(() => startTime),
		);
		const events = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.filter((event) => event.length > 0);
		let active = 0;
		let maxActive = 0;
		for (const event of events) {
			active += event === "start" ? 1 : -1;
			maxActive = Math.max(maxActive, active);
		}
		assert.equal(events.filter((event) => event === "start").length, fakePids.length);
		assert.equal(active, 0);
		assert.ok(maxActive <= 4, `expected at most 4 concurrent ps lookups, saw ${maxActive}`);
	},
);

await it(
	"skips per-PID ps fallback when ps is missing or the batch times out",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-identity-timeout-"));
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
case "$*" in *"-o pid=,lstart="*) exec sleep 5;; esac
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
		const firstPid = children[0]?.pid;
		const secondPid = children[1]?.pid;
		assert.ok(firstPid !== undefined && secondPid !== undefined);
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env["PATH"] ?? ""}` });
		const psCalls = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);

		const values = await runWithProcessIdentityPassAsync(
			[firstPid, secondPid],
			() => [
				readProcessCreationTimeSync(firstPid, env, "darwin"),
				readProcessCreationTimeSync(secondPid, env, "darwin"),
			],
			env,
			"darwin",
		);
		assert.deepEqual(values, [undefined, undefined]);
		assert.equal(psCalls(), 1, "a timed-out batch must not launch per-PID fallbacks");

		const moduleUrl = new URL(
			"../../extensions/agent-browser/lib/process-identity-ps.ts",
			import.meta.url,
		).href;
		const script = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
let calls = 0;
let failure;
childProcess.execFile = (_file, _args, options, callback) => {
	calls += 1;
	const done = typeof options === "function" ? options : callback;
	done(failure);
};
const { readPsCreationTimesAsync } = await import(${JSON.stringify(moduleUrl)});
const results = [];
for (const nextFailure of [
	Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" }),
	Object.assign(new Error("ps timed out"), { code: null, killed: true, signal: "SIGTERM" }),
]) {
	failure = nextFailure;
	const before = calls;
	const values = await readPsCreationTimesAsync([101, 102, 103], process.env);
	results.push(\`\${calls - before}:\${[101, 102, 103].map((pid) => values.get(pid) ?? "undefined").join(",")}\`);
}
process.stdout.write(results.join("\\n"));
`;
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ cwd: process.cwd(), env, encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			result.stdout,
			["1:undefined,undefined,undefined", "1:undefined,undefined,undefined"].join("\n"),
			"missing ps and timeouts must not launch per-PID fallbacks",
		);
	},
);

await it(
	"splits ps batches in half when the argument list exceeds ARG_MAX",
	{ skip: process.platform === "win32" },
	() => {
		const startTime = "Tue Jan  1 01:02:03 2030";
		const moduleUrl = new URL(
			"../../extensions/agent-browser/lib/process-identity-ps.ts",
			import.meta.url,
		).href;
		const script = `import { createRequire } from "node:module";
import { promisify } from "node:util";
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
let calls = 0;
const execFile = (_file, args, _options, callback) => {
	calls += 1;
	const pidArg = args[args.indexOf("-p") + 1];
	const pids = String(pidArg ?? "")
		.split(",")
		.filter((pid) => pid.length > 0)
		.map(Number);
	const isBatch = args.includes("pid=,lstart=");
	if (isBatch && pids.length > 2) {
		callback(Object.assign(new Error("spawn ps E2BIG"), { code: "E2BIG" }));
		return;
	}
	const stdout = isBatch
		? pids.map((pid) => \`\${pid} ${startTime}\\n\`).join("")
		: ${JSON.stringify(`${startTime}\n`)};
	callback(null, stdout, "");
};
execFile[promisify.custom] = (_file, args, options) =>
	new Promise((resolve, reject) => {
		execFile(_file, args, options, (error, stdout, stderr) => {
			if (error) reject(error);
			else resolve({ stdout, stderr });
		});
	});
childProcess.execFile = execFile;
const { readPsCreationTimesAsync } = await import(${JSON.stringify(moduleUrl)});
const pids = [101, 102, 103, 104];
const values = await readPsCreationTimesAsync(pids, process.env);
process.stdout.write(\`\${calls}:\${pids.map((pid) => values.get(pid) ?? "undefined").join(",")}\`);
`;
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ cwd: process.cwd(), env: createIsolatedTestEnv(), encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			result.stdout,
			`3:${[startTime, startTime, startTime, startTime].join(",")}`,
			"E2BIG batches must split into two half-sized ps calls",
		);
	},
);

await it(
	"splits ps batches in half when batch output exceeds maxBuffer",
	{ skip: process.platform === "win32" },
	() => {
		const startTime = "Tue Jan  1 01:02:03 2030";
		const moduleUrl = new URL(
			"../../extensions/agent-browser/lib/process-identity-ps.ts",
			import.meta.url,
		).href;
		const script = `import { createRequire } from "node:module";
import { promisify } from "node:util";
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
let calls = 0;
const execFile = (_file, args, _options, callback) => {
	calls += 1;
	const pidArg = args[args.indexOf("-p") + 1];
	const pids = String(pidArg ?? "")
		.split(",")
		.filter((pid) => pid.length > 0)
		.map(Number);
	const isBatch = args.includes("pid=,lstart=");
	if (isBatch && pids.length > 2) {
		callback(
			Object.assign(new RangeError("stdout maxBuffer length exceeded"), {
				code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
			}),
		);
		return;
	}
	const stdout = isBatch
		? pids.map((pid) => \`\${pid} ${startTime}\\n\`).join("")
		: ${JSON.stringify(`${startTime}\n`)};
	callback(null, stdout, "");
};
execFile[promisify.custom] = (_file, args, options) =>
	new Promise((resolve, reject) => {
		execFile(_file, args, options, (error, stdout, stderr) => {
			if (error) reject(error);
			else resolve({ stdout, stderr });
		});
	});
childProcess.execFile = execFile;
const { readPsCreationTimesAsync } = await import(${JSON.stringify(moduleUrl)});
const pids = [101, 102, 103, 104];
const values = await readPsCreationTimesAsync(pids, process.env);
process.stdout.write(\`\${calls}:\${pids.map((pid) => values.get(pid) ?? "undefined").join(",")}\`);
`;
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ cwd: process.cwd(), env: createIsolatedTestEnv(), encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			result.stdout,
			`3:${[startTime, startTime, startTime, startTime].join(",")}`,
			"maxBuffer errors must split into two half-sized ps calls",
		);
	},
);

await it(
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
		symlinkSync(`${hostname()}-${process.ppid}`, join(prefix, "SingletonLock"));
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

await it(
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

await it("identifies a Windows daemon by its executable, never by a path mentioned in arguments", () => {
	const daemon = "C:\\Program Files\\agent-browser.exe";
	const unrelated = "C:\\Tools\\other.exe";
	assert.equal(matchesWindowsDaemonExecutable("c:/program files/AGENT-BROWSER.EXE", daemon), true);
	assert.equal(matchesWindowsDaemonExecutable(unrelated, daemon), false);
	assert.equal(matchesWindowsDaemonExecutable(`"${unrelated}" --input "${daemon}"`, daemon), false);
	assert.equal(matchesWindowsDaemonExecutable("C:\\Tools\\agent-browser.exe", daemon), false);
});

await it(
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
			PATH: [dir, process.env["PATH"]].filter(Boolean).join(delimiter),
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

await it(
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

		// A shell launcher running the recorded executable with matching --user-data-dir is transient ("unknown"),
		// never a verified match and never confused with unrelated scripts, wrong profiles, or recycled births.
		const wrapper = join(dir, "google-chrome");
		writeFileSync(wrapper, "#!/bin/bash\n", { mode: 0o755 });
		for (const shellCmd of [
			`/bin/bash ${wrapper} --user-data-dir=${profile} --headless=new`,
			`/usr/bin/env bash ${wrapper} --user-data-dir=${profile} --headless=new`,
		]) {
			mockPs(shellCmd);
			assert.equal(
				(await inspectProfileBrowserProcess({ pid, executablePath: wrapper }, profile, psEnv)).kind,
				"unknown",
			);
			assert.equal(
				(
					await inspectProfileBrowserProcess(
						{ pid, executablePath: wrapper, creationTime: "previous browser" },
						profile,
						psEnv,
					)
				).kind,
				"mismatch",
			);
		}
		assert.equal(
			matchesProfileBrowserArgv(
				["/bin/bash", wrapper, `--user-data-dir=${profile}`],
				profile,
				pid,
				wrapper,
			),
			false,
		);
		mockPs(`/bin/bash ${wrapper} --user-data-dir=${join(dir, "other-profile")} --headless=new`);
		assert.equal(
			(await inspectProfileBrowserProcess({ pid, executablePath: wrapper }, profile, psEnv)).kind,
			"mismatch",
		);
		mockPs(`/bin/bash /tmp/unrelated-chrome --user-data-dir=${profile} --headless=new`);
		assert.equal(
			(await inspectProfileBrowserProcess({ pid, executablePath: wrapper }, profile, psEnv)).kind,
			"mismatch",
		);
	},
);

await it("retains a malformed process marker without treating it as confirmed dead", async (t) => {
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

await it(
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

await it(
	"requires token boundaries in isHostWatcher raw cmdline and preserves unknown SingletonLock owner probes",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-watcher-lock-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const ps = join(dir, "ps");
		const start = "Tue Jan  1 01:02:03 2030";
		const writePs = (cmd: string) =>
			writeFileSync(ps, `#!/bin/sh\nprintf '%s\\n' '${start} ${cmd}'\n`, { mode: 0o755 });
		const env = createIsolatedTestEnv({ PATH: dir });
		const pid = 987_111;
		const otherPid = 987_112;
		t.mock.property(process, "platform", "darwin");
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			assert.equal(signal, 0);
			if (candidate === pid) {
				return true;
			}
			if (candidate === otherPid) {
				throw Object.assign(new Error("Unexpected probe error"), { code: "EINVAL" });
			}
			throw Object.assign(new Error("No such process"), { code: "ESRCH" });
		});

		writePs("/bin/sh -c script pi-agent-browser-watch:42:/tmp/profile-2 42 /tmp/profile-2");
		assert.equal(await isHostWatcher(pid, "pi-agent-browser-watch:42:/tmp/profile", env), false);
		assert.equal(await isHostWatcher(pid, "pi-agent-browser-watch:42:/tmp/profile-2", env), true);
		writePs("/bin/sh -c script pi-agent-browser-watch:42:/tmp/my profile");
		assert.equal(await isHostWatcher(pid, "pi-agent-browser-watch:42:/tmp/my profile", env), true);
		writePs("/bin/sh -c script xpi-agent-browser-watch:42:/tmp/profile");
		assert.equal(await isHostWatcher(pid, "pi-agent-browser-watch:42:/tmp/profile", env), false);

		// Unknown probe for another PID holding SingletonLock must yield "unknown" without pruning live markers.
		const profile = join(dir, "profile");
		mkdirSync(profile);
		symlinkSync(`${hostname()}-${otherPid}`, join(profile, "SingletonLock"));
		writePs(`/opt/chromium/chromium --user-data-dir=${profile}`);
		const marker = join(profile, ".pi-host.json");
		writeFileSync(marker, JSON.stringify({ pid, creationTime: start }));
		assert.equal((await inspectProfileBrowserProcess({ pid }, profile, env)).kind, "unknown");
		assert.equal((await readLiveProcessMarker(marker, { env }))?.identity, "unknown");
		assert.equal(existsSync(marker), true);
	},
);

await it(
	"re-probes daemon liveness after verification and matches stacked env/node interpreters without matching eval",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-daemon-verify-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const ps = join(dir, "ps");
		const start = "Tue Jan  1 01:02:03 2030";
		const writePs = (cmd: string) =>
			writeFileSync(ps, `#!/bin/sh\nprintf '%s\\n' '${start} ${cmd}'\n`, { mode: 0o755 });
		const pid = 987_222;
		const spacedBin = join(dir, "bin with spaces", "my-ab");
		const env = createIsolatedTestEnv({ PATH: dir, PI_AGENT_BROWSER_BIN: spacedBin });
		let alive = true;
		let exitAfterFirstProbe = false;
		let probeCount = 0;
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			assert.equal(candidate, pid);
			assert.equal(signal, 0);
			probeCount += 1;
			if (!alive || (exitAfterFirstProbe && probeCount > 1)) {
				throw Object.assign(new Error("No such process"), { code: "ESRCH" });
			}
			return true;
		});

		writePs(`/usr/bin/env FOO=1 NODE_ENV=test /usr/bin/node --no-warnings ${spacedBin} daemon`);
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "live");

		writePs("/usr/bin/env FOO=bar node --import tsx /usr/local/bin/agent-browser daemon");
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "live");

		writePs(`/usr/bin/node -e ${spacedBin}`);
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "dead");

		writePs(`/usr/bin/node --eval=1 agent-browser`);
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "dead");

		// Daemon exiting mid-lookup must not be reported "live".
		writePs(`/usr/bin/env node ${spacedBin} daemon`);
		probeCount = 0;
		exitAfterFirstProbe = true;
		assert.equal(await inspectDaemonProcess(pid, env, "darwin"), "dead");
		assert.equal(probeCount, 2);
		alive = false;
	},
);

await it(
	"bounds Windows PowerShell prefetch concurrency and skips confirmed dead PIDs",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-win-prefetch-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const logFile = join(dir, "pwsh.log");
		writeFileSync(logFile, "");
		const pwsh = join(dir, "powershell.exe");
		writeFileSync(
			pwsh,
			`#!/bin/sh
printf 'start:%s\\n' "$*" >> ${JSON.stringify(logFile)}
sleep 0.25
printf 'end\\n' >> ${JSON.stringify(logFile)}
printf '%s\\n' '{"ExecutablePath":"C:\\\\chrome.exe","CreationDate":"2030-01-01","CommandLine":"chrome.exe"}'
`,
			{ mode: 0o755 },
		);
		const livePids = Array.from({ length: 8 }, (_, index) => 910_001 + index);
		const deadPid = 910_999;
		const liveSet = new Set(livePids);
		const realKill = process.kill.bind(process);
		t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
			if (liveSet.has(candidate)) {
				assert.equal(signal, 0);
				return true;
			}
			if (candidate === deadPid) {
				throw Object.assign(new Error("No such process"), { code: "ESRCH" });
			}
			return realKill(candidate, signal);
		});
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env["PATH"] ?? ""}` });
		const values = await runWithProcessIdentityPassAsync(
			[deadPid, ...livePids],
			() => [
				readProcessCreationTimeSync(deadPid, env, "win32"),
				...livePids.map((pid) => readProcessCreationTimeSync(pid, env, "win32")),
			],
			env,
			"win32",
		);
		assert.deepEqual(values, [undefined, ...livePids.map(() => "2030-01-01")]);
		const events = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.filter((line) => line.length > 0);
		assert.equal(
			events.some((line) => line.includes(String(deadPid))),
			false,
			"confirmed dead PID must not invoke powershell.exe",
		);
		let active = 0;
		let maxActive = 0;
		for (const event of events) {
			active += event.startsWith("start:") ? 1 : -1;
			maxActive = Math.max(maxActive, active);
		}
		assert.equal(events.filter((e) => e.startsWith("start:")).length, livePids.length);
		assert.equal(active, 0);
		assert.ok(maxActive <= 4, `expected <= 4 concurrent PowerShell lookups, saw ${maxActive}`);
	},
);

await it(
	"short-circuits empty PID batches and salvages partial ps rows from non-zero batch exits",
	{ skip: process.platform === "win32" },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-ps-salvage-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const logFile = join(dir, "ps.log");
		const startOne = "Tue Jan  1 01:02:03 2030";
		const startTwo = "Wed Jan  2 04:05:06 2031";
		const startThree = "Thu Jan  3 07:08:09 2032";
		const ps = join(dir, "ps");
		writeFileSync(
			ps,
			`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
case "$*" in
  *"-o pid=,lstart="*)
    printf '101 %s\\n103 %s\\n' '${startOne}' '${startThree}'
    exit 1
    ;;
  *"-p 102 "*)
    printf '%s\\n' '${startTwo}'
    exit 0
    ;;
esac
exit 1
`,
			{ mode: 0o755 },
		);
		const env = createIsolatedTestEnv({ PATH: `${dir}:${process.env["PATH"] ?? ""}` });

		const empty = await readPsCreationTimesAsync([], env);
		assert.equal(empty.size, 0);
		assert.equal(existsSync(logFile), false, "empty batch must not invoke ps");

		const salvaged = await readPsCreationTimesAsync([101, 102, 103], env);
		assert.equal(salvaged.get(101), startOne);
		assert.equal(salvaged.get(102), startTwo);
		assert.equal(salvaged.get(103), startThree);
		const calls = readFileSync(logFile, "utf8").trim().split("\n");
		assert.equal(calls.length, 2, "only missing PID 102 should fall back to per-PID ps");
		assert.match(calls[0] ?? "", /-o pid=,lstart=/u);
		assert.match(calls[1] ?? "", /-p 102 -o lstart=/u);
	},
);
