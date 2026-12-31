import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import agentBrowserExtension from "../extensions/agent-browser/index.js";
import { buildRootSessionName } from "../extensions/agent-browser/lib/session.js";
import { sessionPath } from "../extensions/agent-browser/lib/shared-session.js";
import {
	LOGICAL_STATE_CUSTOM_TYPE,
	parseLogicalState,
	type AgentBrowserLogicalState,
} from "../src/portable/logical-state.js";
import {
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
} from "./helpers.js";
import {
	createSharedFixtureTracker,
	type MockCdpServer,
	type SharedFixtureTracker,
} from "./shared-fixtures.js";

export const INVARIANT_ROOT = "durable-session";
export const INVARIANT_SESSION_NAME: string = buildRootSessionName(INVARIANT_ROOT);
export const INVARIANT_BROWSER_ID = "/devtools/browser/fixture";
export const INVARIANT_CONFIG = { mode: "shared" as const, idleTimeoutMs: 1000 };

export interface InvariantEnv {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly cdp: MockCdpServer;
	readonly log: string;
	readonly marker: string;
	readonly bin: string;
	readonly profileDir: string;
}

export interface InvariantWorkerOptions {
	readonly append?: boolean;
	readonly ready?: Promise<boolean>;
	readonly ownerPid?: number;
	readonly trusted?: boolean;
	readonly branch?: unknown[];
}

export interface InvariantWorker {
	readonly ctx: Awaited<ReturnType<typeof createTestToolContext>>;
	readonly branch: unknown[];
	readonly entries: unknown[];
	readonly emit: (type: string, event?: Record<string, unknown>) => Promise<unknown>;
	readonly run: (args: string[], signal?: AbortSignal) => Promise<Record<string, unknown>>;
	readonly fresh: (args?: string[]) => Promise<unknown>;
	readonly named: (profile: string) => Promise<void>;
	readonly invoke: (name: string, ...args: unknown[]) => Promise<unknown>;
	readonly latest: () => AgentBrowserLogicalState;
	readonly appendEntry: (customType: string, data: unknown) => void;
	readonly events: ReturnType<typeof createTestEventsPi>["events"];
}

export interface InvariantHarness {
	readonly fixtures: SharedFixtureTracker;
	readonly tempDir: () => string;
	readonly setup: () => Promise<InvariantEnv>;
	readonly worker: (
		target: Pick<InvariantEnv, "cwd" | "env">,
		options?: InvariantWorkerOptions,
	) => Promise<InvariantWorker>;
}

export function stateEntry(data: unknown): {
	readonly type: "custom";
	readonly customType: typeof LOGICAL_STATE_CUSTOM_TYPE;
	readonly data: unknown;
} {
	return { type: "custom", customType: LOGICAL_STATE_CUSTOM_TYPE, data };
}

export function injectReply(bin: string, source: string): void {
	const original = readFileSync(bin, "utf8");
	const pivot = "if (process.env.FAKE_TRACK_ROOT_STATE";
	assert.ok(original.includes(pivot));
	writeFileSync(bin, original.replace(pivot, source + "\n" + pivot));
}

export function createInvariantHarness(t: TestContext): InvariantHarness {
	const fixtures = createSharedFixtureTracker();
	t.after(() => fixtures.cleanup());
	const tempDir = (): string => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-invariants-"));
		fixtures.tempDirs.push(cwd);
		return cwd;
	};
	const setup = async (): Promise<InvariantEnv> => {
		const cwd = tempDir();
		const cdp = await fixtures.startMockCdpServer();
		const log = join(cwd, "calls.jsonl");
		const daemon = await fixtures.fakeRootEnv(cwd, log, cdp.port);
		const env = createIsolatedTestEnv({
			...daemon,
			HOME: cwd,
			PI_AGENT_BROWSER_PROFILE_ROOT: cwd,
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "missing"),
			AGENT_BROWSER_EXECUTABLE_PATH: join(cwd, "missing"),
			PI_AGENT_BROWSER_MODE: "shared",
		});
		return {
			cwd,
			env,
			cdp,
			log,
			marker: sessionPath(INVARIANT_SESSION_NAME, cwd, env),
			bin: daemon.PI_AGENT_BROWSER_BIN,
			profileDir: join(cwd, "profile"),
		};
	};
	const worker = async (
		{ cwd, env }: Pick<InvariantEnv, "cwd" | "env">,
		options: InvariantWorkerOptions = {},
	): Promise<InvariantWorker> => {
		const ctx = await createTestToolContext(cwd, INVARIANT_ROOT);
		const branch = options.branch ?? [];
		const entries: unknown[] = [];
		const appendEntry = (customType: string, data: unknown): void => {
			assert.equal(customType, LOGICAL_STATE_CUSTOM_TYPE);
			entries.push(data);
			branch.push(stateEntry(data));
		};
		Object.defineProperties(ctx, {
			managedHost: {
				value: { owner: { pid: options.ownerPid ?? process.pid }, ready: options.ready },
			},
			isProjectTrusted: { value: () => options.trusted === true },
		});
		Object.defineProperty(ctx.sessionManager, "getBranch", { value: () => branch });
		const handlers = new Map<string, unknown>();
		const { events } = createTestEventsPi();
		agentBrowserExtension(
			{
				events,
				...(options.append === false ? {} : { appendEntry }),
				on(event: string, handler: unknown) {
					handlers.set(event, handler);
					return () => undefined;
				},
				registerTool(tool) {
					handlers.set(tool.name, tool.execute.bind(tool));
				},
				registerCommand(name, command) {
					handlers.set(name, command.handler);
				},
			},
			{ env },
		);
		const invoke = async (name: string, ...args: unknown[]): Promise<unknown> => {
			const fn = handlers.get(name);
			assert.ok(typeof fn === "function", "Missing handler: " + name);
			return await Reflect.apply(fn, undefined, args);
		};
		const emit = (type: string, event: Record<string, unknown> = {}): Promise<unknown> =>
			invoke(type, { type, ...event }, ctx);
		const run = async (args: string[], signal?: AbortSignal): Promise<Record<string, unknown>> =>
			expectRecord(await invoke("agent_browser", "id", { args }, signal, undefined, ctx));
		const named = async (profile: string): Promise<void> => {
			const res = expectRecord(
				await invoke(
					"agent_browser",
					"named",
					{ args: ["get", "title"], profile },
					undefined,
					undefined,
					ctx,
				),
			);
			assert.equal(res["isError"], false);
		};
		const fresh = async (args = ["get", "title"]): Promise<unknown> => {
			const res = expectRecord(
				await invoke(
					"agent_browser",
					"fresh",
					{ sessionMode: "fresh", args },
					undefined,
					undefined,
					ctx,
				),
			);
			assert.equal(res["isError"], false);
			return expectRecord(res["details"])["session"];
		};
		const latest = (): AgentBrowserLogicalState => {
			const value = entries.at(-1);
			const state = parseLogicalState(value);
			assert.ok(state);
			assert.deepEqual(state, value);
			return state;
		};
		return { ctx, branch, entries, emit, run, fresh, named, invoke, latest, appendEntry, events };
	};
	return { fixtures, tempDir, setup, worker };
}
