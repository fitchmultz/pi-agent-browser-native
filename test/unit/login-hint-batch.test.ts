import assert from "node:assert/strict";
import { it } from "node:test";
import { detectLoginWall } from "../../src/portable/login-hint.js";

const signIn = "https://accounts.google.com/v3/signin";
const signInSignal = { url: "https://accounts.google.com" };
const app = "https://app.example.com/workspace";
const chooser = '- heading "Choose an account" [level=1]\n- button "Continue as Alex" [ref=e1]';
const emailPrompt = '- textbox "Email" [ref=e1]\n- button "Next" [ref=e2]';

function step(command: readonly string[], result: unknown) {
	return { command, success: true, result };
}

function batch(data: unknown, rawArgs = ["batch"]) {
	return detectLoginWall({ command: "batch", rawArgs, data, ok: true, text: "" });
}

await it("uses the final navigation rather than an earlier login wall or public page", () => {
	const login = step(["open", signIn], { url: signIn });
	const publicPage = step(["open", app], { url: app, title: "Public docs" });
	assert.equal(batch([login, publicPage]), undefined);
	assert.deepEqual(batch([publicPage, login]), signInSignal);
});

await it("keeps the requested URL through non-navigating steps and URL-less auth snapshots", () => {
	assert.deepEqual(
		batch([
			step(["open", app], { url: signIn, title: "Google Accounts" }),
			step(["tab", "list"], { tabs: [{ id: "t1", url: signIn }] }),
			step(["click", "@e1"], { clicked: true }),
			step(["snapshot", "-i"], { snapshot: emailPrompt }),
		]),
		{ url: app },
	);
});

await it("does not revive a stale IdP URL when get url follows a newsletter or account chooser snapshot", () => {
	for (const snapshot of [
		'- heading "Newsletter" [level=1]\n- textbox "Email" [ref=e1]\n- button "Subscribe" [ref=e2]\n- link "Sign in" [ref=e3]',
		chooser,
	]) {
		assert.equal(
			batch([
				step(["open", signIn], { url: signIn, title: "Google Accounts" }),
				step(["snapshot", "-i"], { snapshot }),
				step(["get", "url"], signIn),
			]),
			undefined,
			snapshot,
		);
	}
});

await it("resets an earlier account chooser on actual navigation to the very same URL", () => {
	const navigate = step(["open", signIn], { url: signIn });
	assert.deepEqual(
		batch([navigate, step(["snapshot"], { snapshot: chooser }), navigate]),
		signInSignal,
	);
});

await it("recovers requested destinations from omit-command indexes and tab new", () => {
	assert.deepEqual(
		batch(
			[
				{ index: 0, success: true, result: { url: signIn } },
				{ index: 1, success: true, result: { snapshot: emailPrompt } },
			],
			["batch", "--omit-command", `open ${app}`, "snapshot -i"],
		),
		{ url: app },
	);
	assert.deepEqual(batch([step(["tab", "new", app], { url: signIn, targetId: "t1" })]), {
		url: app,
	});
});

await it("keeps the settled login wall when later navigation fails", () => {
	assert.deepEqual(
		batch([
			step(["open", app], { url: signIn }),
			{ command: ["tab", "switch", "missing"], success: false, error: "Tab not found" },
		]),
		{ url: app },
	);
});

await it("recognizes a standalone string result from get url", () => {
	assert.deepEqual(
		batch([step(["get", "url"], `${signIn}?continue=${encodeURIComponent(app)}`)]),
		signInSignal,
	);
});
