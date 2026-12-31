import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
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
import agentBrowserExtension from "../../extensions/agent-browser/index.js";
import { getProjectConfigPath } from "../../extensions/agent-browser/lib/config.js";
import { getFirstText } from "../helpers.js";

const searchName = "agent_browser_web_search";

async function createSearchSession(
	t: TestContext,
	env: NodeJS.ProcessEnv,
	tools?: string[],
	settingsManager = SettingsManager.inMemory({}, { projectTrusted: true }),
) {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const cwd = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "piab-search-session-"))).path;
	const searchRequests = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ results: [{ title: "Example result", url: "https://example.org" }] }),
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
		session,
		projectConfig,
		checkSearch,
		resume: async () => {
			await Promise.try(() => session.dispose());
			session = await open();
			await session.bindExtensions({});
		},
	};
}

await it("keeps explicitly selected search callable before and after binding, even with deferred exposure", async (t) => {
	// Official Pi ignores the fork's toolExposure setting.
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
	await checkSearch(true);
	await session.bindExtensions({});
	await checkSearch(true);
});

await it("keeps search off when resuming a transcript that removed it", async (t) => {
	const { session, checkSearch, resume } = await createSearchSession(t, { EXA_API_KEY: "test" });
	await session.bindExtensions({});
	await checkSearch(true);
	session.setActiveToolsByName(["agent_browser"]);
	await checkSearch(false);
	await resume();
	await checkSearch(false);
});

await it("applies project search settings only while trusted and restores search on reload", async (t) => {
	const settings = SettingsManager.inMemory({}, { projectTrusted: true });
	const { session, projectConfig, checkSearch } = await createSearchSession(
		t,
		{ EXA_API_KEY: "test" },
		undefined,
		settings,
	);
	writeFileSync(projectConfig, JSON.stringify({ webSearch: { enabled: false } }));
	await session.bindExtensions({});
	assert.ok(session.getActiveToolNames().includes("agent_browser"));
	await checkSearch(false);

	settings.setProjectTrusted(false);
	await session.extensionRunner.emit({ type: "session_start", reason: "new" });
	await checkSearch(true);

	settings.setProjectTrusted(true);
	await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
	session.setActiveToolsByName(["agent_browser", searchName]);
	await checkSearch(false);

	writeFileSync(projectConfig, JSON.stringify({ webSearch: { enabled: true } }));
	await session.reload();
	await checkSearch(true);
});

await it("does not add search to an explicit browser-only selection when the project supplies a provider", async (t) => {
	const { session, projectConfig, checkSearch } = await createSearchSession(t, {}, [
		"agent_browser",
	]);
	writeFileSync(projectConfig, JSON.stringify({ webSearch: { exaApiKey: "test" } }));
	await session.bindExtensions({});
	await checkSearch(false);
});

await it("picks up a trusted project provider after starting without search", async (t) => {
	const { session, projectConfig, checkSearch } = await createSearchSession(t, {});
	await session.bindExtensions({});
	assert.equal(session.getToolDefinition(searchName), undefined);
	await checkSearch(false);
	writeFileSync(projectConfig, JSON.stringify({ webSearch: { exaApiKey: "test" } }));
	await session.extensionRunner.emit({ type: "session_start", reason: "new" });
	await checkSearch(true);
});
