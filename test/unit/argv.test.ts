import assert from "node:assert/strict";
import { it } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";

await it("parses literal operands after the flag terminator", () => {
	const parsed = parseArgv(["open", "--", "--draft"]);
	assert.equal(parsed.command, "open");
	assert.equal(parsed.subcommand, "--draft");
	assert.equal(parsed.bypassesSharedHost, false);
});

await it("consumes global flag operands without losing the command", () => {
	for (const flags of [
		["--observe", "false"],
		["--observe=true"],
		["--smooth-scrolling", "true"],
		["--max-sessions", "2"],
	]) {
		const parsed = parseArgv([...flags, "screenshot", "out.png"]);
		assert.equal(parsed.screenshotPath, "out.png", flags.join(" "));
		assert.equal(parsed.bypassesSharedHost, false, flags.join(" "));
	}
	assert.equal(parseArgv(["--user-agent", "Mozilla/5.0", "open"]).command, "open");
});

await it("recognizes bare and explicit boolean global options", () => {
	assert.equal(parseArgv(["--headed", "open"]).explicitHeaded, true);
	assert.equal(parseArgv(["--headed", "false", "open"]).explicitHeaded, false);
	assert.equal(parseArgv(["open"]).explicitJson, undefined);
	assert.equal(parseArgv(["--json", "open"]).explicitJson, true);
	assert.equal(parseArgv(["--json", "false", "open"]).explicitJson, false);
	assert.equal(parseArgv(["--background", "open"]).explicitBackground, true);
	for (const flags of [["--background=false"], ["--background", "false"]]) {
		const parsed = parseArgv([...flags, "tab", "new"]);
		assert.equal(parsed.explicitBackground, false);
		assert.equal(parsed.command, "tab");
		assert.equal(parsed.bypassesSharedHost, false);
	}
});

await it("leaves unsupported inline global options as raw commands", () => {
	for (const flag of ["--headed=false", "--json=true", "--cdp=9222", "--timeout=9000"]) {
		const parsed = parseArgv([flag, "read", "example.com"]);
		assert.equal(parsed.command, flag);
		assert.equal(parsed.bypassesSharedHost, false);
		assert.equal(parsed.evalTimeoutMs, undefined);
	}
});

await it("recognizes inspection and close, with --all only applying after a close command", () => {
	assert.equal(parseArgv(["--version"]).isInspection, true);
	assert.equal(parseArgv(["open", "--help"]).isInspection, true);
	for (const command of ["close", "quit", "exit"]) {
		assert.equal(parseArgv([command]).isClose, true, command);
		assert.equal(parseArgv([command, "--all"]).isCloseAll, true, command);
	}
	assert.equal(parseArgv(["--all", "close"]).isCloseAll, false);
	assert.equal(parseArgv(["close", "--", "--all"]).isCloseAll, false);
});

await it("distinguishes stateless management commands, attached operations, and replay safety", () => {
	for (const [args, readOnly, stateless] of [
		[["tab", "list"], true, false],
		[["tab", "new"], false, false],
		[["cookies"], true, false],
		[["cookies", "set"], false, false],
		[["state", "show"], true, true],
		[["state", "load"], false, false],
		[["state", "clear"], false, true],
		[["auth", "save"], false, true],
		[["auth", "login"], false, false],
		[["session", "id"], true, true],
		[["session", "info"], true, false],
		[["session", "clear"], false, false],
	] as const) {
		const parsed = parseArgv(args);
		assert.deepEqual(
			[parsed.isReadOnly, parsed.isStatelessLocal],
			[readOnly, stateless],
			args.join(" "),
		);
	}
	for (const args of [
		["skills", "list"],
		["plugins"],
		["dashboard", "stop"],
		["doctor"],
		["mcp"],
	]) {
		assert.equal(parseArgv(args).isStatelessLocal, true, args.join(" "));
	}
});

await it("detects an explicit read URL only after consuming the command's own operands", () => {
	for (const args of [
		["read"],
		["read", " \t"],
		["read", "--llms", "index", "--filter", "Overview"],
	]) {
		assert.equal(parseArgv(args).readsExplicitUrl, false, JSON.stringify(args));
	}
	assert.equal(
		parseArgv(["read", "--filter", "Overview", "example.com/docs"]).readsExplicitUrl,
		true,
	);
	assert.equal(parseArgv(["--filter", "get", "title"]).command, "get");
	assert.equal(parseArgv(["get", "--selector", "title"]).subcommand, "title");
});

await it("finds screenshot paths without confusing selectors or option operands for files", () => {
	for (const [args, expected] of [
		[["--annotate", "--selector", "#main", "out/page.png"], "out/page.png"],
		[["--threshold", "0.5", "#main", "out.png"], "out.png"],
		[["--threshold", "0.5", "out.png"], "out.png"],
		[["--screenshot-dir", "/tmp/shots"], undefined],
		[["--screenshot-dir", "/tmp/shots", "shot.png"], "shot.png"],
		[["-s", "#main", "out.png"], "out.png"],
	] as const) {
		assert.equal(parseArgv(["screenshot", ...args]).screenshotPath, expected, args.join(" "));
	}
	for (const path of [
		"out.webp",
		"~/out.png",
		"/tmp/out.png",
		"shots/out.png",
		"C:\\shots\\out.png",
		"shots\\out.png",
		"\\\\server\\share\\shot.png",
	]) {
		assert.equal(parseArgv(["screenshot", path]).screenshotPath, path);
	}
	for (const selector of [
		".card/part",
		"#main/part",
		"[data-x]",
		"@e3",
		"\\\\onlyhost",
		"div\\:hover",
	]) {
		assert.equal(parseArgv(["screenshot", selector]).screenshotPath, undefined, selector);
	}
});

await it("keeps attached short options within their command and recognizes following global flags", () => {
	const parsed = parseArgv(["screenshot", "-s#p", "--provider", "browserbase", "out.png"]);
	assert.equal(parsed.isInspection, false);
	assert.equal(parsed.bypassSignature, "provider=browserbase");
	assert.equal(parsed.screenshotPath, "out.png");
	assert.equal(parsed.subcommand, "out.png");
	const session = parseArgv(["screenshot", "-s#hero", "--session", "-s#named", "out.png"]);
	assert.equal(session.explicitSession, "-s#named");
	assert.equal(session.screenshotPath, "out.png");
	assert.equal(
		parseArgv(["screenshot", "--selector", "-s#p", "out.png"]).bypassesSharedHost,
		false,
	);
	assert.equal(
		parseArgv(["screenshot", "-s#hero", "--", "-s#panel", "out.png"]).subcommand,
		"-s#panel",
	);
	assert.equal(parseArgv(["diff", "snapshot", "-s#hero"]).isInspection, false);
	assert.equal(parseArgv(["snapshot", "-d3h", "-d3p"]).isInspection, false);
	assert.equal(parseArgv(["snapshot", "-d3", "-h"]).isInspection, true);
	assert.equal(parseArgv(["open", "-s", "https://example.com"]).subcommand, "https://example.com");
});

await it("treats snapshot state updates as mutations, but leaves unsupported inline flags literal", () => {
	for (const flag of ["--delta", "--full"]) {
		const bare = parseArgv(["snapshot", "-s", "#main", flag]);
		assert.equal(bare.snapshotUpdatesDelta, true, flag);
		assert.equal(bare.isReadOnly, false, flag);
		const inline = parseArgv(["snapshot", `${flag}=true`]);
		assert.equal(inline.subcommand, `${flag}=true`);
		assert.equal(inline.isReadOnly, true, flag);
	}
});
