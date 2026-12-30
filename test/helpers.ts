import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { Server } from "node:http";
import {
	createEventBus,
	createExtensionRuntime,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionHandler,
	type ExtensionToolContext,
	type SessionShutdownEvent,
	type SessionStartEvent,
	type SessionTreeEvent,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { AgentBrowserExtensionAPI } from "../extensions/agent-browser/index.js";

let cachedModelRegistry: Promise<ModelRegistry> | undefined;

async function createTestModelRegistry(): Promise<ModelRegistry> {
	try {
		const runtime = await ModelRuntime.create({
			refreshOnCreate: false,
			modelsPath: null,
		});
		return new ModelRegistry(runtime);
	} catch (error) {
		cachedModelRegistry = undefined;
		throw error;
	}
}

function getTestModelRegistry(): Promise<ModelRegistry> {
	cachedModelRegistry ??= createTestModelRegistry();
	return cachedModelRegistry;
}

export async function createTestRunner(cwd: string, sessionId: string): Promise<ExtensionRunner> {
	const modelRegistry = await getTestModelRegistry();
	const sessionManager = SessionManager.inMemory(cwd, { id: sessionId });
	return new ExtensionRunner([], createExtensionRuntime(), cwd, sessionManager, modelRegistry);
}

export async function createTestToolContext(
	cwd: string,
	sessionId = "test-root-session-1",
): Promise<ExtensionToolContext> {
	const runner = await createTestRunner(cwd, sessionId);
	return runner.createToolContext("test-call", undefined);
}

export async function createTestExtensionContext(
	cwd: string,
	sessionId: string,
	ownerPid?: number,
): Promise<ExtensionContext> {
	const runner = await createTestRunner(cwd, sessionId);
	const ctx = runner.createContext();
	if (ownerPid !== undefined) {
		Object.defineProperty(ctx, "managedHost", {
			value: { owner: { pid: ownerPid } },
			configurable: true,
			enumerable: true,
		});
	}
	return ctx;
}

export function createTestEventsPi(): Pick<ExtensionAPI, "events"> {
	return { events: createEventBus() };
}

export interface RecordedToolInfo {
	readonly name: string;
	readonly description: string;
	readonly promptSnippet?: string;
	readonly promptGuidelines?: readonly string[];
	readonly executionMode?: NonNullable<ToolDefinition["executionMode"]>;
	readonly parametersSchemaBytes: number;
	readonly hasOutputSchema: boolean;
}

export type ShutdownTestHandler = (
	event: SessionShutdownEvent & { disposition?: "handoff" | "provisional" | "release" },
	ctx: ExtensionContext,
) => Promise<void> | void;

export interface TestExtensionHarness {
	readonly pi: AgentBrowserExtensionAPI;
	readonly tools: RecordedToolInfo[];
	readonly commands: string[];
	readonly events: string[];
	readonly shutdownHandlers: ShutdownTestHandler[];
}

export function createTestExtensionHarness(): TestExtensionHarness {
	const tools: RecordedToolInfo[] = [];
	const commands: string[] = [];
	const events: string[] = [];
	const shutdownHandlers: ShutdownTestHandler[] = [];

	function on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
	function on(
		event: "session_shutdown",
		handler: ExtensionHandler<SessionShutdownEvent>,
	): () => void;
	function on(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): () => void;
	function on(
		...args:
			| ["session_start", ExtensionHandler<SessionStartEvent>]
			| ["session_shutdown", ExtensionHandler<SessionShutdownEvent>]
			| ["session_tree", ExtensionHandler<SessionTreeEvent>]
	): () => void {
		events.push(args[0]);
		if (args[0] === "session_shutdown") {
			const handler = args[1];
			shutdownHandlers.push(async (ev, ctx) => {
				await handler(ev, ctx);
			});
		}
		return () => undefined;
	}

	const registerTool: AgentBrowserExtensionAPI["registerTool"] = <
		TParams extends TSchema = TSchema,
		TDetails = unknown,
		TState = unknown,
	>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): void => {
		tools.push({
			name: tool.name,
			description: tool.description,
			...(tool.promptSnippet !== undefined ? { promptSnippet: tool.promptSnippet } : {}),
			...(tool.promptGuidelines !== undefined ? { promptGuidelines: tool.promptGuidelines } : {}),
			...(tool.executionMode !== undefined ? { executionMode: tool.executionMode } : {}),
			parametersSchemaBytes: Buffer.byteLength(JSON.stringify(tool.parameters), "utf8"),
			hasOutputSchema: tool.outputSchema !== undefined,
		});
	};

	const pi: AgentBrowserExtensionAPI = {
		registerTool,
		registerCommand: (name) => {
			commands.push(name);
		},
		on,
		events: createEventBus(),
	};

	return { pi, tools, commands, events, shutdownHandlers };
}

export async function listenOnLoopback(server: Server): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error): void => {
			reject(error);
		};
		server.once("error", onError);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", onError);
			resolve();
		});
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object", "Expected TCP AddressInfo");
	return address.port;
}

export async function closeServer(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve) => {
		server.close(() => {
			resolve();
		});
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function expectRecord(value: unknown, label = "value"): Record<string, unknown> {
	assert.ok(isRecord(value), `Expected ${label} to be an object record`);
	return value;
}

export function parseJsonRecord(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	return expectRecord(parsed, "parsed JSON");
}

const SCRUBBED_TEST_ENV_PREFIXES = [
	"PI_AGENT_BROWSER_",
	"AGENT_BROWSER_",
	"PI_INTERCOM_",
	"PI_SUBAGENT_",
] as const;

const SCRUBBED_TEST_ENV_KEYS = new Set([
	"PI_SESSION_ID",
	"EXA_API_KEY",
	"BRAVE_API_KEY",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
]);

function isScrubbedTestEnvKey(key: string): boolean {
	const upper = key.toUpperCase();
	return (
		SCRUBBED_TEST_ENV_KEYS.has(upper) ||
		SCRUBBED_TEST_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
	);
}

export function createIsolatedTestEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!isScrubbedTestEnvKey(key)) {
			env[key] = value;
		}
	}
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) {
			delete env[key];
		} else {
			env[key] = value;
		}
	}
	const bin = env["PI_AGENT_BROWSER_BIN"];
	if (
		env["PI_AGENT_BROWSER_PROFILE_ROOT"] === undefined &&
		bin?.startsWith(tmpdir() + sep) === true
	) {
		env["PI_AGENT_BROWSER_PROFILE_ROOT"] = join(dirname(bin), "test-profiles");
	}
	return env;
}

export function getFirstText(content: Readonly<AgentToolResult["content"]>): string {
	const first = content[0];
	return first?.type === "text" ? first.text : "";
}
