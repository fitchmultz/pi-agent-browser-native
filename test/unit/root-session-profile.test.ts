import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildRootSessionName,
	matchesRootSessionName,
	planSessionRoute,
} from "../../extensions/agent-browser/lib/session.js";
import { parseArgv } from "../../src/portable/argv.js";

await it("gives each shared profile its own bounded socket name under the same root", () => {
	const root = "session-root-1";
	const base = buildRootSessionName(root);
	const prefix = "a".repeat(60);
	const names = ["default", "work", `${prefix}one`, `${prefix}two`].map((profile) =>
		buildRootSessionName(root, profile),
	);
	assert.equal(new Set([base, ...names]).size, names.length + 1);
	assert.equal(buildRootSessionName(root, "   "), base);
	assert.equal(buildRootSessionName(root, " work "), buildRootSessionName(root, "work"));
	for (const name of names) {
		assert.ok(name.length <= 50, name);
		assert.equal(matchesRootSessionName(base, name), true, name);
	}
	assert.equal(matchesRootSessionName(base, base), true);
	assert.equal(matchesRootSessionName(base, buildRootSessionName("other-root", "work")), false);
});

await it("routes calls to the configured shared profile unless the call selects another profile", () => {
	const rootSessionId = "session-root-1";
	const options = {
		parsed: parseArgv(["open", "https://example.com"]),
		config: { mode: "shared", sharedProfile: "work", idleTimeoutMs: 0 } as const,
		rootSessionId,
	};
	assert.equal(planSessionRoute(options).sessionName, buildRootSessionName(rootSessionId, "work"));
	assert.equal(
		planSessionRoute({ ...options, profileOverride: "personal" }).sessionName,
		buildRootSessionName(rootSessionId, "personal"),
	);
});
