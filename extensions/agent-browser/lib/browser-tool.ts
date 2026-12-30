import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { Type } from "./pi-host.js";
import type { AgentBrowserDetails } from "./browser-output.js";
import type { BrowserToolRuntime } from "./managed-sessions.js";
import {
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	BROWSER_TOOL_DESCRIPTION,
	CODING_AGENT_LOGIN_GUIDELINE,
	HOST_NEUTRAL_LOGIN_GUIDELINE,
} from "../../../src/portable/guidance.js";

export type { AgentBrowserDetails } from "./browser-output.js";

export const AgentBrowserParamsSchema = Type.Object(
	{
		args: Type.Array(Type.String(), {
			minItems: 1,
			description:
				'Raw `agent-browser` CLI arguments without the binary name, e.g. `["open", "https://example.com"]` or `["snapshot", "-i"]`.',
		}),
		stdin: Type.Optional(
			Type.String({
				description:
					"Optional stdin payload (for `eval --stdin`, `batch`, `auth save --password-stdin`, etc.).",
			}),
		),
		sessionMode: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("fresh")], {
				description:
					'Session routing mode: `"auto"` (default, follows configured browser mode; shared by default) or `"fresh"` (isolated unauthenticated browser; fresh calls reuse it within the root session while running, headless defaults to a five-minute idle timeout unless overridden, and close starts over sooner).',
			}),
		),
		profile: Type.Optional(
			Type.String({
				description:
					'Optional named persistent shared profile (e.g. `"work"` or `"personal"`) when using shared browser mode.',
			}),
		),
		outputPath: Type.Optional(
			Type.String({
				description:
					"Write the full command output to this file path (relative to cwd or absolute) and return a concise summary.",
			}),
		),
		timeoutMs: Type.Optional(
			Type.Number({
				minimum: 1_000,
				maximum: 600_000,
				description: "Command timeout in milliseconds (default: 60000).",
			}),
		),
	},
	{ additionalProperties: false },
);

export const AgentBrowserOutputSchema = Type.Object({
	ok: Type.Boolean(),
	command: Type.Optional(Type.String()),
	session: Type.Optional(Type.String()),
	exitCode: Type.Number(),
	data: Type.Optional(Type.Unknown()),
	text: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	outputPath: Type.Optional(Type.String()),
	screenshotPath: Type.Optional(Type.String()),
	approval: Type.Optional(
		Type.Object({
			id: Type.String(),
			action: Type.String(),
			confirm: Type.String(),
			deny: Type.String(),
			message: Type.String(),
			tabAction: Type.Optional(Type.String()),
		}),
	),
});

export type AgentBrowserParams = Static<typeof AgentBrowserParamsSchema>;

export type { BrowserToolRuntime } from "./managed-sessions.js";

export interface BrowserToolOptions {
	readonly env?: NodeJS.ProcessEnv;
}

/** Create the lean, native `agent_browser` tool definition. */
export function createBrowserTool(
	pi: Pick<ExtensionAPI, "events">,
	runtime: BrowserToolRuntime,
	options?: BrowserToolOptions,
): ToolDefinition<typeof AgentBrowserParamsSchema, AgentBrowserDetails> {
	const load = () => import("./browser-execute.js");
	let execution: Awaited<ReturnType<typeof load>> | undefined;
	return {
		name: "agent_browser",
		label: "Browser",
		description: BROWSER_TOOL_DESCRIPTION,
		promptSnippet: BROWSER_PROMPT_SNIPPET,
		promptGuidelines: BROWSER_PROMPT_GUIDELINES.map((guideline) =>
			guideline === HOST_NEUTRAL_LOGIN_GUIDELINE ? CODING_AGENT_LOGIN_GUIDELINE : guideline,
		),
		parameters: AgentBrowserParamsSchema,
		outputSchema: AgentBrowserOutputSchema,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			execution ??= await load();
			return execution.executeBrowser({
				pi,
				runtime,
				env: options?.env ?? process.env,
				params,
				signal,
				ctx,
			});
		},
	};
}
