import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	BACKGROUND_CONTEXT as context,
	collectedByKey,
	collectedByPlugin,
	contribute,
	defineFacet,
	type Context,
	type IdOf,
	type RefState,
	type Watchable,
	type Writable,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, MachineFetches } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	type HarnessPart,
	type HeldThing,
	type OpenHarness,
	type SessionObjects,
	InterfaceHarnessParts,
	KindTools,
	SessionHarness,
	ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import * as durable from "../../dist/durable/index.js";
import { AgentBrowserKind as Kind, type BrowserInput } from "../../roam/contract.ts";
import { installedTool } from "../../node_modules/@earendil-works/pi-roam/dist/plugins/harness/installed-tool.js";
import {
	fixture,
	type MachineFixture,
	machines,
	Remote,
	root,
	session,
	world,
} from "../roam-plugin-fixtures.ts";

export function environment(t: TestContext, values: Record<string, string | undefined>): void {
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

export async function packagedBrowser(t: TestContext): Promise<{
	packageDir: string;
	plugin: string;
	dir: string;
	config: string;
}> {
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

type BrowserPart = (
	held: readonly HeldThing<typeof Kind>[],
	objects: SessionObjects,
) => HarnessPart;
type PluginWorker = Awaited<ReturnType<typeof kit.testPlugin>>;
type WorkerFixture = Pick<PluginWorker, "host" | "errors"> & {
	close: () => Promise<void>;
	browser: () => Promise<BrowserPart>;
};

export async function loadedWorker(
	t: TestContext,
	resolveEnv?: (
		env: sdk.NodeExecutionEnv,
		...args: Parameters<OpenHarness["env"]>
	) => ReturnType<OpenHarness["env"]>,
): Promise<{
	machine: MachineFixture;
	start: () => Promise<WorkerFixture>;
	dir: string;
	config: string;
	control: () => MachineControl;
}> {
	const closing = new Set<() => Promise<void>>();
	t.after(async () => {
		await Promise.all([...closing].map((close) => close()));
	});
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
	const start = async () => {
		const worker = await kit.testPlugin(
			plugin,
			{ kind: "worker", session, stubs: [{ name: "test.machine", facet }] },
			context,
		);
		const close = async () => {
			if (closing.delete(close)) {
				await worker.close(context);
			}
		};
		closing.add(close);
		return {
			host: worker.host,
			errors: worker.errors,
			close,
			browser: async () => {
				const entry = (await worker.host.registry(ThingHarnessParts, context)).value.get(
					Kind.name,
				)?.value;
				assert.ok(entry && browserPart(entry.part));
				return entry.part;
			},
		};
	};
	return {
		machine,
		start,
		dir,
		config,
		control: (): MachineControl => {
			if (machineControl === undefined) {
				throw new Error("The worker test harness has not loaded");
			}
			return machineControl;
		},
	};
}

function browserPart(value: unknown): value is BrowserPart {
	return typeof value === "function";
}

type BrowserWorld = Awaited<ReturnType<typeof world>>;
type BrowserHold = BrowserWorld & {
	thing: IdOf<typeof Kind>;
	held: HeldThing<typeof Kind>;
	objects: SessionObjects;
	ctx: Context;
};

export async function withBrowser(
	t: TestContext,
	input: BrowserInput,
	fn: (hold: BrowserHold) => Promise<void>,
): Promise<void> {
	const browserWorld = await world(t);
	const { n, workspace } = browserWorld;
	const thing = await n.thingIn(workspace, "Browser", input);
	await n.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
		const objects = {
			here: await ctx.get(Workspace, { workspace }),
			get agent(): never {
				return unusedHarnessField();
			},
			given: async (): Promise<never> => unusedHarnessField(),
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
		await fn({ ...browserWorld, thing, held, objects, ctx });
	});
}

export async function invoke(
	part: HarnessPart,
	location: string | sdk.NodeExecutionEnv,
	tool: "codemode" | "agent_browser_web_search",
	args: Record<string, string>,
	cwd?: string,
	restart?: { file: string; remote: boolean },
): Promise<{
	id: sdk.Conversation["id"];
	output: string;
	images: readonly { type: "image"; mimeType: string; data?: string | undefined }[];
	details: unknown;
	prompt: string | null | undefined;
	state: ReturnType<typeof durable.parseLogicalState>;
}> {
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
			prompt: system?.role === "system" ? system.sections?.["agent-browser"] : undefined,
			state: durable.parseLogicalState(saved?.state),
		};
	} finally {
		await harness.close(context);
		await sandbox?.close();
	}
}
