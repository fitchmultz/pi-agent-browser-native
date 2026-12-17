import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { parseArgv } from "../../extensions/agent-browser/lib/argv.js";
import {
	buildRootSessionName,
	planSessionRoute,
} from "../../extensions/agent-browser/lib/session.js";
import {
	redactArgv,
	redactText,
	redactUrl,
	redactValue,
} from "../../extensions/agent-browser/lib/redact.js";
import { expectRecord } from "../helpers.js";

nodeDescribe("parseArgv", () => {
	nodeIt("accepts shell-like literal characters without rewriting", () => {
		const parsed = parseArgv(["fill", "#field", "|"]);
		assert.equal(parsed.command, "fill");
		assert.equal(parsed.subcommand, "#field");
		assert.equal(parsed.bypassesSharedHost, false);
		assert.equal(parsed.isInspection, false);
	});

	nodeIt("stops flag scanning at -- so operand flags stay literal", () => {
		const parsed = parseArgv(["open", "--", "--draft"]);
		assert.equal(parsed.command, "open");
		assert.equal(parsed.subcommand, "--draft");
		assert.equal(parsed.bypassesSharedHost, false);
	});

	nodeIt("keeps native observation, scrolling and session options separate from commands", () => {
		for (const flags of [
			["--observe", "false"],
			["--observe=true"],
			["--smooth-scrolling", "true"],
			["--max-sessions", "2"],
		]) {
			const parsed = parseArgv([...flags, "screenshot", "out.png"]);
			assert.equal(parsed.screenshotPath, "out.png");
			assert.equal(parsed.bypassesSharedHost, false);
			assert.ok(parseArgv([...flags, "close"]).isClose);
		}
	});

	nodeIt("routes WebDriver connections directly and redacts both capability forms", () => {
		const capabilities = '{"browserName":"firefox","vendor:options":{"key":"private"}}';
		for (const flags of [["--capabilities", capabilities], [`--capabilities=${capabilities}`]]) {
			const args = [...flags, "connect", "http://localhost:4444"];
			const parsed = parseArgv(args);
			assert.equal(parsed.command, "connect");
			assert.ok(parsed.bypassesSharedHost);
			assert.doesNotMatch(redactArgv(args).join(" "), /private/u);
		}
	});

	nodeIt("treats wait --state as a wait predicate rather than launch storage state", () => {
		const parsed = parseArgv(["wait", "#btn", "--state", "visible"]);
		assert.equal(parsed.command, "wait");
		assert.equal(parsed.bypassesSharedHost, false);
	});

	nodeIt("bypasses shared host and profile defaults for conflicting launch flags", () => {
		for (const args of [
			["--state", "auth.json", "open", "https://example.com"],
			["--allowed-domains", "example.com", "open", "https://example.com"],
			["--profile", "/tmp/custom", "open", "https://example.com"],
			["--cdp", "9222", "get", "url"],
			["--auto-connect", "get", "url"],
			["--engine", "firefox", "open", "https://example.com"],
			["--session", "custom-sess", "open", "https://example.com"],
			["--relaunch", "get", "title"],
		]) {
			const parsed = parseArgv(args);
			assert.equal(parsed.bypassesSharedHost, true, `expected bypass for ${args.join(" ")}`);
		}
	});

	nodeIt("handles optional boolean values on --headed", () => {
		assert.equal(parseArgv(["--headed", "open", "https://example.com"]).explicitHeaded, true);
		assert.equal(
			parseArgv(["--headed", "false", "open", "https://example.com"]).explicitHeaded,
			false,
		);
		assert.equal(
			parseArgv(["--headed=false", "open", "https://example.com"]).explicitHeaded,
			false,
		);
	});

	nodeIt("handles optional boolean values on --background without bypassing shared host", () => {
		const enabled = parseArgv(["--background", "open", "https://example.com"]);
		assert.equal(enabled.explicitBackground, true);
		assert.equal(enabled.command, "open");
		assert.equal(enabled.bypassesSharedHost, false);

		const disabled = parseArgv(["--background", "false", "open", "https://example.com"]);
		assert.equal(disabled.explicitBackground, false);
		assert.equal(disabled.command, "open");
		assert.equal(disabled.bypassesSharedHost, false);

		const inlineDisabled = parseArgv(["--background=false", "tab", "new"]);
		assert.equal(inlineDisabled.explicitBackground, false);
		assert.equal(inlineDisabled.command, "tab");
		assert.equal(inlineDisabled.subcommand, "new");
	});

	nodeIt("classifies inspection, stateless local, and close commands", () => {
		assert.equal(parseArgv(["--version"]).isInspection, true);
		assert.equal(parseArgv(["open", "--help"]).isInspection, true);
		assert.equal(parseArgv(["skills", "list"]).isStatelessLocal, true);
		assert.equal(parseArgv(["session", "list"]).isStatelessLocal, true);
		assert.equal(parseArgv(["close"]).isClose, true);
		assert.equal(parseArgv(["close", "--all"]).isCloseAll, true);
	});

	nodeIt("reads explicit URLs without a shared browser and keeps active-tab reads attached", () => {
		const plan = (args: string[], rootSessionId = "read-fixture") =>
			planSessionRoute({
				parsed: parseArgv(args),
				config: { mode: "shared", idleTimeoutMs: 0 },
				rootSessionId,
			});
		const url = "https://example.com/docs";
		const readRoute = plan(["read", url]);
		assert.ok(readRoute.sessionName !== undefined);
		assert.equal(readRoute.sessionName, buildRootSessionName("read-fixture"));
		for (const args of [
			["read", url],
			["read", "--filter", "Overview", "--llms", "index", "example.com/docs"],
		]) {
			const route = plan(args);
			assert.equal(route.kind, "shared", args.join(" "));
			assert.equal(route.effectiveMode, "shared");
			assert.deepEqual(route.injectedFlags, ["--session", readRoute.sessionName]);
		}
		assert.notEqual(plan(["read", url], "other-root").sessionName, readRoute.sessionName);
		for (const args of [
			["read"],
			["read", "--filter", url],
			["read", "--llms", "full"],
			["read", "--require-md", "--timeout", "1000"],
		]) {
			assert.equal(plan(args).kind, "shared", args.join(" "));
		}
		const explicit = plan(["--session", "named", "read", url]);
		assert.equal(explicit.kind, "direct");
		assert.equal(explicit.sessionName, "named");
	});

	nodeIt("extracts screenshot output path around command options", () => {
		assert.equal(parseArgv(["screenshot", "shot.png"]).screenshotPath, "shot.png");
		assert.equal(
			parseArgv(["screenshot", "--full", "--selector", "#main", "out/page.png"]).screenshotPath,
			"out/page.png",
		);
		assert.equal(parseArgv(["screenshot", "--full"]).screenshotPath, undefined);
	});

	nodeIt(
		"extracts eval --timeout from the parsed eval command without matching earlier option values",
		() => {
			assert.equal(parseArgv(["eval", "--timeout", "90000", "1+1"]).evalTimeoutMs, 90_000);
			assert.equal(parseArgv(["eval", "-b", "--timeout=45000", "MSsx"]).evalTimeoutMs, 45_000);
			assert.equal(parseArgv(["eval", "--stdin", "--timeout", "75000"]).evalTimeoutMs, 75_000);
			assert.equal(
				parseArgv(["--session", "eval", "eval", "--timeout", "80000", "1+1"]).evalTimeoutMs,
				80_000,
			);
			assert.equal(
				parseArgv(["eval", "--json", "--timeout", "90000", "1+1"]).evalTimeoutMs,
				90_000,
			);
			assert.equal(
				parseArgv(["eval", "--json", "true", "--timeout", "90000", "1+1"]).evalTimeoutMs,
				90_000,
			);
			assert.equal(
				parseArgv(["eval", "--debug", "false", "--verbose", "true", "--timeout", "90000", "1+1"])
					.evalTimeoutMs,
				90_000,
			);
			assert.equal(
				parseArgv(["eval", "--session", "s1", "--timeout", "90000", "1+1"]).evalTimeoutMs,
				90_000,
			);
			assert.equal(
				parseArgv(["eval", "--headers", '{"X":"Y"}', "--timeout", "90000", "1+1"]).evalTimeoutMs,
				90_000,
			);
			assert.equal(
				parseArgv([
					"eval",
					"--max-output",
					"1000",
					"--action-policy",
					"allow",
					"--timeout",
					"90000",
					"1+1",
				]).evalTimeoutMs,
				90_000,
			);
			assert.equal(parseArgv(["eval", "--timeout", "90000", "1+1"]).subcommand, "1+1");
			assert.equal(
				parseArgv(["--session", "eval", "open", "--timeout", "80000"]).evalTimeoutMs,
				undefined,
			);
			assert.equal(parseArgv(["eval", "--", "--timeout", "80000"]).evalTimeoutMs, undefined);
			assert.equal(parseArgv(["eval", "--timeout", "0", "1+1"]).evalTimeoutMs, undefined);
		},
	);
});

nodeDescribe("redaction", () => {
	nodeIt("redacts sensitive URL query params and userinfo", () => {
		const url = redactUrl("https://alice:hunter2@example.com/cb?code=secret123&page=2&token=abc");
		assert.ok(!url.includes("hunter2"));
		assert.ok(!url.includes("secret123"));
		assert.ok(!url.includes("token=abc"));
		assert.ok(url.includes("page=2"));
	});

	nodeIt(
		"redacts bearer tokens, cookie values, and sensitive argv values while keeping ordinary fields",
		() => {
			const text = redactText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
			assert.ok(!text.includes("eyJhbGci"));

			const data = expectRecord(
				redactValue({
					title: "Dashboard",
					session: "pi-root-abc",
					cookies: [{ name: "sid", value: "top-secret-cookie", domain: "example.com" }],
					password: "my-password",
				}),
				"redacted value",
			);
			assert.equal(data.title, "Dashboard");
			assert.equal(data.session, "pi-root-abc");
			assert.equal(data.password, "[REDACTED]");
			assert.deepEqual(data.cookies, [{ name: "sid", value: "[REDACTED]", domain: "example.com" }]);

			const argv = redactArgv(["cookies", "set", "sid", "super-secret", "--password", "pw123"]);
			assert.deepEqual(argv, ["cookies", "set", "sid", "[REDACTED]", "--password", "[REDACTED]"]);
		},
	);

	nodeIt("recursively redacts non-value sensitive fields inside cookies entries", () => {
		const redacted = expectRecord(
			redactValue({
				cookies: [
					{
						name: "session_id",
						value: "raw-cookie-val",
						token: "secret-cookie-token",
						url: "https://example.com/cb?access_token=tok123&ok=1",
						domain: "example.com",
					},
				],
			}),
			"redacted cookies container",
		);
		assert.deepEqual(redacted.cookies, [
			{
				name: "session_id",
				value: "[REDACTED]",
				token: "[REDACTED]",
				url: "https://example.com/cb?access_token=%5BREDACTED%5D&ok=1",
				domain: "example.com",
			},
		]);
	});
});

nodeDescribe("parseArgv real agent-browser CLI syntax parity", () => {
	nodeIt(
		"handles optional --restore value, rejects unsupported = flags, and parses --json false",
		() => {
			// --restore takes an optional value in flags.rs: never consume a top-level command as its value.
			const bareRestoreOpen = parseArgv(["--restore", "open", "https://example.com"]);
			assert.equal(bareRestoreOpen.command, "open");
			assert.equal(bareRestoreOpen.bypassesSharedHost, true);
			assert.equal(parseArgv(["--restore", "close"]).isClose, true);
			assert.equal(parseArgv(["--restore", "screenshot", "out.png"]).screenshotPath, "out.png");
			assert.equal(
				parseArgv(["--restore", "eval", "--timeout", "90000", "1+1"]).evalTimeoutMs,
				90_000,
			);
			// Named restore key before the command IS consumed, and --restore=<key> works.
			assert.equal(parseArgv(["--restore", "work", "open", "https://example.com"]).command, "open");
			assert.equal(parseArgv(["--restore=work", "open", "https://example.com"]).command, "open");
			assert.equal(
				parseArgv(["--restore=work", "open", "https://example.com"]).bypassesSharedHost,
				true,
			);

			// Real agent-browser only accepts = on --restore= and --background= (and eval --timeout=);
			// --headed=false / --json=true are rejected by upstream as unknown commands, so treat as positional.
			const badHeaded = parseArgv(["--headed=false", "open", "https://a.com"]);
			assert.equal(badHeaded.command, "--headed=false");
			assert.equal(badHeaded.explicitHeaded, false);
			const badJson = parseArgv(["--json=true", "open", "https://a.com"]);
			assert.equal(badJson.command, "--json=true");
			assert.equal(badJson.explicitJson, undefined);
			const badCdp = parseArgv(["--cdp=9222", "open", "https://a.com"]);
			assert.equal(badCdp.command, "--cdp=9222");
			assert.equal(badCdp.bypassesSharedHost, false);

			// --background=true|false and space-separated --json true|false work.
			assert.equal(
				parseArgv(["--background=false", "open", "https://a.com"]).explicitBackground,
				false,
			);
			assert.equal(
				parseArgv(["--background=true", "open", "https://a.com"]).explicitBackground,
				true,
			);
			assert.equal(parseArgv(["--json", "false", "open", "https://a.com"]).explicitJson, false);
			assert.equal(parseArgv(["--json", "true", "open", "https://a.com"]).explicitJson, true);
			assert.equal(parseArgv(["--json", "open", "https://a.com"]).explicitJson, true);
			assert.equal(parseArgv(["open", "https://a.com"]).explicitJson, undefined);
			assert.equal(
				parseArgv(["--user-agent", "Mozilla/5.0", "open", "https://a.com"]).command,
				"open",
			);
		},
	);

	nodeIt("parses screenshot --annotate/--screenshot-dir and eval --timeout=<ms>", () => {
		assert.equal(
			parseArgv(["screenshot", "--annotate", "--full", "out.png"]).screenshotPath,
			"out.png",
		);
		assert.equal(
			parseArgv(["screenshot", "--screenshot-dir", "/tmp/shots"]).screenshotPath,
			undefined,
		);
		assert.equal(
			parseArgv(["screenshot", "--screenshot-dir", "/tmp/shots", "shot.png"]).screenshotPath,
			"shot.png",
		);
		assert.equal(parseArgv(["eval", "--timeout=15000", "1+1"]).evalTimeoutMs, 15_000);
		assert.equal(parseArgv(["eval", "--timeout=nope", "1+1"]).evalTimeoutMs, undefined);
	});

	nodeIt(
		"isolates security and daemon-startup bypass flags into pi-bypass-* sessions without tainting pi-root-*",
		() => {
			const rootSessionId = "root-session-isolation";
			const rootSession = buildRootSessionName(rootSessionId);
			const sharedConfig = { mode: "shared" as const, idleTimeoutMs: 0 };
			const plan = (args: readonly string[]) =>
				planSessionRoute({
					parsed: parseArgv(args),
					config: sharedConfig,
					rootSessionId,
				});

			const bypassCases: readonly (readonly string[])[] = [
				["--ignore-https-errors", "open", "https://self-signed.example"],
				["--proxy", "http://127.0.0.1:8080", "open", "https://example.com"],
				["--proxy-bypass", "localhost", "open", "https://example.com"],
				["--allowed-domains", "example.com", "open", "https://example.com"],
				["--allow-file-access", "open", "file:///tmp/index.html"],
				["--ca-cert", "/tmp/ca.pem", "open", "https://example.com"],
				["--cdp", "9222", "get", "url"],
				["--cdp-headers", '{"Authorization":"Bearer x"}', "get", "url"],
				["--auto-connect", "get", "url"],
				["--no-auto-connect", "open", "https://example.com"],
				["--profile", "/tmp/custom-prof", "open", "https://example.com"],
				["--state", "/tmp/state.json", "open", "https://example.com"],
				["--session-name", "persisted-auth", "open", "https://example.com"],
				["--namespace", "custom-ns", "open", "https://example.com"],
				["--config", "/tmp/ab.json", "open", "https://example.com"],
				["--extension", "/tmp/ext", "open", "https://example.com"],
				["--args", "--disable-web-security", "open", "https://example.com"],
				["--user-agent", "CustomUA/1.0", "open", "https://example.com"],
				["--executable-path", "/tmp/chrome", "open", "https://example.com"],
				["--engine", "firefox", "open", "https://example.com"],
				["--provider", "browserbase", "open", "https://example.com"],
				["-p", "browserbase", "open", "https://example.com"],
				["--device", "iPhone 15", "open", "https://example.com"],
				["--headed", "open", "https://example.com"],
				["--init-script", "/tmp/init.js", "open", "https://example.com"],
				["--enable", "webmcp", "open", "https://example.com"],
				["--capture", "/tmp/net.har", "open", "https://example.com"],
				["--webgpu", "open", "https://example.com"],
				["--no-webmcp", "open", "https://example.com"],
				["--restore", "saved-key", "open", "https://example.com"],
				["--relaunch", "open", "https://example.com"],
				["connect", "9222"],
			];

			for (const args of bypassCases) {
				const route = plan(args);
				assert.equal(route.kind, "direct", `expected direct route for ${args.join(" ")}`);
				assert.equal(route.effectiveMode, "bypass", `expected bypass mode for ${args.join(" ")}`);
				assert.notEqual(
					route.sessionName,
					rootSession,
					`bypass flags must never reuse ${rootSession}: ${args.join(" ")}`,
				);
				assert.match(
					route.sessionName ?? "",
					/^pi-bypass-[0-9a-f]{8}-[0-9a-f]{12}$/u,
					`expected isolated pi-bypass session for ${args.join(" ")}`,
				);
			}

			// Distinct security/routing flags get distinct bypass sessions so one bypass daemon cannot taint another.
			const routeHttps = plan(["--ignore-https-errors", "open", "https://a.example"]);
			const routeProxy = plan(["--proxy", "http://127.0.0.1:8080", "open", "https://a.example"]);
			const routeHttpsFollowup = plan(["--ignore-https-errors", "--relaunch", "get", "url"]);
			assert.notEqual(routeHttps.sessionName, routeProxy.sessionName);
			assert.equal(
				routeHttps.sessionName,
				routeHttpsFollowup.sessionName,
				"repeating the same bypass flag (even with --relaunch) reuses its dedicated bypass session",
			);

			// Default shared call still uses pi-root-* untouched, and explicit --session stays verbatim.
			const normalShared = plan(["get", "url"]);
			assert.equal(normalShared.kind, "shared");
			assert.equal(normalShared.sessionName, rootSession);

			// Per-command / in-place session settings apply to the attached shared session rather than detaching.
			const inPlaceSharedCases: readonly (readonly string[])[] = [
				["--action-policy", "/tmp/policy.json", "get", "url"],
				["--confirm-actions", "click", "get", "url"],
				["--confirm-interactive", "get", "url"],
				["--no-pin-tab", "get", "url"],
				["--no-ca-cert", "get", "url"],
				["--idle-timeout", "5000", "get", "url"],
				["--restore-save", "always", "get", "url"],
				["--restore-check-url", "https://example.com/*", "get", "url"],
				["--restore-check-text", "Signed in", "get", "url"],
				["--restore-check-selector", "#app", "get", "url"],
				["--restore-check-fn", "Boolean(window.app)", "get", "url"],
			];
			for (const args of inPlaceSharedCases) {
				const route = plan(args);
				assert.equal(route.kind, "shared", `expected shared route for ${args.join(" ")}`);
				assert.equal(route.sessionName, rootSession, `expected root session for ${args.join(" ")}`);
			}

			const explicitSess = plan([
				"--session",
				"custom-sec",
				"--ignore-https-errors",
				"open",
				"https://a.example",
			]);
			assert.equal(explicitSess.sessionName, "custom-sec");
			assert.deepEqual(explicitSess.injectedFlags, []);
		},
	);
});
