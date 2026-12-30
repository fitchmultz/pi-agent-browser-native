import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { parseArgv } from "../../src/portable/argv.js";
import {
	BOOLEAN_OPTIONS,
	GLOBAL_VALUE_OPTIONS,
	TOP_LEVEL_COMMANDS,
	VALUE_TAKING_OPTIONS,
	batchPositionalCommands,
	splitBatchCommand,
} from "../../src/portable/argv-tables.js";
import {
	buildRootSessionName,
	planSessionRoute,
} from "../../extensions/agent-browser/lib/session.js";
import {
	EXA_MAX_RESULTS,
	VALID_SEARCH_PROVIDERS,
	VALID_SEARCH_TYPES,
} from "../../src/portable/config-keys.js";
import { redactArgv, redactText, redactUrl, redactValue } from "../../src/portable/redact.js";
import {
	BROWSER_TOOL_PARAMETERS_SCHEMA,
	WEB_SEARCH_TOOL_PARAMETERS_SCHEMA,
	parseBrowserToolArgs,
	parseWebSearchToolArgs,
} from "../../src/portable/schemas.js";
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

	nodeIt("distinguishes plugin installation capabilities from global capabilities", () => {
		for (const command of ["plugin", "plugins"]) {
			for (const subcommand of ["add", "install"]) {
				for (const flags of [
					["--capabilities", "credential.read"],
					["--capabilities=credential.read"],
				]) {
					const parsed = parseArgv([command, subcommand, "my-plugin", ...flags]);
					assert.equal(parsed.bypassesSharedHost, false);
					assert.equal(parsed.bypassSignature, undefined);
				}
			}
		}
		assert.equal(
			parseArgv(["--capabilities={}", "plugin", "add", "my-plugin"]).bypassSignature,
			"capabilities={}",
		);
		assert.equal(
			parseArgv(["plugins", "run", "my-plugin", "--capabilities", "{}"]).bypassSignature,
			"capabilities={}",
		);
	});

	nodeIt("does not add bypass entries for string flags without an operand", () => {
		for (const flag of [
			"--cdp",
			"--namespace",
			"--config",
			"--engine",
			"--session",
			"--enable",
			"-p",
		]) {
			const parsed = parseArgv(["get", "title", flag]);
			assert.equal(parsed.bypassesSharedHost, false, flag);
			assert.equal(parsed.bypassSignature, undefined, flag);
		}
		assert.equal(parseArgv(["--cdp", "9222", "get", "title", "--cdp"]).bypassSignature, "cdp=9222");
	});

	nodeIt("uses the last scalar bypass value and retains additive values in code-unit order", () => {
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

	nodeIt("removes earlier bypasses when engines and routing switches are overridden", () => {
		for (const engine of ["chrome", "chromium", "Chromium"]) {
			const parsed = parseArgv(["--engine", "firefox", "--engine", engine, "get", "title"]);
			assert.equal(parsed.bypassesSharedHost, false, engine);
			assert.equal(parsed.bypassSignature, undefined, engine);
		}
		for (const [flags, signature] of [
			[["--no-auto-connect", "--auto-connect"], "auto-connect=true"],
			[["--auto-connect", "false", "--auto-connect"], "auto-connect=true"],
			[["--auto-connect", "--no-auto-connect"], "no-auto-connect=true"],
			[["--no-auto-connect", "--auto-connect", "false"], "auto-connect=false"],
			[["--auto-connect", "--no-auto-connect", "false"], "auto-connect=true"],
			[["--restore=old", "--restore=new"], "restore=new"],
			[["--relaunch", "--relaunch", "false"], undefined],
		] as const) {
			const parsed = parseArgv([...flags, "get", "title"]);
			assert.equal(parsed.bypassesSharedHost, signature !== undefined, flags.join(" "));
			assert.equal(parsed.bypassSignature, signature, flags.join(" "));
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
		const inline = parseArgv(["--headed", "--headed=false", "open", "https://example.com"]);
		assert.equal(inline.command, "--headed=false");
		assert.equal(inline.explicitHeaded, true);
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

	nodeIt(
		"treats --no-auto-connect false and --relaunch false as no-ops, but keeps --auto-connect false explicit",
		() => {
			for (const args of [
				["--no-auto-connect", "false", "open", "https://example.com"],
				["--relaunch", "false", "open", "https://example.com"],
			]) {
				const parsed = parseArgv(args);
				assert.equal(parsed.command, "open", args.join(" "));
				assert.equal(parsed.bypassesSharedHost, false, args.join(" "));
				assert.equal(parsed.bypassSignature, undefined, args.join(" "));
			}
			const explicitOff = parseArgv(["--auto-connect", "false", "open", "https://example.com"]);
			assert.equal(explicitOff.command, "open");
			assert.equal(explicitOff.bypassesSharedHost, true);
			assert.match(explicitOff.bypassSignature ?? "", /auto-connect=false/u);
		},
	);

	nodeIt("classifies inspection, stateless local, and close commands", () => {
		assert.equal(parseArgv(["--version"]).isInspection, true);
		assert.equal(parseArgv(["open", "--help"]).isInspection, true);
		assert.equal(parseArgv(["skills", "list"]).isStatelessLocal, true);
		assert.equal(parseArgv(["session", "list"]).isStatelessLocal, true);
		assert.equal(parseArgv(["session", "id"]).isStatelessLocal, true);
		for (const args of [
			["upgrade"],
			["doctor"],
			["dashboard", "stop"],
			["pip", "stop"],
			["profiles"],
			["plugin", "list"],
			["plugins"],
			["mcp"],
		]) {
			assert.equal(parseArgv(args).isStatelessLocal, true, args.join(" "));
		}
		for (const args of [["session"], ["session", "info"]]) {
			assert.equal(parseArgv(args).isStatelessLocal, false, args.join(" "));
		}
		for (const command of ["close", "quit", "exit"]) {
			assert.equal(parseArgv([command]).isClose, true, command);
			assert.equal(parseArgv([command, "--all"]).isCloseAll, true, command);
			assert.equal(parseArgv(["--all", command]).isCloseAll, false, command);
			assert.equal(parseArgv([command, "--", "--all"]).isCloseAll, false, command);
		}
		for (const command of ["bringtofront", "pip"]) {
			assert.equal(parseArgv(["--restore", command]).command, command);
		}
	});

	nodeIt("distinguishes read-only commands from stateless commands and mutations", () => {
		for (const [command, subcommand, readOnly, stateless] of [
			["tab", "list", true, false],
			["tab", "new", false, false],
			["cookies", "get", true, false],
			["cookies", "set", false, false],
			["cookies", "clear", false, false],
			["state", "list", true, true],
			["state", "show", true, true],
			["state", "load", false, false],
			["state", "clean", false, true],
			["state", "clear", false, true],
			["state", "rename", false, true],
			["auth", "list", true, true],
			["auth", "show", true, true],
			["auth", "save", false, true],
			["auth", "delete", false, true],
			["auth", "login", false, false],
			["session", "list", true, true],
			["session", "info", true, false],
			["session", "id", true, true],
			["session", "clear", false, false],
		] as const) {
			const parsed = parseArgv([command, subcommand]);
			assert.equal(parsed.isReadOnly, readOnly, `${command} ${subcommand}`);
			assert.equal(parsed.isStatelessLocal, stateless, `${command} ${subcommand}`);
		}
		assert.equal(parseArgv(["cookies"]).isReadOnly, true);
	});

	nodeIt("only reads an explicit URL when the operand is nonempty", () => {
		for (const args of [
			["read"],
			["read", ""],
			["read", " \t"],
			["read", "--filter", "Overview"],
		]) {
			assert.equal(parseArgv(args).readsExplicitUrl, false, JSON.stringify(args));
		}
		assert.equal(parseArgv(["read", "example.com"]).readsExplicitUrl, true);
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
		assert.equal(parseArgv(["screenshot", "#main", "out.png"]).screenshotPath, "out.png");
		assert.equal(
			parseArgv(["screenshot", "--threshold", "0.5", "#main", "out.png"]).screenshotPath,
			"out.png",
		);
		assert.equal(
			parseArgv(["screenshot", "--threshold", "0.5", "out.png"]).screenshotPath,
			"out.png",
		);
		for (const path of [
			"./out.png",
			"../out.png",
			"~/out.png",
			"/tmp/out.png",
			"shots/out.png",
			"out.webp",
			"C:\\shots\\out.png",
			"shots\\out.png",
			"\\\\server\\share\\shot.png",
		]) {
			assert.equal(parseArgv(["screenshot", path]).screenshotPath, path, path);
		}
		for (const selector of [
			"#main",
			".card",
			"[data-x]",
			"@e3",
			".card/part",
			"#main/part",
			"\\\\onlyhost",
			"div\\:hover",
		]) {
			assert.equal(parseArgv(["screenshot", selector]).screenshotPath, undefined, selector);
		}
		assert.equal(parseArgv(["screenshot", "--full"]).screenshotPath, undefined);
	});

	nodeIt("keeps attached screenshot selectors out of global short-option groups", () => {
		for (const selector of ["-s#hero", "-s#panel", "-s#p"]) {
			const parsed = parseArgv(["--json", "screenshot", selector, "out.png"]);
			assert.equal(parsed.isInspection, false, selector);
			assert.equal(parsed.bypassesSharedHost, false, selector);
			assert.equal(parsed.bypassSignature, undefined, selector);
			assert.equal(parsed.screenshotPath, "out.png", selector);
			assert.equal(parsed.subcommand, "out.png", selector);
		}
		const trailingProvider = parseArgv([
			"screenshot",
			"-s#p",
			"--provider",
			"browserbase",
			"out.png",
		]);
		assert.equal(trailingProvider.bypassSignature, "provider=browserbase");
		assert.equal(trailingProvider.screenshotPath, "out.png");
		const selectorOperand = parseArgv(["screenshot", "--selector", "-s#p", "out.png"]);
		assert.equal(selectorOperand.bypassesSharedHost, false);
		assert.equal(selectorOperand.screenshotPath, "out.png");
	});

	nodeIt("keeps attached short values scoped to their owning command", () => {
		const depth = parseArgv(["snapshot", "-d3", "-d3h", "-d3p", "--delta"]);
		assert.equal(depth.isInspection, false);
		assert.equal(depth.bypassesSharedHost, false);
		assert.equal(depth.snapshotUpdatesDelta, true);
		assert.equal(parseArgv(["snapshot", "-d3", "-h"]).isInspection, true);
		assert.equal(parseArgv(["diff", "snapshot", "-s#hero"]).isInspection, false);

		const open = parseArgv(["open", "-s", "https://example.com"]);
		assert.equal(open.command, "open");
		assert.equal(open.subcommand, "https://example.com");
		assert.equal(open.bypassesSharedHost, false);

		const literal = parseArgv(["screenshot", "-s#hero", "--", "-s#panel", "out.png"]);
		assert.equal(literal.subcommand, "-s#panel");
		assert.equal(literal.screenshotPath, "out.png");
		const session = parseArgv(["screenshot", "-s#hero", "--session", "-s#named", "out.png"]);
		assert.equal(session.explicitSession, "-s#named");
		assert.equal(session.screenshotPath, "out.png");
	});

	nodeIt("only consumes local option operands after their owning command", () => {
		for (const flag of ["--filter", "--llms", "--selector", "-s", "--threshold", "--timeout"]) {
			assert.equal(GLOBAL_VALUE_OPTIONS.has(flag), false, flag);
			assert.equal(VALUE_TAKING_OPTIONS.has(flag), true, flag);
			const leading = parseArgv([flag, "get", "title"]);
			assert.equal(leading.command, "get", flag);
			const foreign = parseArgv(["get", flag, "title"]);
			assert.equal(foreign.subcommand, "title", flag);
		}
		assert.equal(GLOBAL_VALUE_OPTIONS.has("--state"), true);
		assert.equal(GLOBAL_VALUE_OPTIONS.has("-p"), true);
		assert.equal(
			parseArgv(["read", "--llms", "index", "--filter", "Overview"]).subcommand,
			undefined,
		);
		assert.equal(parseArgv(["screenshot", "-s", "#main", "out.png"]).screenshotPath, "out.png");
		assert.equal(parseArgv(["snapshot", "-s", "#main", "--delta"]).snapshotUpdatesDelta, true);
	});

	nodeIt("leaves unsupported inline timeout and snapshot flags as raw operands", () => {
		const leading = parseArgv(["--timeout=9000", "read", "example.com"]);
		assert.equal(leading.command, "--timeout=9000");
		assert.equal(leading.evalTimeoutMs, undefined);
		for (const command of ["eval", "flow", "webmcp"]) {
			const parsed = parseArgv([command, "--timeout=9000", "arg"]);
			assert.equal(parsed.subcommand, "--timeout=9000", command);
			assert.equal(parsed.evalTimeoutMs, undefined, command);
		}
		for (const flag of ["--delta", "--full"]) {
			const inline = parseArgv(["snapshot", `${flag}=true`]);
			assert.equal(inline.subcommand, `${flag}=true`);
			assert.equal(inline.snapshotUpdatesDelta, false, flag);
			assert.equal(inline.isReadOnly, true, flag);
			const bare = parseArgv(["snapshot", flag]);
			assert.equal(bare.snapshotUpdatesDelta, true, flag);
			assert.equal(bare.isReadOnly, false, flag);
		}
	});

	nodeIt("does not treat upstream eval --timeout as a wrapper timeout", () => {
		for (const args of [
			["eval", "--timeout", "90000", "1+1"],
			["eval", "-b", "--timeout=45000", "MSsx"],
			["eval", "--stdin", "--timeout", "75000"],
			["--session", "eval", "eval", "--timeout", "80000", "1+1"],
			["eval", "--json", "true", "--timeout", "90000", "1+1"],
			["eval", "--session", "s1", "--timeout", "90000", "1+1"],
			["eval", "--", "--timeout", "80000"],
		]) {
			assert.equal(parseArgv(args).evalTimeoutMs, undefined, args.join(" "));
		}
		assert.equal(
			parseArgv(["--session", "eval", "open", "--timeout", "80000"]).evalTimeoutMs,
			undefined,
		);
	});

	nodeIt("aligns command execution timeout with wait duration and wait --timeout", () => {
		assert.equal(parseArgv(["wait", "90000"]).evalTimeoutMs, 90_000);
		assert.equal(parseArgv(["wait", "--timeout", "90000"]).evalTimeoutMs, 90_000);
		const inlineTimeout = parseArgv(["wait", "--timeout=45000", "1"]);
		assert.equal(inlineTimeout.evalTimeoutMs, undefined);
		assert.equal(inlineTimeout.unsupportedWaitTimeout, "--timeout=45000");
		assert.equal(
			parseArgv(["wait", "--url", "**/dashboard", "--timeout", "120000"]).evalTimeoutMs,
			120_000,
		);
		assert.equal(parseArgv(["wait", "90000", "--timeout", "30000"]).evalTimeoutMs, 90_000);
		assert.equal(parseArgv(["wait", "#btn", "--state", "visible"]).evalTimeoutMs, undefined);
		assert.equal(parseArgv(["wait", "0"]).evalTimeoutMs, undefined);
		assert.equal(parseArgv(["wait", "--json", "90000"]).evalTimeoutMs, 90_000);
	});

	nodeIt("keeps wait flags visible after a missing --state operand", () => {
		const fn = parseArgv(["wait", "--state", "--fn", "mutate()"]);
		assert.equal(fn.waitHasFn, true);
		assert.equal(fn.isReadOnly, false);
		const unsupported = parseArgv(["wait", "--state", "--timeout=90000"]);
		assert.equal(unsupported.unsupportedWaitTimeout, "--timeout=90000");
		assert.equal(
			parseArgv(["wait", "--state", "visible", "--timeout", "90000"]).evalTimeoutMs,
			90_000,
		);
	});

	nodeIt("ignores wait flags consumed by global options, but not after --", () => {
		for (const flags of [
			["--restore"],
			["--restore=--timeout=90000"],
			["--capabilities=--timeout=90000"],
			["--cdp-headers=--timeout=90000"],
			["--observe=--timeout=90000"],
			["--background=false"],
			["--background", "false"],
			["--headers", "--timeout=90000"],
			["--config", "--fn"],
		]) {
			const parsed = parseArgv(["wait", ...flags, "12"]);
			const label = flags.join(" ");
			assert.equal(parsed.waitHasFn, false, label);
			assert.equal(parsed.unsupportedWaitTimeout, undefined, label);
			assert.equal(parsed.evalTimeoutMs, 12, label);
		}
		const literal = parseArgv(["wait", "--", "--headers", "--timeout=90000"]);
		assert.equal(literal.unsupportedWaitTimeout, "--timeout=90000");
	});

	nodeIt("rejects individual wait overflows and caps cumulative batch waits", () => {
		const max = String(Number.MAX_SAFE_INTEGER);
		const overflow = String(Number.MAX_SAFE_INTEGER + 1);
		assert.equal(parseArgv(["wait", `+${max}`]).evalTimeoutMs, Number.MAX_SAFE_INTEGER);
		assert.equal(parseArgv(["wait", overflow]).evalTimeoutMs, undefined);
		assert.equal(parseArgv(["wait", "--timeout", overflow]).evalTimeoutMs, undefined);
		assert.equal(parseArgv(["wait", "15", "--timeout", overflow]).evalTimeoutMs, 15);
		assert.equal(
			parseArgv(["batch", `wait ${max}`, "wait 30"]).evalTimeoutMs,
			Number.MAX_SAFE_INTEGER,
		);
	});

	nodeIt("uses inline command timeouts for read, flow, and webmcp", () => {
		for (const args of [
			["read", "https://example.com"],
			["flow", "run", "login"],
			["webmcp", "invoke", "tool"],
		]) {
			assert.equal(parseArgv([...args, "--timeout=5000"]).evalTimeoutMs, 5_000, args.join(" "));
		}
	});

	nodeIt("parses --timeout for read, flow save/run, and webmcp invoke/result", () => {
		assert.equal(
			parseArgv(["read", "--timeout", "5000", "https://example.com"]).evalTimeoutMs,
			5_000,
		);
		assert.equal(
			parseArgv(["read", "https://example.com", "--timeout", "2500"]).evalTimeoutMs,
			2_500,
		);
		assert.equal(parseArgv(["flow", "save", "login", "--timeout", "4000"]).evalTimeoutMs, 4_000);
		assert.equal(parseArgv(["flow", "run", "login", "--timeout", "6000"]).evalTimeoutMs, 6_000);
		assert.equal(parseArgv(["webmcp", "invoke", "tool", "--timeout", "7000"]).evalTimeoutMs, 7_000);
		assert.equal(parseArgv(["webmcp", "result", "id", "--timeout", "8000"]).evalTimeoutMs, 8_000);
		assert.equal(parseArgv(["flow", "list", "--timeout", "9000"]).evalTimeoutMs, undefined);
		assert.equal(parseArgv(["webmcp", "list", "--timeout", "9000"]).evalTimeoutMs, undefined);
		assert.equal(
			parseArgv(["read", "--timeout", "nope", "https://example.com"]).evalTimeoutMs,
			undefined,
		);
		assert.equal(
			parseArgv(["--timeout", "5000", "read", "https://example.com"]).evalTimeoutMs,
			undefined,
		);
		assert.equal(
			parseArgv([
				"batch",
				"read --timeout 3000 url",
				"flow save login --timeout 4000",
				"webmcp invoke tool --timeout 2000",
				"wait 10",
			]).evalTimeoutMs,
			9_010,
		);
		assert.equal(
			parseArgv(["batch"], {
				batchStdin:
					'[["read","--timeout","3000","url"],["webmcp","result","id","--timeout","2000"]]',
			}).evalTimeoutMs,
			5_000,
		);
	});

	nodeIt(
		"does not misread wait option operands as sleep durations and uses the first --timeout",
		() => {
			for (const args of [
				["wait", "--text", "999999"],
				["wait", "-t", "999999"],
				["wait", "--url", "123456"],
				["wait", "-u", "123456"],
				["wait", "--fn", "999999"],
				["wait", "-f", "999999"],
				["wait", "--load", "999999"],
				["wait", "-l", "999999"],
				["wait", "--download", "90000"],
				["wait", "-d", "90000"],
			]) {
				assert.equal(parseArgv(args).evalTimeoutMs, undefined, args.join(" "));
				assert.equal(parseArgv(args).waitPredicate, true, args.join(" "));
			}
			const fn = parseArgv(["wait", "--fn", "999999"]);
			assert.equal(fn.waitHasFn, true);
			assert.equal(parseArgv(["wait", "-f", "999999"]).waitHasFn, true);
			assert.equal(parseArgv(["wait", "--download", "90000"]).waitHasDownload, true);
			assert.equal(parseArgv(["wait", "-d", "90000"]).waitHasDownload, true);
			assert.equal(
				parseArgv(["wait", "--timeout", "90000", "--timeout", "30000"]).evalTimeoutMs,
				90_000,
			);
			assert.equal(
				parseArgv(["wait", "--timeout", "nope", "--timeout", "90000"]).evalTimeoutMs,
				undefined,
			);
			assert.equal(
				parseArgv(["wait", "--text", "999999", "--timeout", "80000"]).evalTimeoutMs,
				80_000,
			);
			assert.equal(parseArgv(["wait", "90000", "--text", "foo"]).evalTimeoutMs, undefined);
		},
	);

	nodeIt(
		"sums cumulative waits in positional batch commands and rejects inline wait timeouts",
		() => {
			assert.equal(parseArgv(["batch", "wait 40000", "wait 40000"]).evalTimeoutMs, 80_000);
			assert.equal(
				parseArgv(["batch", "wait --timeout 120000 #btn", "wait 10"]).evalTimeoutMs,
				120_010,
			);
			const unsupported = parseArgv(["batch", "wait --timeout=90000", "wait 10"]);
			assert.equal(unsupported.unsupportedWaitTimeout, "--timeout=90000");
		},
	);

	nodeIt(
		"analyzes positional and stdin batch steps once with shared timeout, wait and read-only metadata",
		(t) => {
			const stdin = '[["wait","40000"],["get","title"]]';
			const parse = t.mock.method(JSON, "parse");
			const parsed = parseArgv(["batch", "wait 30000", "cookies get"], { batchStdin: stdin });
			assert.equal(parse.mock.callCount(), 1);
			assert.equal(parsed.evalTimeoutMs, 40_000);
			assert.equal(parsed.waitHasFn, false);
			assert.equal(parsed.waitHasDownload, false);
			assert.equal(parsed.isReadOnly, true);

			assert.equal(
				parseArgv(["batch", "wait 50000"], { batchStdin: '[["wait","40000"]]' }).evalTimeoutMs,
				50_000,
			);
			const waitFn = parseArgv(["batch"], {
				batchStdin: '[["wait","--fn","mutate()"]]',
			});
			assert.equal(waitFn.waitHasFn, true);
			assert.equal(waitFn.isReadOnly, false);

			const unsupported = parseArgv(["batch", "get title"], {
				batchStdin: '[["wait","--timeout=90000"]]',
			});
			assert.equal(unsupported.unsupportedWaitTimeout, "--timeout=90000");
			assert.equal(unsupported.evalTimeoutMs, undefined);
			assert.equal(unsupported.isReadOnly, true);
		},
	);

	nodeIt(
		"counts only direct waits and treats nested batches as opaque, non-replayable steps",
		() => {
			const parsed = parseArgv(["batch"], {
				batchStdin: '[["wait","10"],["batch","wait 40000","wait --fn mutate()"]]',
			});
			assert.equal(parsed.evalTimeoutMs, 10);
			assert.equal(parsed.waitHasFn, false);
			assert.equal(parsed.isReadOnly, false);
		},
	);

	nodeIt(
		"keeps invalid stdin non-replayable and never treats nested batch steps as read-only",
		() => {
			for (const stdin of ["not json", '{"steps":[]}', '[["get",1]]', "[null]"]) {
				assert.equal(parseArgv(["batch"], { batchStdin: stdin }).isReadOnly, false, stdin);
				assert.equal(
					parseArgv(["batch", "get title"], { batchStdin: stdin }).isReadOnly,
					false,
					stdin,
				);
			}
			assert.equal(parseArgv(["batch"]).isReadOnly, false);
			assert.equal(parseArgv(["batch"], { batchStdin: "   " }).isReadOnly, false);
			assert.equal(parseArgv(["batch"], { batchStdin: "[]" }).isReadOnly, true);
			assert.equal(parseArgv(["batch", "get title"], { batchStdin: "[]" }).isReadOnly, true);
			assert.equal(
				parseArgv(["batch"], { batchStdin: '[["get","title"],["click","#buy"]]' }).isReadOnly,
				false,
			);
			assert.equal(
				parseArgv(["batch"], { batchStdin: '[["batch","get title"]]' }).isReadOnly,
				false,
			);
			assert.equal(parseArgv(["batch", "get title"], { batchItem: true }).isReadOnly, false);
			for (const command of ["wait --fn mutate()", "snapshot --delta", "install foo"]) {
				assert.equal(parseArgv(["batch", command]).isReadOnly, false, command);
			}
		},
	);

	nodeIt(
		"tokenizes batch shell words, scans wait flags after --, consumes wait text literally, and accepts +duration",
		() => {
			assert.deepEqual(splitBatchCommand(`wait --text "a\\"" --fn "mutate()"`), [
				"wait",
				"--text",
				'a"',
				"--fn",
				"mutate()",
			]);
			assert.deepEqual(splitBatchCommand(`wait --"fn" "mutate()"`), ["wait", "--fn", "mutate()"]);
			assert.deepEqual(splitBatchCommand(`wait "unterminated`), ["wait", "unterminated"]);
			assert.deepEqual(splitBatchCommand(`wait --text 'a\\b' tail`), [
				"wait",
				"--text",
				"a\\b",
				"tail",
			]);
			assert.deepEqual(splitBatchCommand(`wait #spinner --fn mutate()`), [
				"wait",
				"#spinner",
				"--fn",
				"mutate()",
			]);
			assert.deepEqual(splitBatchCommand(`wait #submit --timeout 120000`), [
				"wait",
				"#submit",
				"--timeout",
				"120000",
			]);
			assert.deepEqual(splitBatchCommand(`snapshot -s #main --delta`), [
				"snapshot",
				"-s",
				"#main",
				"--delta",
			]);
			assert.deepEqual(splitBatchCommand(`wait\t--text\tfoo`), ["wait\t--text\tfoo"]);
			assert.deepEqual(splitBatchCommand(`wait --text a\\ b`), ["wait", "--text", "a b"]);

			const escaped = parseArgv(["wait", "--text", 'a"', "--fn", "mutate()"]);
			assert.equal(escaped.waitHasFn, true);
			for (const value of ["--fn", "-f"]) {
				const parsed = parseArgv(["wait", "--", value, "mutate()"]);
				assert.equal(parsed.waitHasFn, true, value);
				assert.equal(parsed.waitPredicate, true, value);
			}
			for (const value of ["--download", "-d"]) {
				const parsed = parseArgv(["wait", "--", value, "out.bin"]);
				assert.equal(parsed.waitHasDownload, true, value);
				assert.equal(parsed.waitPredicate, true, value);
			}

			const literalText = parseArgv(["wait", "--text", "--timeout=90000"]);
			assert.equal(literalText.unsupportedWaitTimeout, undefined);
			assert.equal(literalText.waitPredicate, true);
			assert.equal(literalText.evalTimeoutMs, undefined);
			assert.equal(parseArgv(["wait", "+90000"]).evalTimeoutMs, 90_000);
			assert.equal(parseArgv(["batch", "wait +40000", "wait +40000"]).evalTimeoutMs, 80_000);
		},
	);

	nodeIt("scans wait flags through --text and after -- without swallowing options", () => {
		for (const args of [
			["wait", "--text", "--fn", "mutate()"],
			["wait", "--text", "Ready", "--fn", "mutate()"],
		]) {
			const parsed = parseArgv(args);
			assert.equal(parsed.waitPredicate, true, args.join(" "));
			assert.equal(parsed.waitHasFn, true, args.join(" "));
		}
		const download = parseArgv(["wait", "--text", "--download", "out.bin"]);
		assert.equal(download.waitPredicate, true);
		assert.equal(download.waitHasDownload, true);
		assert.equal(parseArgv(["wait", "--text", "--timeout", "120000"]).evalTimeoutMs, 120_000);
		const session = parseArgv(["wait", "--text", "--session", "foo"]);
		assert.equal(session.explicitSession, "foo");
		assert.equal(session.bypassesSharedHost, true);
		const afterTerminator = parseArgv(["wait", "--", "--text", "Ready", "--timeout", "120000"]);
		assert.equal(afterTerminator.waitPredicate, true);
		assert.equal(afterTerminator.evalTimeoutMs, 120_000);
		const literal = parseArgv(["wait", "--text", "--timeout=90000"]);
		assert.equal(literal.unsupportedWaitTimeout, undefined);
		assert.equal(literal.waitPredicate, true);
		const leadingInline = parseArgv(["wait", "--timeout=90000", "--text", "--timeout=90000"]);
		assert.equal(leadingInline.unsupportedWaitTimeout, "--timeout=90000");
		const consumedInline = parseArgv(["wait", "--text", "--timeout=90000", "--fn", "mutate()"]);
		assert.equal(consumedInline.unsupportedWaitTimeout, "--timeout=90000");
		assert.equal(consumedInline.waitHasFn, true);
	});

	nodeIt("keeps nested batch wait items raw instead of stripping global-looking flags", () => {
		const fn = parseArgv(["batch", "wait --text --session --fn mutate()"]);
		assert.equal(fn.waitHasFn, true);
		const timeout = parseArgv(["batch", "wait --text --session --timeout 120000"]);
		assert.equal(timeout.evalTimeoutMs, 120_000);
		const rawStep = parseArgv(["wait", "--text", "--session", "--fn", "mutate()"], {
			batchItem: true,
		});
		assert.equal(rawStep.waitHasFn, true);
	});

	nodeIt("skips global value and optional boolean flag operands after batch", () => {
		const args = [
			"batch",
			"--max-output",
			"5000",
			"--headers",
			"wait --timeout=90000",
			"--background",
			"false",
			"--json",
			"true",
			"wait +1",
		];
		assert.deepEqual(batchPositionalCommands(args, 0), ["wait +1"]);
		assert.deepEqual(batchPositionalCommands(["batch", "--state", "auth.json", "snapshot"], 0), [
			"snapshot",
		]);
		assert.equal(parseArgv(args).unsupportedWaitTimeout, undefined);
	});

	nodeIt("keeps unknown flags and the terminator in batch command indices", () => {
		const args = [
			"batch",
			"--bail",
			"--omit-command",
			"--restore",
			"--background=false",
			"--observe=true",
			"--capabilities={}",
			"--cdp-headers={}",
			"--restore=key",
			"-p",
			"default",
			"-q",
			"true",
			"get title",
			"-x",
			"--unknown",
			"--timeout",
			"snapshot",
			"--",
			"--json",
			"wait 2",
		];
		assert.deepEqual(batchPositionalCommands(args, 0), [
			"get title",
			"-x",
			"--unknown",
			"--timeout",
			"snapshot",
			"--",
			"--json",
			"wait 2",
		]);
		const parsed = parseArgv(args);
		assert.equal(parsed.batchCommands?.length, 8);
		assert.equal(parsed.batchCommands[4]?.command, "snapshot");
		assert.equal(parsed.batchCommands[7]?.command, "wait");
		assert.equal(parsed.isReadOnly, false);
	});

	nodeIt("splits escaped Unicode and preserves only nonempty shell words", () => {
		assert.deepEqual(splitBatchCommand(`  get "a'🚀" 'b"🚀' \\🚀 "" '' end\\`), [
			"get",
			"a'🚀",
			'b"🚀',
			"🚀",
			"end",
		]);
	});

	nodeIt("does not treat a consumed wait operand as another flag", () => {
		const parsed = parseArgv(["wait", "--text", "--text", "--timeout=5000"]);
		assert.equal(parsed.unsupportedWaitTimeout, "--timeout=5000");
	});

	nodeIt("matches upstream wait flag operand precedence", () => {
		const fnWins = parseArgv(["wait", "--text", "--fn", "--timeout=90000"]);
		assert.equal(fnWins.waitHasFn, true);
		assert.equal(fnWins.unsupportedWaitTimeout, undefined);
		const urlWins = parseArgv(["wait", "--url", "example", "--text", "--timeout=5000"]);
		assert.equal(urlWins.unsupportedWaitTimeout, "--timeout=5000");
		const textConsumes = parseArgv(["wait", "--text", "--text", "--timeout=5000"]);
		assert.equal(textConsumes.unsupportedWaitTimeout, "--timeout=5000");
	});
});

nodeDescribe("tool argument schemas", () => {
	nodeIt("accepts complete browser inputs and rejects invalid parameters", () => {
		const valid = {
			args: ["screenshot", ""],
			stdin: "",
			profile: "Work Account",
			outputPath: "out.txt",
			sessionMode: "fresh",
			timeoutMs: 1000.5,
		};
		assert.equal(parseBrowserToolArgs(valid), valid);
		assert.equal(parseBrowserToolArgs({ args: ["get"], sessionMode: "auto" }).sessionMode, "auto");
		for (const value of [null, [], "get"]) {
			assert.throws(() => parseBrowserToolArgs(value), /Expected a browser arguments object/u);
		}
		assert.throws(() => parseBrowserToolArgs({}), /Missing required parameter: args/u);
		for (const invalid of [
			{ args: [] },
			{ args: "get" },
			{ args: ["get", 1] },
			{ sessionMode: "shared" },
			{ timeoutMs: 999 },
			{ timeoutMs: 600_001 },
			{ timeoutMs: Infinity },
			{ profile: 1 },
			{ outputPath: null },
			{ stdin: undefined },
		]) {
			assert.throws(
				() => parseBrowserToolArgs({ args: ["get"], ...invalid }),
				/Invalid parameter/u,
			);
		}
	});

	nodeIt("rejects sparse arrays, inherited indices, and shadowed array methods", () => {
		const sparse = ["get"];
		sparse.length = 2;
		const inherited = sparse.slice();
		Object.setPrototypeOf(inherited, { 1: "title" });
		const shadowed = Object.assign(["get", 1], { every: () => true });
		const shadowedDense = Object.assign(["get", "title"], { every: () => true });
		for (const args of [sparse, inherited, shadowed, shadowedDense]) {
			assert.throws(() => parseBrowserToolArgs({ args }), /Invalid parameter: args/u);
			assert.throws(
				() => parseWebSearchToolArgs({ query: "browser", additionalQueries: args }),
				/Invalid parameter: additionalQueries/u,
			);
		}
	});

	nodeIt(
		"rejects unknown and prototype parameters before looking up inherited schema values",
		() => {
			const properties = BROWSER_TOOL_PARAMETERS_SCHEMA.properties;
			const original = Reflect.getPrototypeOf(properties);
			const poison = {
				get unknown(): never {
					throw new Error("Inherited schema value was read");
				},
			};
			Object.setPrototypeOf(properties, poison);
			try {
				for (const key of ["unknown", "__proto__", "constructor", "toString"]) {
					const error = { message: `Invalid parameter: ${key}. Check the tool schema.` };
					assert.throws(() => parseBrowserToolArgs({ args: ["get"], [key]: "bad" }), error);
					assert.throws(() => parseWebSearchToolArgs({ query: "browser", [key]: "bad" }), error);
				}
			} finally {
				Object.setPrototypeOf(properties, original);
			}
		},
	);

	nodeIt("accepts config enums, string arrays, and all search parameters", () => {
		const query = "browser testing";
		const valid = {
			query,
			searchType: "deep-lite",
			provider: "auto",
			objective: "",
			synthesize: false,
			count: EXA_MAX_RESULTS,
			additionalQueries: ["CLI"],
			includeDomains: ["example.com"],
			excludeDomains: ["example.org"],
			freshness: "pd",
			country: "Us",
			safesearch: "strict",
			offset: 9,
			searchLang: "en",
		};
		assert.equal(parseWebSearchToolArgs(valid), valid);
		const { searchType, provider } = WEB_SEARCH_TOOL_PARAMETERS_SCHEMA.properties;
		assert.deepEqual(searchType.enum, VALID_SEARCH_TYPES);
		assert.deepEqual(provider.enum, ["auto", ...VALID_SEARCH_PROVIDERS]);
		for (const value of searchType.enum) {
			assert.equal(parseWebSearchToolArgs({ query, searchType: value }).searchType, value);
		}
		for (const value of provider.enum) {
			assert.equal(parseWebSearchToolArgs({ query, provider: value }).provider, value);
		}
		assert.throws(() => parseWebSearchToolArgs([]), /Expected a web search arguments object/u);
		assert.throws(() => parseWebSearchToolArgs({}), /Missing required parameter: query/u);
	});

	nodeIt("rejects invalid search parameters without affecting subsequent pattern matches", () => {
		for (const invalid of [
			{ query: "" },
			{ country: "USA" },
			{ country: "1S" },
			{ searchType: "fast" },
			{ provider: "other" },
			{ freshness: "forever" },
			{ safesearch: true },
			{ synthesize: "true" },
			{ count: 1.5 },
			{ count: 0 },
			{ count: EXA_MAX_RESULTS + 1 },
			{ offset: -1 },
			{ offset: 10 },
			{ additionalQueries: Array.from({ length: 11 }, () => "q") },
			{ includeDomains: [] },
			{ excludeDomains: [7] },
		]) {
			assert.throws(
				() => parseWebSearchToolArgs({ query: "browser", ...invalid }),
				/Invalid parameter/u,
			);
			assert.equal(parseWebSearchToolArgs({ query: "browser", country: "US" }).country, "US");
		}
	});

	nodeIt("reuses the compiled country pattern across validations", (t) => {
		const testPattern = t.mock.method(RegExp.prototype, "test");
		for (const country of ["US", "Gb", "DE"]) {
			assert.equal(parseWebSearchToolArgs({ query: "browser", country }).country, country);
		}
		const source = WEB_SEARCH_TOOL_PARAMETERS_SCHEMA.properties.country.pattern;
		const calls = testPattern.mock.calls
			.map((call) => call.this)
			.filter((pattern) => pattern instanceof RegExp && pattern.source === source);
		assert.equal(calls.length, 3);
		assert.equal(new Set(calls).size, 1);
	});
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
				undefined,
			);
			// Named restore key before the command IS consumed, and --restore=<key> works.
			assert.equal(parseArgv(["--restore", "work", "open", "https://example.com"]).command, "open");
			assert.equal(parseArgv(["--restore=work", "open", "https://example.com"]).command, "open");
			assert.equal(
				parseArgv(["--restore=work", "open", "https://example.com"]).bypassesSharedHost,
				true,
			);

			// Upstream treats inline values for these global flags as unknown commands.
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

	nodeIt(
		"parses screenshot --annotate/--screenshot-dir and leaves eval --timeout to upstream",
		() => {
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
			assert.equal(parseArgv(["eval", "--timeout=15000", "1+1"]).evalTimeoutMs, undefined);
			assert.equal(parseArgv(["eval", "--timeout=nope", "1+1"]).evalTimeoutMs, undefined);
		},
	);

	nodeIt("parses inline --cdp-headers= as a bypass option without exposing it as a command", () => {
		const args = [
			'--cdp-headers={"Authorization":"Bearer inline-secret"}',
			"wait",
			"--text",
			"Ready",
			"--timeout",
			"120000",
		];
		const parsed = parseArgv(args);
		assert.equal(parsed.command, "wait");
		assert.equal(parsed.bypassesSharedHost, true);
		assert.equal(parsed.waitPredicate, true);
		assert.equal(parsed.evalTimeoutMs, 120_000);
		assert.deepEqual(redactArgv(args)[0], "--cdp-headers=[REDACTED]");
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

			// Canonical option sets expose long/short forms and exclude flags upstream does not have.
			for (const flag of ["--threshold", "--selector", "-s", "--timeout", "--provider", "-p"]) {
				assert.equal(VALUE_TAKING_OPTIONS.has(flag), true, flag);
			}
			for (const flag of ["--restore-check-selector", "--clip", "--format", "--quality"]) {
				assert.equal(VALUE_TAKING_OPTIONS.has(flag), false, flag);
			}
			assert.equal(BOOLEAN_OPTIONS.has("--relaunch"), true);
			assert.equal(BOOLEAN_OPTIONS.has("--json"), true);
			assert.equal(TOP_LEVEL_COMMANDS.has("bringtofront"), true);
			assert.equal(TOP_LEVEL_COMMANDS.has("pip"), true);
		},
	);
});
