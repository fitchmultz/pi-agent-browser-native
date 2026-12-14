import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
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
} from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import {
	detectPreferredBrowserExecutable,
	getProjectConfigPath,
} from "../extensions/agent-browser/lib/config.js";
import {
	MINIMUM_AGENT_BROWSER_VERSION,
	TARGET_AGENT_BROWSER_VERSION,
} from "../scripts/agent-browser-target.mjs";
import { createTestExtensionHarness, getFirstText } from "./helpers.js";

const searchName = "agent_browser_web_search";

async function createSearchSession(
	t: TestContext,
	env: NodeJS.ProcessEnv,
	tools?: string[],
	settingsManager = SettingsManager.inMemory({}, { projectTrusted: true }),
) {
	const cwd = mkdtempSync(join(tmpdir(), "piab-search-session-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
	t.after(() => session.dispose());
	async function resume(): Promise<void> {
		session.dispose();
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
			const repoRoot = resolve(import.meta.dirname, "..");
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
			assert.equal(TARGET_AGENT_BROWSER_VERSION, MINIMUM_AGENT_BROWSER_VERSION);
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

	nodeIt("doctor checks the absolute Pi installation on PATH instead of a local launcher", () => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-doctor-path-"));
		try {
			const prefix = join(cwd, "installed");
			mkdirSync(prefix);
			if (process.platform === "win32") {
				writeFileSync(join(cwd, "pi.cmd"), "@echo 0.0.0\r\n");
				writeFileSync(join(prefix, "pi.cmd"), "@echo 1.9.0\r\n");
			} else {
				writeFileSync(join(cwd, "pi"), "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 });
				writeFileSync(join(prefix, "pi"), "#!/bin/sh\necho 1.9.0\n", { mode: 0o755 });
			}
			const { PATH: _ignoredPath, Path: _ignoredMixedPath, ...baseEnv } = process.env;
			const result = spawnSync(process.execPath, [resolve("scripts/doctor.mjs")], {
				cwd,
				encoding: "utf8",
				env:
					process.platform === "win32"
						? { ...process.env, PATH: [".", prefix].join(delimiter) }
						: { ...baseEnv, Path: "", PATH: [".", prefix].join(delimiter) },
			});
			assert.match(result.stdout, /Pi version satisfies the minimum runtime floor: 1\.9\.0/u);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	nodeIt("runs pi-agent-browser-doctor when invoked through a POSIX npm bin symlink", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-doctor-shim-"));
		const shim = join(dir, "pi-agent-browser-doctor");
		symlinkSync(resolve("scripts/doctor.mjs"), shim);
		try {
			const cleanEnv: NodeJS.ProcessEnv = {
				...process.env,
				AGENT_BROWSER_EXECUTABLE_PATH: "",
				PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-global-config.json"),
				PI_AGENT_BROWSER_CONFIG: "",
			};
			const expectedBrowser = detectPreferredBrowserExecutable(cleanEnv);
			const res = spawnSync(shim, [], { encoding: "utf8", env: cleanEnv });
			assert.match(res.stdout, /Node\.js version/);
			if (expectedBrowser !== undefined) {
				assert.ok(
					res.stdout.includes(`Detected browser for shared auth host: ${expectedBrowser}`),
					`Expected doctor to detect ${expectedBrowser}, got:\n${res.stdout}`,
				);
			} else {
				assert.match(res.stdout, /No unconfined Brave\/Chrome\/Chromium detected/u);
			}
			assert.match(res.stdout, /Doctor (checks passed|found setup failures)\./);

			const overrideRes = spawnSync(shim, [], {
				encoding: "utf8",
				env: { ...cleanEnv, AGENT_BROWSER_EXECUTABLE_PATH: "/custom/google-chrome" },
			});
			assert.match(
				overrideRes.stdout,
				/AGENT_BROWSER_EXECUTABLE_PATH set: \/custom\/google-chrome/,
			);

			const helpRes = spawnSync(shim, ["--help"], { encoding: "utf8", env: cleanEnv });
			assert.equal(helpRes.status, 0);
			assert.match(helpRes.stdout, /PI_AGENT_BROWSER_BIN/);
			assert.match(helpRes.stdout, /browser\.executablePath/);

			// Doctor honors PI_AGENT_BROWSER_BIN and browser.executablePath from config.
			const fakeBin = join(dir, "fake-ab");
			writeFileSync(fakeBin, '#!/bin/sh\necho "agent-browser 0.45.0"\n');
			chmodSync(fakeBin, 0o755);
			const fakeBrowser = join(dir, "fake-chrome");
			writeFileSync(fakeBrowser, "#!/bin/sh\n");
			const cfgPath = join(dir, "cfg.json");
			writeFileSync(cfgPath, JSON.stringify({ browser: { executablePath: fakeBrowser } }));
			const customRes = spawnSync(shim, [], {
				encoding: "utf8",
				env: {
					...cleanEnv,
					PI_AGENT_BROWSER_BIN: fakeBin,
					PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath,
				},
			});
			assert.ok(customRes.stdout.includes(`${fakeBin} version 0.45.0`));
			assert.ok(customRes.stdout.includes(`browser.executablePath set: ${fakeBrowser}`));

			const fakePi = join(dir, "pi");
			writeFileSync(fakePi, '#!/bin/sh\necho "$PI_TEST_VERSION"\n', { mode: 0o755 });
			const doctorEnv = {
				...cleanEnv,
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				PI_AGENT_BROWSER_BIN: fakeBin,
				PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath,
			};
			const oldPi = spawnSync(shim, [], {
				encoding: "utf8",
				env: { ...doctorEnv, PI_TEST_VERSION: "1.8.0" },
			});
			assert.equal(oldPi.status, 1);
			assert.match(oldPi.stdout, /Pi version 1\.8\.0 is below >= 1\.9\.0/u);
			const minimumPi = spawnSync(shim, [], {
				encoding: "utf8",
				env: { ...doctorEnv, PI_TEST_VERSION: "1.9.0" },
			});
			assert.equal(minimumPi.status, 0);
			assert.match(minimumPi.stdout, /Pi version satisfies the minimum runtime floor: 1\.9\.0/u);

			writeFileSync(
				cfgPath,
				JSON.stringify({ browser: { executablePath: join(dir, "missing-browser") } }),
			);
			const missingBrowserRes = spawnSync(shim, [], {
				encoding: "utf8",
				env: {
					...cleanEnv,
					PI_AGENT_BROWSER_BIN: fakeBin,
					PI_AGENT_BROWSER_GLOBAL_CONFIG: cfgPath,
				},
			});
			assert.equal(missingBrowserRes.status, 1);
			assert.match(missingBrowserRes.stdout, /browser\.executablePath not found/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	nodeIt(
		"forwards options.env into agent_browser tool and session_shutdown fresh cleanup",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-ext-env-"));
			const logPath = join(dir, "calls.log");
			const fakeBin = join(dir, "custom-ab");
			writeFileSync(
				fakeBin,
				`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ success: true, data: { title: "FromCustomEnv" }, error: null }));
`,
			);
			chmodSync(fakeBin, 0o755);
			try {
				const customEnv: NodeJS.ProcessEnv = {
					...process.env,
					PI_AGENT_BROWSER_BIN: fakeBin,
					PI_AGENT_BROWSER_MODE: "ephemeral",
					PI_AGENT_BROWSER_GLOBAL_CONFIG: join(dir, "no-cfg.json"),
				};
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
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					session.dispose();
				}
				const lines = readFileSync(logPath, "utf8").trim().split("\n");
				assert.equal(lines.length, 5);
				assert.match(lines[1] ?? "", /"pi-bypass-/u);
				assert.match(lines[2] ?? "", /"caller-owned"/u);
				const closes = lines.slice(3);
				assert.ok(closes.some((line) => /"pi-fresh-[^"]+","close"/u.test(line)));
				assert.ok(closes.some((line) => /"pi-bypass-[^"]+","close"/u.test(line)));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
