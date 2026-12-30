import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	buildJsonEnvelopeResult,
	buildSpillResult,
} from "../../extensions/agent-browser/lib/browser-output.js";
import {
	buildRootSessionName,
	matchesRootSessionName,
	planSessionRoute,
} from "../../extensions/agent-browser/lib/session.js";
import { parseArgv } from "../../src/portable/argv.js";
import { appendLoginWallHint, detectLoginWall } from "../../src/portable/login-hint.js";

nodeDescribe("per-profile root session socket isolation (PAB-218)", () => {
	nodeIt("isolates named shared profiles deterministically and bounds long names", () => {
		const rootId = "session-root-1";
		const defaultSession = buildRootSessionName(rootId);
		const blankSession = buildRootSessionName(rootId, "   ");
		const workSession = buildRootSessionName(rootId, "work");
		const personalSession = buildRootSessionName(rootId, "personal");
		const namedDefaultSession = buildRootSessionName(rootId, "default");
		const specialSession = buildRootSessionName(rootId, "Work Account / Ops");
		const longSession = buildRootSessionName(rootId, "a".repeat(60));

		assert.equal(blankSession, defaultSession);
		assert.notEqual(workSession, defaultSession);
		assert.notEqual(personalSession, workSession);
		assert.notEqual(namedDefaultSession, defaultSession);
		assert.equal(buildRootSessionName(rootId, "Work Account / Ops"), specialSession);
		assert.ok(longSession.length <= 50, `Expected bounded session name, got ${longSession}`);
		assert.equal(matchesRootSessionName(defaultSession, defaultSession), true);
		assert.equal(matchesRootSessionName(defaultSession, workSession), true);
		assert.equal(matchesRootSessionName(defaultSession, longSession), true);
		assert.equal(matchesRootSessionName(defaultSession, buildRootSessionName("other-root")), false);

		const defaultRoute = planSessionRoute({
			parsed: parseArgv(["open", "https://example.com"]),
			config: { mode: "shared", idleTimeoutMs: 0 },
			rootSessionId: rootId,
		});
		const workRoute = planSessionRoute({
			parsed: parseArgv(["open", "https://example.com"]),
			config: { mode: "shared", idleTimeoutMs: 0 },
			rootSessionId: rootId,
			profileOverride: "work",
		});
		const configuredWorkRoute = planSessionRoute({
			parsed: parseArgv(["open", "https://example.com"]),
			config: { mode: "shared", sharedProfile: "work", idleTimeoutMs: 0 },
			rootSessionId: rootId,
		});
		assert.equal(defaultRoute.sessionName, defaultSession);
		assert.equal(workRoute.sessionName, workSession);
		assert.equal(configuredWorkRoute.sessionName, workSession);
	});
});

nodeDescribe("login-wall inline guidance (PAB-218)", () => {
	nodeIt("surfaces concise coding-agent hint on IdP redirect without leaking query tokens", () => {
		const out = appendLoginWallHint("Sign in - Google Accounts", {
			surface: "coding-agent",
			command: "open",
			rawArgs: ["open", "https://linear.app/workos/issue/PAB-218?token=secret-abc"],
			data: {
				url: "https://accounts.google.com/v3/signin?client_id=123&code=oauth-secret&state=xyz",
				title: "Sign in - Google Accounts",
			},
			ok: true,
			profile: "work",
		});
		assert.match(
			out,
			/\/browser-auth https:\/\/linear\.app\/workos\/issue\/PAB-218 --profile work/u,
		);
		assert.match(out, /macuse/u);
		assert.doesNotMatch(out, /secret-abc|oauth-secret|state=xyz/u);
	});

	nodeIt("keeps host-neutral hint free of coding-agent slash commands and macuse", () => {
		const out = appendLoginWallHint("Sign in", {
			surface: "host-neutral",
			command: "open",
			rawArgs: ["open", "https://workos.okta.com/login/default"],
			data: { url: "https://workos.okta.com/login/default", title: "Sign in" },
			ok: true,
		});
		assert.match(out, /pi-agent-browser auth/u);
		assert.doesNotMatch(out, /\/browser-auth|macuse/u);
	});

	nodeIt(
		"still detects a sign-in snapshot that contains Reset/Forgot/Change password links or Current password without new/confirm fields",
		() => {
			for (const linkLabel of ["Reset password", "Forgot password", "Change password"]) {
				const snapshot = [
					'- heading "Sign in to WorkOS" [level=1]',
					'- textbox "Email" [ref=e1]',
					'- textbox "Password" [ref=e2]',
					`- link "${linkLabel}" [ref=e3]`,
					'- button "Sign in" [ref=e4]',
				].join("\n");
				const signal = detectLoginWall({
					command: "snapshot",
					data: { snapshot },
					ok: true,
					text: snapshot,
				});
				assert.ok(signal !== undefined, `Expected login-wall signal with link "${linkLabel}"`);
			}
			const currentOnly = [
				'- heading "Sign in" [level=1]',
				'- textbox "Current password" [ref=e1]',
				'- button "Sign in" [ref=e2]',
			].join("\n");
			assert.ok(
				detectLoginWall({
					command: "snapshot",
					data: { snapshot: currentOnly },
					ok: true,
					text: currentOnly,
				}) !== undefined,
			);
		},
	);

	nodeIt("does not trigger on a password-change settings form or documentation login URL", () => {
		const settingsSnapshot = [
			'- heading "Security settings" [level=1]',
			'- textbox "Current password" [ref=e1]',
			'- textbox "New password" [ref=e2]',
			'- textbox "Confirm password" [ref=e3]',
			'- button "Sign in" [ref=e4]',
		].join("\n");
		assert.equal(
			detectLoginWall({
				command: "snapshot",
				data: { snapshot: settingsSnapshot },
				ok: true,
				text: settingsSnapshot,
			}),
			undefined,
		);
		assert.equal(
			detectLoginWall({
				command: "open",
				rawArgs: ["open", "https://example.com/docs/login"],
				data: { url: "https://example.com/docs/login", title: "Login guide" },
				ok: true,
				text: "Login guide",
			}),
			undefined,
		);
		for (const signedIn of [
			{
				url: "https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fmail.google.com",
				title: "Choose an account - Google Accounts",
			},
			{
				url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&scope=email",
				title: "Choose an account - Google Accounts",
			},
			{
				url: "https://accounts.google.com/signin/oauth/consent?authuser=0",
				title: "WorkOS wants to access your Google Account",
			},
			{
				url: "https://accounts.google.com/v3/signin",
				title: "Google Accounts",
				snapshot: '- heading "Choose an account" [level=1]\n- button "Continue as Mitch" [ref=e1]',
			},
			{
				url: "https://workos.okta.com/app/authorize",
				title: "Okta",
				snapshot: '- heading "Approve access" [level=1]\n- button "Allow" [ref=e1]',
			},
		]) {
			assert.equal(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", signedIn.url],
					data: signedIn,
					ok: true,
					text: signedIn.title,
				}),
				undefined,
			);
		}
		// Shared OAuth endpoint with explicit Sign in title OR a cookie banner ("Allow all cookies") must still detect the login wall.
		assert.deepEqual(
			detectLoginWall({
				command: "open",
				rawArgs: ["open", "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&scope=email"],
				data: {
					url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&scope=email",
					title: "Sign in - Google Accounts",
				},
				ok: true,
				text: "Sign in - Google Accounts",
			}),
			{ url: "https://accounts.google.com" },
		);
		assert.deepEqual(
			detectLoginWall({
				command: "open",
				rawArgs: ["open", "https://sso.custom-corp.io/oauth/authorize?client_id=abc"],
				data: {
					url: "https://sso.custom-corp.io/oauth/authorize?client_id=abc",
					title: "Sign in to Custom Corp",
				},
				ok: true,
				text: "Sign in to Custom Corp",
			}),
			{ url: "https://sso.custom-corp.io" },
		);
		assert.deepEqual(
			detectLoginWall({
				command: "open",
				rawArgs: ["open", "https://accounts.google.com/v3/signin"],
				data: {
					url: "https://accounts.google.com/v3/signin",
					title: "Sign in - Google Accounts",
					snapshot:
						'- heading "Sign in" [level=1]\n- textbox "Email" [ref=e1]\n- button "Allow all cookies" [ref=e2]',
				},
				ok: true,
				text: "Sign in - Google Accounts",
			}),
			{ url: "https://accounts.google.com" },
		);
	});

	nodeIt(
		"evaluates only the final settled batch step so recovery clears earlier login walls",
		() => {
			// Earlier login-wall URL followed by public URL navigation -> NO hint.
			assert.equal(
				detectLoginWall({
					command: "batch",
					data: [
						{ success: true, result: { url: "https://app.example.com/login", title: "Log in" } },
						{ success: true, result: { url: "https://example.com/public", title: "Public docs" } },
					],
					ok: true,
					text: "ok",
				}),
				undefined,
			);

			// Same-page open(email-first Google sign-in) + URL-less snapshot carries URL/title forward -> YES hint.
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: {
								url: "https://accounts.google.com/v3/signin",
								title: "Sign in - Google Accounts",
							},
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot:
									'- heading "Sign in" [level=1]\n- textbox "Email or phone" [ref=e1]\n- button "Next" [ref=e2]',
							},
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://accounts.google.com" },
			);

			// Same-page open(Google) + account-chooser snapshot + get url preserves snapshot/title -> NO hint.
			assert.equal(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot:
									'- heading "Choose an account" [level=1]\n- button "Continue as Mitch" [ref=e1]',
							},
						},
						{
							command: ["get", "url"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin" },
						},
					],
					ok: true,
					text: "ok",
				}),
				undefined,
			);

			// Non-navigating click into an email input keeps the carried-over URL/title for the subsequent snapshot -> YES hint.
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: {
								url: "https://accounts.google.com/v3/signin",
								title: "Sign in - Google Accounts",
							},
						},
						{ command: ["click", "@e1"], success: true, result: { clicked: true } },
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot:
									'- heading "Sign in" [level=1]\n- textbox "Email or phone" [focused, ref=e1]\n- button "Next" [ref=e2]',
							},
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://accounts.google.com" },
			);

			// Earlier login-wall URL followed by a later URL-less snapshot with non-login dashboard content (even with a header Sign in link) clears the stale hint -> NO hint.
			assert.equal(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
						},
						{ command: ["click", "@e1"], success: true, result: { clicked: true } },
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot:
									'- heading "Public Dashboard" [level=1]\n- link "Docs" [ref=e1]\n- link "Sign in" [ref=e2]',
							},
						},
					],
					ok: true,
					text: "ok",
				}),
				undefined,
			);

			// Email-first IdP page with textbox "Email" + Next button keeps carried-over URL -> YES hint,
			// while a public newsletter form (Email + Subscribe) clears the stale carried-over URL -> NO hint.
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: { snapshot: '- textbox "Email" [ref=e1]\n- button "Next" [ref=e2]' },
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://accounts.google.com" },
			);
			assert.equal(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot:
									'- heading "Newsletter" [level=1]\n- textbox "Email" [ref=e1]\n- button "Subscribe" [ref=e2]',
							},
						},
					],
					ok: true,
					text: "ok",
				}),
				undefined,
			);

			// Earlier public URL followed by a later login-wall URL -> YES hint.
			const finalLogin = detectLoginWall({
				command: "batch",
				data: [
					{ success: true, result: { url: "https://example.com/public", title: "Public" } },
					{
						success: true,
						result: { url: "https://github.com/login?return_to=%2Forg", title: "Sign in" },
					},
				],
				ok: true,
				text: "ok",
			});
			assert.deepEqual(finalLogin, { url: "https://github.com/login" });
		},
	);

	nodeIt(
		"preserves explicit --json output untouched and appends inline hint on normal open",
		() => {
			const openArgs = ["open", "https://internal.example.com/dashboard"];
			const proc = {
				stdout: JSON.stringify({
					success: true,
					data: {
						url: "https://sso.example.com/login?next=%2Fdashboard",
						title: "Sign in",
					},
				}),
				stderr: "",
				exitCode: 0,
				aborted: false,
				timedOut: false,
			};
			const normal = buildJsonEnvelopeResult(proc, {
				parsed: parseArgv(openArgs),
				route: {
					kind: "shared",
					sessionName: "pi-root-abc-work",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
				cwd: process.cwd(),
				sharedProfile: "work",
				redactedArgs: openArgs,
				timeoutMs: 60_000,
			});
			const firstBlock = normal.content[0];
			assert.equal(firstBlock?.type, "text");
			assert.match(
				firstBlock.text,
				/\/browser-auth https:\/\/internal\.example\.com\/dashboard --profile work/u,
			);
			assert.match(firstBlock.text, /macuse/u);

			const explicitJsonArgs = ["--json", ...openArgs];
			const rawJson = buildJsonEnvelopeResult(proc, {
				parsed: parseArgv(explicitJsonArgs),
				route: {
					kind: "shared",
					sessionName: "pi-root-abc-work",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
				cwd: process.cwd(),
				sharedProfile: "work",
				redactedArgs: explicitJsonArgs,
				timeoutMs: 60_000,
			});
			const jsonBlock = rawJson.content[0];
			assert.equal(jsonBlock?.type, "text");
			assert.doesNotThrow(() => JSON.parse(jsonBlock.text));
			assert.doesNotMatch(jsonBlock.text, /Auth hint/u);
		},
	);

	nodeIt(
		"handles live agent-browser origin payloads, spilled login snapshots, versioned OAuth paths, bare hosts, and passwordless auth forms",
		() => {
			// Real agent-browser 0.45.1 snapshot/eval JSON returns `origin` (full URL) instead of `url`.
			assert.deepEqual(
				detectLoginWall({
					command: "snapshot",
					data: {
						origin: "https://accounts.google.com/v3/signin?continue=https%3A%2F%2Flinear.app",
						snapshot: '- heading "Sign in" [level=1]\n- textbox "Email" [ref=e1]',
					},
					ok: true,
					text: "snapshot",
				}),
				{ url: "https://accounts.google.com" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "eval",
					data: {
						origin: "https://github.com/login?return_to=%2Fworkos",
						result: "Sign in to GitHub",
					},
					ok: true,
					text: "Sign in to GitHub",
				}),
				{ url: "https://github.com/login" },
			);

			// Versioned OAuth authorize endpoints strip query + path to origin.
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "https://auth.corp.example/oauth2/v2.0/authorize?client_id=123"],
					data: {
						url: "https://auth.corp.example/oauth2/v2.0/authorize?client_id=123",
						title: "Sign in to Corp",
					},
					ok: true,
					text: "Sign in to Corp",
				}),
				{ url: "https://auth.corp.example" },
			);

			// Password input overrides chooser title so a real password prompt still triggers a hint.
			assert.deepEqual(
				detectLoginWall({
					command: "snapshot",
					data: {
						origin: "https://accounts.google.com/v3/signin",
						title: "Choose an account",
						snapshot:
							'- heading "Choose an account" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]',
					},
					ok: true,
					text: "snapshot",
				}),
				{ url: "https://accounts.google.com" },
			);

			// Same-URL merge preserves urlCarriedOver when a later step echoes origin === current.url
			// after an earlier public-page snapshot cleared the stale carried-over IdP URL.
			assert.equal(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot: '- heading "Public Dashboard" [level=1]\n- link "Docs" [ref=e1]',
							},
						},
						{
							command: ["get", "url"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin" },
						},
					],
					ok: true,
					text: "ok",
				}),
				undefined,
			);

			// Bare host, option values before URL, and batch open steps all surface the requested URL.
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: [
						"open",
						"--referer",
						"https://ref.example.com",
						"--wait-until",
						"networkidle",
						"app.example.com/team",
					],
					data: { url: "https://accounts.google.com/v3/signin?continue=...", title: "Sign in" },
					ok: true,
					text: "Sign in",
				}),
				{ url: "https://app.example.com/team" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://linear.app/workos/issue/123"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: { snapshot: '- textbox "Email" [ref=e1]\n- button "Next" [ref=e2]' },
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://linear.app/workos/issue/123" },
			);

			// Passwordless auth snapshots (email-first, 2FA OTP, passkey) trigger without a URL.
			assert.deepEqual(
				detectLoginWall({
					command: "snapshot",
					data: {
						snapshot:
							'- heading "Sign in to WorkOS" [level=1]\n- textbox "Work email" [ref=e1]\n- button "Continue" [ref=e2]',
					},
					ok: true,
					text: "snapshot",
				}),
				{},
			);
			assert.deepEqual(
				detectLoginWall({
					command: "snapshot",
					data: {
						snapshot:
							'- heading "Verify your identity" [level=1]\n- textbox "Verification code" [ref=e1]\n- button "Verify" [ref=e2]',
					},
					ok: true,
					text: "snapshot",
				}),
				{},
			);
			assert.deepEqual(
				detectLoginWall({
					command: "snapshot",
					data: {
						snapshot: '- heading "Sign in" [level=1]\n- button "Sign in with passkey" [ref=e1]',
					},
					ok: true,
					text: "snapshot",
				}),
				{},
			);

			// Spilled login-wall snapshot still appends inline hint (and preserves --json untouched).
			const spillArgs = ["snapshot", "-i"];
			const spillPayload = {
				ok: true,
				path: "/tmp/spilled-snapshot.txt",
				bytes: 90_000,
				lines: 400,
				head: '- heading "Sign in" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]',
				hasStructuredData: true,
				structuredData: {
					origin: "https://accounts.google.com/v3/signin?continue=https%3A%2F%2Fapp.example.com",
					snapshot:
						'- heading "Sign in" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]',
				},
			};
			const spillProc = {
				stdout: "",
				stderr: "",
				exitCode: 0,
				aborted: false,
				timedOut: false,
				spill: spillPayload,
			};
			const spilled = buildSpillResult(spillProc, spillPayload, {
				parsed: parseArgv(spillArgs),
				route: {
					kind: "shared",
					sessionName: "pi-root-abc-work",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
				cwd: process.cwd(),
				sharedProfile: "work",
				redactedArgs: spillArgs,
				timeoutMs: 60_000,
			});
			const spillBlock = spilled.content[0];
			assert.equal(spillBlock?.type, "text");
			assert.match(
				spillBlock.text,
				/\/browser-auth https:\/\/accounts\.google\.com --profile work/u,
			);

			const spillJsonArgs = ["--json", ...spillArgs];
			const spilledJson = buildSpillResult(spillProc, spillPayload, {
				parsed: parseArgv(spillJsonArgs),
				route: {
					kind: "shared",
					sessionName: "pi-root-abc-work",
					isFresh: false,
					effectiveMode: "shared",
					injectedFlags: [],
				},
				cwd: process.cwd(),
				sharedProfile: "work",
				redactedArgs: spillJsonArgs,
				timeoutMs: 60_000,
			});
			const spillJsonBlock = spilledJson.content[0];
			assert.equal(spillJsonBlock?.type, "text");
			assert.doesNotMatch(spillJsonBlock.text, /Auth hint/u);

			// Truncated raw-JSON spill.head without retained structuredData unescapes \"Password\"
			// and still triggers the login-wall hint cleanly.
			const rawJsonSpill = {
				ok: true,
				path: "/tmp/spilled-raw-json.txt",
				bytes: 95_000,
				lines: 1,
				head: '{"success":true,"data":{"snapshot":"- heading \\"Sign in\\" [level=1]\\n- textbox \\"Password\\" [ref=e1]\\n- button \\"Sign in\\" [ref=e2]\\n- text \\"truncated',
			};
			const rawJsonSpillResult = buildSpillResult(
				{
					stdout: "",
					stderr: "",
					exitCode: 0,
					aborted: false,
					timedOut: false,
					spill: rawJsonSpill,
				},
				rawJsonSpill,
				{
					parsed: parseArgv(spillArgs),
					route: {
						kind: "shared",
						sessionName: "pi-root-abc-work",
						isFresh: false,
						effectiveMode: "shared",
						injectedFlags: [],
					},
					cwd: process.cwd(),
					sharedProfile: "work",
					redactedArgs: spillArgs,
					timeoutMs: 60_000,
				},
			);
			const rawSpillBlock = rawJsonSpillResult.content[0];
			assert.equal(rawSpillBlock?.type, "text");
			assert.match(rawSpillBlock.text, /\/browser-auth --profile work/u);

			// Unwrapped plain-text snapshot mentioning "url": "https://accounts.google.com/..."
			// must NOT false-positive, and even trailing backslashes in truncated JSON must unescape.
			const plainTextSpill = {
				ok: true,
				path: "/tmp/spilled-plain.txt",
				bytes: 95_000,
				lines: 500,
				head: '- heading "API Docs" [level=1]\n- text "url": "https://accounts.google.com/v3/signin"',
			};
			const plainSpillResult = buildSpillResult(
				{
					stdout: "",
					stderr: "",
					exitCode: 0,
					aborted: false,
					timedOut: false,
					spill: plainTextSpill,
				},
				plainTextSpill,
				{
					parsed: parseArgv(spillArgs),
					route: {
						kind: "shared",
						sessionName: "pi-root-abc",
						isFresh: false,
						effectiveMode: "shared",
						injectedFlags: [],
					},
					cwd: process.cwd(),
					redactedArgs: spillArgs,
					timeoutMs: 60_000,
				},
			);
			const plainSpillBlock = plainSpillResult.content[0];
			assert.equal(plainSpillBlock?.type, "text");
			assert.doesNotMatch(plainSpillBlock.text, /Auth hint/u);

			const failedAuthSpill = {
				ok: false,
				path: "/tmp/spilled-401.txt",
				bytes: 95_000,
				lines: 10,
				head: "401 Unauthorized: authentication required",
			};
			const failedSpillResult = buildSpillResult(
				{
					stdout: "",
					stderr: "",
					exitCode: 1,
					aborted: false,
					timedOut: false,
					spill: failedAuthSpill,
				},
				failedAuthSpill,
				{
					parsed: parseArgv(["open", "https://api.example.com/private"]),
					route: {
						kind: "shared",
						sessionName: "pi-root-abc",
						isFresh: false,
						effectiveMode: "shared",
						injectedFlags: [],
					},
					cwd: process.cwd(),
					redactedArgs: ["open", "https://api.example.com/private"],
					timeoutMs: 60_000,
				},
			);
			const failedSpillBlock = failedSpillResult.content[0];
			assert.equal(failedSpillBlock?.type, "text");
			assert.match(failedSpillBlock.text, /\/browser-auth https:\/\/api\.example\.com\/private/u);

			// Even trailing backslashes before truncation keep JSON.parse valid so \u0050assword
			// decodes to "Password" (fails if a naive regex strips one of an even backslash pair).
			const evenBackslashSpill = {
				ok: true,
				path: "/tmp/spilled-backslash.txt",
				bytes: 95_000,
				lines: 1,
				head: '{"success":true,"data":{"snapshot":"- heading \\"Sign in\\" [level=1]\\n- textbox \\"\\u0050assword\\" [ref=e1]\\n- button \\"Sign in\\" [ref=e2]\\n- text \\"C:\\\\\\\\Users\\\\\\\\',
			};
			const evenBackslashResult = buildSpillResult(
				{
					stdout: "",
					stderr: "",
					exitCode: 0,
					aborted: false,
					timedOut: false,
					spill: evenBackslashSpill,
				},
				evenBackslashSpill,
				{
					parsed: parseArgv(spillArgs),
					route: {
						kind: "shared",
						sessionName: "pi-root-abc",
						isFresh: false,
						effectiveMode: "shared",
						injectedFlags: [],
					},
					cwd: process.cwd(),
					redactedArgs: spillArgs,
					timeoutMs: 60_000,
				},
			);
			const evenBackslashBlock = evenBackslashResult.content[0];
			assert.equal(evenBackslashBlock?.type, "text");
			assert.match(evenBackslashBlock.text, /\/browser-auth/u);

			// Signed-in password-change page on IdP (/myaccount/password) must NOT trigger a login hint.
			assert.equal(
				detectLoginWall({
					command: "snapshot",
					data: {
						origin: "https://accounts.google.com/myaccount/password",
						snapshot:
							'- heading "Change password" [level=1]\n- textbox "Current password" [ref=e1]\n- textbox "New password" [ref=e2]\n- textbox "Confirm new password" [ref=e3]\n- button "Change password" [ref=e4]',
					},
					ok: true,
					text: "snapshot",
				}),
				undefined,
			);

			// Fresh batch navigation to the SAME URL resets prior chooser snapshot & urlCarriedOver.
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
						{
							command: ["snapshot", "-i"],
							success: true,
							result: {
								snapshot:
									'- heading "Choose an account" [level=1]\n- button "Continue as Mitch" [ref=e1]',
							},
						},
						{
							command: ["open", "https://accounts.google.com/v3/signin"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Google Accounts" },
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://accounts.google.com" },
			);

			// Canonical PARSE_OPTIONS value-taking flags (--state, --allowed-domains, --restore-check-url,
			// --init-script) are skipped cleanly when extracting the requested URL.
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: [
						"open",
						"--state",
						"state.json",
						"--allowed-domains",
						"wrong.example.com",
						"--restore-check-url",
						"https://check.example.com/health",
						"--init-script",
						"init.js",
						"https://real-target.example.com/app",
					],
					data: { url: "https://accounts.google.com/v3/signin?continue=...", title: "Sign in" },
					ok: true,
					text: "Sign in",
				}),
				{ url: "https://real-target.example.com/app" },
			);

			// Docs pages about 2FA and signed-in /settings/security 2FA pages do NOT trigger false hints.
			assert.equal(
				detectLoginWall({
					command: "snapshot",
					data: {
						origin: "https://docs.example.com/docs/two-factor-auth",
						snapshot:
							'- heading "Two-factor authentication" [level=1]\n- textbox "Verification code" [ref=e1]\n- button "Verify" [ref=e2]',
					},
					ok: true,
					text: "snapshot",
				}),
				undefined,
			);
			assert.equal(
				detectLoginWall({
					command: "snapshot",
					data: {
						origin: "https://github.com/settings/security",
						snapshot:
							'- heading "Two-factor authentication" [level=1]\n- textbox "Verification code" [ref=e1]\n- button "Verify" [ref=e2]',
					},
					ok: true,
					text: "snapshot",
				}),
				undefined,
			);
			// In-place password login wall rendered at /settings still triggers cleanly.
			assert.deepEqual(
				detectLoginWall({
					command: "snapshot",
					data: {
						origin: "https://app.example.com/settings",
						snapshot:
							'- heading "Sign in" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]',
					},
					ok: true,
					text: "snapshot",
				}),
				{ url: "https://app.example.com/settings" },
			);
		},
	);

	nodeIt(
		"handles trailing-dot IdPs, doc roots on IdP hosts, --session open / localhost args, tab & --omit-command batches, ok:false settled fallbacks, and backtick profile names (D2)",
		() => {
			// D2-15: Trailing FQDN dot on IdP hosts, doc roots without trailing slash, and docs on IdP hosts.
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "https://accounts.google.com./v3/signin?client_id=123"],
					data: {
						url: "https://accounts.google.com./v3/signin?client_id=123",
						title: "Sign in - Google Accounts",
					},
					ok: true,
					text: "Sign in",
				}),
				{ url: "https://accounts.google.com." },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "https://workos.okta.com./login/default"],
					data: {
						url: "https://workos.okta.com./login/default",
						title: "Sign in",
					},
					ok: true,
					text: "Sign in",
				}),
				{ url: "https://workos.okta.com." },
			);
			assert.equal(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "https://developer.okta.com/docs/guides/sign-into-spa/"],
					data: {
						url: "https://developer.okta.com/docs/guides/sign-into-spa/",
						title: "Sign users in to your SPA",
					},
					ok: true,
					text: "Okta docs",
				}),
				undefined,
			);
			for (const docUrl of [
				"https://developer.okta.com/docs",
				"https://developer.okta.com/help",
				"https://example.com/docs",
				"https://example.com/help",
			]) {
				assert.equal(
					detectLoginWall({
						command: "snapshot",
						data: {
							origin: docUrl,
							snapshot:
								'- heading "Sign in" [level=1]\n- textbox "Password" [ref=e1]\n- button "Sign in" [ref=e2]',
						},
						ok: true,
						text: "docs",
					}),
					undefined,
					`Expected doc root ${docUrl} not to trigger login wall`,
				);
			}

			// D2-16: localhost bare hosts and parseArgv commandIndex / -- handling with preceding flags.
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "localhost:3000/dashboard"],
					data: {
						url: "https://accounts.google.com/v3/signin",
						title: "Sign in",
					},
					ok: true,
					text: "Sign in",
				}),
				{ url: "http://localhost:3000/dashboard" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: [
						"--session",
						"open",
						"--restore",
						"app.prod",
						"open",
						"https://real.example.com/workspace",
					],
					data: {
						url: "https://accounts.google.com/v3/signin",
						title: "Sign in",
					},
					ok: true,
					text: "Sign in",
				}),
				{ url: "https://real.example.com/workspace" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "--", "localhost:3000"],
					data: {
						url: "https://accounts.google.com/v3/signin",
						title: "Sign in",
					},
					ok: true,
					text: "Sign in",
				}),
				{ url: "http://localhost:3000" },
			);

			// D2-17: tab list/keep non-navigating, tab new extracts target URL, --omit-command fallback,
			// failed nav does not wipe settled IdP state, and plain-string get url step results.
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://linear.app/workos/issue/77"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
						},
						{ command: ["tab", "list"], success: true, result: { tabs: [{ id: "t1" }] } },
						{ command: ["tab", "keep", "t1"], success: true, result: { kept: true } },
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://linear.app/workos/issue/77" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["tab", "new", "https://linear.app/workos/issue/88"],
							success: true,
							result: {
								url: "https://accounts.google.com/v3/signin",
								title: "Sign in",
								targetId: "T3",
							},
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://linear.app/workos/issue/88" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					rawArgs: [
						"batch",
						"--omit-command",
						"open https://linear.app/workos/issue/99",
						"tab list",
						"snapshot -i",
					],
					data: [
						{
							index: 0,
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
						},
						{ index: 1, success: true, result: { tabs: [{ id: "t1" }] } },
						{
							index: 2,
							success: true,
							result: {
								snapshot:
									'- heading "Sign in" [level=1]\n- textbox "Email" [ref=e1]\n- button "Next" [ref=e2]',
							},
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://linear.app/workos/issue/99" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["open", "https://linear.app/workos/issue/100"],
							success: true,
							result: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
						},
						{ command: ["reload"], success: false, error: "Navigation aborted" },
						{ command: ["tab", "switch", "missing"], success: false, error: "Tab not found" },
					],
					ok: true,
					text: "partial",
				}),
				{ url: "https://linear.app/workos/issue/100" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "batch",
					data: [
						{
							command: ["get", "url"],
							success: true,
							result:
								"https://accounts.google.com/v3/signin?continue=https%3A%2F%2Fapp.example.com",
						},
					],
					ok: true,
					text: "ok",
				}),
				{ url: "https://accounts.google.com" },
			);

			// D2-18: top-level tab new/switch inspected, tab list/keep ignored, ok:false + settled fallback.
			assert.deepEqual(
				detectLoginWall({
					command: "tab",
					subcommand: "new",
					rawArgs: ["tab", "new", "https://linear.app/workos/issue/200"],
					data: { url: "https://accounts.google.com/v3/signin", targetId: "T4" },
					ok: true,
					text: "ok",
				}),
				{ url: "https://linear.app/workos/issue/200" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "tab",
					subcommand: "switch",
					rawArgs: ["tab", "switch", "t2"],
					data: { url: "https://accounts.google.com/v3/signin", targetId: "T2" },
					ok: true,
					text: "ok",
				}),
				{ url: "https://accounts.google.com" },
			);
			for (const ignoredSubcommand of ["list", "keep"]) {
				assert.equal(
					detectLoginWall({
						command: "tab",
						subcommand: ignoredSubcommand,
						data: { url: "https://accounts.google.com/v3/signin" },
						ok: true,
						text: "ok",
					}),
					undefined,
				);
			}
			assert.deepEqual(
				detectLoginWall({
					command: "open",
					rawArgs: ["open", "https://api.example.com/private?secret=1"],
					data: { url: "https://api.example.com/private?secret=1", title: "Error" },
					ok: false,
					text: "401 Unauthorized: authentication required",
				}),
				{ url: "https://api.example.com/private" },
			);
			assert.deepEqual(
				detectLoginWall({
					command: "get",
					subcommand: "title",
					data: { url: "https://api.example.com/me", title: "Error" },
					ok: false,
					text: "401 Unauthorized: authentication required",
				}),
				{ url: "https://api.example.com/me" },
			);

			// D2-19: Multi-backtick inline code spans for profile names containing backticks.
			const singleBacktick = appendLoginWallHint("Sign in", {
				surface: "coding-agent",
				command: "open",
				rawArgs: ["open", "https://linear.app/workos"],
				data: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
				ok: true,
				profile: "foo`bar",
			});
			assert.ok(
				singleBacktick.includes("``/browser-auth https://linear.app/workos --profile foo`bar``"),
				`Unexpected single-backtick hint: ${singleBacktick}`,
			);
			const edgeBacktick = appendLoginWallHint("Sign in", {
				surface: "coding-agent",
				command: "open",
				rawArgs: ["open", "https://linear.app/workos"],
				data: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
				ok: true,
				profile: "`work`",
			});
			assert.ok(
				edgeBacktick.includes("`` /browser-auth https://linear.app/workos --profile `work` ``"),
				`Unexpected edge-backtick hint: ${edgeBacktick}`,
			);
			const doubleBacktick = appendLoginWallHint("Sign in", {
				surface: "coding-agent",
				command: "open",
				rawArgs: ["open", "https://linear.app/workos"],
				data: { url: "https://accounts.google.com/v3/signin", title: "Sign in" },
				ok: true,
				profile: "a``b",
			});
			assert.ok(
				doubleBacktick.includes("```/browser-auth https://linear.app/workos --profile a``b```"),
				`Unexpected double-backtick hint: ${doubleBacktick}`,
			);
		},
	);
});
