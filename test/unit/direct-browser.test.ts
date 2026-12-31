import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { readLiveProcessMarker } from "../../extensions/agent-browser/lib/browser-profile-markers.js";
import {
	buildDirectBrowserFlags,
	resolveDirectBrowserExecutable,
	startDirectHeadlessHost,
	stopSharedHostLocked,
} from "../../extensions/agent-browser/lib/direct-browser.js";
import { watcherPid } from "../../extensions/agent-browser/lib/host-watch.js";
import { probeProcess } from "../../extensions/agent-browser/lib/process-observation.js";
import { browserFixture, readLaunches, waitFor } from "./direct-browser-fixture.js";

const unix = { skip: process.platform === "win32" };

await it("uses a mock Keychain only for a macOS home without Keychains or an explicit store", (t) => {
	const { cwd, env } = browserFixture(t);
	t.mock.property(process, "platform", "darwin");
	assert.ok(buildDirectBrowserFlags(env, cwd).includes("--use-mock-keychain"));
	assert.equal(
		buildDirectBrowserFlags({ ...env, AGENT_BROWSER_ARGS: "--use-mock-keychain" }, cwd).filter(
			(flag) => flag === "--use-mock-keychain",
		).length,
		1,
	);
	assert.ok(
		!buildDirectBrowserFlags(
			{ ...env, AGENT_BROWSER_ARGS: "--password-store=basic" },
			cwd,
		).includes("--use-mock-keychain"),
	);
	mkdirSync(join(cwd, "Library", "Keychains"), { recursive: true });
	assert.ok(!buildDirectBrowserFlags(env, cwd).includes("--use-mock-keychain"));
	// os.homedir() reads the native environment, not a replacement process.env object.
	const home = process.env["HOME"];
	try {
		process.env["HOME"] = cwd;
		assert.ok(!buildDirectBrowserFlags({ ...env, HOME: "" }, cwd).includes("--use-mock-keychain"));
	} finally {
		if (home === undefined) {
			delete process.env["HOME"];
		} else {
			process.env["HOME"] = home;
		}
	}
});

await it("deduplicates Linux container flags against upstream arguments", (t) => {
	const { cwd, env } = browserFixture(t);
	t.mock.property(process, "platform", "linux");
	const flags = buildDirectBrowserFlags(
		{ ...env, CI: "1", AGENT_BROWSER_ARGS: "--no-sandbox,--disable-dev-shm-usage,--lang=en-US" },
		cwd,
	);
	assert.deepEqual(flags, ["--no-sandbox", "--disable-dev-shm-usage", "--lang=en-US"]);
});

await it("trims executable overrides before falling back to upstream config", (t) => {
	const { cwd, env } = browserFixture(t);
	const config = { mode: "shared", idleTimeoutMs: 0 } as const;
	const AGENT_BROWSER_CONFIG = join(cwd, "missing-upstream.json");
	const executable = process.platform === "win32" ? process.execPath : join(cwd, "custom-chrome");
	if (process.platform !== "win32") {
		writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
	}
	assert.equal(
		resolveDirectBrowserExecutable({ ...config, executablePath: `  ${executable}  ` }, env, cwd),
		executable,
	);
	assert.equal(
		resolveDirectBrowserExecutable(
			config,
			{ ...env, AGENT_BROWSER_CONFIG, AGENT_BROWSER_EXECUTABLE_PATH: `  ${executable}  ` },
			cwd,
		),
		executable,
	);
	assert.throws(
		() =>
			resolveDirectBrowserExecutable(
				config,
				{ ...env, AGENT_BROWSER_CONFIG, AGENT_BROWSER_EXECUTABLE_PATH: " " },
				cwd,
			),
		/Agent-browser config not found/u,
	);
});

await it(
	"waits for a wrapper to exec Chrome and launches it in the caller's directory",
	unix,
	async (t) => {
		const fixture = browserFixture(t);
		const { cwd, profileDir, env } = fixture;
		const caller = join(cwd, "caller");
		mkdirSync(caller);
		const cwdLog = join(cwd, "cwd.log");
		const port = await fixture.cdp();
		const chrome = fixture.browser(
			port,
			`fs.writeFileSync(${JSON.stringify(cwdLog)}, process.cwd());`,
			"browser-script",
		);
		const chromeBin = join(cwd, "chrome");
		symlinkSync(process.execPath, chromeBin);
		const wrapper = join(cwd, "google-chrome");
		writeFileSync(
			wrapper,
			`#!/bin/bash\nsleep 0.25\nexec ${JSON.stringify(chromeBin)} ${JSON.stringify(chrome.executablePath)} "$@"\n`,
			{ mode: 0o755 },
		);
		const options = { profileDir, executablePath: wrapper, cwd: caller, env };
		assert.equal((await startDirectHeadlessHost(options)).port, port);
		const [launch] = readLaunches(chrome.log);
		assert.ok(launch);
		assert.equal(realpathSync(readFileSync(cwdLog, "utf8")), realpathSync(caller));
		await stopSharedHostLocked({ ...options, hostSession: "wrapper-test" });
		assert.equal(probeProcess(launch.pid), "dead");
	},
);

await it(
	"rejects a launcher that execs an unrelated process and cleans up its child",
	unix,
	async (t) => {
		const { cwd, profileDir, env } = browserFixture(t);
		const pidFile = join(cwd, "child.pid");
		const executablePath = join(cwd, "google-chrome");
		writeFileSync(
			executablePath,
			`#!/bin/bash\nprintf '%s\\n' "$$" > ${JSON.stringify(pidFile)}\nexec ${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 60000)'\n`,
			{ mode: 0o755 },
		);
		try {
			await assert.rejects(
				startDirectHeadlessHost({ cwd, profileDir, executablePath, env }),
				/did not leave a live, verified profile owner/u,
			);
			const pid = Number(readFileSync(pidFile, "utf8"));
			assert.ok(pid > 0);
			assert.equal(probeProcess(pid), "dead");
			assert.ok(!existsSync(join(profileDir, ".pi-host.json")));
		} finally {
			if (existsSync(pidFile)) {
				const pid = Number(readFileSync(pidFile, "utf8"));
				if (pid > 0 && probeProcess(pid) === "live") {
					process.kill(pid, "SIGKILL");
				}
			}
		}
	},
);

await it(
	"aborts an unverified noisy launch, escalates past TERM, and retires its watcher",
	unix,
	async (t) => {
		const fixture = browserFixture(t);
		const { cwd, profileDir, env } = fixture;
		writeFileSync(join(profileDir, "SingletonLock"), "not a symlink");
		const { executablePath, log } = fixture.browser(
			undefined,
			'process.on("SIGTERM", () => {}); process.stderr.write("warning\\n");',
		);
		delete env["PI_AGENT_BROWSER_KEEP_HOST"];
		t.mock.property(browserTiming, "sigtermGraceMs", 150);
		const abort = new AbortController();
		const marker = join(profileDir, ".pi-host.json");
		const started = startDirectHeadlessHost({
			cwd,
			profileDir,
			hostSession: "unverified",
			executablePath,
			env,
			signal: abort.signal,
		});
		const settled = Promise.allSettled([started]);
		try {
			const { pid } = await waitFor(() => readLaunches(log)[0]);
			const watcher = await waitFor(() => watcherPid(profileDir));
			assert.equal((await readLiveProcessMarker(marker))?.identity, "unknown");
			abort.abort();
			await assert.rejects(started, (error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(error.name, "AbortError");
				assert.doesNotMatch(error.message, /Stderr:/u);
				assert.ok(error === abort.signal.reason || error.cause === abort.signal.reason);
				return true;
			});
			assert.equal(probeProcess(pid), "dead");
			assert.ok(!existsSync(marker));
			assert.equal(watcherPid(profileDir), undefined);
			await waitFor(() => (probeProcess(watcher) === "dead" ? true : undefined));
		} finally {
			abort.abort();
			await settled;
		}
	},
);

await it(
	"preserves the launch failure when marker cleanup fails and caps stderr on a UTF-8 boundary",
	unix,
	async (t) => {
		const { cwd, profileDir, env } = browserFixture(t);
		const executablePath = join(cwd, "noisy-chrome");
		writeFileSync(
			executablePath,
			`#!/usr/bin/env node
const fs = require("node:fs");
process.stderr.write("€".repeat(1800));
fs.writeFileSync(${JSON.stringify(join(profileDir, ".pi-host.json"))}, "{corrupt");
process.exitCode = 2;
`,
			{ mode: 0o755 },
		);
		await assert.rejects(
			startDirectHeadlessHost({ cwd, profileDir, executablePath, env }),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(
					error.message,
					/(?:exited .*code 2|did not leave a live, verified profile owner|exited before DevToolsActivePort).*Stderr: €+/u,
				);
				assert.doesNotMatch(error.message, /\uFFFD/u);
				assert.ok(Buffer.byteLength(error.message.split("Stderr: ")[1] ?? "", "utf8") <= 4096);
				return true;
			},
		);
	},
);
