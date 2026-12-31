import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { it } from "node:test";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { checkPi } from "../../scripts/doctor.mjs";
import { createIsolatedTestEnv, createTestExtensionHarness, expectRecord } from "../helpers.js";
import { createSharedFixtureTracker } from "../shared-fixtures.js";
import { callBrowser, openExtensionSession } from "./extension-session-fixture.js";

await it("registers sequential browser execution with an output schema and a small prompt footprint", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-register-"));
	const { pi, tools } = createTestExtensionHarness();
	agentBrowserExtension(pi, {
		env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "missing.json"), EXA_API_KEY: "test" },
	});
	const browser = tools.find((tool) => tool.name === "agent_browser");
	assert.equal(browser?.hasOutputSchema, true);
	assert.equal(browser.executionMode, "sequential");
	const guidanceBytes = tools.reduce(
		(sum, { description, promptSnippet, promptGuidelines }) =>
			sum +
			Buffer.byteLength(description + (promptSnippet ?? "") + (promptGuidelines ?? []).join("\n")),
		0,
	);
	assert.ok(guidanceBytes <= 1_536, `Combined tool guidance is ${guidanceBytes} bytes`);
});

await it("rechecks global search settings at binding without probing browser state on unused quit", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-unused-"));
	const global = join(dir.path, "global.json");
	writeFileSync(global, JSON.stringify({ webSearch: { enabled: true } }));
	let profileReads = 0;
	const session = await openExtensionSession(dir.path, {
		PI_AGENT_BROWSER_GLOBAL_CONFIG: global,
		EXA_API_KEY: "test",
		get PI_AGENT_BROWSER_PROFILE_ROOT() {
			profileReads++;
			return dir.path;
		},
	});
	try {
		assert.ok(session.getToolDefinition("agent_browser_web_search"));
		writeFileSync(global, JSON.stringify({ webSearch: { enabled: false } }));
		await session.bindExtensions({});
		assert.ok(!session.getActiveToolNames().includes("agent_browser_web_search"));
		const before = profileReads;
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		assert.equal(profileReads, before);
	} finally {
		await Promise.try(() => session.dispose());
	}
});

await it("reports malformed /browser-auth arguments and shows help through Pi", async (t) => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-browser-auth-"));
	const session = await openExtensionSession(dir.path, {
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "missing.json"),
	});
	try {
		const ui = session.extensionRunner.getUIContext();
		const notify = t.mock.fn<typeof ui.notify>();
		await session.bindExtensions({ uiContext: { ...ui, notify } });
		for (const [args, message, level] of [
			['""', /URL must not be empty/u, "error"],
			['"   "', /URL must not be empty/u, "error"],
			["--bogus", /Unknown option "--bogus"/u, "error"],
			['"https://example.com', /Unterminated/u, "error"],
			["--profile", /--profile requires a profile name/u, "error"],
			["--help", /Usage: \/browser-auth/u, "info"],
		] as const) {
			notify.mock.resetCalls();
			await session.prompt(`/browser-auth ${args}`);
			assert.equal(notify.mock.callCount(), 1, args);
			const [text, severity] = notify.mock.calls[0]?.arguments ?? [];
			assert.equal(severity, level, args);
			assert.match(text ?? "", message);
		}
	} finally {
		await Promise.try(() => session.dispose());
	}
});

await it("closes managed fresh and bypass daemons on reload or quit without closing the caller's daemon", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-fresh-bypass-"));
	await using cleanup = new AsyncDisposableStack();
	const fixture = createSharedFixtureTracker();
	cleanup.defer(fixture.cleanup);
	const env = createIsolatedTestEnv({
		...(await fixture.fakeRootEnv(dir.path, join(dir.path, "calls.jsonl"), 0)),
		HOME: dir.path,
		PI_AGENT_BROWSER_PROFILE_ROOT: dir.path,
		PI_AGENT_BROWSER_MODE: "ephemeral",
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir.path, "missing.json"),
	});
	const session = await openExtensionSession(dir.path, env);
	cleanup.defer(() => session.dispose());
	await session.bindExtensions({});
	const bypass = { args: ["--ignore-https-errors", "get", "title"] };
	const freshCall = await callBrowser(session, "fresh", {
		args: ["get", "title"],
		sessionMode: "fresh",
	});
	const bypassCall = await callBrowser(session, "bypass", bypass);
	const freshName = expectRecord(freshCall.details)["session"];
	const bypassName = expectRecord(bypassCall.details)["session"];
	assert.ok(typeof freshName === "string" && freshName.startsWith("pi-fresh-"));
	assert.ok(typeof bypassName === "string" && bypassName.startsWith("pi-bypass-"));
	await callBrowser(session, "explicit", {
		args: ["--session", "caller-owned", "get", "title"],
		sessionMode: "fresh",
	});
	const daemonExists = (name: string) => existsSync(join(dir.path, `${name}.pid`));
	assert.ok(daemonExists(freshName) && daemonExists(bypassName) && daemonExists("caller-owned"));
	await session.reload();
	assert.equal(daemonExists(freshName), false);
	assert.equal(daemonExists(bypassName), false);
	assert.equal(daemonExists("caller-owned"), true);

	const opened = await callBrowser(session, "after-reload", bypass);
	const name = expectRecord(opened.details)["session"];
	assert.ok(typeof name === "string" && daemonExists(name));
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	assert.equal(daemonExists(name), false);
	assert.equal(daemonExists("caller-owned"), true);
});

await it("doctor ignores a Pi shim in the current directory when probing the installed version", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-path-"));
	const prefix = join(dir.path, "installed");
	mkdirSync(prefix);
	if (process.platform === "win32") {
		writeFileSync(join(dir.path, "pi.cmd"), "@echo 0.0.0\r\n");
		writeFileSync(join(prefix, "pi.cmd"), "@echo 1.9.0\r\n");
	} else {
		writeFileSync(join(dir.path, "pi"), "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 });
		writeFileSync(join(prefix, "pi"), "#!/bin/sh\necho 1.9.0\n", { mode: 0o755 });
	}
	const lines: string[] = [];
	assert.equal(
		checkPi({
			cwd: dir.path,
			env: createIsolatedTestEnv({ Path: undefined, PATH: [".", prefix].join(delimiter) }),
			log: (line) => lines.push(line),
		}),
		true,
		lines.join("\n"),
	);
});

await it(
	"runs pi-agent-browser-doctor through a POSIX npm bin symlink",
	{ skip: process.platform === "win32" },
	() => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-doctor-shim-"));
		const shim = join(dir.path, "pi-agent-browser-doctor");
		symlinkSync(resolve(import.meta.dirname, "../../scripts/doctor.mjs"), shim);
		const result = spawnSync(shim, ["--help"], { encoding: "utf8", env: createIsolatedTestEnv() });
		assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		assert.match(result.stdout, /pi-agent-browser-doctor/u);
	},
);
