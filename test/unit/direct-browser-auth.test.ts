import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { runCli } from "../../extensions/agent-browser/cli.js";
import { browserTiming } from "../../extensions/agent-browser/lib/browser-timing.js";
import { darwinAuthWindowProbe } from "../../extensions/agent-browser/lib/darwin-auth-window.js";
import { probeProcess } from "../../extensions/agent-browser/lib/process-observation.js";
import {
	ensureSharedHost,
	inspectSharedHostStatus,
	openSharedAuthWindow,
	stopSharedHost,
} from "../../extensions/agent-browser/lib/shared-profile-host.js";
import { expectRecord } from "../helpers.js";
import { browserFixture, readLaunches, waitFor } from "./direct-browser-fixture.js";

const unix = { skip: process.platform === "win32" };
const execFileAsync = promisify(execFile);

async function authFixture(t: TestContext, source?: string) {
	const fixture = browserFixture(t);
	const { cwd, env } = fixture;
	mkdirSync(join(cwd, "Library", "Keychains"), { recursive: true });
	const port = await fixture.cdp();
	const { executablePath, log } = fixture.browser(port, source);
	const agent = fixture.agent(port);
	env["PI_AGENT_BROWSER_BIN"] = agent.bin;
	return {
		...fixture,
		port,
		log,
		agent,
		config: { mode: "shared", idleTimeoutMs: 0, executablePath } as const,
	};
}

await it("opens clean browser auth and switches the same profile to a direct headless host", async (t) => {
	const fixture = await authFixture(t);
	const { env, log, port, config, agent } = fixture;
	env["AGENT_BROWSER_ARGS"] = "--lang=en-US";
	env["AGENT_BROWSER_PROXY"] = "http://proxy.internal:8080/";
	const url = "https://accounts.google.com";
	const auth = await openSharedAuthWindow({ ...fixture, url });
	assert.equal(auth.cleanAuth, true);
	assert.equal(auth.headed, true);
	assert.equal(auth.port, undefined);
	const launch = await waitFor(() => readLaunches(log)[0]);
	assert.equal(launch.pid, auth.pid);
	const commonFlags = [
		`--user-data-dir=${auth.profileDir}`,
		"--lang=en-US",
		"--proxy-server=http://proxy.internal:8080",
	];
	for (const flag of [...commonFlags, url]) {
		assert.ok(launch.args.includes(flag), flag);
	}
	assert.ok(
		!launch.args.some((arg) =>
			/^(--remote-debugging-port|--enable-automation|--use-mock-keychain|--password-store=basic|--disable-sync)/u.test(
				arg,
			),
		),
	);
	const before = await inspectSharedHostStatus(config, undefined, env);
	assert.equal(before.running, false);
	assert.equal(before.authWindowPid, launch.pid);
	await assert.rejects(ensureSharedHost(fixture), /sign-in window is currently open/iu);

	const host = await openSharedAuthWindow({ ...fixture, headless: true });
	assert.equal(host.profileDir, auth.profileDir);
	assert.equal(host.port, port);
	const headless = await waitFor(() => readLaunches(log)[1]);
	for (const flag of [
		...commonFlags,
		"--remote-debugging-port=0",
		"--headless=new",
		"--disable-blink-features=AutomationControlled",
	]) {
		assert.ok(headless.args.includes(flag), flag);
	}
	assert.ok(
		!headless.args.some((arg) => /^(--use-mock-keychain|--password-store=basic)/u.test(arg)),
	);
	assert.equal(probeProcess(launch.pid), "dead");
	const after = await inspectSharedHostStatus(config, undefined, env);
	assert.equal(after.running, true);
	assert.equal(after.authWindowPid, undefined);
	assert.equal(existsSync(agent.log), false);
	await stopSharedHost(fixture);
	assert.equal(existsSync(join(auth.profileDir, "DevToolsActivePort")), false);
});

for (const reason of ["authenticated proxy", "idle timeout"]) {
	await it(`delegates both headed and headless launches for ${reason}`, async (t) => {
		const fixture = await authFixture(t);
		const { config, env, log, port, agent } = fixture;
		const options = {
			...fixture,
			config: { ...config, idleTimeoutMs: reason === "idle timeout" ? 45_000 : 0 },
		};
		if (reason === "authenticated proxy") {
			env["AGENT_BROWSER_PROXY"] = "http://auth-proxy.corp:8080/";
			env["AGENT_BROWSER_PROXY_USERNAME"] = "alice";
			env["AGENT_BROWSER_PROXY_PASSWORD"] = "secret";
		}
		const auth = await openSharedAuthWindow(options);
		assert.equal(auth.cleanAuth, false);
		assert.equal(auth.port, port);
		await stopSharedHost(options);
		assert.equal((await ensureSharedHost(options)).port, port);
		assert.equal(existsSync(log), false);
		const opens = readLaunches(agent.log).filter(({ args }) => args.includes("open"));
		assert.equal(
			opens.some(({ args }) => args.includes("--headed")),
			true,
		);
		assert.equal(
			opens.some(({ args }) => !args.includes("--headed")),
			true,
		);
		if (reason === "idle timeout") {
			for (const { args } of opens) {
				const timeout = args.indexOf("--idle-timeout");
				assert.ok(timeout !== -1);
				assert.ok(!args.includes("--args"));
				assert.equal(args[timeout + 1], args.includes("--headed") ? "0" : "45000");
			}
		}
		await stopSharedHost(options);
	});
}

await it("CLI auth commands exit cleanly while switching from a sign-in window to headless", async (t) => {
	const fixture = await authFixture(t);
	const { cwd, env, profileDir, agent, config } = fixture;
	const global = join(cwd, "config.json");
	const cli = new URL("../../extensions/agent-browser/cli.ts", import.meta.url).href;
	const launchCli = (...args: string[]) =>
		execFileAsync(
			process.execPath,
			[
				"--import",
				import.meta.resolve("tsx"),
				"--input-type=module",
				"-e",
				`import { runCli } from ${JSON.stringify(cli)}; process.exitCode = await runCli(process.argv.slice(1));`,
				...args,
			],
			{ cwd, env: { ...env, PI_AGENT_BROWSER_GLOBAL_CONFIG: global }, timeout: 10_000 },
		);
	writeFileSync(global, JSON.stringify({ browser: config }));
	assert.match((await launchCli("auth")).stdout, /Opened clean sign-in browser/u);
	assert.ok(existsSync(join(profileDir, ".pi-auth.json")));
	assert.equal(existsSync(agent.log), false);
	assert.match((await launchCli("auth", "--headless")).stdout, /Switched shared browser/u);
	assert.equal(existsSync(join(profileDir, ".pi-auth.json")), false);
	assert.ok(existsSync(join(profileDir, ".pi-host.json")));
	assert.equal(existsSync(`${profileDir}.lock`), false);
	writeFileSync(global, JSON.stringify({ browser: { ...config, idleTimeoutMs: 45_000 } }));
	assert.match(
		(await launchCli("auth")).stdout,
		/Opened delegated sign-in browser via agent-browser.*Google Sign-In may reject it/su,
	);
});

for (const status of [0, 1]) {
	await it(
		`does not publish auth or host markers for a launcher that exits ${status}`,
		unix,
		async (t) => {
			const fixture = browserFixture(t);
			const { cwd, profileDir } = fixture;
			const executablePath = join(cwd, "launcher");
			writeFileSync(executablePath, `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 });
			const options = {
				...fixture,
				config: { mode: "shared", idleTimeoutMs: 0, executablePath } as const,
			};
			const error =
				/exited immediately|exited before DevToolsActivePort|did not leave a live, verified profile owner/u;
			await assert.rejects(openSharedAuthWindow(options), error);
			await assert.rejects(ensureSharedHost(options), error);
			for (const file of [".pi-auth.json", ".pi-host.json"]) {
				assert.equal(existsSync(join(profileDir, file)), false);
			}
		},
	);
}

await it(
	"CLI status identifies an unverified host and reports the executable override",
	unix,
	async (t) => {
		const fixture = browserFixture(t);
		const { cwd, profileDir, env } = fixture;
		const { executablePath, log } = fixture.browser();
		const child = spawn(executablePath, [], { stdio: "ignore" });
		try {
			const { pid } = await waitFor(() => readLaunches(log)[0]);
			symlinkSync(`${hostname()}-${pid}`, join(profileDir, "SingletonLock"));
			const marker = join(profileDir, ".pi-host.json");
			writeFileSync(marker, JSON.stringify({ pid, executablePath }));
			env["AGENT_BROWSER_EXECUTABLE_PATH"] = executablePath;
			env["PI_AGENT_BROWSER_GLOBAL_CONFIG"] = join(cwd, "no-config.json");
			const lines: string[] = [];
			const options = { cwd, env, log: (line: string) => lines.push(line) };
			assert.equal(await runCli(["status"], options), 0);
			assert.match(
				lines.join("\n"),
				/host marker present .* process identity could not be verified/u,
			);
			lines.length = 0;
			assert.equal(await runCli(["status", "--json"], options), 0);
			const data = expectRecord(expectRecord(JSON.parse(lines.join("\n")))["sharedBrowser"]);
			assert.equal(data["executablePath"], executablePath);
			assert.equal(data["unverifiedHostPid"], pid);
			assert.ok(existsSync(marker));
		} finally {
			child.kill();
			await once(child, "close");
		}
	},
);

await it(
	"reuses a macOS sign-in window and releases it only after grace and the last window closes",
	unix,
	async (t) => {
		const fixture = await authFixture(t);
		const { port, profileDir } = fixture;
		t.mock.method(darwinAuthWindowProbe, "platform", () => "darwin");
		let windowState: "open" | "none" | "unknown" = "open";
		t.mock.method(darwinAuthWindowProbe, "probe", async () => windowState);
		const auth = await openSharedAuthWindow({ ...fixture, url: "https://accounts.google.com" });
		const pid = auth.pid;
		assert.ok(pid !== undefined);
		assert.equal(
			(await openSharedAuthWindow({ ...fixture, url: "https://github.com/login" })).pid,
			pid,
		);
		const grace = t.mock.property(browserTiming, "authWindowGraceMs", 60_000);
		windowState = "none";
		await assert.rejects(ensureSharedHost(fixture), /sign-in window is currently open/iu);
		assert.equal(probeProcess(pid), "live");
		grace.mock.restore();
		t.mock.property(browserTiming, "authWindowGraceMs", 0);
		for (const state of ["open", "unknown"] as const) {
			windowState = state;
			await assert.rejects(
				ensureSharedHost(fixture),
				process.platform === "darwin"
					? /sign-in window is currently open.*close the sign-in window or quit the browser \(Cmd\+Q\)/iu
					: /sign-in window is currently open/iu,
			);
			assert.equal(probeProcess(pid), "live");
		}
		windowState = "none";
		assert.equal((await ensureSharedHost(fixture)).port, port);
		assert.equal(existsSync(join(profileDir, ".pi-auth.json")), false);
		assert.equal(probeProcess(pid), "dead");
	},
);

await it(
	"cancels waiting for a windowless macOS browser that does not exit on TERM",
	unix,
	async (t) => {
		const fixture = await authFixture(t, 'process.on("SIGTERM", () => {});');
		const auth = await openSharedAuthWindow(fixture);
		assert.ok(auth.pid !== undefined);
		await waitFor(() => readLaunches(fixture.log)[0]);
		t.mock.method(darwinAuthWindowProbe, "platform", () => "darwin");
		t.mock.method(darwinAuthWindowProbe, "probe", async () => "none" as const);
		t.mock.property(browserTiming, "authWindowGraceMs", 0);
		const abort = new AbortController();
		const kill = process.kill.bind(process);
		t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
			const result = kill(pid, signal);
			if (pid === auth.pid && signal === "SIGTERM") {
				setImmediate(() => abort.abort());
			}
			return result;
		});
		await assert.rejects(ensureSharedHost({ ...fixture, signal: abort.signal }), {
			name: "AbortError",
		});
		assert.equal(probeProcess(auth.pid), "live");
	},
);
