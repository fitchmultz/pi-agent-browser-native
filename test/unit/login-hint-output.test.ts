import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildJsonEnvelopeResult,
	buildSpillResult,
	type BrowserOutputContext,
} from "../../extensions/agent-browser/lib/browser-output.js";
import type { SpillResult } from "../../extensions/agent-browser/lib/process.js";
import { planSessionRoute } from "../../extensions/agent-browser/lib/session.js";
import { parseArgv } from "../../src/portable/argv.js";
import { appendLoginWallHint } from "../../src/portable/login-hint.js";

const requested = "https://app.example.com/dashboard";
const signIn = "https://accounts.google.com/v3/signin?code=oauth-secret&state=state-secret";
const passwordPrompt =
	'- heading "Sign in" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]';
const processResult = { stdout: "", stderr: "", exitCode: 0, aborted: false, timedOut: false };

function context(rawArgs: string[]): BrowserOutputContext {
	const parsed = parseArgv(rawArgs);
	return {
		parsed,
		route: planSessionRoute({
			parsed,
			config: { mode: "shared", idleTimeoutMs: 0 },
			rootSessionId: "login-output",
			profileOverride: "work",
		}),
		cwd: process.cwd(),
		sharedProfile: "work",
		redactedArgs: rawArgs,
		timeoutMs: 60_000,
	};
}

function firstText({ content }: ReturnType<typeof buildJsonEnvelopeResult>): string {
	const first = content[0];
	assert.equal(first?.type, "text");
	return first.text;
}

function spilled(
	head: string,
	overrides: Partial<SpillResult> = {},
	args = ["snapshot", "-i"],
): string {
	const spill: SpillResult = {
		ok: true,
		path: "/tmp/spilled-login-output.txt",
		bytes: 95_000,
		lines: 500,
		head,
		...overrides,
	};
	return firstText(
		buildSpillResult({ ...processResult, exitCode: spill.ok ? 0 : 1, spill }, spill, context(args)),
	);
}

await it("adds coding-agent help without leaking redirect or requested query tokens and preserves explicit JSON", () => {
	const args = ["open", `${requested}?token=request-secret`];
	const envelope = { success: true, data: { url: signIn, title: "Sign in" } };
	const proc = { ...processResult, stdout: JSON.stringify(envelope) };
	const normal = firstText(buildJsonEnvelopeResult(proc, context(args)));
	assert.match(normal, /\/browser-auth https:\/\/app\.example\.com\/dashboard --profile work/u);
	assert.match(normal, /macuse/u);
	assert.doesNotMatch(
		normal.slice(normal.indexOf("[Auth hint:")),
		/request-secret|oauth-secret|state-secret/u,
	);

	const json: unknown = JSON.parse(
		firstText(buildJsonEnvelopeResult(proc, context(["--json", ...args]))),
	);
	assert.partialDeepStrictEqual(json, { success: true, data: { title: "Sign in" } });
});

await it("shows host-neutral login help without coding-agent commands", () => {
	const hint = appendLoginWallHint("Sign in", {
		surface: "host-neutral",
		command: "open",
		data: { url: signIn },
		ok: true,
	});
	assert.match(hint, /pi-agent-browser auth/u);
	assert.doesNotMatch(hint, /\/browser-auth|macuse/u);
});

await it("keeps a profile ending in double backticks inside the Markdown command", () => {
	const hint = appendLoginWallHint("Sign in", {
		surface: "coding-agent",
		command: "open",
		rawArgs: ["open", requested],
		data: { url: signIn },
		ok: true,
		profile: "work``",
	});
	assert.ok(hint.includes(`\`\`\` /browser-auth ${requested} --profile work\`\` \`\`\``));
});

await it("adds a hint to a structured snapshot spill but leaves its JSON response machine-readable", () => {
	const overrides = {
		hasStructuredData: true,
		structuredData: { origin: signIn, snapshot: passwordPrompt },
	};
	assert.match(
		spilled(passwordPrompt, overrides),
		/\/browser-auth https:\/\/accounts\.google\.com --profile work/u,
	);
	const json: unknown = JSON.parse(
		spilled(passwordPrompt, overrides, ["--json", "snapshot", "-i"]),
	);
	assert.partialDeepStrictEqual(json, {
		success: true,
		outputPath: "/tmp/spilled-login-output.txt",
	});
});

await it("recognizes a truncated JSON snapshot with escaped labels and a complete trailing backslash pair", () => {
	const head = String.raw`{"success":true,"data":{"snapshot":"- heading \"Sign in\" [level=1]\n- textbox \"\u0050assword\" [ref=e1]\n- button \"Sign in\" [ref=e2]\n- text \"C:\\Users\\`;
	assert.match(spilled(head), /\/browser-auth --profile work/u);
});

await it("does not mistake a plain-text documentation spill mentioning a sign-in URL for a login wall", () => {
	assert.doesNotMatch(
		spilled(`- heading "API Docs" [level=1]\n- text "url": "${signIn}"`),
		/Auth hint/u,
	);
});

await it("uses the requested destination without its query in a spilled authentication error", () => {
	const text = spilled("401 Unauthorized: authentication required", { ok: false }, [
		"open",
		`${requested}?token=request-secret`,
	]);
	assert.match(text, /\/browser-auth https:\/\/app\.example\.com\/dashboard --profile work/u);
	assert.doesNotMatch(text, /request-secret/u);
});
