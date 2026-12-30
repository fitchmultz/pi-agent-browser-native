import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHost, defineFacet as hostFacet } from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ExecutionError, FileError } from "@earendil-works/pi-durable/env";
import {
	BACKGROUND_CONTEXT as context,
	awaitWithContext,
	collectedByKey,
	collectedByPlugin,
	contribute,
	createLanguage,
	defineFacet,
	int,
	type IdOf,
	type InterfaceRef,
	memoryLinkPair,
	type PiRoamPrincipal,
	type RefState,
	Translations,
	Session,
	translationsFacet,
	type Watchable,
	type Writable,
	until,
	Workspace,
	withTicks,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import {
	MachineProcesses,
	MachineFetches,
	type MachineProcess,
	type MachineProcessStarter,
	type MachineFetcher,
} from "@earendil-works/pi-roam/v1/worker/environments";
import {
	type HarnessPart,
	HeldThings,
	type HeldThing,
	type InterfaceHeld,
	type OpenHarness,
	type SessionObjects,
	InterfaceHarnessParts,
	KindTools,
	SessionHarness,
	ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import * as web from "@earendil-works/pi-roam/v1/web";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";
import type {
	CardCall,
	Label,
	NestedCall,
	ToolCall,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { createElement as h, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
import browserWorker, { forTranscript, searchAvailable } from "../../roam/worker.ts";
import { installedTool } from "../../node_modules/@earendil-works/pi-roam/dist/plugins/harness/installed-tool.js";
import {
	heldStoreOf,
	paramsKey,
} from "../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/held-store.js";

// Node has no CSS loader. Keep the real card components and Elanor markup in these server renders.
const hooks = registerHooks({
	load(url, ctx, next) {
		if (url.endsWith("/tool-cards.module.css")) {
			return { format: "module", shortCircuit: true, source: "export default {};" };
		}
		return next(url, ctx);
	},
});
const { browserCard, searchCard } = await import("../../roam/tool-cards.tsx").finally(() =>
	hooks.deregister(),
);
const { default: browserWeb } = await import("../../roam/web.tsx");

const root = fileURLToPath(new URL("../../roam/", import.meta.url));
const name = "fitchmultz.agent-browser";
const session = kit.ids.session("browser-test");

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
	assert.equal(manifest.$schema, "https://pi.dev/schemas/pi-roam-plugin.schema.json");
	assert.equal(manifest.name, name);
	assert.equal(manifest.version, pkg.version);
	assert.equal(manifest.version, parentPkg.version);
	assert.deepEqual(manifest.requires, ["pi.harness", "pi.environments"]);
	assert.equal(pkg.name, "pi-agent-browser-native-roam");
	assert.equal(pkg.private, true);
	assert.equal(pkg.type, "module");
	assert.deepEqual(pkg.exports, { "./contract": "./contract.ts" });
	const peerDependencies = {
		"@earendil-works/pi-roam": "^1.12.0",
		react: "^19.0.0",
		"@earendil-works/elanor-react": "*",
	};
	assert.deepEqual(pkg.peerDependencies, peerDependencies);
	assert.deepEqual(
		pkg.peerDependenciesMeta,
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

async function world(t: TestContext) {
	const n = await kit.kindServer({ name, root, server }, Kind, context);
	t.after(() => n.close());
	const workspace = await n.workspace(session);
	const store = await n.host.get(AgentBrowserStore, {}, context);
	t.after(() => store.release());
	return { n, workspace, store };
}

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

const loopback = "http://127.0.0.1:9888/json/";
const endpoint = "ws://127.0.0.1:9888/devtools/browser/fixture";

function machines(dir = "") {
	const calls: string[][] = [];
	const requests: string[] = [];
	const writes: string[] = [];
	const tabs = new Set<string>();
	const cleanup: string[] = [];
	function browserReply(argv: readonly string[]) {
		if (argv.includes("batch")) {
			const steps: unknown = JSON.parse(argv.at(-1) ?? "null");
			if (Array.isArray(steps)) {
				return steps.map((command: unknown) => ({
					command,
					success: true,
					data: {
						path:
							Array.isArray(command) && typeof command.at(-1) === "string"
								? String(command.at(-1))
								: undefined,
					},
				}));
			}
		}
		if (argv.includes("click")) {
			return { confirmation_required: true, confirmation_id: "approval-3", action: "click" };
		}
		if (argv.includes("snapshot")) {
			return { snapshot: 'button "Next" [ref=e1]\n'.repeat(2500) };
		}
		if (argv.includes("get") && argv.includes("report")) {
			return { report: "x".repeat(30 * 1024) };
		}
		if (argv.includes("screenshot")) {
			return { path: argv.at(-1) };
		}
		if (argv.includes("--cdp")) {
			tabs.add("target");
			return { targetId: "target" };
		}
		if (argv.includes("cdp-url")) {
			return { cdpUrl: endpoint };
		}
		if (argv.includes("info")) {
			if (dir !== "") {
				const sessionName = argv[argv.indexOf("--session") + 1];
				if (sessionName !== undefined) {
					writeFileSync(join(dir, `${sessionName}.pid`), "4242");
					return { active: true, pid: 4242, socketDir: dir };
				}
			}
			return { active: true };
		}
		return argv.includes("close") ? { closed: true } : { title: "Browser fixture" };
	}
	const processes: MachineProcessStarter = {
		start: async (_env, { argv, onStdout }) => {
			calls.push([...argv]);
			const done = Promise.withResolvers<number>();
			return {
				exited: done.promise,
				write: (chunk) => {
					writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
				},
				closeStdin: () => {
					const data = browserReply(argv);
					onStdout(new TextEncoder().encode(JSON.stringify({ success: true, data })));
					done.resolve(0);
				},
				close: () => done.reject(new Error("closed")),
			};
		},
	};
	const fetches: MachineFetcher = {
		fetch: (_env, ctx) => async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			requests.push(url);
			if (ctx === context) {
				cleanup.push(url);
			}
			if (url === loopback + "version") {
				return Response.json({ webSocketDebuggerUrl: endpoint });
			}
			if (url === loopback + "list") {
				return Response.json([...tabs].map((id) => ({ id })));
			}
			if (url === loopback + "close/target") {
				tabs.delete("target");
				return new Response("closing");
			}
			return Response.json({
				results: [{ url: "https://example.org", title: "Search fixture", summary: "Summary" }],
			});
		},
	};
	return { processes, fetches, calls, writes, requests, cleanup };
}

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-browser-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function environment(t: TestContext, values: Record<string, string | undefined>) {
	function apply(key: string, value: string | undefined) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	for (const [key, value] of Object.entries(values)) {
		const previous = process.env[key];
		t.after(() => apply(key, previous));
		apply(key, value);
	}
}

function unusedHarnessField(): never {
	throw new Error("Unused test harness field");
}

type MachineControl = {
	readonly name: Writable<string>;
	readonly status: Writable<"ready" | "unavailable">;
	readonly state: Writable<RefState>;
	readonly locations: Writable<OpenHarness["locations"]["value"]>;
	readonly env: sdk.NodeExecutionEnv;
	readonly watched: {
		readonly name: Watchable<string>;
		readonly status: Watchable<"ready" | "unavailable">;
	};
};

async function packagedBrowser(t: TestContext) {
	const dir = await fixture(t);
	const config = join(dir, "config.json");
	environment(t, {
		HOME: dir,
		TMPDIR: dir,
		EXA_API_KEY: "fixture",
		BRAVE_API_KEY: undefined,
		PI_AGENT_BROWSER_GLOBAL_CONFIG: config,
		PI_AGENT_BROWSER_CONFIG: undefined,
	});
	// As installed: the host's API is outside the plugin source root, beside the consumer package.
	const packageDir = join(dir, "package");
	const plugin = join(packageDir, "roam");
	await cp(root, plugin, { recursive: true });
	await cp(join(root, "../package.json"), join(packageDir, "package.json"));
	await cp(join(root, "../src"), join(packageDir, "src"), { recursive: true });
	return { packageDir, plugin, dir, config };
}

async function loadedWorker(
	t: TestContext,
	resolveEnv?: (
		env: sdk.NodeExecutionEnv,
		...args: Parameters<OpenHarness["env"]>
	) => ReturnType<OpenHarness["env"]>,
) {
	const { plugin, dir, config } = await packagedBrowser(t);
	const machine = machines(dir);
	let machineControl: MachineControl | undefined;
	const facet = defineFacet((host) => {
		host.serve(MachineProcesses, { compose: () => machine.processes });
		host.serve(MachineFetches, { compose: () => machine.fetches });
		host.serve(SessionHarness, { compose: (table) => table[0]?.value });
		contribute(host, "test.harness", (self) => {
			const env = new sdk.NodeExecutionEnv({ cwd: dir });
			const machineName = self.writable("Local");
			const machineStatus = self.writable<"ready" | "unavailable">("ready");
			const machineRefState = self.writable<RefState>({ kind: "live" });
			const locationValues = self.writable<OpenHarness["locations"]["value"]>({
				[kit.ROOT_CONVERSATION]: {
					machine: kit.ids.thing("local", Machine),
					folder: kit.ids.folder(dir),
				},
			});
			machineControl = {
				name: machineName,
				status: machineStatus,
				state: machineRefState,
				locations: locationValues,
				env,
				watched: {
					name: self.derive([machineName], ([value]) => value),
					status: self.derive([machineStatus], ([value]) => value),
				},
			};
			const locations = self.derive([locationValues], ([value]) => value);
			self.contribute(SessionHarness, {
				get durable(): OpenHarness["durable"] {
					return unusedHarnessField();
				},
				closing: false,
				get deadline(): OpenHarness["deadline"] {
					return unusedHarnessField();
				},
				get active(): OpenHarness["active"] {
					return unusedHarnessField();
				},
				objects: undefined,
				location: async () => undefined,
				locations,
				env: async (at, ctx) => (resolveEnv === undefined ? env : resolveEnv(env, at, ctx)),
				ready: async () => {},
				submit: () => unusedHarnessField(),
			} satisfies OpenHarness);
		});
		host.serve(InterfaceHarnessParts, {
			compose: (table, ctx) =>
				collectedByPlugin(table, (part) => part.interface.name, ctx.report.bind(ctx)),
		});
		host.serve(ThingHarnessParts, {
			compose: (table, ctx) => collectedByKey(table, (part) => part.kind, ctx.report.bind(ctx)),
		});
		host.serve(KindTools, {
			compose: (table, ctx) => collectedByKey(table, (entry) => entry.kind, ctx.report.bind(ctx)),
		});
	});
	const start = () =>
		kit.testPlugin(
			plugin,
			{ kind: "worker", session, stubs: [{ name: "test.machine", facet }] },
			context,
		);
	return {
		machine,
		start,
		dir,
		config,
		control: () => {
			if (machineControl === undefined) {
				throw new Error("The worker test harness has not loaded");
			}
			return machineControl;
		},
	};
}

class Remote extends sdk.NodeExecutionEnv {
	override readonly id = "remote";
}

await test("the session offers one script-only browser on its first request and withdraws it with the holding", async (t) => {
	const { packageDir } = await packagedBrowser(t);
	const environments = fileURLToPath(
		new URL("../../node_modules/@earendil-works/pi-roam/plugins/environments/", import.meta.url),
	);
	const host = await kit.testServer({ plugins: [packageDir, kit.TEST_MODEL_PROVIDER] }, context);
	try {
		const machine = await host.host.root(async (ctx) => {
			const device = await ctx.get(OneThing, { kind: ThisDevice.name });
			return kit.ids.thing(await until(device.thing, (id) => id !== "", ctx), ThisDevice);
		}, context);
		const worker = await kit.testHarness(
			host,
			{
				plugins: [packageDir, environments],
				location: { machine, folder: kit.ids.folder(host.home) },
			},
			context,
		);
		try {
			const open = await worker.harness(context);
			const conversation = await open.durable.root(context);
			worker.respond([
				sdk.fauxAssistantMessage(
					sdk.fauxToolCall("codemode", {
						code: `const namespace = "fitchmultz__agent_browser";
							text(await api(namespace));
							return (await describeNamespace(namespace)).instructions;`,
					}),
					{ stopReason: "toolUse" },
				),
				sdk.fauxAssistantMessage("done"),
			]);
			await worker.ask("Inspect the browser", context);
			const docs = worker.results()[0]?.text ?? "";
			assert.match(docs, /tools\.agent_browser\(args:/u);
			assert.match(docs, /snapshot -i/u);
			assert.match(docs, /batch --bail/u);
			assert.match(docs, /result\.images.*image\(block\)/u);
			const sections = worker.sections();
			assert.match(sections.get("codemode") ?? "", /fitchmultz__agent_browser:/u);
			assert.match(sections.get("agent-browser") ?? "", /agent_browser_web_search/u);
			assert.doesNotMatch(
				sections.get("agent-browser") ?? "",
				/fitchmultz__agent_browser|\/browser-auth/u,
			);
			const agent = await conversation.agent(context);
			const names = (tools: typeof agent.callable) =>
				tools.map((tool) => tool.name).filter((key) => key.startsWith("agent_browser"));
			assert.deepEqual(names(agent.tools), ["agent_browser_web_search"]);
			assert.deepEqual(names(agent.callable), ["agent_browser", "agent_browser_web_search"]);
			const holding = (await worker.host.registry(HeldThings, context)).value;
			assert.ok(holding && open.objects);
			const declaration = (await worker.host.registry(KindTools, context)).value.get(
				Kind.name,
			)?.value;
			assert.ok(declaration);
			const tools = { tools: declaration.tools(open.objects) };
			assert.deepEqual(kit.toolNames(tools), ["config", "configure", "switch"]);
			const activeSession = (await worker.host.registry(sdk.WorkerRuntime, context)).value.session;
			const things = await kit.thingsStore(host.host, context);
			const { person } = await kit.owner(host, context);
			const by = { kind: "person", person } as const;
			const thing = await things.make(
				{
					workspace: activeSession,
					name: "Test browser",
					kind: Kind.name,
					input: DEFAULTS,
					by,
				},
				context,
			);
			await things.setRole(
				{
					workspace: activeSession,
					thing,
					party: { kind: "agent", session: activeSession },
					role: "admin",
					by,
					source: by,
				},
				context,
			);
			const chordContext = sdk.withChordHost(worker.host, context);
			const run = async (tool: string, args: object = {}): Promise<unknown> =>
				JSON.parse(await kit.runTool(tools, tool, { thing, ...args }, chordContext));
			assert.deepEqual(await run("config"), DEFAULTS);
			assert.deepEqual(
				await run("configure", { change: { sharedProfile: " Test", searchProvider: "off" } }),
				{ thing },
			);
			assert.deepEqual(await run("switch", { change: { tool: "web_search", on: true } }), []);
			assert.deepEqual(await run("config"), { ...DEFAULTS, sharedProfile: "Test" });
			// End the real session pair, not just an individual browser grant.
			holding.agent.release();
			await nextTurn();
			assert.equal(open.objects, undefined);
			const withdrawn = await conversation.agent(context);
			assert.deepEqual(names(withdrawn.tools), []);
			assert.deepEqual(names(withdrawn.callable), []);
			assert.deepEqual(worker.errors, []);
		} finally {
			await worker.close(context);
		}
	} finally {
		await host.close(context);
	}
});

// The registry erases the kind parameter. Narrow the callback after checking the declaring kind.
function browserPart(
	value: unknown,
): value is (held: readonly HeldThing<typeof Kind>[], objects: SessionObjects) => HarnessPart {
	return typeof value === "function";
}

type MachineHarness = (
	held: readonly InterfaceHeld<typeof Machine>[],
	objects: SessionObjects,
) => HarnessPart;

function machinePart(value: unknown): value is MachineHarness {
	return typeof value === "function";
}

function followPart(give: () => HarnessPart, onGive: (part: HarnessPart) => void) {
	let stop: (() => void) | undefined;
	const refresh = () => {
		const part = give();
		const before = stop;
		stop = part.again?.(refresh);
		before?.();
		onGive(part);
	};
	refresh();
	return () => stop?.();
}

for (const starts of [false, true]) {
	await test(`the worker releases its end callback after ${starts ? "normal disposal" : "failed initialization"}`, async () => {
		const host = createHost({
			address: Session({ session }),
			principal: { kind: "worker", session } as const,
			onError: () => {},
		});
		const ended = new Set<Parameters<sdk.WorkerRuntime["atEnd"]>[0]>();
		const registered = Promise.withResolvers<undefined>();
		const unregistered = Promise.withResolvers<undefined>();
		const runtimeStub = defineFacet((registries) => {
			registries.serve(sdk.WorkerRuntime, {
				compose: () => ({
					session: starts ? session : kit.ids.session(""),
					get host(): never {
						return unusedHarnessField();
					},
					get store(): never {
						return unusedHarnessField();
					},
					get images(): never {
						return unusedHarnessField();
					},
					dir: "",
					idleMs: 0,
					codemode: { worker: undefined },
					ending: false,
					close: () => {},
					end: () => {},
					atEnd: (step) => {
						ended.add(step);
						registered.resolve(undefined);
						return () => {
							ended.delete(step);
							unregistered.resolve(undefined);
						};
					},
				}),
			});
			registries.serve(MachineProcesses, { compose: () => machines().processes });
			registries.serve(MachineFetches, { compose: () => machines().fetches });
			registries.serve(SessionHarness, { compose: () => undefined });
			registries.serve(ThingHarnessParts, { compose: () => new Map() });
			registries.serve(InterfaceHarnessParts, { compose: () => new Map() });
			registries.serve(KindTools, { compose: () => new Map() });
		});
		try {
			type WorkerPrincipal = Extract<PiRoamPrincipal, { kind: "worker" }>;
			await host.load(
				[
					{ name: "test.runtime", facet: hostFacet<WorkerPrincipal>(runtimeStub.setup) },
					{ name, facet: hostFacet<WorkerPrincipal>(browserWorker.setup) },
				],
				context,
			);
			const deadline = kit.within("browser worker lifecycle", context);
			await awaitWithContext(registered.promise, deadline);
			if (starts) {
				assert.equal(ended.size, 1);
				await host.close(context);
			}
			await awaitWithContext(unregistered.promise, deadline);
			assert.equal(ended.size, 0);
		} finally {
			await host.close(context);
		}
	});
}

async function invoke(
	part: HarnessPart,
	location: string | sdk.NodeExecutionEnv,
	tool: "codemode" | "agent_browser_web_search",
	args: Record<string, string>,
	cwd?: string,
	restart?: { file: string; remote: boolean },
) {
	const models = sdk.createModels();
	const faux = sdk.fauxProvider({ provider: "roam-test", tokensPerSecond: 1_000_000 });
	models.setProvider(faux.provider);
	const registry = sdk.createRegistry();
	const sandbox = tool === "codemode" ? new sdk.CodemodeSandbox() : undefined;
	if (sandbox) {
		registry.install(sdk.createCodemodeExtension({ sandbox, models: false }));
	}
	const tools: NonNullable<sdk.Extension["tools"]> = part.tools ?? [];
	registry.install({
		name: Kind.name,
		tools: tools.map(installedTool),
		sections: part.prompt ?? [],
	});
	const Env = restart?.remote === true ? Remote : sdk.NodeExecutionEnv;
	const env = typeof location === "string" ? new Env({ cwd: location }) : location;
	const harness = await sdk.Harness.open(
		restart ? await openNodeSqliteStorage(restart.file) : new sdk.MemoryStorage(),
		{ models, registry, env: () => env },
		context,
	);
	try {
		const model = faux.getModel();
		const conversation = await harness.root(context, {
			agent: { cwd: cwd ?? env.cwd, model: { provider: model.provider, modelId: model.id } },
		});
		faux.setResponses([
			sdk.fauxAssistantMessage(sdk.fauxToolCall(tool, args), { stopReason: "toolUse" }),
			sdk.fauxAssistantMessage("done"),
		]);
		const submission = await conversation.submit({ type: "input", content: "run" }, context);
		await submission.wait(context);
		const doc = durable.createAgentBrowserStateDoc((definition) => sdk.defineDoc(definition));
		const saved = await harness.snapshot(doc, conversation.id, context);
		const entries = await conversation.entries({}, 100, undefined, context);
		const system = entries.items.find((item) => sdk.SystemEntry.is(item))?.model?.[0];
		const result = entries.items.find((item) => sdk.ToolResultEntry.is(item))?.model?.[0];
		assert.equal(result?.role, "toolResult");
		return {
			id: conversation.id,
			output: result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join(""),
			images: result.content.filter((block) => block.type === "image"),
			details: result.details,
			sections: system?.role === "system" ? system.sections : undefined,
			state: durable.parseLogicalState(saved?.state),
		};
	} finally {
		await harness.close(context);
		await sandbox?.close();
	}
}

async function assertMatchesDurableTools(part: HarnessPart, sessionId: string) {
	const extension = durable.createAgentBrowserDurableExtension({
		sessionId,
		webSearch: { enabled: true },
	});
	try {
		for (const { execute: _execute, subject, ...tool } of extension.tools) {
			const actual = part.tools?.find((item) => item.name === tool.name);
			assert.partialDeepStrictEqual(actual, tool);
			assert.ok(typeof actual?.subject === "function");
			const sample =
				tool.name === "agent_browser"
					? { args: ["open", "https://example.org"] }
					: { query: "pi roam", provider: "exa" };
			assert.deepEqual(actual.subject(sample), subject(sample));
		}
	} finally {
		await extension.dispose();
	}
}

await test("real worker facet follows live switches, routes Durable calls to the machine, and disposes the browser", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", { ...DEFAULTS, defaultMode: "ephemeral" });
	const { machine, start, dir, config } = await loadedWorker(t);
	let beforeClosing: number;
	let worker = await start();
	async function currentPart() {
		const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
			Kind.name,
		)?.value;
		assert.ok(entry && entry.kind === Kind.name && browserPart(entry.part));
		return entry.part;
	}
	try {
		let part = await currentPart();
		await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
			const here = await ctx.get(Workspace, { workspace });
			const objects = {
				here,
				get agent(): never {
					throw new Error("no agent");
				},
				given: async (): Promise<never> => {
					throw new Error("no harness");
				},
			};
			const held = {
				thing,
				workspace,
				ref,
				depth: 0,
				kind: Kind.name,
				implements: AgentTools.name,
				granted: ref.granted,
			};
			const give = () => part([held], objects);
			let initial = give();
			assert.deepEqual(kit.toolNames(initial), ["agent_browser"]);
			await initial.ready?.(ctx);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser", "agent_browser_web_search"]);
			initial = give();
			delete process.env.EXA_API_KEY;
			await initial.ready?.(ctx);
			const disconnected = give();
			assert.deepEqual(kit.toolNames(disconnected), ["agent_browser"]);
			process.env.EXA_API_KEY = "fixture";
			await disconnected.ready?.(ctx);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser", "agent_browser_web_search"]);
			assert.deepEqual(kit.toolNames(part([], objects)), []);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser"]);
			await give().ready?.(ctx);
			initial = give();
			await assertMatchesDurableTools(initial, session);
			const stdin = "document.title";
			const file = join(dir, "session.sqlite");
			const evaluate = {
				code: `return await tools.agent_browser({ args: ["eval", "--stdin"], stdin: ${JSON.stringify(stdin)} });`,
			};
			const local = { file, remote: false };
			const first = await invoke(initial, dir, "codemode", evaluate, dir, local);
			assert.equal(
				first.sections?.["agent-browser"],
				[
					"<agent-browser>",
					durable.BROWSER_PROMPT_SNIPPET,
					...durable.BROWSER_PROMPT_GUIDELINES,
					durable.WEB_SEARCH_PROMPT_SNIPPET,
					...durable.WEB_SEARCH_PROMPT_GUIDELINES,
					"</agent-browser>",
				].join("\n"),
			);
			assert.match(first.output, /Browser fixture/u);
			assert.doesNotMatch(first.output, /"images":/u);
			assert.equal(first.state?.sessionNamespace, session);
			assert.deepEqual(machine.writes, [stdin]);
			const browserOnly = await invoke(disconnected, dir, "codemode", { code: "return 1;" }, dir);
			assert.equal(
				browserOnly.sections?.["agent-browser"],
				[
					"<agent-browser>",
					durable.BROWSER_PROMPT_SNIPPET,
					...durable.BROWSER_PROMPT_GUIDELINES,
					"</agent-browser>",
				].join("\n"),
			);
			await worker.close(context);
			worker = await start();
			part = await currentPart();
			initial = give();
			await initial.ready?.(ctx);
			assert.deepEqual(kit.toolNames(give()), ["agent_browser", "agent_browser_web_search"]);
			initial = give();
			const project = join(dir, "project");
			await mkdir(project);
			const shot = "project/page.png";
			const png =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
			await writeFile(join(dir, shot), Buffer.from(png, "base64"));
			const screenshot = (path: string) => ({
				code: `const result = await tools.agent_browser({ args: ["screenshot", ${JSON.stringify(path)}] });
					for (const block of result.images) image(block);
					return result.screenshotPath;`,
			});
			const relative = await invoke(initial, dir, "codemode", screenshot("page.png"), project);
			assert.deepEqual(
				relative.images,
				[{ type: "image", data: png, mimeType: "image/png" }],
				relative.output,
			);
			await writeFile(join(project, "second.png"), Buffer.from(png, "base64"));
			const batch = [
				"batch",
				JSON.stringify([
					["screenshot", "page.png"],
					["screenshot", "second.png"],
				]),
			];
			const images = await invoke(
				initial,
				dir,
				"codemode",
				{
					code: `const result = await tools.agent_browser({ args: ${JSON.stringify(batch)} });
					for (const block of result.images) image(block);
					return result.images.length;`,
				},
				project,
			);
			assert.deepEqual(images.images, [relative.images[0], relative.images[0]], images.output);
			const moved = { file, remote: true };
			const image = await invoke(initial, dir, "codemode", screenshot(shot), dir, moved);
			assert.equal(image.id, first.id);
			assert.match(image.output, /project\/page\.png/u);
			assert.equal(image.state?.rootId, first.state.rootId);
			assert.equal(image.state.lastMachineId, "remote");
			assert.equal(image.state.routeGeneration, first.state.routeGeneration + 1);
			assert.deepEqual(
				image.images,
				[{ type: "image", data: png, mimeType: "image/png" }],
				image.output,
			);
			await writeFile(
				config,
				JSON.stringify({ webSearch: { exaApiKey: "!test -f page.png && printf fixture" } }),
			);
			delete process.env.EXA_API_KEY;
			assert.ok(machine.calls.some((argv) => argv.includes("--session") && argv.includes("eval")));
			const query = { query: "fixture", searchType: "auto" };
			const search = await invoke(initial, dir, "agent_browser_web_search", query, project);
			assert.match(search.output, /Search fixture/u);
			assert.equal(
				search.sections?.["agent-browser"],
				[
					"<agent-browser>",
					durable.WEB_SEARCH_PROMPT_SNIPPET,
					...durable.WEB_SEARCH_PROMPT_GUIDELINES,
					"</agent-browser>",
				].join("\n"),
			);
			assert.match(machine.requests[0] ?? "", /exa\.ai/u);
			await writeFile(
				config,
				JSON.stringify({
					webSearch: {
						exaApiKey: "!printf secret-on-stderr >&2; printf secret-on-stdout; exit 7",
					},
				}),
			);
			const failedSearch = await invoke(initial, dir, "agent_browser_web_search", query, project);
			assert.match(failedSearch.output, /Could not resolve EXA_API_KEY/u);
			assert.doesNotMatch(failedSearch.output, /secret-on-|is not configured|isn’t set up/u);
			assert.equal(machine.requests.length, 1);
			await writeFile(config, JSON.stringify({ webSearch: { enabled: false } }));
			const blocked = await invoke(initial, dir, "agent_browser_web_search", { query: "blocked" });
			assert.match(blocked.output, /isn’t set up/u);
			assert.equal(machine.requests.length, 1);

			const refreshed = Promise.withResolvers<boolean>();
			const stop = initial.again?.(() => refreshed.resolve(true));
			try {
				await store.setSettings({ thing, change: { searchProvider: "off" } }, ctx);
				await refreshed.promise;
			} finally {
				stop?.();
			}
			await kit.refused(kit.runTool(initial, "agent_browser_web_search", {}, ctx));
			assert.deepEqual(kit.toolNames(give()), ["agent_browser"]);
			await t.test(
				"browser calls honor mode changes and revocation during machine setup",
				async () => {
					const duringSetup = (change: () => Promise<unknown>) => {
						const env = new sdk.NodeExecutionEnv({ cwd: dir });
						const resolve = env.absolutePath.bind(env);
						env.absolutePath = async (path, callContext) => {
							if (path === "~") {
								env.absolutePath = resolve;
								await change();
							}
							return resolve(path, callContext);
						};
						return invoke(give(), env, "codemode", {
							code: 'return await tools.agent_browser({ args: ["get", "title"] });',
						});
					};
					await store.setSettings({ thing, change: { defaultMode: "shared" } }, ctx);
					const switched = await duringSetup(() =>
						store.setSettings({ thing, change: { defaultMode: "ephemeral" } }, ctx),
					);
					assert.equal(switched.state?.mode, "ephemeral");
					const before = machine.calls.length;
					const revoked = await duringSetup(() =>
						store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx),
					);
					assert.match(revoked.output, /no longer available/u);
					assert.equal(machine.calls.length, before);
					await store.switchTool({ thing, change: { tool: "browser", on: true } }, ctx);
				},
			);
			for (const sharedProfile of ["work", ""]) {
				const home = join(dir, ".pi", "agent-browser");
				const profile =
					sharedProfile === "" ? join(home, "profile") : join(home, "profiles", sharedProfile);
				await mkdir(profile, { recursive: true });
				await writeFile(join(profile, "DevToolsActivePort"), "9888\n/devtools/browser/fixture");
				await store.setSettings({ thing, change: { defaultMode: "shared", sharedProfile } }, ctx);
				const getTitle = { code: 'return await tools.agent_browser({ args: ["get", "title"] });' };
				const shared = await invoke(give(), dir, "codemode", getTitle, dir, local);
				assert.match(shared.output, /Browser fixture/u);
				assert.ok(shared.state);
				assert.equal(shared.state.profile, sharedProfile === "" ? undefined : sharedProfile);
				if (sharedProfile !== "") {
					assert.ok(!machine.requests.includes(loopback + "close/target"));
					const sharedSession = shared.state.rootId;
					assert.ok(
						machine.calls.some((args) => args.includes(sharedSession) && args.includes("title")),
					);
					await store.setSettings({ thing, change: { defaultMode: "ephemeral" } }, ctx);
					const fresh = await invoke(give(), dir, "codemode", getTitle, dir, local);
					assert.ok(fresh.state);
					const sessionName = fresh.state.activeFreshSession;
					assert.ok(sessionName !== undefined);
					assert.notEqual(sessionName, sharedSession);
					const dispatched = machine.calls.findLast((args) => args.includes("title"));
					assert.ok(dispatched);
					assert.ok(dispatched.includes(sessionName));
					assert.equal(fresh.state.tabMarker, undefined);
					assert.equal(fresh.state.profile, undefined);
					assert.ok(machine.requests.includes(loopback + "close/target"));
					assert.ok(
						machine.calls.some((args) => args.includes(sharedSession) && args.includes("close")),
					);
				}
			}
			assert.ok(machine.requests.includes(loopback + "version"));
			assert.ok(machine.requests.includes(loopback + "list"));
			await store.switchTool({ thing, change: { tool: "manage", on: false } }, ctx);
			await store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx);
			await kit.refused(kit.runTool(initial, "agent_browser", {}, ctx));
			assert.equal(give().kindTools, "withheld");
			assert.deepEqual(kit.toolNames(give()), []);
			await store.switchTool({ thing, change: { tool: "browser", on: true } }, ctx);
			const before = give();
			const overrideWorkspace = await n.workspace(session);
			const override = await n.thingIn(overrideWorkspace, "Nearest", {
				...DEFAULTS,
				sharedProfile: "nearest",
			});
			await n.holding(
				{ kind: "worker", session },
				overrideWorkspace,
				override,
				async (overrideRef) => {
					const switched = part(
						[
							held,
							{
								...held,
								workspace: overrideWorkspace,
								thing: override,
								ref: overrideRef,
								granted: overrideRef.granted,
							},
						],
						objects,
					);
					assert.deepEqual(kit.toolNames(switched), ["agent_browser"]);
					await assert.rejects(
						kit.runTool(before, "agent_browser", {}, ctx),
						/settings no longer apply/u,
					);
				},
			);
			assert.deepEqual(kit.toolNames(part([], objects)), []);
			await kit.refused(kit.runTool(before, "agent_browser", {}, ctx));
			const granted = give();
			assert.deepEqual(kit.toolNames(granted), ["agent_browser"]);
			await n.role(workspace, thing, { kind: "agent", session }, "none");
			await kit.refused(kit.runTool(granted, "agent_browser", {}, ctx));
		});
	} finally {
		beforeClosing = machine.cleanup.length;
		await worker.close(context);
	}
	assert.deepEqual(worker.errors, []);
	assert.ok(machine.cleanup.slice(beforeClosing).includes(loopback + "close/target"));
	assert.ok(machine.calls.some((argv) => argv.includes("close")));
});

await test("search rechecks settings after machine configuration and only reads secret stdout", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	const { start, dir, config, machine } = await loadedWorker(t);
	const fetch = t.mock.method(machine.fetches, "fetch");
	const worker = await start();
	t.after(() => worker.close(context));
	const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(entry && browserPart(entry.part));
	const part = entry.part;
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				return unusedHarnessField();
			},
			given: async () => unusedHarnessField(),
		};
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const give = () => part([held], objects);
		await give().ready?.(ctx);
		const read = withTicks(ref, "use");
		assert.ok(read);
		const env = new sdk.NodeExecutionEnv({ cwd: dir });
		const query = { query: "fixture" };
		const run = () => invoke(give(), env, "agent_browser_web_search", query);
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const readTextFile = env.readTextFile.bind(env);
		const gating = t.mock.method(
			env,
			"readTextFile",
			async (...[path, callContext]: Parameters<typeof env.readTextFile>) => {
				if (path === config) {
					entered.resolve(undefined);
					await release.promise;
				}
				return readTextFile(path, callContext);
			},
		);
		await writeFile(config, JSON.stringify({ webSearch: { exaApiKey: "!fixture" } }));
		const inFlight = run();
		try {
			await awaitWithContext(entered.promise, kit.within("remote config setup", ctx));
			await store.setSettings({ thing, change: { searchProvider: "off" } }, ctx);
			await until(
				read.searchProvider,
				(provider) => provider === "off",
				kit.within("search disabled", ctx),
			);
		} finally {
			release.resolve(undefined);
		}
		assert.match((await inFlight).output, /tool is no longer available/u);
		assert.deepEqual(machine.requests, []);
		assert.equal(fetch.mock.callCount(), 1, "search must not allocate a cleanup fetcher");
		gating.mock.restore();
		await store.setSettings({ thing, change: { searchProvider: "auto" } }, ctx);
		await until(
			read.searchProvider,
			(provider) => provider === "auto",
			kit.within("search restored", ctx),
		);
		delete process.env.EXA_API_KEY;
		await give().ready?.(ctx);
		for (const outcome of ["timeout", "aborted", "empty", "stdout"] as const) {
			const command = t.mock.method(
				env,
				"exec",
				async (...[_command, options, callContext]: Parameters<typeof env.exec>) => {
					assert.equal(options?.timeout, 10);
					if (outcome === "timeout" || outcome === "aborted") {
						return {
							ok: false,
							error: new ExecutionError(outcome, "private command detail"),
						} as const;
					}
					assert.ok(options.onOutput);
					Reflect.apply(options.onOutput, undefined, ["unattributed", callContext]);
					options.onOutput("private stderr", callContext, { stream: "stderr" });
					if (outcome === "stdout") {
						options.onOutput("  fixture\n", callContext, { stream: "stdout" });
					}
					return { ok: true, value: { exitCode: 0 } } as const;
				},
			);
			try {
				const result = await run();
				assert.equal(command.mock.callCount(), 1);
				assert.doesNotMatch(result.output, /unattributed|private stderr|private command detail/u);
				if (outcome === "stdout") {
					assert.match(result.output, /Search fixture/u);
					assert.equal(machine.requests.length, 1);
				} else {
					assert.match(result.output, /secret command/u);
					assert.deepEqual(machine.requests, []);
				}
			} finally {
				command.mock.restore();
			}
		}
	});
});

await test("settled nested browser approval keeps its pending approval card", async (t) => {
	const { n, workspace } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", { ...DEFAULTS, defaultMode: "ephemeral" });
	const { start, dir } = await loadedWorker(t);
	const worker = await start();
	t.after(() => worker.close(context));
	const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(entry && entry.kind === Kind.name && browserPart(entry.part));
	const part = entry.part;
	const { render } = await page(t);
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				throw new Error("no agent");
			},
			given: async (): Promise<never> => {
				throw new Error("no harness");
			},
		};
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const initial = part([held], objects);
		await initial.ready?.(ctx);
		const result = await invoke(initial, dir, "codemode", {
			code: 'return await tools.agent_browser({ args: ["click", "@e3"] });',
		});
		assert.ok(durable.isRecord(result.details));
		const listed = result.details.calls;
		assert.ok(Array.isArray(listed) && listed.length === 1);
		const call: unknown = listed[0];
		assert.ok(durable.isRecord(call));
		assert.equal(call.name, "agent_browser");
		assert.equal(call.status, "ok");
		assert.equal(call.args, '{"args":["click","@e3"]}');
		assert.match(result.output, /Confirmation required/u);
		const subject = call.subject;
		assert.ok(durable.isRecord(subject));
		assert.equal(subject.confirmationRequired, true);
		assert.equal(subject.confirmationAction, "click");
		assert.equal(subject.confirmationId, "approval-3");
		assert.ok(typeof subject.confirmationMessage === "string");
		assert.match(subject.confirmationMessage, /confirm approval-3.*deny approval-3/u);
		// A settled card fixture with only subject verifies the confirmation fallback.
		const nested: NestedCall = {
			...card({ kind: "object", value: { args: ["click", "@e3"] } }),
			toolCall: "call/c1",
			depth: 1,
			subject: {
				command: "click",
				confirmationRequired: true,
				confirmationAction: "click",
				confirmationId: "approval-3",
				confirmationMessage: subject.confirmationMessage,
			},
		};
		const toolCall: ToolCall = { ...nested, output: "", images: [], diagnostics: [] };
		const label = browserCard.describe(nested);
		assert.equal(words(label), "Waiting for approval to run “click”");
		assert.notEqual(words(label), "Clicked an element");
		assert.equal(browserCard.hasResult(toolCall), true);
		assert.equal(
			words(browserCard.describe({ ...nested, subject: { command: "click" } })),
			"Clicked an element",
		);
		const html = render(h(browserCard.callDetail, { call: nested }));
		assert.match(html, /Waiting for approval/u);
		assert.match(html, /Action: click/u);
		assert.match(html, /confirm approval-3/u);
		assert.match(html, /did not run/u);
	});
});

await test("failed browser spills keep fallback text and in-budget structured data for code-mode callers", async (t) => {
	const { n, workspace } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", { ...DEFAULTS, defaultMode: "ephemeral" });
	const { start, dir } = await loadedWorker(t);
	const worker = await start();
	t.after(() => worker.close(context));
	const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(entry && entry.kind === Kind.name && browserPart(entry.part));
	const part = entry.part;
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				throw new Error("no agent");
			},
			given: async (): Promise<never> => {
				throw new Error("no harness");
			},
		};
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const initial = part([held], objects);
		await initial.ready?.(ctx);
		const blocker = join(dir, "unwritable-output");
		await writeFile(blocker, "blocks the output directory");
		const result = await invoke(initial, dir, "codemode", {
			code: `return await tools.agent_browser({ args: ["snapshot"], outputPath: ${JSON.stringify(join(blocker, "snapshot.txt"))} });`,
		});
		assert.match(result.output, /Could not save the full browser output/u);
		assert.match(result.output, /button/u);
		assert.ok(Buffer.byteLength(result.output) <= 52 * 1024, "fallback text must stay bounded");
		assert.doesNotMatch(result.output, /"outputPath"/u);
		const dataResult = await invoke(initial, dir, "codemode", {
			code: `const r = await tools.agent_browser({ args: ["get", "report"], outputPath: ${JSON.stringify(join(blocker, "report.json"))} });
				const report = r.data && r.data.report;
				return { hasData: r.data !== undefined, reportLength: report ? report.length : 0, text: r.text || "" };`,
		});
		assert.match(dataResult.output, /"hasData":true/u);
		assert.match(dataResult.output, /"reportLength":30720/u);
		assert.match(dataResult.output, /Could not save the full browser output/u);
	});
});

await test("search probes follow relevant revisions and stop with their harness give", async (t) => {
	const { n, workspace, store } = await world(t);
	const thing = await n.thingIn(workspace, "Browser", DEFAULTS);
	let resolved = 0;
	let pause: ((signal: AbortSignal) => Promise<sdk.ExecutionEnv | undefined>) | undefined;
	const { start, control } = await loadedWorker(t, async (env, _at, ctx) => {
		resolved++;
		assert.ok(ctx.abortSignal);
		return pause === undefined ? env : pause(ctx.abortSignal);
	});
	const worker = await start();
	t.after(() => worker.close(context));
	const kindEntry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
		Kind.name,
	)?.value;
	assert.ok(kindEntry && kindEntry.kind === Kind.name);
	const kindFn = kindEntry.part;
	if (!browserPart(kindFn)) {
		throw new Error("The browser harness part is not callable");
	}
	const browserHarness = kindFn;
	const machineEntry = (await worker.host.registry(InterfaceHarnessParts, context)).value
		.get(Machine.name)
		?.at(0)?.value;
	assert.ok(machineEntry);
	const machineFn = machineEntry.part;
	if (!machinePart(machineFn)) {
		throw new Error("The machine harness part is not callable");
	}
	const machineHarness: MachineHarness = machineFn;
	const machineThing = kit.ids.thing("local", Machine);
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const here = await ctx.get(Workspace, { workspace });
		const objects = {
			here,
			get agent(): never {
				throw new Error("no agent");
			},
			given: async (): Promise<never> => {
				throw new Error("no harness");
			},
		};
		const signals = control();
		const held = {
			thing,
			workspace,
			ref,
			depth: 0,
			kind: Kind.name,
			implements: AgentTools.name,
			granted: ref.granted,
		};
		const heldMachine = {
			thing: machineThing,
			workspace,
			depth: 0,
			kind: kit.ids.kind("test.machine"),
			implements: Machine.name,
			granted: new Set(["work"]),
			ref: {
				name: signals.watched.name,
				status: signals.watched.status,
				state: signals.state,
				granted: new Set(["work"]),
				retry: () => {},
				release: () => {},
			} satisfies InterfaceRef<typeof Machine>,
		} satisfies InterfaceHeld<typeof Machine>;
		const give = () => browserHarness([held], objects);
		let heldMachines = [heldMachine];
		const publishMachines = () => machineHarness(heldMachines, objects);
		const stops = new Set<() => void>();
		let latest: HarnessPart = {};
		let observed = Promise.withResolvers<undefined>();
		const waitForTools = async (count: number) => {
			const deadline = kit.within(`browser exposes ${count} tools`, ctx);
			while (kit.toolNames(latest).length !== count) {
				await awaitWithContext(observed.promise, deadline);
			}
		};
		try {
			stops.add(followPart(publishMachines, () => {}));
			const stopBrowser = followPart(give, (part) => {
				latest = part;
				observed.resolve(undefined);
				observed = Promise.withResolvers<undefined>();
			});
			stops.add(stopBrowser);
			await waitForTools(2);
			const first = resolved;
			const duplicate = kit.ids.conversation("duplicate");
			signals.locations.set({
				...signals.locations.value,
				[duplicate]: {
					machine: machineThing,
					folder: kit.ids.folder(signals.env.cwd),
				},
			});
			const other = { ...heldMachine, thing: kit.ids.thing("unrelated", Machine) };
			heldMachines = [heldMachine, other];
			publishMachines();
			const refreshed = observed.promise;
			await store.setSettings(
				{ thing, change: { defaultMode: "ephemeral", sharedProfile: "Team" } },
				ctx,
			);
			await awaitWithContext(refreshed, kit.within("refresh-only settings", ctx));
			assert.equal(resolved, first);
			heldMachines = [heldMachine];
			signals.status.set("unavailable");
			await waitForTools(1);
			signals.status.set("ready");
			await waitForTools(2);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser", "agent_browser_web_search"]);
			const entered = Promise.withResolvers<AbortSignal>();
			const result = Promise.withResolvers<sdk.ExecutionEnv | undefined>();
			pause = (signal) => {
				entered.resolve(signal);
				return result.promise;
			};
			signals.locations.set({
				[kit.ROOT_CONVERSATION]: {
					machine: machineThing,
					folder: kit.ids.folder(join(signals.env.cwd, "changed")),
				},
			});
			const pending = await awaitWithContext(
				entered.promise,
				kit.within("moved location probe", ctx),
			);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser"]);
			const cancelled = new AbortController();
			const readiness = latest.ready?.(withAbortSignal(cancelled.signal, ctx));
			assert.ok(readiness);
			cancelled.abort();
			await assert.rejects(readiness);
			assert.equal(pending.aborted, false);
			const next = Promise.withResolvers<AbortSignal>();
			pause = (signal) => {
				next.resolve(signal);
				return new Promise(() => {});
			};
			await store.setSettings({ thing, change: { searchProvider: "exa" } }, ctx);
			const superseding = await awaitWithContext(
				next.promise,
				kit.within("provider change probe", ctx),
			);
			assert.equal(pending.aborted, true);
			result.resolve(signals.env);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser"]);
			stopBrowser();
			assert.equal(superseding.aborted, true);
		} finally {
			for (const stop of stops) {
				stop();
			}
		}
	});
});

await test("provider discovery skips offline machines and isolates remote environment credentials", async (t) => {
	const dir = await fixture(t);
	environment(t, { HOME: dir, EXA_API_KEY: "worker-only" });
	const env = new Remote({ cwd: dir });
	const at = { machine: kit.ids.thing("remote", Machine), folder: kit.ids.folder(dir) };
	const runtime = durable.createEnvBrowserRuntime({ sessionId: session });
	t.after(() => runtime.dispose());
	assert.equal(await searchAvailable(runtime, [at], async () => env, context), false);
	const config = join(dir, ".pi", "config", "pi-agent-browser-native");
	await mkdir(config, { recursive: true });
	await writeFile(
		join(config, "config.json"),
		JSON.stringify({ webSearch: { exaApiKey: "machine" } }),
	);
	let attempts = 0;
	assert.equal(
		await searchAvailable(
			runtime,
			[at, at],
			async () => {
				if (attempts++ === 0) {
					throw new Error("offline");
				}
				return env;
			},
			context,
		),
		true,
	);
});

await test("provider discovery uses HOME or an explicit config when the machine cannot expand tilde", async (t) => {
	const dir = await fixture(t);
	const home = join(dir, "home");
	const homeConfig = join(home, ".pi", "config", "pi-agent-browser-native");
	const explicitConfig = join(dir, "search.json");
	const providerConfig = JSON.stringify({ webSearch: { exaApiKey: "fixture" } });
	await mkdir(homeConfig, { recursive: true });
	await writeFile(join(homeConfig, "config.json"), providerConfig);
	await writeFile(explicitConfig, providerConfig);

	const at = { machine: kit.ids.thing("remote", Machine), folder: kit.ids.folder(dir) };
	const runtime = durable.createEnvBrowserRuntime({ sessionId: session });
	t.after(() => runtime.dispose());
	for (const [envVars, expected] of [
		[{}, false],
		[{ HOME: home }, true],
		[{ PI_AGENT_BROWSER_CONFIG: explicitConfig }, true],
	] as const) {
		const env = Object.assign(new Remote({ cwd: dir }), { env: envVars });
		const absolutePath = env.absolutePath.bind(env);
		t.mock.method(
			env,
			"absolutePath",
			async (...[path, ctx]: Parameters<typeof env.absolutePath>) =>
				path === "~"
					? { ok: false, error: new FileError("not_supported", "Cannot expand tilde") }
					: absolutePath(path, ctx),
		);
		assert.equal(await searchAvailable(runtime, [at], async () => env, context), expected);
	}
});

await test("provider discovery cancels losing locations and preserves caller aborts", async () => {
	const env = new Remote({ cwd: "/" });
	const slow = { machine: kit.ids.thing("slow", Machine), folder: kit.ids.folder("/slow") };
	const fast = { machine: kit.ids.thing("fast", Machine), folder: kit.ids.folder("/fast") };
	const pending = Promise.withResolvers<boolean>();
	const entered = Promise.withResolvers<AbortSignal>();
	const runtime = {
		hasWebSearchProvider: async (
			_env: unknown,
			cwd: string,
			_caps: unknown,
			ctx?: durable.DurableContext,
		) => {
			if (cwd === fast.folder) {
				// Both machine probes must be running before either can complete.
				await entered.promise;
				return true;
			}
			assert.ok(ctx?.abortSignal);
			entered.resolve(ctx.abortSignal);
			return pending.promise;
		},
	};
	const limit = kit.within("parallel discovery", context);
	assert.equal(await searchAvailable(runtime, [slow, fast], async () => env, limit), true);
	assert.equal((await entered.promise).aborted, true);
	pending.resolve(false);

	const waiting = Promise.withResolvers<undefined>();
	const finish = Promise.withResolvers<boolean>();
	const failed = searchAvailable(
		{
			hasWebSearchProvider: async () => {
				waiting.resolve(undefined);
				return finish.promise;
			},
		},
		[fast],
		async () => env,
		limit,
	);
	await awaitWithContext(waiting.promise, limit);
	finish.resolve(false);
	assert.equal(await failed, false);

	const abort = new AbortController();
	const cancelled = searchAvailable(
		runtime,
		[slow],
		() => new Promise(() => {}),
		withAbortSignal(abort.signal, context),
	);
	const reason = new Error("caller cancelled");
	abort.abort(reason);
	await assert.rejects(cancelled, (error) => error === reason);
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

function card(args: CardCall["args"]): CardCall {
	return { name: "agent_browser", session, status: "done", args };
}

function words(label: Label): string {
	return messages.render(label.verb);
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

async function page(t: TestContext) {
	type Server = Extract<PiRoamPrincipal, { kind: "server" }>;
	const host = createHost<Server>({ onError: (error) => assert.fail(error.kind) });
	t.after(() => host.close(context));
	// Read what the settings form hands to Roam's row tokens, without a browser layout engine.
	const rows = hostFacet<Server>((target, self) => {
		target.serve(web.Components, {
			compose: (table, ctx) =>
				collectedByKey(table, (item) => item.token.name, ctx.report.bind(ctx)),
		});
		target.serve(ThingPages, {
			compose: (table, ctx) => collectedByKey(table, (item) => item.kind, ctx.report.bind(ctx)),
		});
		self.contribute(web.Components, [
			web.componentOf(web.RowHeading, ({ children }) => h("h3", null, children)),
			web.componentOf(web.RowList, ({ children }) => h("ul", null, children)),
			web.componentOf(web.CheckRow, ({ label, checked, onChange }) =>
				h("li", { "data-checked": checked, "data-editable": onChange !== undefined }, label),
			),
			web.componentOf(web.SwitchRow, ({ label, checked, onChange }) =>
				h("li", { "data-checked": checked, "data-editable": onChange !== undefined }, label),
			),
			web.componentOf(web.ChoiceRow, ({ name: label, current, onChoose }) =>
				h("li", { "data-current": current, "data-editable": onChoose !== undefined }, label),
			),
			web.componentOf(web.InputRow, ({ label, value, placeholder, end }) =>
				h("li", { "data-input": true }, label, ": ", value === "" ? placeholder : value, end),
			),
			web.componentOf(web.PickRow, ({ options, value, onPick }) =>
				h(
					"li",
					{ "data-editable": onPick !== undefined },
					options.find((item) => item.value === value)?.label,
				),
			),
			web.componentOf(web.ValueRow, ({ label, value }) =>
				h("li", { "data-value": true }, label, ": ", value),
			),
		]);
	});
	const { failed } = await host.load(
		[
			{ name: "test.rows", facet: rows },
			{ name: "chord.translations", facet: translationsFacet() },
			{ name, facet: hostFacet<Server>(browserWeb.setup) },
		],
		context,
	);
	assert.deepEqual(failed, []);
	return {
		host,
		render: (children: ReactNode) =>
			renderToStaticMarkup(h(HostProvider<Server>, { host }, children)),
	};
}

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
	assert.equal(bounded.details.confirmationRequired, true);
	assert.equal(bounded.details.confirmationAction, "click");
	assert.equal(bounded.details.confirmationId, "approval-3");
	assert.ok(typeof bounded.details.confirmationMessage === "string");
	assert.match(bounded.details.confirmationMessage, /confirm approval-3.*deny approval-3/u);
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
	assert.equal(largeSearch.details.truncated, true);
	assert.ok(
		typeof largeSearch.details.outputPath === "string" && largeSearch.details.outputPath.length > 0,
	);
	await rm(largeSearch.details.outputPath, { force: true });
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
	assert.equal(smallSearch.details.truncated, undefined);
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
