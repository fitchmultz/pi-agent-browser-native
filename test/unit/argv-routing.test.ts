import assert from "node:assert/strict";
import { it } from "node:test";
import { planSessionRoute } from "../../extensions/agent-browser/lib/session.js";
import { parseArgv } from "../../src/portable/argv.js";

function plan(args: readonly string[], rootSessionId = "fixture-root") {
	return planSessionRoute({
		parsed: parseArgv(args),
		config: { mode: "shared", idleTimeoutMs: 0 },
		rootSessionId,
	});
}

await it("isolates security and daemon launch flags from the shared session", () => {
	const shared = plan(["get", "url"]);
	assert.equal(shared.kind, "shared");
	assert.notEqual(shared.sessionName, undefined);
	for (const args of [
		["--ignore-https-errors"],
		["--proxy", "http://127.0.0.1:8080"],
		["--proxy-bypass", "localhost"],
		["--allowed-domains", "example.com"],
		["--allow-file-access"],
		["--ca-cert", "/tmp/ca.pem"],
		["--cdp", "9222"],
		["--cdp-headers", '{"Authorization":"Bearer secret"}'],
		["--auto-connect"],
		["--no-auto-connect"],
		["--profile", "/tmp/custom"],
		["--state", "/tmp/state.json"],
		["--session-name", "saved"],
		["--namespace", "custom"],
		["--config", "/tmp/ab.json"],
		["--extension", "/tmp/ext"],
		["--args", "--disable-web-security"],
		["--user-agent", "CustomUA/1.0"],
		["--executable-path", "/tmp/chrome"],
		["--engine", "firefox"],
		["--provider", "browserbase"],
		["-p", "browserbase"],
		["--device", "iPhone 15"],
		["--headed"],
		["--init-script", "/tmp/init.js"],
		["--enable", "webmcp"],
		["--capture", "/tmp/net.har"],
		["--webgpu"],
		["--no-webmcp"],
		["--restore", "saved"],
		["--relaunch"],
	]) {
		const route = plan([...args, "get", "url"]);
		assert.equal(route.effectiveMode, "bypass", args.join(" "));
		assert.notEqual(route.sessionName, undefined, args.join(" "));
		assert.notEqual(route.sessionName, shared.sessionName, args.join(" "));
	}
	assert.equal(plan(["connect", "9222"]).kind, "direct");
	const https = plan(["--ignore-https-errors", "get", "url"]);
	assert.notEqual(
		https.sessionName,
		plan(["--proxy", "http://127.0.0.1:8080", "get", "url"]).sessionName,
	);
	assert.equal(
		https.sessionName,
		plan(["--ignore-https-errors", "--relaunch", "get", "title"]).sessionName,
	);
});

await it("keeps in-place options and reads on the root session, unless a session is explicitly named", () => {
	const shared = plan(["get", "url"]);
	for (const args of [
		["--action-policy", "/tmp/policy.json", "get", "url"],
		["--confirm-actions", "click", "get", "url"],
		["--confirm-interactive", "get", "url"],
		["--no-pin-tab", "get", "url"],
		["--no-ca-cert", "get", "url"],
		["--idle-timeout", "5000", "get", "url"],
		["--restore-save", "always", "get", "url"],
		["--restore-check-url", "https://example.com/*", "get", "url"],
		["--restore-check-text", "Signed in", "get", "url"],
		["--restore-check-fn", "Boolean(window.app)", "get", "url"],
		["read", "example.com/docs"],
		["read", "--filter", "Overview"],
	]) {
		const route = plan(args);
		assert.equal(route.kind, "shared", args.join(" "));
		assert.equal(route.sessionName, shared.sessionName, args.join(" "));
	}
	assert.notEqual(
		plan(["read", "example.com/docs"], "another-root").sessionName,
		shared.sessionName,
	);
	const named = plan(["--session", "named", "--ignore-https-errors", "read", "example.com/docs"]);
	assert.equal(named.kind, "direct");
	assert.equal(named.sessionName, "named");
	assert.deepEqual(named.injectedFlags, []);
});

await it("distinguishes plugin install capabilities and wait predicates from launch options", () => {
	assert.equal(
		parseArgv(["plugin", "add", "my-plugin", "--capabilities", "credential.read"])
			.bypassesSharedHost,
		false,
	);
	assert.equal(
		parseArgv(["plugins", "install", "my-plugin", "--capabilities=credential.read"])
			.bypassesSharedHost,
		false,
	);
	assert.equal(
		parseArgv(["--capabilities={}", "plugin", "add", "my-plugin"]).bypassSignature,
		"capabilities={}",
	);
	assert.equal(
		parseArgv(["plugins", "run", "my-plugin", "--capabilities", "{}"]).bypassSignature,
		"capabilities={}",
	);
	assert.equal(parseArgv(["wait", "#btn", "--state", "visible"]).bypassesSharedHost, false);
});

await it("ignores missing bypass operands without clearing a valid value", () => {
	for (const flag of [
		"--cdp",
		"--namespace",
		"--config",
		"--engine",
		"--session",
		"--enable",
		"-p",
	]) {
		assert.equal(parseArgv(["get", "title", flag]).bypassesSharedHost, false, flag);
	}
	assert.equal(parseArgv(["--cdp", "9222", "get", "title", "--cdp"]).bypassSignature, "cdp=9222");
});

await it("uses the final scalar value and canonically orders additive bypass flags", () => {
	const parsed = parseArgv([
		"--engine",
		"firefox",
		"--engine",
		"WebKit",
		"--namespace",
		"old",
		"--namespace",
		"new",
		"--config",
		"old.json",
		"--config",
		"new.json",
		"--cdp-headers",
		"old",
		"--cdp-headers=new",
		"--extension",
		"é",
		"--extension",
		"Z",
		"--extension",
		"a",
		"--extension",
		"a",
		"--enable",
		"webmcp",
		"--enable",
		"poppy",
		"--init-script",
		"old.js",
		"--init-script",
		"new.js",
		"get",
		"title",
	]);
	assert.equal(parsed.configPath, "new.json");
	assert.equal(parsed.namespace, "new");
	assert.deepEqual(parsed.bypassSignature?.split("\0"), [
		"cdp-headers=new",
		"config=new.json",
		"enable=poppy",
		"enable=webmcp",
		"engine=webkit",
		"extension=Z",
		"extension=a",
		"extension=a",
		"extension=é",
		"init-script=new.js",
		"init-script=old.js",
		"namespace=new",
	]);
});

await it("honors overrides and distinguishes disabling a switch from opting out of auto-connect", () => {
	for (const [flags, signature] of [
		[["--engine", "firefox", "--engine", "Chromium"], undefined],
		[["--no-auto-connect", "--auto-connect"], "auto-connect=true"],
		[["--auto-connect", "--no-auto-connect"], "no-auto-connect=true"],
		[["--no-auto-connect", "--auto-connect", "false"], "auto-connect=false"],
		[["--auto-connect", "--no-auto-connect", "false"], "auto-connect=true"],
		[["--restore=old", "--restore=new"], "restore=new"],
		[["--relaunch", "--relaunch", "false"], undefined],
	] as const) {
		const parsed = parseArgv([...flags, "get", "title"]);
		assert.equal(parsed.bypassSignature, signature, flags.join(" "));
		assert.equal(parsed.bypassesSharedHost, signature !== undefined, flags.join(" "));
	}
});

await it("preserves a following command when --restore has no key", () => {
	assert.equal(parseArgv(["--restore", "close"]).isClose, true);
	assert.equal(parseArgv(["--restore", "bringtofront"]).command, "bringtofront");
	assert.equal(parseArgv(["--restore", "work", "open"]).bypassSignature, "restore=work");
});
