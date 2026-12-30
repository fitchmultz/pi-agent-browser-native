import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
	delimiter,
	dirname,
	isAbsolute,
	join,
	matchesGlob,
	relative,
	resolve,
	sep,
} from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import {
	extractLatestLogicalStateFromEntries,
	LOGICAL_STATE_CUSTOM_TYPE,
} from "../../src/portable/logical-state.js";
import { buildRootSessionName } from "../../extensions/agent-browser/lib/session.js";
import {
	closeSharedAttachedSession,
	ensureSharedHost,
	ensureSessionAttachedLocked,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";
import {
	readSessionMarker,
	writeSessionMarker,
} from "../../extensions/agent-browser/lib/tab-sync.js";
import {
	createSharedFixtureTracker,
	ensureSessionAttachedToSharedHost,
	FAKE_DAEMON,
} from "../shared-fixtures.js";
import agentBrowserExtension, { withShutdownBudget } from "../../extensions/agent-browser/index.js";
import {
	detectPreferredBrowserExecutable,
	getProjectConfigPath,
} from "../../extensions/agent-browser/lib/config.js";
import {
	MINIMUM_AGENT_BROWSER_VERSION,
	TARGET_AGENT_BROWSER_VERSION,
} from "../../scripts/agent-browser-target.mjs";
import { checkBrowserBinary, runDoctor } from "../../scripts/doctor.mjs";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestExtensionHarness,
	createTestToolContext,
	getFirstText,
	parseJsonRecord,
} from "../helpers.js";

const searchName = "agent_browser_web_search";

async function createBrowserWorker(cwd: string, sessionId: string, env: NodeJS.ProcessEnv) {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		noExtensions: true,
		extensionFactories: [(pi) => agentBrowserExtension(pi, { env })],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd, { id: sessionId }),
	});
	const call = async (id: string) => {
		const tool = session.agent.state.tools.find((entry) => entry.name === "agent_browser");
		assert.ok(tool);
		const result = await tool.execute(id, { args: ["get", "title"] });
		assert.notEqual(result.isError, true);
	};
	return { session, call };
}

async function createSearchSession(
	t: TestContext,
	env: NodeJS.ProcessEnv,
	tools?: string[],
	settingsManager = SettingsManager.inMemory({}, { projectTrusted: true }),
) {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const cwd = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "piab-search-session-"))).path;
	const searchRequests = t.mock.method(globalThis, "fetch", () =>
		Promise.resolve(
			Response.json({
				results: [{ title: "Example result", url: "https://example.org" }],
			}),
		),
	);
	const projectConfig = getProjectConfigPath(cwd);
	mkdirSync(dirname(projectConfig), { recursive: true });
	const agentDir = join(cwd, "agent");
	const model = fauxProvider();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noContextFiles: true,
		extensionFactories: [
			(pi) => pi.registerProvider(model.provider),
			(pi) =>
				agentBrowserExtension(pi, {
					env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "global.json"), ...env },
					webSearch: { exaEndpoint: "https://search.invalid" },
				}),
		],
	});
	const sessionManager = SessionManager.inMemory(cwd);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		refreshOnCreate: false,
	});
	async function open() {
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader,
			settingsManager,
			sessionManager,
			model: model.getModel(),
			modelRuntime,
			...(tools !== undefined ? { tools } : {}),
		});
		return session;
	}
	let session = await open();
	cleanup.defer(() => session.dispose());
	async function resume(): Promise<void> {
		await Promise.try(() => session.dispose());
		session = await open();
		await session.bindExtensions({});
	}

	async function checkSearch(available: boolean): Promise<void> {
		const requestsBefore = searchRequests.mock.callCount();
		assert.equal(session.getActiveToolNames().includes(searchName), available);
		assert.equal(session.getCallableToolNames().includes(searchName), available);
		const call = fauxToolCall(searchName, { query: "test" });
		model.setResponses([
			({ messages }) => {
				assert.equal(
					getCurrentTools(messages).some((tool) => tool.name === searchName),
					available,
				);
				assert.equal(getCurrentSystemPrompt(messages).includes(searchName), available);
				return fauxAssistantMessage(call);
			},
			fauxAssistantMessage("Done"),
		]);
		await session.prompt("Search");
		const result = session.messages.findLast(
			(message) => message.role === "toolResult" && message.toolCallId === call.id,
		);
		assert.ok(result?.role === "toolResult");
		assert.equal(result.isError, !available);
		assert.match(getFirstText(result.content), available ? /Example result/u : /not found/u);
		assert.equal(searchRequests.mock.callCount() - requestsBefore, available ? 1 : 0);
	}

	return {
		get session() {
			return session;
		},
		settingsManager,
		projectConfig,
		checkSearch,
		resume,
	};
}

nodeDescribe("web search in Pi sessions", () => {
	nodeIt(
		"rechecks changed global settings before binding without probing browser state on an unused shutdown",
		async (t) => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-unused-"));
			const global = join(dir.path, "global.json");
			writeFileSync(global, JSON.stringify({ webSearch: { enabled: true } }));
			let profileReads = 0;
			const { session } = await createBrowserWorker(dir.path, "unused", {
				PI_AGENT_BROWSER_GLOBAL_CONFIG: global,
				EXA_API_KEY: "test",
				get PI_AGENT_BROWSER_PROFILE_ROOT() {
					profileReads++;
					return dir.path;
				},
			});
			t.after(() => session.dispose());
			assert.ok(session.getToolDefinition(searchName));
			writeFileSync(global, JSON.stringify({ webSearch: { enabled: false } }));
			await session.bindExtensions({});
			assert.ok(!session.getActiveToolNames().includes(searchName));
			const before = profileReads;
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			assert.equal(profileReads, before);
		},
	);
	nodeIt(
		"keeps explicitly selected global search available in an SDK without binding",
		async (t) => {
			const { checkSearch } = await createSearchSession(t, { EXA_API_KEY: "test" }, [searchName]);
			await checkSearch(true);
		},
	);

	nodeIt("preserves explicit search selection even with deferred exposure", async (t) => {
		// The fork supports toolExposure settings. Official Pi keeps the default exposure.
		const settings = {
			defaultTools: ["agent_browser"],
			toolExposure: { [searchName]: "deferred" as const },
		};
		const { session, checkSearch } = await createSearchSession(
			t,
			{ EXA_API_KEY: "test" },
			[searchName],
			SettingsManager.inMemory(settings, { projectTrusted: true }),
		);
		await session.bindExtensions({});
		await checkSearch(true);
	});

	nodeIt("keeps search off when resuming a transcript that removed it", async (t) => {
		const search = await createSearchSession(t, { EXA_API_KEY: "test" });
		await search.session.bindExtensions({});
		await search.checkSearch(true);
		search.session.setActiveToolsByName(["agent_browser"]);
		await search.checkSearch(false);
		await search.resume();
		await search.checkSearch(false);
	});

	nodeIt("withdraws global search in a trusted project and restores it when enabled", async (t) => {
		const { session, settingsManager, projectConfig, checkSearch } = await createSearchSession(t, {
			EXA_API_KEY: "test",
		});
		writeFileSync(projectConfig, JSON.stringify({ webSearch: { enabled: false } }));
		await session.bindExtensions({});
		assert.ok(session.getActiveToolNames().includes("agent_browser"));
		await checkSearch(false);

		settingsManager.setProjectTrusted(false);
		await session.extensionRunner.emit({ type: "session_start", reason: "new" });
		await checkSearch(true);
		settingsManager.setProjectTrusted(true);
		await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
		session.setActiveToolsByName(["agent_browser", searchName]);
		await checkSearch(false);
		writeFileSync(projectConfig, JSON.stringify({ webSearch: { enabled: true } }));
		await session.extensionRunner.emit({ type: "session_start", reason: "new" });
		await checkSearch(true);
		await session.reload();
		await checkSearch(true);
		session.setActiveToolsByName(["agent_browser"]);
		await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
		await checkSearch(false);
	});

	nodeIt("respects explicit tool selection even when a project supplies a provider", async (t) => {
		const { session, projectConfig, checkSearch } = await createSearchSession(t, {}, [
			"agent_browser",
		]);
		writeFileSync(projectConfig, JSON.stringify({ webSearch: { exaApiKey: "test" } }));
		await session.bindExtensions({});
		assert.deepEqual(session.getActiveToolNames(), ["agent_browser"]);
		await checkSearch(false);
	});

	nodeIt("starts without search and picks up a trusted project provider later", async (t) => {
		const { session, projectConfig, checkSearch } = await createSearchSession(t, {});
		await session.bindExtensions({});
		assert.equal(session.getToolDefinition(searchName), undefined);
		await checkSearch(false);
		writeFileSync(projectConfig, JSON.stringify({ webSearch: { exaApiKey: "test" } }));
		await session.extensionRunner.emit({ type: "session_start", reason: "new" });
		await checkSearch(true);
	});
});

nodeDescribe("agentBrowserExtension registration", () => {
	nodeIt(
		"registers agent_browser tool and /browser-auth command with a tiny prompt footprint",
		() => {
			const { pi, tools, commands, events } = createTestExtensionHarness();

			agentBrowserExtension(pi, {
				env: {
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(tmpdir(), "piab-missing-ext-test-config.json"),
				},
			});

			assert.deepEqual(
				tools.map((t) => t.name),
				["agent_browser"],
			);
			assert.deepEqual(commands, ["browser-auth"]);
			assert.ok(events.includes("session_shutdown"));

			const browserTool = tools[0];
			assert.ok(browserTool);
			assert.equal(browserTool.hasOutputSchema, true);
			assert.equal(browserTool.executionMode, "sequential");

			// Combined UTF-8 prompt footprint across all registered tools must stay <= 1.5 KiB (1,536 B).
			const fullHarness = createTestExtensionHarness();
			agentBrowserExtension(fullHarness.pi, {
				env: {
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(tmpdir(), "piab-missing-ext-test-config.json"),
					EXA_API_KEY: "test-exa-key",
				},
			});
			assert.deepEqual(
				fullHarness.tools.map((t) => t.name),
				["agent_browser", "agent_browser_web_search"],
			);
			const combinedGuidanceBytes = fullHarness.tools.reduce(
				(sum, tool) =>
					sum +
					Buffer.byteLength(tool.description, "utf8") +
					Buffer.byteLength(tool.promptSnippet ?? "", "utf8") +
					Buffer.byteLength((tool.promptGuidelines ?? []).join("\n"), "utf8"),
				0,
			);
			assert.ok(
				combinedGuidanceBytes <= 1_536,
				`Combined prompt guidance exceeds 1.5 KiB (1,536 B): ${combinedGuidanceBytes} bytes`,
			);
		},
	);

	nodeIt(
		"enforces zero runtime dependencies, external agent-browser boundary, platform/engine floors, and Oxlint/TypeScript file coverage",
		() => {
			const repoRoot = resolve(import.meta.dirname, "../..");
			const rawManifest: unknown = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
			assert.ok(
				typeof rawManifest === "object" && rawManifest !== null && !Array.isArray(rawManifest),
			);
			const manifest: Record<string, unknown> = { ...rawManifest };
			for (const forbiddenField of [
				"dependencies",
				"optionalDependencies",
				"bundleDependencies",
				"bundledDependencies",
			]) {
				assert.equal(
					forbiddenField in manifest,
					false,
					`package.json must not declare ${forbiddenField}`,
				);
			}
			assert.equal(manifest.os, undefined);
			assert.deepEqual(manifest.engines, { node: ">=24.22.3 <25 || >=26.13.1" });
			assert.match(MINIMUM_AGENT_BROWSER_VERSION, /^\d+\.\d+\.\d+$/u);
			assert.match(TARGET_AGENT_BROWSER_VERSION, /^\d+\.\d+\.\d+$/u);
			const devDeps =
				typeof manifest.devDependencies === "object" && manifest.devDependencies !== null
					? manifest.devDependencies
					: {};
			const peerDeps =
				typeof manifest.peerDependencies === "object" && manifest.peerDependencies !== null
					? manifest.peerDependencies
					: {};
			assert.equal("agent-browser" in devDeps, false, "Do not bundle agent-browser in devDeps");
			assert.equal("agent-browser" in peerDeps, false, "Do not declare agent-browser in peerDeps");
			const piDevVersion: unknown = Reflect.get(devDeps, "@earendil-works/pi-coding-agent");
			assert.ok(typeof piDevVersion === "string");
			assert.match(piDevVersion, /^\d+\.\d+\.\d+$/u);
			assert.equal(Reflect.get(devDeps, "@earendil-works/pi-ai"), piDevVersion);
			assert.equal(Reflect.get(devDeps, "@earendil-works/pi-tui"), piDevVersion);

			const cli = { cwd: repoRoot, encoding: "utf8" as const };
			const isSourceFile = (path: string) => /\.[cm]?[jt]sx?$/u.test(path);
			const tracked = execFileSync(
				"git",
				["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
				cli,
			)
				.split("\0")
				.filter(
					(path) =>
						path !== "" &&
						!path.startsWith("dist/") &&
						existsSync(join(repoRoot, path)) &&
						isSourceFile(path),
				)
				.toSorted();
			assert.ok(tracked.length > 0);
			for (const path of tracked.filter((file) => file.endsWith(".test.ts"))) {
				assert.ok(
					matchesGlob(path, "test/{unit,host,real}/*.test.ts"),
					`No CI test lane for ${path}`,
				);
			}

			const linted = execFileSync(
				join(repoRoot, "node_modules/.bin/oxlint"),
				["--debug=files", "."],
				cli,
			)
				.trim()
				.split(/\r?\n/u)
				.map((path) => relative(repoRoot, resolve(repoRoot, path)))
				.toSorted();
			assert.deepEqual(linted, tracked);

			const compiled = execFileSync(
				join(repoRoot, "node_modules/.bin/tsc"),
				["--listFilesOnly", "--noEmit"],
				cli,
			)
				.trim()
				.split(/\r?\n/u)
				.map((path) => relative(repoRoot, resolve(repoRoot, path)))
				.filter(
					(path) =>
						!isAbsolute(path) &&
						!path.startsWith(`..${sep}`) &&
						!path.startsWith(`node_modules${sep}`) &&
						!path.startsWith(`dist${sep}`) &&
						isSourceFile(path),
				)
				.toSorted();
			assert.deepEqual(compiled, tracked);
		},
	);

	nodeIt("doctor checks Pi floor, agent-browser binary, and browser executable config", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-doctor-unit-"));
		try {
			const prefix = join(dir, "installed");
			mkdirSync(prefix);
			if (process.platform === "win32") {
				writeFileSync(join(dir, "pi.cmd"), "@echo 0.0.0\r\n");
				writeFileSync(join(prefix, "pi.cmd"), "@echo 1.9.0\r\n");
			} else {
				writeFileSync(join(dir, "pi"), "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 });
				writeFileSync(join(prefix, "pi"), "#!/bin/sh\necho 1.9.0\n", { mode: 0o755 });
			}
			const runCapturedDoctor = (
				env: NodeJS.ProcessEnv,
				argv: readonly string[] = [],
				cwd = dir,
			) => {
				const lines: string[] = [];
				const status = runDoctor({ argv, env, cwd, log: (line) => lines.push(line) });
				return { status, stdout: lines.join("\n") };
			};

			const { PATH: _ignoredPath, Path: _ignoredMixedPath, ...baseEnv } = createIsolatedTestEnv();
			const pathRes = runCapturedDoctor(
				process.platform === "win32"
					? { ...baseEnv, PATH: [".", prefix].join(delimiter) }
					: { ...baseEnv, Path: "", PATH: [".", prefix].join(delimiter) },
			);
			assert.match(pathRes.stdout, /Pi version satisfies the minimum runtime floor: 1\.9\.0/u);

			const cleanEnv = createIsolatedTestEnv({
				AGENT_BROWSER_EXECUTABLE_PATH: "",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-global-config.json"),
				PI_AGENT_BROWSER_CONFIG: "",
			});
			const expectedBrowser = detectPreferredBrowserExecutable(cleanEnv);
			const defaultLines: string[] = [];
			assert.equal(
				checkBrowserBinary({ env: cleanEnv, cwd: dir, log: (line) => defaultLines.push(line) }),
				true,
			);
			const defaultOut = defaultLines.join("\n");
			if (expectedBrowser !== undefined) {
				assert.ok(
					defaultOut.includes(`Detected browser for shared auth host: ${expectedBrowser}`),
					`Expected doctor to detect ${expectedBrowser}, got:\n${defaultOut}`,
				);
			} else {
				assert.match(defaultOut, /No unconfined Brave\/Chrome\/Chromium detected/u);
			}

			const overrideLines: string[] = [];
			assert.equal(
				checkBrowserBinary({
					env: { ...cleanEnv, AGENT_BROWSER_EXECUTABLE_PATH: process.execPath },
					cwd: dir,
					log: (line) => overrideLines.push(line),
				}),
				true,
			);
			assert.ok(
				overrideLines.join("\n").includes(`AGENT_BROWSER_EXECUTABLE_PATH set: ${process.execPath}`),
			);

			const helpRes = runCapturedDoctor(cleanEnv, ["--help"]);
			assert.equal(helpRes.status, 0);
			assert.match(helpRes.stdout, /PI_AGENT_BROWSER_BIN/u);
			assert.match(helpRes.stdout, /browser\.executablePath/u);

			const fakeBin = join(dir, "fake-ab");
			writeFileSync(fakeBin, '#!/bin/sh\necho "agent-browser $AB_TEST_VERSION"\n');
			chmodSync(fakeBin, 0o755);
			const fakeBrowser =
				process.platform === "win32" ? process.execPath : join(dir, "fake-chrome");
			if (process.platform !== "win32") {
				writeFileSync(fakeBrowser, "#!/bin/sh\n", { mode: 0o755 });
			}
			const cfgPath = join(dir, "cfg.json");
			writeFileSync(cfgPath, JSON.stringify({ browser: { executablePath: fakeBrowser } }));
			const fakePi = join(dir, "pi");
			writeFileSync(fakePi, '#!/bin/sh\necho "$PI_TEST_VERSION"\n', { mode: 0o755 });
			const doctorEnv: NodeJS.ProcessEnv = {
				...cleanEnv,
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				PI_AGENT_BROWSER_BIN: fakeBin,
				AB_TEST_VERSION: MINIMUM_AGENT_BROWSER_VERSION,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath,
			};

			const oldPi = runCapturedDoctor({ ...doctorEnv, PI_TEST_VERSION: "1.8.0" });
			assert.equal(oldPi.status, 1);
			assert.match(oldPi.stdout, /Pi version 1\.8\.0 is below >= 1\.9\.0/u);

			const minimumPi = runCapturedDoctor({ ...doctorEnv, PI_TEST_VERSION: "1.9.0" });
			assert.equal(minimumPi.status, 0);
			assert.ok(minimumPi.stdout.includes(`${fakeBin} version 0.45.0`));
			assert.ok(minimumPi.stdout.includes(`browser.executablePath set: ${fakeBrowser}`));
			assert.match(minimumPi.stdout, /Pi version satisfies the minimum runtime floor: 1\.9\.0/u);

			const target = runCapturedDoctor({
				...doctorEnv,
				PI_TEST_VERSION: "1.9.0",
				AB_TEST_VERSION: TARGET_AGENT_BROWSER_VERSION,
			});
			assert.equal(target.status, 0, target.stdout);
			assert.ok(target.stdout.includes(`${fakeBin} version ${TARGET_AGENT_BROWSER_VERSION}`));

			writeFileSync(
				cfgPath,
				JSON.stringify({ browser: { executablePath: join(dir, "missing-browser") } }),
			);
			const missingBrowserRes = runCapturedDoctor({ ...doctorEnv, PI_TEST_VERSION: "1.9.0" });
			assert.equal(missingBrowserRes.status, 1);
			assert.match(missingBrowserRes.stdout, /browser\.executablePath not found/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	nodeIt(
		"runs pi-agent-browser-doctor when invoked through a POSIX npm bin symlink",
		{ skip: process.platform === "win32" },
		() => {
			const dir = mkdtempSync(join(tmpdir(), "piab-doctor-shim-"));
			const shim = join(dir, "pi-agent-browser-doctor");
			symlinkSync(resolve("scripts/doctor.mjs"), shim);
			try {
				const res = spawnSync(shim, ["--help"], {
					encoding: "utf8",
					env: createIsolatedTestEnv(),
				});
				assert.equal(res.status, 0);
				assert.match(res.stdout, /pi-agent-browser-doctor/u);
				assert.match(res.stdout, /PI_AGENT_BROWSER_BIN/u);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	for (const childUsesBrowser of [false, true]) {
		nodeIt(
			childUsesBrowser
				? "does not adopt a reloaded direct parent's lease on a same-PID child's browser call"
				: "keeps a reloaded direct parent's daemon when a same-PID child quits without using the browser",
			{ skip: process.platform === "win32" },
			async (t) => {
				const fixtures = createSharedFixtureTracker();
				t.after(fixtures.cleanup);
				const cwd = mkdtempSync(join(tmpdir(), "piab-direct-handoff-"));
				fixtures.tempDirs.push(cwd);
				const root = "direct-parent",
					sessionName = buildRootSessionName(root);
				const env = createIsolatedTestEnv({
					...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), 0)),
					HOME: cwd,
					PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
					PI_AGENT_BROWSER_MODE: "ephemeral",
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
				});
				const path = sessionPath(sessionName, cwd, env);
				const pidFile = join(cwd, sessionName + ".pid");
				const parent = await createBrowserWorker(cwd, root, env);
				try {
					await parent.session.bindExtensions({});
					await parent.call("parent-direct");
					await parent.session.reload();
					const handedOff = readSessionMarker(path);
					assert.equal(handedOff?.leases?.[0]?.handoff, true);
					assert.equal(handedOff.leases[0].sessionId, root);
					const child = await createBrowserWorker(cwd, "same-pid-child", {
						...env,
						PI_SUBAGENT_CHILD: "1",
						PI_SUBAGENT_ROOT_SESSION_ID: root,
					});
					try {
						await child.session.bindExtensions({});
						if (childUsesBrowser) {
							await child.call("child-direct");
							assert.equal(readSessionMarker(path)?.leases?.length, 2);
						}
						await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					} finally {
						await Promise.try(() => child.session.dispose());
					}
					assert.equal(readFileSync(pidFile, "utf8"), env.FAKE_DAEMON_PID);
					assert.deepEqual(readSessionMarker(path), handedOff);
					await parent.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					assert.equal(existsSync(pidFile), false);
					assert.equal(existsSync(path), false);
				} finally {
					await Promise.try(() => parent.session.dispose());
				}
			},
		);
	}

	nodeIt(
		"keeps a reloaded parent's claim when a same-PID direct child quits before the parent runs again",
		{ skip: process.platform === "win32" },
		async (t) => {
			const fixtures = createSharedFixtureTracker();
			t.after(fixtures.cleanup);
			const cwd = mkdtempSync(join(tmpdir(), "piab-reload-child-"));
			fixtures.tempDirs.push(cwd);
			const cdp = await fixtures.startMockCdpServer();
			const root = "reloaded-parent",
				sessionName = buildRootSessionName(root);
			const env = createIsolatedTestEnv({
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
				HOME: cwd,
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing-browser"),
			});
			const path = sessionPath(sessionName, cwd, env);
			const pidFile = join(cwd, sessionName + ".pid");
			const parent = await createBrowserWorker(cwd, root, env);
			try {
				await parent.session.bindExtensions({});
				await parent.call("open-shared");
				const attached = readSessionMarker(path);
				assert.equal(attached?.port, cdp.port);
				const claims = attached.sharedClaims ?? [];
				assert.equal(claims.length, 1);
				assert.deepEqual(
					claims.map((claim) => ({ pid: claim.pid, sessionId: claim.sessionId })),
					[{ pid: process.pid, sessionId: root }],
				);
				await parent.session.reload();
				const handedOff = readSessionMarker(path);
				assert.equal(handedOff?.sharedClaims?.[0]?.handoff, true);
				const child = await createBrowserWorker(cwd, "direct-child", {
					...env,
					PI_AGENT_BROWSER_MODE: "ephemeral",
					PI_SUBAGENT_CHILD: "1",
					PI_SUBAGENT_ROOT_SESSION_ID: root,
				});
				try {
					await child.session.bindExtensions({});
					await child.call("child-direct");
					assert.equal(readSessionMarker(path)?.leases?.length, 1);
					await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					await Promise.try(() => child.session.dispose());
				}
				assert.deepEqual(cdp.closedTargets, []);
				assert.equal(readFileSync(pidFile, "utf8"), env.FAKE_DAEMON_PID);
				assert.deepEqual(readSessionMarker(path), handedOff);
				await parent.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				assert.deepEqual(cdp.closedTargets, ["T2"]);
				assert.equal(existsSync(path), false);
				assert.equal(existsSync(pidFile), false);
			} finally {
				await Promise.try(() => parent.session.dispose());
			}
		},
	);

	for (const sibling of [false, true]) {
		nodeIt(
			sibling
				? "releases only the reloaded worker PID when another shared PID remains"
				: "releases the original shared tab after reload and a direct-only replacement call",
			{ skip: process.platform === "win32" },
			async (t) => {
				const fixtures = createSharedFixtureTracker();
				t.after(fixtures.cleanup);
				const cwd = mkdtempSync(join(tmpdir(), "piab-reload-owner-"));
				fixtures.tempDirs.push(cwd);
				const cdp = await fixtures.startMockCdpServer();
				const root = "reload-root",
					sessionName = buildRootSessionName(root);
				const env = createIsolatedTestEnv({
					...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
					HOME: cwd,
					PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
					PI_AGENT_BROWSER_MODE: "shared",
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
					AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing-browser"),
				});
				const marker = sessionPath(sessionName, cwd, env),
					pidFile = join(cwd, sessionName + ".pid");
				const { session, call } = await createBrowserWorker(cwd, root, env);
				try {
					await session.bindExtensions({});
					await call("shared");
					const before = readSessionMarker(marker);
					assert.equal(before?.port, cdp.port);
					assert.deepEqual(before.sharedOwners, [process.pid]);
					if (sibling) {
						const host = await ensureSharedHost({
							cwd,
							env,
							config: { mode: "shared", idleTimeoutMs: 0 },
						});
						await ensureSessionAttachedToSharedHost({
							cwd,
							env,
							host,
							sessionName,
							ownerPid: process.ppid,
						});
					}
					const expected = sibling ? [process.pid, process.ppid] : [process.pid];
					env.PI_AGENT_BROWSER_MODE = "ephemeral";
					await session.reload();
					assert.deepEqual(readSessionMarker(marker)?.sharedOwners, expected);
					await call("direct");
					const mixed = readSessionMarker(marker);
					assert.deepEqual(mixed?.sharedOwners, expected);
					assert.equal(mixed.leases?.length, 1);
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					if (sibling) {
						const remaining = readSessionMarker(marker);
						assert.deepEqual(remaining?.sharedOwners, [process.ppid]);
						assert.deepEqual(remaining.owners, [process.ppid]);
						assert.equal(remaining.leases, undefined);
						assert.deepEqual(cdp.closedTargets, []);
						assert.equal(existsSync(pidFile), true);
						await closeSharedAttachedSession({ sessionName, cwd, env, ownerPid: process.ppid });
					}
					assert.deepEqual(cdp.closedTargets, ["T2"]);
					assert.equal(existsSync(pidFile), false);
					assert.equal(existsSync(marker), false);
				} finally {
					await Promise.try(() => session.dispose());
				}
			},
		);
	}

	for (const parentPid of [process.ppid, process.pid]) {
		nodeIt(
			`keeps a shared parent's tab, approval and daemon when a direct child quits in ${parentPid === process.pid ? "the same PID" : "a different PID"}`,
			{ skip: process.platform === "win32" },
			async (t) => {
				const fixtures = createSharedFixtureTracker();
				t.after(fixtures.cleanup);
				const cwd = mkdtempSync(join(tmpdir(), "piab-mixed-"));
				fixtures.tempDirs.push(cwd);
				const cdp = await fixtures.startMockCdpServer();
				const root = "mixed-root",
					sessionName = buildRootSessionName(root);
				const env = createIsolatedTestEnv({
					...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls"), cdp.port)),
					HOME: cwd,
					PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
					PI_AGENT_BROWSER_MODE: "ephemeral",
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
					AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing-browser"),
				});
				const path = sessionPath(sessionName, cwd, env);
				const host = await ensureSharedHost({
					config: { mode: "shared", idleTimeoutMs: 0 },
					cwd,
					env,
				});
				const parent = { cwd, env, sessionName, ownerPid: parentPid };
				await withSharedSessionOwner(
					{ ...parent, sessionId: "parent", config: { mode: "shared", idleTimeoutMs: 0 } },
					() => ensureSessionAttachedLocked({ ...parent, host }),
				);
				const attached = readSessionMarker(path);
				assert.ok(attached?.port !== undefined);
				const pendingApproval = {
					id: "parked",
					action: "click",
					daemonPid: Number(env.FAKE_DAEMON_PID),
				};
				writeSessionMarker(path, { ...attached, pendingApproval });
				const loader = new DefaultResourceLoader({
					cwd,
					agentDir: cwd,
					noExtensions: true,
					extensionFactories: [(pi) => agentBrowserExtension(pi, { env })],
				});
				await loader.reload();
				const { session } = await createAgentSession({
					cwd,
					agentDir: cwd,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(cwd, { id: root }),
				});
				const pidFile = join(cwd, sessionName + ".pid");
				try {
					const tool = session.agent.state.tools.find((entry) => entry.name === "agent_browser");
					assert.ok(tool);
					const result = await tool.execute("direct", { args: ["get", "title"] });
					assert.notEqual(result.isError, true);
					const mixed = readSessionMarker(path);
					assert.deepEqual(new Set(mixed?.owners), new Set([parentPid, process.pid]));
					assert.deepEqual(mixed?.sharedOwners, [parentPid]);
					assert.equal(mixed.leases?.length, 1);
					assert.equal(readdirSync(join(cwd, ".pi-tabs")).length, 1);
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					assert.deepEqual(readSessionMarker(path), { ...attached, pendingApproval });
					assert.deepEqual(cdp.closedTargets, []);
					assert.equal(readFileSync(pidFile, "utf8"), env.FAKE_DAEMON_PID);
					await closeSharedAttachedSession({
						sessionName,
						cwd,
						env,
						ownerPid: parentPid,
						sessionId: "parent",
					});
					assert.deepEqual(cdp.closedTargets, ["T2"]);
					assert.equal(existsSync(pidFile), false);
					assert.equal(existsSync(path), false);
				} finally {
					await Promise.try(() => session.dispose());
				}
			},
		);
	}

	nodeIt(
		"forwards options.env into agent_browser tool and cleans fresh/bypass sessions on quit and reload",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-ext-env-"));
			const logPath = join(dir, "calls.jsonl");
			const fakeBin = join(dir, "custom-ab");
			const fixture = createSharedFixtureTracker();
			writeFileSync(
				fakeBin,
				`#!/usr/bin/env node
const fs = require("node:fs");
${FAKE_DAEMON}
const name=process.argv[process.argv.indexOf("--session")+1];
const pidFile=require("node:path").join(process.env.AGENT_BROWSER_SOCKET_DIR,name+".pid");
if(process.argv.includes("close"))fs.rmSync(pidFile,{force:true});
else fs.writeFileSync(pidFile,process.env.FAKE_DAEMON_PID);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), idleTimeoutMs: process.env.AGENT_BROWSER_IDLE_TIMEOUT_MS ?? null }) + "\\n");
console.log(JSON.stringify({ success: true, data: { title: "FromCustomEnv" }, error: null }));
`,
			);
			chmodSync(fakeBin, 0o755);
			try {
				const customEnv = createIsolatedTestEnv({
					AGENT_BROWSER_SOCKET_DIR: dir,
					PI_AGENT_BROWSER_PROFILE_ROOT: dir,
					FAKE_DAEMON_PID: String(await fixture.spawnFakeDaemonProcess(fakeBin)),
					PI_AGENT_BROWSER_BIN: fakeBin,
					PI_AGENT_BROWSER_MODE: "ephemeral",
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-cfg.json"),
				});
				const loader = new DefaultResourceLoader({
					cwd: dir,
					agentDir: dir,
					noExtensions: true,
					extensionFactories: [
						(pi) => {
							agentBrowserExtension(pi, { env: customEnv });
						},
					],
				});
				await loader.reload();
				const { session } = await createAgentSession({
					cwd: dir,
					agentDir: dir,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(dir),
				});
				try {
					const active = session.agent.state.tools.find((t) => t.name === "agent_browser");
					const registered = session.getAllTools().find((tool) => tool.name === "agent_browser");
					assert.ok(registered?.outputSchema, "Pi should expose the browser output schema");
					assert.ok(active !== undefined, "agent_browser tool should be registered");
					const res = await active.execute("e1", { args: ["get", "title"], sessionMode: "fresh" });
					assert.equal(getFirstText(res.content), "FromCustomEnv");
					const bypassRes = await active.execute("e2", {
						args: ["--ignore-https-errors", "get", "title"],
					});
					assert.equal(getFirstText(bypassRes.content), "FromCustomEnv");
					const explicitRes = await active.execute("e3", {
						args: ["--session", "caller-owned", "get", "title"],
						sessionMode: "fresh",
					});
					assert.equal(getFirstText(explicitRes.content), "FromCustomEnv");
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });

					// A fresh bypass session opened after reload must also be closed on quit.
					await active.execute("e4", {
						args: ["--ignore-https-errors", "get", "title"],
					});
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					await Promise.try(() => session.dispose());
				}
				const entries = readFileSync(logPath, "utf8")
					.trim()
					.split("\n")
					.map((line) => parseJsonRecord(line));
				assert.equal(entries.length, 7);
				const [freshCall, bypassCall, explicitCall, close1, close2, reloadBypassCall, quitClose] =
					entries;
				assert.ok(
					freshCall !== undefined &&
						bypassCall !== undefined &&
						explicitCall !== undefined &&
						close1 !== undefined &&
						close2 !== undefined &&
						reloadBypassCall !== undefined &&
						quitClose !== undefined,
				);
				assert.equal(bypassCall.idleTimeoutMs, "300000");
				assert.equal(
					JSON.stringify(bypassCall.argv).includes("--idle-timeout"),
					false,
					"must use AGENT_BROWSER_IDLE_TIMEOUT_MS env instead of overriding CLI flags",
				);
				assert.match(JSON.stringify(bypassCall.argv), /"pi-bypass-/u);
				assert.match(JSON.stringify(explicitCall.argv), /"caller-owned"/u);
				const reloadCloses = [JSON.stringify(close1.argv), JSON.stringify(close2.argv)];
				assert.ok(reloadCloses.some((line) => /"pi-fresh-[^"]+","close"/u.test(line)));
				assert.ok(reloadCloses.some((line) => /"pi-bypass-[^"]+","close"/u.test(line)));
				assert.match(JSON.stringify(reloadBypassCall.argv), /"pi-bypass-/u);
				assert.match(JSON.stringify(quitClose.argv), /"--session","pi-bypass-[^"]+","close"/u);
			} finally {
				await fixture.cleanup();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	nodeIt(
		"persists durable logical state to disk, preserves root attachment across handoff shutdown, and restores named shared profile on reopen",
		{ skip: process.platform === "win32" },
		async (t) => {
			const fixtures = createSharedFixtureTracker();
			t.after(fixtures.cleanup);
			const cwd = mkdtempSync(join(tmpdir(), "piab-host-durable-"));
			fixtures.tempDirs.push(cwd);
			const sessionsDir = join(cwd, "sessions");
			mkdirSync(sessionsDir, { recursive: true });
			const cdp = await fixtures.startMockCdpServer();
			const env = createIsolatedTestEnv({
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls.jsonl"), cdp.port)),
				HOME: cwd,
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing-browser"),
			});
			const createSession = async (sessionManager: SessionManager) => {
				const loader = new DefaultResourceLoader({
					cwd,
					agentDir: cwd,
					noExtensions: true,
					extensionFactories: [(pi) => agentBrowserExtension(pi, { env })],
				});
				await loader.reload();
				const created = await createAgentSession({
					cwd,
					agentDir: cwd,
					resourceLoader: loader,
					sessionManager,
				});
				await created.session.bindExtensions({});
				return created;
			};

			const firstManager = SessionManager.create(cwd, sessionsDir);
			const root = firstManager.getSessionId();
			const sessionName = buildRootSessionName(root, "work");
			const marker = sessionPath(sessionName, cwd, env);
			const workProfileDir = join(cwd, "profiles", "work");
			const defaultProfileDir = join(cwd, "profile");

			const { session: first } = await createSession(firstManager);
			let sessionFile: string | undefined;
			try {
				firstManager.appendMessage({
					role: "user",
					content: "inspect the work profile tab",
					timestamp: Date.now(),
				});
				const tool = first.agent.state.tools.find((entry) => entry.name === "agent_browser");
				assert.ok(tool);
				const firstResult = await tool.execute("durable-1", {
					args: ["get", "title"],
					profile: "work",
				});
				assert.notEqual(firstResult.isError, true);

				sessionFile = firstManager.getSessionFile();
				assert.ok(sessionFile !== undefined && existsSync(sessionFile));
				const branch = firstManager.getBranch();
				assert.ok(
					branch.some(
						(entry) => entry.type === "custom" && entry.customType === LOGICAL_STATE_CUSTOM_TYPE,
					),
					"Expected logical state custom entry on the active session branch",
				);
				const persisted = extractLatestLogicalStateFromEntries(branch);
				assert.ok(persisted);
				assert.equal(persisted.rootId, root);
				assert.equal(persisted.profile, "work");
				assert.equal(persisted.tabMarker?.sessionName, sessionName);
				assert.equal(persisted.tabMarker.hasAttachedTab, true);
				assert.doesNotMatch(
					JSON.stringify(persisted),
					/daemonPid|ownerPid|targetId|browserId|"port"/u,
				);
				const firstMarker = readSessionMarker(marker);
				assert.equal(firstMarker?.port, cdp.port);
				assert.equal(firstMarker.profileDir, workProfileDir);

				const handoffShutdown: SessionShutdownEvent & { readonly disposition: "handoff" } = {
					type: "session_shutdown",
					reason: "quit",
					disposition: "handoff",
				};
				await first.extensionRunner.emit(handoffShutdown);
				assert.equal(existsSync(marker), true);
				assert.deepEqual(cdp.closedTargets, []);
				const handoffMarker = readSessionMarker(marker);
				assert.equal(
					handoffMarker?.sharedClaims?.some((claim) => claim.handoff === true),
					true,
					"Expected handoff shutdown to mark the active shared claim with handoff: true",
				);
			} finally {
				await Promise.try(() => first.dispose());
			}

			// Clear host-local attachment and profile directory so resume can only recover `"work"`
			// from the persisted logical-state ledger entry in the reopened session file.
			rmSync(marker);
			rmSync(workProfileDir, { recursive: true, force: true });
			assert.equal(existsSync(marker), false);

			const reopenedManager = SessionManager.open(sessionFile);
			const { session: resumed } = await createSession(reopenedManager);
			try {
				const tool = resumed.agent.state.tools.find((entry) => entry.name === "agent_browser");
				assert.ok(tool);
				// Omit `profile` on resume: the extension must restore `"work"` from the persisted ledger.
				const resumedResult = await tool.execute("durable-2", { args: ["get", "title"] });
				assert.notEqual(resumedResult.isError, true);
				const resumedMarker = readSessionMarker(marker);
				assert.equal(resumedMarker?.port, cdp.port);
				assert.equal(resumedMarker.profileDir, workProfileDir);
				assert.equal(existsSync(defaultProfileDir), false);
				const resumedState = extractLatestLogicalStateFromEntries(reopenedManager.getBranch());
				assert.equal(resumedState?.profile, "work");

				await resumed.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				assert.deepEqual(cdp.closedTargets, ["T2"]);
				assert.equal(existsSync(marker), false);
			} finally {
				await Promise.try(() => resumed.dispose());
			}
		},
	);

	nodeIt("validates /browser-auth argument parsing including empty quoted URLs", async () => {
		let authHandler: unknown;
		const { events } = createTestEventsPi();
		agentBrowserExtension(
			{
				events,
				on: () => () => undefined,
				registerTool: () => undefined,
				registerCommand: (name, cmd) => {
					if (name === "browser-auth") {
						authHandler = cmd.handler;
					}
				},
			},
			{
				env: { PI_AGENT_BROWSER_GLOBAL_CONFIG: join(tmpdir(), "piab-missing-auth-parse.json") },
			},
		);
		assert.equal(typeof authHandler, "function");
		const runAuth = async (args: string) => {
			const notices: Array<{ message: string; level: string }> = [];
			if (typeof authHandler === "function") {
				await Reflect.apply(authHandler, undefined, [
					args,
					{ ui: { notify: (message: string, level: string) => notices.push({ message, level }) } },
				]);
			}
			return notices;
		};

		for (const emptyArg of ['""', "''", '"   "']) {
			const notices = await runAuth(emptyArg);
			assert.equal(notices.length, 1);
			const [notice] = notices;
			assert.ok(notice !== undefined);
			assert.equal(notice.level, "error");
			assert.match(notice.message, /URL must not be empty\./u);
		}

		const [unknownOpt] = await runAuth("--bogus");
		assert.ok(unknownOpt !== undefined);
		assert.equal(unknownOpt.level, "error");
		assert.match(unknownOpt.message, /Unknown option "--bogus"/u);

		const [unterminated] = await runAuth('"https://example.com');
		assert.ok(unterminated !== undefined);
		assert.equal(unterminated.level, "error");
		assert.match(unterminated.message, /Unterminated/u);

		const [missingProfile] = await runAuth("--profile");
		assert.ok(missingProfile !== undefined);
		assert.equal(missingProfile.level, "error");
		assert.match(missingProfile.message, /--profile requires a profile name/u);

		const [help] = await runAuth("--help");
		assert.ok(help !== undefined);
		assert.equal(help.level, "info");
		assert.match(help.message, /Usage: \/browser-auth/u);
	});

	nodeIt(
		"enforces shutdown budget on hung non-signal promises without unhandled late rejections",
		async () => {
			let unhandled: unknown;
			const onUnhandled = (reason: unknown): void => {
				unhandled = reason;
			};
			process.on("unhandledRejection", onUnhandled);
			try {
				const started = performance.now();
				const hung = await withShutdownBudget(
					30,
					() =>
						new Promise<void>(() => {
							// Intentionally never settles to verify budget enforcement.
						}),
				);
				const elapsed = performance.now() - started;
				assert.equal(hung.ok, false);
				assert.equal(hung.message, "Timed out waiting for browser session shutdown.");
				assert.ok(elapsed < 1500, `Expected prompt budget expiration, took ${elapsed}ms`);

				let cleanedUp = false;
				const cooperative = await withShutdownBudget(30, async (signal) => {
					const done = Promise.withResolvers<never>();
					signal.addEventListener("abort", () => {
						setTimeout(() => {
							done.reject(signal.reason);
						}, 20);
					});
					try {
						await done.promise;
					} finally {
						cleanedUp = true;
					}
				});
				assert.equal(cooperative.ok, false);
				assert.equal(
					cleanedUp,
					true,
					"Cooperative abort cleanup must finish before withShutdownBudget returns",
				);

				const lateReject = await withShutdownBudget(
					25,
					() =>
						new Promise<void>((_onResolve, onReject) => {
							setTimeout(() => onReject(new Error("late failure")), 220);
						}),
				);
				assert.equal(lateReject.ok, false);
				await delay(120);
				assert.equal(unhandled, undefined, "Late rejection after budget timeout must be handled");
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
		},
	);

	nodeIt(
		"falls back to a clear shutdown warning when shared session close fails with blank output",
		{ skip: process.platform === "win32" },
		async (t) => {
			const fixtures = createSharedFixtureTracker();
			t.after(fixtures.cleanup);
			const cwd = mkdtempSync(join(tmpdir(), "piab-empty-shutdown-warn-"));
			fixtures.tempDirs.push(cwd);
			const cdp = await fixtures.startMockCdpServer();
			const env = createIsolatedTestEnv({
				...(await fixtures.fakeRootEnv(cwd, join(cwd, "calls.jsonl"), cdp.port)),
				HOME: cwd,
				PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
				PI_AGENT_BROWSER_MODE: "shared",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
				AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing-browser"),
			});
			const ctx = await createTestToolContext(cwd, "empty-warn-root");
			const handlers = new Map<string, unknown>();
			const { events } = createTestEventsPi();
			agentBrowserExtension(
				{
					events,
					on(event: string, handler: unknown) {
						handlers.set(event, handler);
						return () => undefined;
					},
					registerTool(tool) {
						handlers.set(tool.name, tool.execute.bind(tool));
					},
					registerCommand(name, command) {
						handlers.set(name, command.handler);
					},
				},
				{ env },
			);
			const browserExec = handlers.get("agent_browser");
			const shutdownHandler = handlers.get("session_shutdown");
			assert.equal(typeof browserExec, "function");
			assert.equal(typeof shutdownHandler, "function");
			if (typeof browserExec === "function") {
				await Reflect.apply(browserExec, undefined, [
					"open-shared",
					{ args: ["get", "title"] },
					undefined,
					undefined,
					ctx,
				]);
			}
			const fakeBin = env.PI_AGENT_BROWSER_BIN;
			assert.ok(typeof fakeBin === "string");
			writeFileSync(
				fakeBin,
				'#!/usr/bin/env node\nprocess.stdout.write("   \\n");\nprocess.stderr.write("  \\n");\nprocess.exit(1);\n',
				{ mode: 0o755 },
			);

			const warnings: Array<{ message: string; level: string }> = [];
			Object.defineProperties(ctx, {
				hasUI: { value: true, configurable: true },
				ui: {
					value: {
						notify: (message: string, level: string) => {
							warnings.push({ message, level });
						},
					},
					configurable: true,
				},
			});
			if (typeof shutdownHandler === "function") {
				await Reflect.apply(shutdownHandler, undefined, [
					{ type: "session_shutdown", reason: "quit" },
					ctx,
				]);
			}
			assert.ok(
				warnings.some(
					(entry) =>
						entry.level === "warning" &&
						entry.message.trim().length > 0 &&
						/Failed to close (?:shared browser session|browser daemon)/u.test(entry.message),
				),
				`Expected non-empty shutdown failure warning, got: ${JSON.stringify(warnings)}`,
			);
		},
	);
});
