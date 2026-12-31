import assert from "node:assert/strict";
import { it } from "node:test";
import { detectLoginWall } from "../../src/portable/login-hint.js";

const googleSignIn = "https://accounts.google.com/v3/signin";
const passwordPrompt =
	'- heading "Sign in" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]';

function snapshot(text: string, page: { origin?: string; title?: string } = {}) {
	return detectLoginWall({
		command: "snapshot",
		data: { ...page, snapshot: text },
		ok: true,
		text,
	});
}

function open(rawArgs: readonly string[], url: string, title: string, pageSnapshot?: string) {
	return detectLoginWall({
		command: "open",
		rawArgs,
		data: { url, title, snapshot: pageSnapshot },
		ok: true,
		text: title,
	});
}

await it("recognizes password prompts without mistaking reset links or a current-password field for password changes", () => {
	assert.deepEqual(snapshot(`${passwordPrompt}\n- link "Reset password" [ref=e3]`), {});
	assert.deepEqual(snapshot(passwordPrompt.replace('"Password"', '"Current password"')), {});
	assert.equal(
		snapshot(
			`${passwordPrompt}\n- textbox "New password" [ref=e3]\n- textbox "Confirm password" [ref=e4]`,
			{
				origin: "https://example.com/settings/security",
			},
		),
		undefined,
	);
	assert.equal(
		snapshot(
			'- heading "Change password" [level=1]\n- textbox "Current password" [ref=e1]\n- textbox "New password" [ref=e2]\n- button "Change password" [ref=e3]',
			{
				origin: "https://accounts.google.com/myaccount/password",
			},
		),
		undefined,
	);
});

await it("recognizes passwordless email, verification-code, and passkey prompts", () => {
	for (const prompt of [
		'- heading "Sign in to WorkOS" [level=1]\n- textbox "Work email" [ref=e1]\n- button "Continue" [ref=e2]',
		'- heading "Verify your identity" [level=1]\n- textbox "Verification code" [ref=e1]\n- button "Verify" [ref=e2]',
		'- heading "Sign in" [level=1]\n- button "Sign in with passkey" [ref=e1]',
	]) {
		assert.deepEqual(snapshot(prompt), {}, prompt);
	}
});

await it("ignores documentation and security setup without hiding password login walls at settings URLs", () => {
	for (const origin of [
		"https://example.com/docs/login",
		"https://developer.okta.com/docs",
		"https://developer.okta.com/help/guides",
	]) {
		assert.equal(snapshot(passwordPrompt, { origin }), undefined, origin);
	}
	const origin = "https://github.com/settings/security";
	assert.equal(
		snapshot(
			'- heading "Two-factor authentication" [level=1]\n- textbox "Verification code" [ref=e1]\n- button "Verify" [ref=e2]',
			{ origin },
		),
		undefined,
	);
	assert.deepEqual(snapshot(passwordPrompt, { origin }), { url: origin });
});

await it("distinguishes authenticated account choosers and consent from sign-in on the same IdP", () => {
	const oauth = "https://accounts.google.com/o/oauth2/v2/auth?client_id=123";
	const consent = "https://accounts.google.com/signin/oauth/consent?authuser=0";
	assert.equal(open(["open", oauth], oauth, "Choose an account - Google Accounts"), undefined);
	assert.equal(open(["open", consent], consent, "Google Accounts"), undefined);
	assert.deepEqual(open(["open", oauth], oauth, "Sign in - Google Accounts"), {
		url: "https://accounts.google.com",
	});
	assert.deepEqual(
		open(["open", googleSignIn], googleSignIn, "Sign in", '- button "Allow all cookies" [ref=e1]'),
		{ url: "https://accounts.google.com" },
	);
	assert.deepEqual(snapshot(passwordPrompt, { origin: googleSignIn, title: "Choose an account" }), {
		url: "https://accounts.google.com",
	});
});

await it("reads the upstream origin field and strips OAuth details from known and custom IdPs", () => {
	assert.deepEqual(
		snapshot('- heading "Sign in" [level=1]\n- textbox "Email" [ref=e1]', {
			origin: `${googleSignIn}?continue=https%3A%2F%2Fapp.example.com`,
		}),
		{ url: "https://accounts.google.com" },
	);
	for (const [url, expected] of [
		["https://accounts.google.com./v3/signin?client_id=123", "https://accounts.google.com."],
		["https://auth.example.com/oauth2/v2.0/authorize?client_id=123", "https://auth.example.com"],
	] as const) {
		assert.deepEqual(open(["open", url], url, "Sign in"), { url: expected });
	}
});

await it("prefers the requested destination over the IdP and skips URL-shaped flag values", () => {
	for (const [args, expected] of [
		[
			[
				"open",
				"--referer",
				"https://ref.example.com",
				"--allowed-domains",
				"ignored.example.com",
				"app.example.com/team",
			],
			"https://app.example.com/team",
		],
		[
			["--session", "open", "open", "--", "localhost:3000/dashboard"],
			"http://localhost:3000/dashboard",
		],
	] as const) {
		assert.deepEqual(open(args, googleSignIn, "Sign in"), { url: expected });
	}
});

await it("uses the settled URL for an authentication error without a navigation argument", () => {
	assert.deepEqual(
		detectLoginWall({
			command: "get",
			subcommand: "title",
			data: { url: "https://api.example.com/me?token=secret" },
			ok: false,
			text: "401 Unauthorized: authentication required",
		}),
		{ url: "https://api.example.com/me" },
	);
});

await it("uses the requested destination for tab new and the settled URL for tab switch", () => {
	const requested = "https://app.example.com/team";
	for (const [subcommand, argument, expected] of [
		["new", requested, { url: requested }],
		["switch", "t2", { url: "https://accounts.google.com" }],
	] as const) {
		assert.deepEqual(
			detectLoginWall({
				command: "tab",
				subcommand,
				rawArgs: ["tab", subcommand, argument],
				data: { url: googleSignIn },
				ok: true,
				text: "",
			}),
			expected,
			subcommand,
		);
	}
});
