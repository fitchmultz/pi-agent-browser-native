// Isolated child worker launched by verify-6cell-matrix.mjs. Resolves host imports
// from its own directory and pi-agent-browser-native from the cold install one level up.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const packageName = "pi-agent-browser-native";
const browser = "agent_browser";
const search = "agent_browser_web_search";
const query = { query: "matrix", searchType: "auto" };
const title = { args: ["get", "title"] };
const cwd = process.cwd();
const installed = join(dirname(cwd), "node_modules", packageName);
/** @type {(actual: unknown, expected: unknown) => void} */
const same = assert.deepStrictEqual;

// Keep the real process boundary. Record exactly what reached the CLI, including shutdown calls.
function fixtures() {
	writeFileSync(
		join(cwd, "agent-browser"),
		`#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const argv = process.argv.slice(2);
appendFileSync(__filename + ".jsonl", JSON.stringify([process.cwd(), ...argv]) + "\\n");
const data = argv.includes("close") ? { closed: true } : { title: "Matrix title" };
console.log(JSON.stringify({ success: true, data }));
`,
		{ mode: 0o700 },
	);
	let requests = 0;
	globalThis.fetch = async (input) => {
		const url = new URL(input instanceof Request ? input.url : input);
		assert.equal(url.hostname, "api.exa.ai");
		requests++;
		return Response.json({
			results: [{ title: "Matrix result", url: "https://example.org/matrix" }],
		});
	};
	return () => assert.equal(requests, 1);
}

/** @param {string} command */
function calls(command) {
	const records = readFileSync(join(cwd, "agent-browser.jsonl"), "utf8").trim().split("\n");
	return records.flatMap((line) => {
		/** @type {unknown} */
		const args = JSON.parse(line);
		assert.ok(Array.isArray(args));
		if (!args.includes(command)) {
			return [];
		}
		const index = args.indexOf("--session");
		assert.ok(index > 0);
		/** @type {unknown} */
		const id = args[index + 1];
		assert.ok(typeof id === "string" && id.length > 0);
		return [{ id, cwd: String(args[0]) }];
	});
}

/** @param {import("@earendil-works/pi-coding-agent").AgentSession} session @param {string} name @param {object} args @param {RegExp} expected */
async function execute(session, name, args, expected) {
	const tool = session.agent.state.tools.find((t) => t.name === name);
	assert.ok(tool, `Missing ${name}`);
	const result = await tool.execute(name, args);
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.match(JSON.stringify(result.content), expected);
}

/** @param {boolean} fitch */
async function checkCodingAgent(fitch) {
	const checkSearch = fixtures();
	const { createAgentSession, DefaultResourceLoader, SessionManager } =
		await import("@earendil-works/pi-coding-agent");
	const agentDir = join(cwd, "agent");
	const sessionDir = join(cwd, "sessions");
	let sessionManager = SessionManager.create(cwd, sessionDir);
	// Both hosts defer writing a session until the first conversational message.
	sessionManager.appendMessage({
		role: "user",
		content: "Verify browser tools",
		timestamp: Date.now(),
	});
	const sessionFile = sessionManager.getSessionFile();
	const executionCwd = fitch ? join(cwd, "execution") : cwd;
	if (fitch) {
		mkdirSync(executionCwd);
	}
	/** @type {unknown[]} */
	const errors = [];
	let restored = false;
	/** @param {boolean} resume */
	async function open(resume) {
		if (resume) {
			assert.ok(sessionFile !== undefined && existsSync(sessionFile));
			sessionManager = SessionManager.open(sessionFile, sessionDir);
		}
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noContextFiles: true,
			additionalExtensionPaths: [installed],
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (event) => {
						restored =
							"restoredFromWorkingSession" in event && event.restoredFromWorkingSession === true;
					});
					if (fitch) {
						pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
							assert.ok(typeof request === "object" && request !== null);
							Object.assign(request, { result: { cwd: executionCwd } });
						});
					}
				},
			],
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		/** @type {import("@earendil-works/pi-coding-agent").SessionStartEvent & {restoredFromWorkingSession?:true}} */
		const sessionStartEvent = {
			type: "session_start",
			reason: "resume",
			...(fitch ? { restoredFromWorkingSession: true } : {}),
		};
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager,
			resourceLoader,
			...(resume ? { sessionStartEvent } : {}),
		});
		return session;
	}
	const ledger = () =>
		sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi-agent-browser:state");
	const bind = { onError: (/** @type {unknown} */ error) => errors.push(error) };
	let session = await open(false);
	try {
		await session.bindExtensions(bind);
		await execute(session, browser, title, /Matrix title/u);
		await execute(session, search, query, /Matrix result/u);
		checkSearch();
		const first = calls("title")[0];
		assert.ok(first);
		same(first.cwd, executionCwd);
		const tabs = join(cwd, "profiles/.pi-tabs");
		const markers = () => readdirSync(tabs).filter((file) => file.startsWith(`${first.id}.`));
		const [marker] = markers();
		assert.ok(marker !== undefined);
		const original = ledger();
		assert.equal(original.length, 1);
		assert.partialDeepStrictEqual(original[0], {
			data: {
				rootId: sessionManager.getSessionId(),
				mode: "ephemeral",
				surfaceGating: { searchVisible: true },
			},
		});
		await session.reload();
		assert.deepEqual(calls("close"), []);
		assert.match(readFileSync(join(tabs, marker), "utf8"), /"handoff":\s*true/u);
		await execute(session, browser, title, /Matrix title/u);
		same(calls("title"), [first, first]);
		same(ledger(), original);
		if (fitch) {
			assert.ok("executionCwd" in session && session.executionCwd === executionCwd);
			await session.extensionRunner.emit({
				type: "session_shutdown",
				reason: "quit",
				disposition: "handoff",
			});
			assert.deepEqual(calls("close"), []);
			assert.match(readFileSync(join(tabs, marker), "utf8"), /"handoff":\s*true/u);
		} else {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			assert.deepEqual(markers(), []);
		}
		await Promise.try(() => session.dispose());
		session = await open(true);
		same(ledger(), original);
		await session.bindExtensions(bind);
		same(restored, fitch);
		await execute(session, browser, title, /Matrix title/u);
		same(calls("title"), [first, first, first]);
		same(ledger(), original);
		if (fitch) {
			await session.extensionRunner.emit({
				type: "session_shutdown",
				reason: "quit",
				disposition: "provisional",
			});
			assert.deepEqual(calls("close"), []);
			assert.match(readFileSync(join(tabs, marker), "utf8"), /"handoff":\s*true/u);
			// Only a new owner can release the published handoff.
			await Promise.try(() => session.dispose());
			session = await open(true);
			await session.bindExtensions(bind);
			await execute(session, browser, title, /Matrix title/u);
			same(markers(), [marker]);
		}
		await session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
			...(fitch ? { disposition: "release" } : {}),
		});
		// Without a live daemon PID shutdown releases the lease without dispatching close.
		assert.deepEqual(markers(), []);
		assert.deepEqual(errors, []);
		return {
			tools: [browser, search],
			ledgerEntries: original.length,
			reopenedFromDisk: true,
			reloaded: true,
			...(fitch
				? { restored, shutdown: ["handoff", "provisional", "release"] }
				: { shutdown: ["quit"] }),
		};
	} finally {
		await Promise.try(() => session.dispose());
	}
}

/** @param {string} specifier @returns {Promise<typeof import("../src/durable/index.js")>} */
const loadAdapter = (specifier) => import(specifier);

async function checkDurable() {
	const checkSearch = fixtures();
	const specifier = `${packageName}/durable`;
	assert.ok(import.meta.resolve(specifier).startsWith(`${pathToFileURL(installed).href}/`));
	const { createAgentBrowserDurableExtension } = await loadAdapter(specifier);
	const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
	const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } =
		await import("@earendil-works/pi-ai");
	const { createRegistry, Harness, MemoryStorage } = await import("@earendil-works/pi-durable");
	const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
	const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
	const env = new NodeExecutionEnv({ cwd });
	const models = createModels();
	const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
	models.setProvider(faux.provider);
	const model = faux.getModel();
	/** @param {import("@earendil-works/pi-durable").Storage} storage @param {ReturnType<typeof createRegistry>} registry */
	const open = async (storage, registry) => {
		const harness = await Harness.open(storage, { models, registry, env: () => env }, context);
		try {
			const conversation = await harness.root(context, {
				agent: { model: { provider: model.provider, modelId: model.id } },
			});
			return { harness, conversation };
		} catch (error) {
			await harness.close(context);
			throw error;
		}
	};
	/** @param {string} name @param {import("../src/durable/index.js").JsonObject} args */
	const call = (name, args) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	/** @param {import("@earendil-works/pi-durable").Conversation} conversation */
	const submit = async (conversation) => {
		await (await conversation.submit({ type: "input", content: "run" }, context)).wait(context);
		return (await conversation.entries({}, 100, undefined, context)).items;
	};
	const extension = createAgentBrowserDurableExtension({
		sessionId: "memory",
		mode: "ephemeral",
		profileRoot: cwd,
		env: process.env,
		fetcher: globalThis.fetch,
	});
	const registry = createRegistry();
	registry.install(extension);
	registry.install({
		name: "family",
		tools: [
			{
				name: "child",
				description: "Run in a task-owned conversation",
				parameters: { type: "object", properties: {} },
				async execute(_args, api, ctx) {
					const id = await api.commit(
						async (tx) =>
							(await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } })).id,
						ctx,
					);
					const child = await api.conversation(id, ctx);
					assert.ok(child);
					await (await child.submit({ type: "input", content: "child" }, ctx)).wait(ctx);
					return { output: [{ type: "text", text: "child finished" }] };
				},
			},
		],
	});
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => env.cleanup(context));
	cleanup.defer(() => extension.dispose());
	try {
		const memory = await open(new MemoryStorage(), registry);
		cleanup.defer(() => memory.harness.close(context));
		faux.setResponses([
			call(browser, title),
			call(search, query),
			call("child", {}),
			call(browser, title),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("root done"),
		]);
		const entries = await submit(memory.conversation);
		const history = JSON.stringify(entries);
		assert.match(history, /Matrix title/u);
		assert.match(history, /Matrix result/u);
		assert.match(history, /child finished/u);
		checkSearch();
		const head = entries[0];
		assert.ok(head);
		const fork = await memory.conversation.fork(
			head.id,
			{ ownership: { kind: "ownerless" } },
			context,
		);
		faux.setResponses([call(browser, title), fauxAssistantMessage("fork done")]);
		assert.match(JSON.stringify(await submit(fork)), /Matrix title/u);
		const [owner, child, independent] = calls("title");
		assert.ok(owner && child && independent);
		same(owner.id, child.id);
		assert.notEqual(owner.id, independent.id);

		// Interrupt an unsafe intent at the process boundary; reopening must not replay it.
		/** @type {PromiseWithResolvers<boolean>} */
		const started = Promise.withResolvers();
		let clicks = 0;
		const interrupted = createAgentBrowserDurableExtension({
			sessionId: "sqlite",
			mode: "ephemeral",
			profileRoot: cwd,
			processRunner: {
				async run(_env, options) {
					const click = options.argv.includes("click");
					if (click) {
						clicks++;
						assert.ok(options.signal);
						const { signal } = options;
						started.resolve(true);
						await new Promise((resolveAbort) => {
							signal.addEventListener("abort", resolveAbort, { once: true });
						});
					}
					return {
						stdout: JSON.stringify({ success: true, data: { closed: true } }),
						stderr: "",
						exitCode: 0,
						aborted: click,
						timedOut: false,
					};
				},
			},
		});
		cleanup.defer(() => interrupted.dispose());
		const disk = createRegistry();
		disk.install(interrupted);
		const reopen = async () => open(await openNodeSqliteStorage(join(cwd, "harness.sqlite")), disk);
		const initial = await reopen();
		const interruptedId = initial.conversation.id;
		try {
			faux.setResponses([
				call(browser, { args: ["click", "@e1"] }),
				fauxAssistantMessage("Recovered"),
			]);
			const submission = await initial.conversation.submit(
				{ type: "input", content: "click" },
				context,
			);
			assert.equal(
				await Promise.race([started.promise, submission.wait(context).then(() => false)]),
				true,
			);
		} finally {
			await initial.harness.close(context);
		}
		const recovered = await reopen();
		cleanup.defer(() => recovered.harness.close(context));
		await recovered.harness.waitForIdle(context);
		const recoveredConversation = await recovered.harness.conversation(interruptedId, context);
		assert.ok(recoveredConversation);
		same(recoveredConversation.id, interruptedId);
		const page = await recoveredConversation.entries({}, 100, undefined, context);
		assert.match(JSON.stringify(page.items), /interrupted/iu);
		assert.equal(clicks, 1);
	} finally {
		await cleanup.disposeAsync();
	}
	same(
		new Set(calls("close").map((entry) => entry.id)),
		new Set(calls("title").map((entry) => entry.id)),
	);
	return {
		tools: [browser, search],
		storage: ["memory", "sqlite"],
		childShared: true,
		forkIsolated: true,
		interruptedCalls: 1,
		disposed: true,
	};
}

/** @param {string} url @returns {Promise<{PLUGIN_API: import("@earendil-works/chord/plugins").AppApi}>} */
const loadApi = (url) => import(url);
/** @param {string} url @returns {Promise<{WEB_MODULES: Record<string, unknown>}>} */
const loadWeb = (url) => import(url);
/** @param {string} url @returns {Promise<{thingsPageFacet: import("@earendil-works/chord").PluginFacet["facet"]}>} */
const loadPages = (url) => import(url);

/** @param {string} src @param {string} dir */
async function checkWeb(src, dir) {
	const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
	const { testPlugin } = await import("@earendil-works/chord/plugins");
	const { defineFacet, translationsFacet } = await import("@earendil-works/chord");
	const { collectedByKey } = await import("@earendil-works/pi-roam/v1");
	const { ToolCards } = await import("@earendil-works/pi-roam/v1/web/transcript");
	const { PLUGIN_API } = await loadApi(pathToFileURL(join(src, "install.js")).href);
	const { WEB_MODULES } = await loadWeb(pathToFileURL(join(src, "web/web-modules.js")).href);
	const { thingsPageFacet } = await loadPages(
		pathToFileURL(join(src, "things/page-registries.js")).href,
	);
	// A standalone Chord host needs the page's registries before it loads contributions.
	const cards = defineFacet((host) =>
		host.serve(ToolCards, {
			compose: (table, ctx) =>
				collectedByKey(
					table,
					(entry) => entry.tool,
					(message) => ctx.report(message),
				),
		}),
	);
	const page = await testPlugin(
		dir,
		{
			kind: "web",
			api: PLUGIN_API,
			platform: "browser",
			modules: WEB_MODULES,
			stubs: [
				{ name: "pi.things", facet: thingsPageFacet },
				{ name: "chord.translations", facet: translationsFacet() },
				{ name: "pi.transcript", facet: cards },
			],
		},
		context,
	);
	try {
		const registry = await page.host.registry(ToolCards, context);
		assert.ok(registry.value.has(browser) && registry.value.has(search));
	} finally {
		await page.close(context);
	}
	assert.deepEqual(page.errors, []);
}

/** @param {string} version
 * @param {number} minMajor
 * @param {number} minMinor
 * @param {number} minPatch
 */
function isNodeAtLeast(version, minMajor, minMinor, minPatch) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/u.exec(version.trim());
	if (match === null) {
		return false;
	}
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	const prerelease = match[4];
	if (major !== minMajor) {
		return major > minMajor;
	}
	if (minor !== minMinor) {
		return minor > minMinor;
	}
	if (patch !== minPatch) {
		return patch > minPatch;
	}
	return prerelease === undefined;
}

/** @param {boolean} _fitch @param {string} host */
async function checkRoam(_fitch, host) {
	// Bound the CLI first so the worker reaps it before its own 90-second deadline.
	/** @type {unknown} */
	let findings = null;
	/** @type {string | null} */
	let pluginCheckSkipped = null;
	if (isNodeAtLeast(process.versions.node, 26, 15, 1)) {
		const report = execFileSync(
			process.execPath,
			[join(host, "dist/pi-roam.js"), "plugin", "check", installed, "--json"],
			{ encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
		);
		/** @type {unknown} */
		const parsed = JSON.parse(report);
		assert.ok(Array.isArray(parsed));
		findings = parsed;
	} else {
		pluginCheckSkipped = `pi-roam plugin check requires Node >= 26.15.1 (running ${process.versions.node})`;
	}
	const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
	const { discoverPlugins } = await import("@earendil-works/chord/plugins");
	const { testServer, testHarness, builtInPlugin, TEST_MODEL_PROVIDER, ids } =
		await import("@earendil-works/pi-roam/v1/testing");
	const { OneThing, ThingKinds } = await import("@earendil-works/pi-roam/v1/server");
	const { ThisDevice } = await import("@earendil-works/pi-roam/v1/environments");
	const { until } = await import("@earendil-works/pi-roam/v1");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const options = { root: dirname(installed) };
	const { plugins, problems } = await discoverPlugins(
		[options.root],
		{ kinds: ["server", "worker", "web"] },
		context,
	);
	assert.deepEqual(problems, []);
	const plugin = plugins.find((p) => p.dir === join(installed, "roam"));
	assert.ok(plugin);
	same(plugin.repo, installed);
	await checkWeb(join(host, "dist/src"), plugin.dir);
	const checkSearch = fixtures();
	const server = await testServer({ plugins: [installed, TEST_MODEL_PROVIDER] }, context);
	let outcome;
	try {
		const kind = ids.kind("fitchmultz.agent-browser.browser");
		assert.ok((await server.host.registry(ThingKinds, context)).value.has(kind));
		const device = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
		let machine;
		try {
			machine = ids.thing(await until(device.thing, (id) => id !== "", context), ThisDevice);
		} finally {
			device.release();
		}
		const worker = await testHarness(
			server,
			{
				plugins: [installed, builtInPlugin("environments")],
				location: { machine, folder: ids.folder(cwd) },
			},
			context,
		);
		try {
			worker.respond([
				fauxAssistantMessage(fauxToolCall(browser, { ...title, sessionMode: "fresh" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall(search, query), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await worker.ask("Get the page title and search the web", context);
			const results = worker.results();
			same(
				results.map((result) => result.tool),
				[browser, search],
			);
			const [page, found] = results;
			assert.ok(page && found);
			assert.equal(page.isError, false, page.text);
			assert.match(page.text, /Matrix title/u);
			assert.equal(found.isError, false, found.text);
			assert.match(found.text, /Matrix result/u);
			assert.equal(calls("title").length, 1);
			checkSearch();
			outcome = {
				kind,
				tools: [browser, search],
				facets: Object.keys(plugin.facets),
				findings,
				...(pluginCheckSkipped !== null ? { pluginCheckSkipped } : {}),
			};
		} finally {
			await worker.close(context);
		}
		assert.deepEqual(worker.errors, []);
	} finally {
		await server.close(context);
	}
	assert.deepEqual(server.errors, []);
	return outcome;
}

const runtimes = {
	"coding-agent": checkCodingAgent,
	durable: checkDurable,
	roam: checkRoam,
};

export const RUNTIME_IDS = Object.keys(runtimes);

if (import.meta.main) {
	assert.equal(process.argv[2], "--worker");
	const [, , , cell, host] = process.argv;
	assert.ok(cell !== undefined && host !== undefined);
	const check = Object.entries(runtimes).find(([runtime]) => cell.endsWith(`-${runtime}`));
	assert.ok(check);
	const details = await check[1](cell.startsWith("fitch-"), host);
	writeFileSync(join(cwd, "result.json"), JSON.stringify(details));
}
