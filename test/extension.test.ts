import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

		agentBrowserExtension(mockPi, {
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

	it("runs pi-agent-browser-doctor when invoked through the platform npm bin entry", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-doctor-shim-"));
		try {
			const doctor = resolve("scripts/doctor.mjs");
			const windows = process.platform === "win32";
			const filename = windows ? "pi-agent-browser-doctor.cmd" : "pi-agent-browser-doctor";
			const shim = join(dir, filename);
			if (windows) {
				writeFileSync(shim, '@"%PI_TEST_NODE%" "%PI_TEST_DOCTOR%"\r\n');
			} else {
				symlinkSync(doctor, shim);
			}
			const res = windows
				? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", filename], {
						cwd: dir,
						encoding: "utf8",
						env: { ...process.env, PI_TEST_NODE: process.execPath, PI_TEST_DOCTOR: doctor },
					})
				: spawnSync(shim, [], { encoding: "utf8" });
			assert.ifError(res.error);
			assert.match(res.stdout, /Node\.js version/);
			assert.match(res.stdout, /Doctor (checks passed|found setup failures)\./);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
