import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import * as adapter from "../src/durable/index.js";
import {
	current,
	DURABLE_TABS_DIR,
	markerAddress,
	type Marker,
	type MarkerAddress,
} from "../src/env/markers.js";

export async function createFixtures(): Promise<{
	temp: (t: TestContext) => Promise<string>;
	cleanup: () => Promise<void>;
}> {
	const fixtures = await mkdtemp(join(tmpdir(), "piab-durable-"));
	return {
		temp: (t: TestContext): Promise<string> => mkdtemp(join(fixtures, t.name.slice(0, 4) + "-")),
		cleanup: (): Promise<void> => rm(fixtures, { recursive: true, force: true }),
	};
}

export function result(data: unknown, exitCode = 0): adapter.BrowserProcessResult {
	return { stdout: JSON.stringify(data), stderr: "", aborted: false, timedOut: false, exitCode };
}
export function ok(data: unknown): adapter.BrowserProcessResult {
	return result({ success: true, data });
}
export function plain(r: adapter.DurableToolResult): string {
	const item = r.output[0];
	assert.ok(item?.type === "text");
	return item.text;
}
export function success(r: adapter.DurableToolResult): Record<string, unknown> {
	assert.equal(r.isError, false, plain(r));
	assert.ok(adapter.isRecord(r.structuredOutput));
	return r.structuredOutput;
}
export function argument(argv: readonly string[], name: string): string {
	const index = argv.indexOf(name);
	assert.ok(index >= 0);
	const value = argv[index + 1];
	assert.ok(value !== undefined);
	return value;
}
export class Remote extends NodeExecutionEnv {
	override readonly id: string;
	readonly calls: adapter.BrowserProcessRunOptions[] = [];

	readonly tabs = new Set<string>();
	readonly endpoint = "ws://127.0.0.1:9888/devtools/browser/fixture";
	cdpUrl = this.endpoint;
	readonly closed: string[] = [];
	readonly profileRoot: string;
	readonly context;
	next = 0;
	refuse = false;
	dead = false;
	failClose = false;
	timeoutDaemonClose = false;
	launchError = false;
	response: (args: readonly string[]) => adapter.BrowserProcessResult = () => ok({ title: "Page" });
	constructor(cwd: string, id = "machine:a") {
		super({ cwd });
		this.id = id;
		this.profileRoot = join(cwd, "private");
		this.context = {
			api: { env: this, conversationId: 1 },
			context,
			capabilities: {
				processRunner: this.runner,
				fetcher: this.fetcher,
				profileRoot: this.profileRoot,
			},
		};
	}
	readonly fetcher: adapter.BrowserFetcher = async (input) => {
		if (this.dead) {
			throw new Error("Connection refused", { cause: { code: "ECONNREFUSED" } });
		}
		const url = input instanceof Request ? input.url : String(input);

		if (this.refuse) {
			return new Response(null, { status: 503 });
		}
		if (url.endsWith("/json/version")) {
			return Response.json({ webSocketDebuggerUrl: this.endpoint });
		}
		if (url.endsWith("/json/list")) {
			return Response.json([...this.tabs].map((id) => ({ id })));
		}
		if (url.includes("/json/close/")) {
			if (this.failClose) {
				return new Response(null, { status: 503 });
			}
			const id = url.split("/").at(-1);
			assert.ok(id !== undefined);
			this.tabs.delete(id);
			this.closed.push(id);
			return new Response("closing");
		}
		throw new Error("Unexpected request");
	};
	readonly runner: adapter.BrowserProcessRunner = {
		supportsStdin: true,
		run: async (env, options) => {
			assert.equal(env, this);
			this.calls.push(options);
			return this.dispatch(options.argv);
		},
	};
	private async dispatch(argv: readonly string[]): Promise<adapter.BrowserProcessResult> {
		if (argv.includes("--profile")) {
			if (this.launchError) {
				throw new Error("Process runner interrupted");
			}
			const path = argument(argv, "--profile");
			await mkdir(path, { recursive: true });
			await writeFile(join(path, "DevToolsActivePort"), "9888\n/devtools/browser/fixture");
			return ok({});
		}
		if (argv.includes("--cdp")) {
			const requested = argument(argv, "tab");
			if (requested !== "new") {
				assert.ok(this.tabs.has(requested));
				return ok({ targetId: requested });
			}
			const targetId = "T" + String(++this.next);
			this.tabs.add(targetId);
			return ok({ targetId });
		}
		if (argv.includes("cdp-url")) {
			return ok({ cdpUrl: this.cdpUrl });
		}
		if (argv.includes("info")) {
			return ok({ active: true, pid: 1234, socketDir: this.cwd });
		}
		if (argv.includes("close") && !argv.includes("tab")) {
			return { ...ok({ closed: true }), timedOut: this.timeoutDaemonClose };
		}
		return this.response(argv);
	}
	get hostCloses(): number {
		return this.calls.filter(
			({ argv }) =>
				argv.includes("close") && argv.some((arg) => arg.startsWith("pi-shared-browser-")),
		).length;
	}
	get directory(): string {
		return join(this.profileRoot, DURABLE_TABS_DIR);
	}
	async markerFiles(): Promise<string[]> {
		return (await readdir(this.directory))
			.filter((n) => n.endsWith(".json") && !n.endsWith(".tombstone.json"))
			.sort((a, b) => a.localeCompare(b));
	}
	async activeArtifacts(): Promise<string[]> {
		return (await readdir(this.directory)).filter(
			(n) =>
				(n.endsWith(".json") && !n.endsWith(".tombstone.json")) ||
				n.includes(".hb-") ||
				n.endsWith(".lock") ||
				n.includes(".lock.pending-"),
		);
	}
	async marker(): Promise<string> {
		const name = (await this.markerFiles()).at(-1);
		assert.ok(name !== undefined);
		return join(this.directory, name);
	}
}
export function runtime(
	t: TestContext,
	options: Partial<adapter.EnvBrowserOptions> = {},
): adapter.EnvBrowserRuntime {
	const instance = adapter.createEnvBrowserRuntime({ sessionId: "store", ...options });
	t.after(() => instance.dispose());
	return instance;
}

export async function liveMarker(env: Remote, root: string): Promise<Marker | undefined> {
	const address = await markerAddress(
		{ env, context, cwd: env.cwd },
		env.profileRoot,
		root,
		root,
		"reader",
	);
	return current(address);
}
export async function markerFixture(
	env: Remote,
	sessionName: string,
	properties: Partial<Marker> = {},
): Promise<{ address: MarkerAddress; marker: Marker }> {
	const machine = { env, context, cwd: env.cwd, processRunner: env.runner, fetcher: env.fetcher };
	const address = await markerAddress(machine, env.profileRoot, sessionName, sessionName, "owner");
	const marker = {
		machineId: env.id,
		rootId: sessionName,
		sessionName,
		ownerInstanceId: "owner",
		leases: [],
		ownedTargetIds: [],
		...properties,
	} satisfies Marker;
	await mkdir(address.directory, { recursive: true });
	await writeFile(address.path, JSON.stringify(marker));
	return { address, marker };
}
