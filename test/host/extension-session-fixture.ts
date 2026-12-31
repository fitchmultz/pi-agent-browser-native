import assert from "node:assert/strict";
import {
	type AgentToolResult,
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../../extensions/agent-browser/index.js";

export async function openExtensionSession(
	cwd: string,
	env: NodeJS.ProcessEnv,
	sessionManager = SessionManager.inMemory(cwd),
): Promise<AgentSession> {
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		noExtensions: true,
		noContextFiles: true,
		extensionFactories: [(pi) => agentBrowserExtension(pi, { env })],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		resourceLoader,
		sessionManager,
	});
	return session;
}

export async function callBrowser(
	session: AgentSession,
	id: string,
	params: { args: string[]; profile?: string; sessionMode?: "fresh" } = { args: ["get", "title"] },
): Promise<AgentToolResult<unknown>> {
	const tool = session.agent.state.tools.find((entry) => entry.name === "agent_browser");
	assert.ok(tool);
	const result = await tool.execute(id, params);
	assert.notEqual(result.isError, true, JSON.stringify(result));
	return result;
}
