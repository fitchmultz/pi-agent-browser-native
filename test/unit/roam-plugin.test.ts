import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	BACKGROUND_CONTEXT as context,
	createLanguage,
	defineFacet,
	int,
	type IdOf,
	memoryLinkPair,
	Translations,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import type {
	MachineProcess,
	MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import * as web from "@earendil-works/pi-roam/v1/web";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";
import { createElement as h, isValidElement } from "react";
import * as durable from "../../dist/durable/index.js";
import {
	AgentBrowserId,
	AgentBrowserKind as Kind,
	BROWSER_SWITCHES,
	DEFAULTS,
	FIELDS,
	messages,
} from "../../roam/contract.ts";
import { browserResult } from "../../src/env/browser-result.ts";
import { parseArgv } from "../../src/portable/argv.ts";
import { machineCapabilities } from "../../roam/machine.ts";
import { agentBrowserPlugin } from "../../roam/plugin.ts";
import server, { AgentBrowserStore } from "../../roam/server.ts";
import * as ui from "../../roam/settings.tsx";
import { forTranscript } from "../../roam/worker.ts";
import {
	heldStoreOf,
	paramsKey,
} from "../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/held-store.js";
import {
	browserCard,
	card,
	fixture,
	machines,
	name,
	page,
	Remote,
	root,
	searchCard,
	session,
	words,
	world,
} from "../roam-plugin-fixtures.ts";

// Roam's dist/minimum-node.js exits on import below this version, even in the bundled CLI.
const MINIMUM_NODE = "26.15.1";
const tooOld = process.versions.node.localeCompare(MINIMUM_NODE, "en", { numeric: true }) < 0;
await test(
	"Roam CLI accepts the plugin repository",
	{ skip: tooOld ? `pi-roam CLI requires Node >= ${MINIMUM_NODE}` : false },
	async () => {
		const cli = fileURLToPath(
			new URL("../../../pi-roam.js", import.meta.resolve("@earendil-works/pi-roam/v1")),
		);
		await promisify(execFile)(process.execPath, [cli, "plugin", "check", root]);
	},
);

await test("Roam plugin declares an independent package and seeded browser contract", async () => {
	const manifest: unknown = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
	const pkg: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
	const parentPkg: unknown = JSON.parse(await readFile(join(root, "../package.json"), "utf8"));
	assert.ok(durable.isRecord(manifest) && durable.isRecord(pkg) && durable.isRecord(parentPkg));
	assert.equal(manifest["$schema"], "https://pi.dev/schemas/pi-roam-plugin.schema.json");
	assert.equal(manifest["name"], name);
	assert.equal(manifest["version"], pkg["version"]);
	assert.equal(manifest["version"], parentPkg["version"]);
	assert.deepEqual(manifest["requires"], ["pi.harness", "pi.environments"]);
	assert.equal(pkg["name"], "pi-agent-browser-native-roam");
	assert.equal(pkg["private"], true);
	assert.equal(pkg["type"], "module");
	assert.deepEqual(pkg["exports"], { "./contract": "./contract.ts" });
	const peerDependencies = {
		"@earendil-works/pi-roam": "^1.12.0",
		react: "^19.0.0",
		"@earendil-works/elanor-react": "*",
	};
	assert.deepEqual(pkg["peerDependencies"], peerDependencies);
	assert.deepEqual(
		pkg["peerDependenciesMeta"],
		Object.fromEntries(Object.keys(peerDependencies).map((key) => [key, { optional: true }])),
	);
	assert.equal(Kind.name, name + ".browser");
	assert.equal(Kind.info.interface?.name, AgentTools.name);
	const input = {
		disabled: [],
		defaultMode: "shared",
		sharedProfile: "",
		searchProvider: "auto",
	};
	assert.deepEqual(Kind.info.seed, { name: "Browser", input });
	assert.deepEqual(BROWSER_SWITCHES, ["browser", "web_search", MANAGE]);
	assert.match(await readFile(join(root, "README.md"), "utf8"), /^# Browser\n\s*[^#\s]/u);
	for (const file of ["contract.ts", "messages.ts", "plugin.ts", "web.tsx"]) {
		assert.doesNotMatch(await readFile(join(root, file), "utf8"), /["']node:/u);
	}
});

await test("cancelled settings removal leaves the row for the thing's deleted hook", async (t) => {
	const Rows = agentBrowserPlugin.local("test-count", {
		version: 1,
		params: { thing: AgentBrowserId },
		members: { count: int() },
	});
	const watcher = defineFacet((host) => {
		host.serve(Rows, ({ thing }, self) => ({
			count: self.count(self.get(AgentBrowserStore, {}).settings.ofBrowser, { thing }),
		}));
	});
	const n = await kit.kindServer({ name, root, server }, Kind, context, [
		{ name: "test.count", facet: watcher },
	]);
	t.after(() => n.close());
	const workspace = await n.workspace(session);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	await n.host.root(async (ctx) => {
		const rows = await ctx.get(Rows, { thing });
		const store = await ctx.get(AgentBrowserStore, {});
		await until(rows.count, (count) => count === 1, kit.within("initial settings row", ctx));
		const abort = withAbortSignal(AbortSignal.abort(), ctx);
		await assert.rejects(store.remove({ thing }, abort));
		const deleted = until(
			rows.count,
			(count) => count === 0,
			kit.within("deleted settings row", ctx),
		);
		await n.things.remove({ workspace, thing }, ctx);
		await deleted;
	}, context);
});

await test("one SQLite row per browser, concurrent edits merge, and viewers cannot change settings", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", {
		...DEFAULTS,
		disabled: ["manage", "web_search", "manage"],
	});
	const read = async () => (await store.settings.ofBrowser.page({ thing }, 1, context)).items[0];
	assert.deepEqual((await read())?.disabled, ["web_search", "manage"]);
	const editor = await n.person("Editor");
	await n.holding(editor, workspace, thing, async (ref, ctx) => {
		const edit = withTicks(ref, "edit");
		assert.ok(edit);
		await kit.refused(edit.setSettings({ sharedProfile: "../escape" }, ctx), "invalid");
		await edit.setSettings({ sharedProfile: "  " }, ctx);
		assert.equal((await read())?.sharedProfile, DEFAULTS.sharedProfile);
		const results = await Promise.allSettled([
			edit.switchTool({ tool: "browser", on: false }, ctx),
			edit.switchTool({ tool: "web_search", on: true }, ctx),
			edit.setSettings({ sharedProfile: "work" }, ctx),
			edit.setSettings({ defaultMode: "ephemeral", searchProvider: "brave" }, ctx),
		]);
		for (const result of results) {
			assert.equal(result.status, "fulfilled");
		}
		await kit.refused(edit.setSettings({ sharedProfile: "x".repeat(129) }, ctx), "invalid");
	});
	const expected = {
		disabled: ["browser", "manage"],
		defaultMode: "ephemeral",
		sharedProfile: "work",
		searchProvider: "brave",
	};
	assert.deepEqual(await read(), expected);
	const viewer = await n.person("Reader");
	await n.role(n.pi, n.pi, { kind: "person", person: viewer.person }, "viewer");
	await n.holding(viewer, workspace, thing, async (ref) => {
		assert.equal(withTicks(ref, "read")?.sharedProfile.value, "work");
		assert.equal(withTicks(ref, "edit"), undefined);
	});
	await store.remove({ thing }, context);
	assert.equal(await read(), undefined);
});

await test("the commit checks current policy before initial writes, switch changes, and settings edits", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	const policy = await n.host.registry(kit.PolicySnapshots, context);
	const locks = policy.value?.locked;
	assert.ok(locks instanceof Map);
	// Freeze this fixture’s fields on the real test host. Refusals must come from checkLocks at commit.
	locks.set(Kind.name, {
		by: "device",
		seed: thing,
		fields: new Map([
			["disabled", { kind: "frozen" }],
			["sharedProfile", { kind: "frozen" }],
		]),
	});
	try {
		const locked = (write: Promise<unknown>) => kit.refused(write, "forbidden", "policyLocked");
		const change = { sharedProfile: "second" };
		await locked(store.set({ thing, input: { ...DEFAULTS, ...change } }, context));
		await locked(store.switchTool({ thing, change: { tool: "web_search", on: false } }, context));
		await locked(store.setSettings({ thing, change }, context));
		const data = await store.settings.ofBrowser.page({ thing }, 1, context);
		assert.deepEqual(data.items, [DEFAULTS]);
	} finally {
		locks.delete(Kind.name);
	}
});

await test("no-op and undefined settings edits leave the stored row untouched", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	const read = async () => (await store.settings.ofBrowser.page({ thing }, 1, context)).items;
	assert.deepEqual(await read(), [DEFAULTS]);
	const change = { sharedProfile: "Team", searchProvider: "off" } as const;
	const commits = n.count("chord.store.commits");
	await store.setSettings({ thing, change }, context);
	assert.equal(n.count("chord.store.commits"), commits + 1);
	const statements = n.count("chord.store.statements");
	await store.setSettings(
		{ thing, change: { sharedProfile: " Team ", searchProvider: "off" } },
		context,
	);
	// An untyped caller can still send explicit undefined values.
	await Reflect.apply(store.setSettings, store, [
		{
			thing,
			change: { defaultMode: undefined, sharedProfile: undefined, searchProvider: undefined },
		},
		context,
	]);
	await store.set({ thing, input: { ...DEFAULTS, ...change } }, context);
	assert.equal(n.count("chord.store.statements"), statements);
	assert.deepEqual(await read(), [{ ...DEFAULTS, ...change }]);
	assert.deepEqual(
		await store.switchTool({ thing, change: { tool: "web_search", on: true } }, context),
		[],
	);
	assert.deepEqual(await read(), [{ ...DEFAULTS, sharedProfile: "Team" }]);
});

await test("the machine bridge decodes split output, closes stdin, and binds cleanup separately", async (t) => {
	const dir = await fixture(t);
	const env = new sdk.NodeExecutionEnv({ cwd: dir });
	const sent: string[] = [];
	const commands: string[][] = [];
	const contexts: unknown[] = [];
	const signal = new AbortController();
	const caller = withAbortSignal(signal.signal, context);
	const starter: MachineProcessStarter = {
		start: async (target, options) => {
			assert.equal(target, env);
			commands.push([...options.argv]);
			const bytes = new TextEncoder().encode("héllo");
			options.onStdout(bytes.subarray(0, 2));
			options.onStdout(bytes.subarray(2));
			options.onStderr?.(new TextEncoder().encode("note"));
			return {
				write: (value) => sent.push(String(value)),
				closeStdin: () => sent.push("EOF"),
				close: () => sent.push("closed"),
				exited: Promise.resolve(4),
			};
		},
	};
	const caps = await machineCapabilities(env, caller, starter, {
		fetch: (target, ctx) => async (input) => {
			assert.equal(target, env);
			contexts.push(ctx);
			ctx.abortSignal?.throwIfAborted();
			return Response.json({ url: input instanceof Request ? input.url : String(input) });
		},
	});
	assert.ok(caps.processRunner?.supportsStdin === true && caps.fetcher && caps.cleanupFetcher);
	const options = {
		argv: ["agent-browser", "batch"],
		cwd: "",
		stdin: "[]",
		timeoutMs: 1000,
		signal: signal.signal,
	};
	assert.deepEqual(await caps.processRunner.run(env, options, caller), {
		stdout: "héllo",
		stderr: "note",
		exitCode: 4,
		timedOut: false,
		aborted: false,
	});
	assert.deepEqual(sent, ["[]", "EOF"]);
	assert.deepEqual(commands[0], options.argv);
	const cwd = join(dir, "spaces; $HOME 'quoted'");
	await caps.processRunner.run(env, { ...options, cwd }, caller);
	const shell = ["/bin/sh", "-c", 'cd -- "$1" && shift && exec "$@"', "_"];
	assert.deepEqual(commands[1], [...shell, cwd, ...options.argv]);
	await assert.rejects(
		caps.processRunner.run(env, { ...options, cwd: "C:\\some & %where%" }, caller),
		/working folder on Windows/u,
	);
	assert.equal(commands.length, 2);
	await caps.processRunner.run(env, { ...options, cwd: "-" }, caller);
	assert.equal(commands[2]?.[4], "./-");
	const url = "http://127.0.0.1:9222/json/version";
	assert.deepEqual(await (await caps.fetcher(url)).json(), { url });
	signal.abort();
	const cleanup = { argv: ["agent-browser", "close"], cwd: dir, timeoutMs: 1000 };
	assert.equal((await caps.processRunner.run(env, cleanup, caller)).aborted, true);
	assert.equal(commands.length, 3);
	assert.ok(caps.cleanupRunner);
	assert.equal((await caps.cleanupRunner.run(env, cleanup, context)).aborted, false);
	assert.deepEqual(commands[3], cleanup.argv);
	await assert.rejects(caps.fetcher(url), { name: "AbortError" });
	assert.equal((await caps.cleanupFetcher(url)).ok, true);
	assert.deepEqual(contexts, [caller, caller, context]);
});

await test("the machine bridge tolerates missing home and reports startup, write, and connection failures", async (t) => {
	const dir = await fixture(t);
	const env = new Remote({ cwd: dir });
	t.mock.method(env, "absolutePath", async () => ({ ok: false, error: new Error("no home") }));
	const options = { argv: ["agent-browser", "snapshot"], cwd: dir, stdin: "[]", timeoutMs: 1000 };
	const exited = Promise.withResolvers<number>();
	let closed = 0;
	const normal = {
		write: () => {},
		closeStdin: () => {},
		close: () => {
			closed++;
		},
		exited: Promise.resolve(0),
	};
	const starters: MachineProcessStarter["start"][] = [
		async () => {
			throw new Error("could not spawn");
		},
		async () => ({
			...normal,
			exited: exited.promise,
			write: () => {
				throw new Error("stdin was closed");
			},
			close: () => {
				closed++;
				exited.reject(new Error("connection closed"));
			},
		}),
		async () => ({
			...normal,
			// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercise a non-Error transport rejection
			exited: Promise.reject("transport gone"),
		}),
		async () => normal,
	];
	for (const [index, spawnError] of [
		"could not spawn",
		"stdin was closed",
		"The browser process connection was lost.",
		undefined,
	].entries()) {
		const start = starters[index];
		assert.ok(start);
		const capabilities = await machineCapabilities(env, context, { start }, machines().fetches);
		assert.equal("homeDir" in capabilities, false);
		assert.ok(capabilities.processRunner);
		const result = await capabilities.processRunner.run(
			env,
			{ ...options, timeoutMs: index === 3 ? Number.NaN : options.timeoutMs },
			context,
		);
		assert.equal(result.spawnError, spawnError);
		assert.equal(result.exitCode, index === 3 ? 0 : null);
	}
	assert.equal(closed, 2);
});

for (const reason of ["abort", "context cancellation", "timeout"]) {
	await test("machine process closes on " + reason, async (t) => {
		const dir = await fixture(t);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const abort = new AbortController();
		const caller =
			reason === "context cancellation" ? withAbortSignal(abort.signal, context) : context;
		let closed = 0;
		const caps = await machineCapabilities(
			env,
			caller,
			{
				start: async () => {
					// A real running process keeps the event loop alive; AbortSignal.timeout does not.
					const running = new AbortController();
					return {
						write: () => {},
						closeStdin: () => {
							if (reason !== "timeout") {
								abort.abort();
							}
						},
						close: () => {
							closed++;
							running.abort();
						},
						exited: delay(1000, 0, { signal: running.signal }),
					};
				},
			},
			machines().fetches,
		);
		assert.ok(caps.processRunner);
		const options = { argv: ["agent-browser", "snapshot"], cwd: dir, timeoutMs: 20 };
		const run = reason === "context cancellation" ? options : { ...options, signal: abort.signal };
		const result = await caps.processRunner.run(env, run, caller);
		assert.equal(closed, 1);
		assert.equal(result.timedOut, reason === "timeout");
		assert.equal(result.aborted, reason !== "timeout");
		assert.equal(result.exitCode, null);
	});
}

for (const reason of ["abort", "timeout"] as const) {
	await test(`slow machine starter settles on ${reason} and closes the late process`, async (t) => {
		const dir = await fixture(t);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const abort = new AbortController();
		const late = Promise.withResolvers<MachineProcess>();
		let starts = 0;
		let closed = 0;
		const caps = await machineCapabilities(
			env,
			context,
			{
				start: async () => {
					starts++;
					return late.promise;
				},
			},
			machines().fetches,
		);
		assert.ok(caps.processRunner);
		const options = {
			argv: ["agent-browser", "snapshot"],
			cwd: dir,
			timeoutMs: reason === "timeout" ? 20 : 1000,
			...(reason === "abort" ? { signal: abort.signal } : {}),
		};
		const run = caps.processRunner.run(env, options, context);
		if (reason === "abort") {
			abort.abort();
		}
		let guard: ReturnType<typeof setTimeout> | undefined;
		const result = await Promise.race([
			run,
			new Promise<never>((_, reject) => {
				guard = setTimeout(
					() => reject(new Error(`Machine process did not settle on ${reason}`)),
					300,
				);
			}),
		]).finally(() => clearTimeout(guard));
		assert.equal(starts, 1);
		assert.equal(result.timedOut, reason === "timeout");
		assert.equal(result.aborted, reason === "abort");
		assert.equal(result.exitCode, null);
		late.resolve({
			write: () => {},
			closeStdin: () => {},
			close: () => {
				closed++;
			},
			exited: new Promise<number>(() => {}),
		});
		await delay(0);
		assert.equal(closed, 1);
	});
}

await test("localized card headlines never expose form data, references, approval IDs, or URL paths", () => {
	assert.equal(messages.render(browserCard.summary(1, "first").message), "Used the browser once");
	assert.equal(messages.render(searchCard.summary(3, "later").message), "searched the web 3 times");
	assert.equal("detail" in browserCard, false, "Roam draws screenshot images and diagnostics");
	for (const [args, running, done] of [
		[
			["open", "https://docs.example.com/guide?token=private"],
			"Opening docs.example.com",
			"Opened docs.example.com",
		],
		[["click", "@e3"], "Clicking an element", "Clicked an element"],
		[
			["--headed", "--timeout", "5000", "fill", "@e1", "sensitive"],
			"Filling a field",
			"Filled a field",
		],
		[["snapshot"], "Inspecting the page", "Inspected the page"],
		[["screenshot"], "Taking a screenshot", "Took a screenshot"],
		[["read", "https://example.com"], "Reading example.com", "Read example.com"],
		[["close"], "Closing a browser tab", "Closed a browser tab"],
		[["confirm", "private"], "Confirming a browser action", "Confirmed a browser action"],
		[["deny", "private"], "Denying a browser action", "Denied a browser action"],
	] as const) {
		const call = card({ kind: "object", value: { args: [...args] } });
		assert.equal(words(browserCard.running(call)), running);
		assert.equal(words(browserCard.describe(call)), done);
	}
	const query = card({ kind: "object", value: { query: " how   to browse " } });
	assert.equal(words(searchCard.running(query)), 'Searching the web for "how to browse"');
	assert.equal(words(searchCard.describe(query)), 'Searched the web for "how to browse"');
	for (const malformed of [
		card({ kind: "cut", text: "secret" }),
		card({ kind: "object", value: { args: ["open", null], query: 42 } }),
		card({ kind: "object", value: { args: ["constructor"] } }),
	]) {
		assert.equal(words(browserCard.describe(malformed)), "Used the browser");
		assert.equal(words(searchCard.describe(malformed)), "Searched the web");
	}
});

await test("the web facet registers a complete German catalog", async (t) => {
	const { host } = await page(t);
	const { value } = await host.registry(Translations, context);
	const catalogs = value.catalogs.get(messages.namespace);
	const en = catalogs?.get("en")?.value.messages;
	const de = catalogs?.get("de")?.value.messages;
	assert.ok(en && de);
	assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());

	const german = messages.in(createLanguage("de", value, (report) => assert.fail(report.kind)));
	assert.equal(german("profile"), "Profilname");
	assert.equal(
		german.render(messages.message("approvalFor", "click")),
		"Wartet auf Freigabe für „click“",
	);
	assert.equal(german("browserRuns", 2, "first"), "Browser 2-mal verwendet");
	assert.equal(german("searchRuns", 1, "first"), "Einmal im Web gesucht");
	assert.equal(german("searchRuns", 1, "later"), "einmal im Web gesucht");
	assert.equal(german("searchingFor", "Wetter Berlin"), "Sucht im Web nach „Wetter Berlin“");
});

await test("search cards use only HTTP links, escape snippets, and keep approval details below their badge", async (t) => {
	const { render } = await page(t);
	const dir = await fixture(t);
	const call = card({ kind: "object", value: { args: ["open", "https://example.org/guide"] } });
	const results = [
		{ url: "https://example.org/page", title: "Guide", snippet: "<img>" },
		{ url: "https://example.org/page", title: "Lower ranked" },
		{ url: "http://example.org/plain", title: "HTTP" },
		{ url: "javascript:alert(1)", title: "Unsafe" },
		{ url: "data:text/html,foo" },
		null,
		{ url: "https://user:secret@example.org/path" },
	];
	const details = { synthesis: "Summary first", results };
	const html = render(h(searchCard.callDetail, { call: { ...call, details } }));
	assert.match(html, /href="https:\/\/example.org\/page"/u);
	assert.match(html, /href="http:\/\/example.org\/plain"/u);
	assert.match(html, /&lt;img&gt;/u);
	assert.match(html, /Summary first.*Guide/u);
	assert.doesNotMatch(html, /Lower ranked/u);
	const capture = card({ kind: "object", value: { args: ["screenshot"] } });
	const shot = {
		...capture,
		status: "error" as const,
		error: "Page failed",
		output: "Partial screenshot",
	};
	const summary = messages.render(browserCard.summary(1, "first").message);
	const preview = render(h("div", null, summary, h(browserCard.result, { call: shot })));
	assert.match(preview, /Used the browser once.*Page failed.*Partial screenshot/u);
	const diagnostics = [{ severity: "error" as const, message: "Worker stopped" }];
	const interrupted = {
		...call,
		status: "interrupted" as const,
		toolCall: "request",
		output: "",
		images: [],
		diagnostics,
	};
	assert.match(render(h(searchCard.detail, { call: interrupted })), /Worker stopped/u);
	assert.doesNotMatch(html, /javascript:|data:text|Unsafe|secret/u);
	for (const hidden of [[], [{ url: "javascript:alert(1)" }]]) {
		const empty = { ...call, details: { results: hidden } };
		assert.equal(render(h(searchCard.callDetail, { call: empty })), "");
		const fallback = render(
			h(searchCard.callDetail, { call: { ...empty, output: "No matches found." } }),
		);
		assert.match(fallback, /No matches found\./u);
		assert.doesNotMatch(fallback, /href=/u);
	}
	const largeHtml = `<html>${"x".repeat(60 * 1024)}</html>`;
	const stdin = JSON.stringify([
		["get", "html"],
		["click", "@e3"],
	]);
	const boundedResult = await browserResult(
		{
			machine: { env: new sdk.NodeExecutionEnv({ cwd: dir }), cwd: dir, context },
			parsed: parseArgv(["batch"], { batchStdin: stdin }),
			params: { args: ["batch"], stdin, outputPath: join(dir, "full.txt") },
			rootId: "root",
		},
		{
			stdout: JSON.stringify([
				{ success: true, command: ["get", "html"], result: { html: largeHtml } },
				{
					success: true,
					command: ["click", "@e3"],
					result: {
						confirmation_required: true,
						action: "click",
						confirmation_id: "approval-3",
					},
				},
			]),
			stderr: "",
			exitCode: 0,
			timedOut: false,
			aborted: false,
		},
	);
	assert.deepEqual(boundedResult.structuredOutput, {
		ok: true,
		exitCode: 0,
		command: "batch",
		outputPath: join(dir, "full.txt"),
	});
	const bounded = forTranscript(boundedResult);
	assert.deepEqual(bounded.details, boundedResult.details);
	assert.ok(durable.isRecord(bounded.details));
	assert.equal(bounded.details["confirmationRequired"], true);
	assert.equal(bounded.details["confirmationAction"], "click");
	assert.equal(bounded.details["confirmationId"], "approval-3");
	assert.ok(typeof bounded.details["confirmationMessage"] === "string");
	assert.match(bounded.details["confirmationMessage"], /confirm approval-3.*deny approval-3/u);
	const approval = render(
		h(browserCard.callDetail, { call: { ...call, details: bounded.details } }),
	);
	assert.match(approval, /Waiting for approval/u);
	assert.match(approval, /Action: click/u);
	assert.match(approval, /confirm approval-3/u);
	assert.match(approval, /did not run/u);
	assert.doesNotMatch(approval, /href=|example\.org/u);
	const notices = ["Notice one", 7];
	const search = forTranscript({
		output: [],
		isError: false,
		structuredOutput: {
			synthesis: "Summary",
			results: [{ url: "https://example.org/page", title: "Guide" }],
			notices,
			outputPath: "/tmp/full.txt",
		},
	});
	assert.deepEqual(search.details, {
		synthesis: "Summary",
		notices: ["Notice one"],
		outputPath: "/tmp/full.txt",
		results: [{ url: "https://example.org/page", title: "Guide" }],
	});
	const searchEnv = new sdk.NodeExecutionEnv({ cwd: dir });
	const largeSearch = forTranscript(
		await durable.executeEnvWebSearch(
			{ query: "oversized" },
			{
				env: searchEnv,
				config: { exaApiKey: "fixture" },
				context,
				fetcher: async () =>
					Response.json({
						results: [
							{ url: "https://example.org/kept", title: "Kept", summary: "short" },
							{ url: "https://example.org/huge", title: "Huge", summary: "x".repeat(80_000) },
						],
					}),
			},
		),
	);
	assert.ok(durable.isRecord(largeSearch.details));
	assert.equal(largeSearch.details["truncated"], true);
	assert.ok(
		typeof largeSearch.details["outputPath"] === "string" &&
			largeSearch.details["outputPath"].length > 0,
	);
	await rm(largeSearch.details["outputPath"], { force: true });
	const smallSearch = forTranscript(
		await durable.executeEnvWebSearch(
			{ query: "compact" },
			{
				env: searchEnv,
				config: { exaApiKey: "fixture" },
				context,
				fetcher: async () =>
					Response.json({
						results: [{ url: "https://example.org/kept", title: "Kept", summary: "short" }],
					}),
			},
		),
	);
	assert.ok(durable.isRecord(smallSearch.details));
	assert.equal(smallSearch.details["truncated"], undefined);
	const unsafe = card({ kind: "object", value: { args: ["read", "javascript:alert(1)"] } });
	assert.doesNotMatch(render(h(browserCard.callDetail, { call: unsafe })), /javascript:|href=/u);
});

await test("make form honors prefill, switches, blocked controls, and shared-only profile editing", async (t) => {
	const { render } = await page(t);
	const props = { workspace: kit.ids.workspace("test"), blocked: false, onState: () => {} };
	const start = render(h(ui.BrowserMake, props));
	assert.match(start, /Profile name: Default profile/u);
	const draft = { value: "work", edit: () => {} };
	const input = { sharedProfile: "work" };
	const profile = (pending: boolean) => {
		const actions = { sharedProfile: { pending, error: undefined } };
		return render(h(ui.Profile, { input, actions, draft, update: () => {} }));
	};
	assert.match(profile(true), /Profile name: work.*aria-busy="true".*Save/u);
	assert.doesNotMatch(profile(false), /Save/u);
	assert.match(start, /data-checked="true" data-editable="true">Browser/u);
	assert.match(start, /data-editable="true">Auto/u);
	const blocked = render(h(ui.BrowserMake, { ...props, blocked: true }));
	assert.match(blocked, /data-value="true">Profile name: Default/u);
	assert.doesNotMatch(blocked, /inert|data-input="true"/u);
	const prefill = render(
		h(ui.BrowserMake, {
			...props,
			blocked: true,
			prefill: { defaultMode: "ephemeral", disabled: ["web_search"], searchProvider: "brave" },
		}),
	);
	assert.match(prefill, /aria-busy="true"/u);
	assert.doesNotMatch(prefill, /Profile name|data-editable="true"/u);
	assert.match(prefill, /data-checked="false" data-editable="false">Web search/u);
	assert.match(prefill, /data-current="true" data-editable="false">Start fresh each session/u);
	assert.doesNotMatch(prefill, /Brave/u);
});

await test("profile drafts follow their browser and preserve edits made while saving", () => {
	const a = {},
		b = {};
	const draft = ui.editProfileDraft(a, "work-draft", "work", false);
	assert.equal(ui.visibleProfileValue(draft, a, "work"), "work-draft");
	assert.equal(ui.visibleProfileValue(draft, b, "home"), "home");
	assert.equal(ui.editProfileDraft(a, "work", "work", false), undefined);
	const pending = ui.editProfileDraft(a, "work", "work", true);
	assert.equal(ui.settleProfileDraft(pending, a, true, "work-draft", "work"), pending);
	assert.equal(ui.settleProfileDraft(pending, b, true, "work", "work"), pending);
	assert.equal(ui.settleProfileDraft(pending, a, false, "work-draft", "work"), undefined);
	assert.equal(ui.settleProfileDraft(draft, a, false, "work-draft", "work"), draft);
	assert.equal(ui.settleProfileDraft(draft, a, true, "work-draft", "work"), undefined);
});

await test(
	"the registered settings render saved values on the first ready hold and remount between Browser things",
	{ timeout: 5000 },
	async (t) => {
		const { n, workspace } = await world(t);
		const { host, render } = await page(t);
		const person = await n.person("Editor");
		const [client, serverLink] = memoryLinkPair();
		n.host.accept(serverLink, { principal: person }, context);
		host.connect(client, { principal: { kind: "server" } }, context);

		const { value: pages } = await host.registry(ThingPages, context);
		const Settings = pages.get(Kind.name)?.value.settings;
		assert.ok(Settings);
		const store = heldStoreOf(host);
		const keys = new Set<string | null>();
		function CaptureSettingsKey(params: { workspace: typeof workspace; thing: IdOf<typeof Kind> }) {
			const hold = web.useHeld(Kind.contract, params, FIELDS);
			assert.equal(hold.kind, "ready");
			const rows = ui.BrowserSettings({ held: hold.held, thing: params.thing, readOnly: false });
			assert.ok(isValidElement(rows));
			keys.add(rows.key);
			return null;
		}
		const other = await n.workspace(kit.ids.session("other-browser"));
		for (const [where, sharedProfile] of [
			[workspace, "work"],
			[other, "home"],
		] as const) {
			const thing = await n.thingIn(where, sharedProfile, {
				...DEFAULTS,
				disabled: ["browser"],
				sharedProfile,
				searchProvider: "brave",
			});
			const params = { workspace: where, thing };
			// Preload only the reference for SSR. The registered Settings part chooses which fields to read.
			const take = store.take(Kind.contract, params, paramsKey(params));
			assert.equal(take.kind, "held");
			try {
				await until(
					take.ref.state,
					(state) => state.kind !== "loading",
					withAbortSignal(t.signal, context),
				);
				assert.equal(take.ref.state.value.kind, "live");
				const readonly = render(h(Settings, { ...params, readOnly: true, kept: null }));
				assert.ok(readonly.includes(`data-value="true">Profile name: ${sharedProfile}`));
				assert.match(readonly, /data-checked="false" data-editable="false">Browser/u);
				assert.match(readonly, /data-current="true" data-editable="false">Reuse a saved profile/u);
				assert.match(readonly, /data-editable="false">Brave/u);
				const editable = render(h(Settings, { ...params, readOnly: false, kept: null }));
				assert.ok(editable.includes(`data-input="true">Profile name: ${sharedProfile}`));
				assert.match(editable, /data-editable="true">Brave/u);
				render(h(CaptureSettingsKey, params));
			} finally {
				take.give();
				store.drain();
			}
		}
		assert.equal(keys.size, 2);
	},
);
