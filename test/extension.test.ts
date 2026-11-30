import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension from "../extensions/agent-browser/index.js";

describe("agentBrowserExtension registration", () => {
	it("registers agent_browser tool and /browser-auth command with a tiny prompt footprint", () => {
		const tools: ToolDefinition[] = [];
		const commands: string[] = [];
		const events: string[] = [];

		const mockPi = {
			registerTool: (tool: ToolDefinition) => {
				tools.push(tool);
			},
			registerCommand: (name: string) => {
				commands.push(name);
			},
			on: (event: string) => {
				events.push(event);
				return () => undefined;
			},
			events: { emit: () => undefined },
		} as unknown as ExtensionAPI;

		agentBrowserExtension(mockPi);

		assert.deepEqual(
			tools.map((t) => t.name),
			["agent_browser"],
		);
		assert.deepEqual(commands, ["browser-auth"]);
		assert.ok(events.includes("session_shutdown"));

		const browserTool = tools[0];
		assert.ok(browserTool);
		assert.ok(browserTool.outputSchema);
		const totalGuidanceChars =
			browserTool.description.length +
			(browserTool.promptSnippet?.length ?? 0) +
			(browserTool.promptGuidelines ?? []).join("\n").length;
		// Keep system-prompt & tool-schema footprint ultra lean (< 1.5 KiB total).
		assert.ok(
			totalGuidanceChars < 1_500,
			`Guidance footprint too bloated: ${totalGuidanceChars} chars`,
		);
	});
});
