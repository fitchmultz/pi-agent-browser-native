import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { detectPreferredBrowserExecutable } from "../extensions/agent-browser/lib/config.js";
import { createTestExtensionHarness } from "./helpers.js";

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
			const totalGuidanceChars =
				browserTool.description.length +
				(browserTool.promptSnippet?.length ?? 0) +
				(browserTool.promptGuidelines ?? []).join("\n").length;
			// Keep system-prompt & tool-schema footprint ultra lean (< 1.5 KiB total).
			assert.ok(
				totalGuidanceChars < 1_500,
				`Guidance footprint too bloated: ${totalGuidanceChars} chars`,
			);
		},
	);

	nodeIt("runs pi-agent-browser-doctor when invoked through a POSIX npm bin symlink", () => {
		const dir = mkdtempSync(join(tmpdir(), "piab-doctor-shim-"));
		const shim = join(dir, "pi-agent-browser-doctor");
		symlinkSync(resolve("scripts/doctor.mjs"), shim);
		try {
			const cleanEnv: NodeJS.ProcessEnv = { ...process.env, AGENT_BROWSER_EXECUTABLE_PATH: "" };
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
				env: { ...process.env, AGENT_BROWSER_EXECUTABLE_PATH: "/custom/google-chrome" },
			});
			assert.match(
				overrideRes.stdout,
				/AGENT_BROWSER_EXECUTABLE_PATH set: \/custom\/google-chrome/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
