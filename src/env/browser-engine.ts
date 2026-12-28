import { isJson } from "../portable/browser-output.js";
import { nonEmptyString } from "../portable/config-sources.js";
import { randomUUID } from "node:crypto";
import { parseArgv } from "../portable/argv.js";
import type {
	BrowserMachineCapabilities,
	DurableContext,
	DurableExecutionEnv,
	DurableStateDocHandle,
	DurableToolExecutionApi,
	DurableToolResult,
	DurableTx,
	EnvVars,
} from "../portable/env-types.js";
import {
	createInitialLogicalState,
	isCrossMachineMove,
	logicalStateEqual,
	parseLogicalState,
	reduceLogicalState,
	type AgentBrowserLogicalState,
	type LogicalBrowserMode,
	type LogicalStateUpdate,
} from "../portable/logical-state.js";
import { parseBrowserToolArgs } from "../portable/schemas.js";
import { resolveWatchdogTimeoutMs } from "../portable/tab-sync.js";
import {
	loadEnvConfig,
	hasConfiguredEnvSearchProvider,
	projectTrusted,
	type ConfigOptions,
	type SecretCommand,
	type WebSearchConfig,
	type BrowserConfig,
} from "./config-loader.js";
import { executeEnvWebSearch } from "./search-engine.js";
import { join, unwrap } from "./files.js";
import { DURABLE_TABS_DIR, heartbeat, markerAddress, hash, type MarkerAddress } from "./markers.js";
import {
	cleanupMachine,
	exec,
	invoke,
	requireStdin,
	synthetic,
	type BrowserCall,
	type Machine,
} from "./browser-process.js";
import { browserResult, failure } from "./browser-result.js";
import { logicalMarker, plan, routeApproval, runSession, type Plan } from "./browser-session.js";
import { isProfileName, release, type ReleaseResult } from "./shared-host.js";
export type {
	BrowserMachineCapabilities,
	BrowserProcessRunner,
	BrowserFetcher,
	DurableExecutionEnv,
	DurableToolExecutionApi,
	DurableContext,
	DurableToolResult,
} from "../portable/env-types.js";

export interface EnvBrowserOptions extends Omit<BrowserMachineCapabilities, "envVars"> {
	readonly sessionId: string;
	readonly rootSessionId?: string;
	readonly mode?: LogicalBrowserMode;
	/** Empty selects the machine default instead of restoring a saved profile. */
	readonly profile?: string;
	readonly webSearch?: false | Partial<WebSearchConfig>;
	readonly trust?: boolean | ((cwd: string) => boolean);
	readonly env?: EnvVars;
	readonly stateDoc?: DurableStateDocHandle;
	readonly runSecretCommand?: SecretCommand;
}
export interface BrowserExecutionContext {
	readonly api: DurableToolExecutionApi;
	readonly context: DurableContext;
	readonly capabilities?: BrowserMachineCapabilities;
}
export interface EnvBrowserRuntime {
	readonly resolveRootId: (
		conversationId: number,
		api?: DurableToolExecutionApi,
		context?: DurableContext,
	) => Promise<string>;
	readonly executeBrowser: (
		args: unknown,
		execution: BrowserExecutionContext,
	) => Promise<DurableToolResult>;
	readonly executeWebSearch: (
		args: unknown,
		execution: BrowserExecutionContext,
	) => Promise<DurableToolResult>;
	readonly hasWebSearchProvider: (
		env: DurableExecutionEnv,
		cwd: string,
		capabilities?: BrowserMachineCapabilities,
		context?: DurableContext,
	) => Promise<boolean>;
	readonly releaseMachine: (machineId: string) => Promise<void>;
	readonly dispose: () => Promise<void>;
	readonly getLogicalState: () => AgentBrowserLogicalState | undefined;
}
interface Root {
	readonly id: string;
	readonly owner: number;
}
interface Loaded {
	readonly root: Root;
	readonly machine: Machine;
	readonly config: BrowserConfig;
	readonly search: WebSearchConfig;
	readonly state: AgentBrowserLogicalState;
}
async function ancestor(tx: DurableTx, id: number): Promise<number> {
	const seen = new Set<number>();
	let current = id;
	while (!seen.has(current)) {
		seen.add(current);
		const record = await tx.conversation(current);
		const owner = record?.owner?.conversationId;
		if (owner === undefined) {
			return current;
		}
		current = owner;
	}
	throw new Error("Cycle in Durable conversation ownership.");
}
function useMachine(options: EnvBrowserOptions, execution: BrowserExecutionContext): Machine {
	const {
		api: { env },
		capabilities,
		context,
	} = execution;
	if (!env) {
		throw new Error("agent_browser requires api.env. Configure Harness.open with an ExecutionEnv.");
	}
	const { homeDir, profileRoot, processRunner, fetcher, cleanupRunner, cleanupFetcher } = options;
	const lease = {
		leaseTtlMs: options.leaseTtlMs ?? 1_800_000,
		...(options.ownerPid !== undefined ? { ownerPid: options.ownerPid } : {}),
		...(options.ownerCreationTime !== undefined
			? { ownerCreationTime: options.ownerCreationTime }
			: {}),
		...(options.isLeaseAlive ? { isLeaseAlive: options.isLeaseAlive } : {}),
	};
	return {
		env,
		context,
		cwd: env.cwd,
		...lease,
		...(homeDir !== undefined ? { homeDir } : {}),
		...(profileRoot !== undefined ? { profileRoot } : {}),
		...(processRunner ? { processRunner } : {}),
		...(fetcher ? { fetcher } : {}),
		...(cleanupRunner ? { cleanupRunner } : {}),
		...(cleanupFetcher ? { cleanupFetcher } : {}),
		...capabilities,
		envVars: { ...options.env, ...capabilities?.envVars },
	};
}
function configured(
	machine: Machine,
	options: EnvBrowserOptions,
	cwd = machine.cwd,
): ConfigOptions {
	const { env, context, envVars = {}, homeDir } = machine;
	return {
		env,
		cwd,
		context,
		envVars,
		trust: projectTrusted(cwd, options.trust),
		...(homeDir !== undefined ? { homeDir } : {}),
		...(options.webSearch !== undefined ? { webSearch: options.webSearch } : {}),
	};
}
function logicalProfile(value: string | undefined): string | undefined {
	const name = nonEmptyString(value);
	return name !== undefined && isProfileName(name) ? name : undefined;
}
function createRoots(options: EnvBrowserOptions) {
	const namespace = nonEmptyString(options.sessionId) ?? "";
	if (namespace.length === 0) {
		throw new Error(
			"sessionId must be a non-empty, stable namespace unique to this Durable store.",
		);
	}
	const roots = new Map<number, Root>();
	const states = new Map<string, AgentBrowserLogicalState>();
	const dirtyRoots = new Set<string>();
	let latest: AgentBrowserLogicalState | undefined;
	function rootFor(id: number): Root {
		const key = JSON.stringify([namespace, options.rootSessionId?.trim() ?? null, String(id)]);
		return { owner: id, id: "pi-root-" + hash(key) };
	}
	async function resolve(
		id: number,
		api?: DurableToolExecutionApi,
		context: DurableContext = {},
	): Promise<Root> {
		const cached = roots.get(id);
		if (!api?.commit) {
			return cached ?? rootFor(id);
		}
		const token = options.stateDoc;
		if (cached && !token) {
			return cached;
		}
		const root = await api.commit(async (tx) => {
			const next = cached ?? rootFor(await ancestor(tx, id));
			if (token && tx.doc) {
				const state = parseLogicalState((await tx.doc(token, next.owner)).state);
				if (state?.sessionNamespace === namespace && state.rootId === next.id) {
					states.set(next.id, state);
				} else {
					states.delete(next.id);
				}
			}
			return next;
		}, context);
		roots.set(id, root);
		return root;
	}
	async function save(
		root: Root,
		state: AgentBrowserLogicalState,
		{ api, context }: BrowserExecutionContext,
	): Promise<void> {
		latest = state;
		if (!dirtyRoots.has(root.id) && logicalStateEqual(states.get(root.id), state)) {
			return;
		}
		const doc = options.stateDoc;
		if (doc && api.commit) {
			await api.commit(async (tx) => {
				if (!tx.doc) {
					throw new Error("The supplied Durable transaction has no document support.");
				}
				const draft = await tx.doc(doc, root.owner);
				if (!isJson(state)) {
					throw new Error("Invalid logical state.");
				}
				draft.state = state;
			}, context);
			dirtyRoots.delete(root.id);
		}
		states.set(root.id, state);
	}
	function stateFor(root: Root): AgentBrowserLogicalState {
		const profile = logicalProfile(options.profile);
		return (
			states.get(root.id) ??
			createInitialLogicalState({
				sessionNamespace: namespace,
				rootId: root.id,
				mode: options.mode ?? "shared",
				...(profile !== undefined ? { profile } : {}),
			})
		);
	}
	function noteCleanup(rootId: string, pendingCleanup: boolean): void {
		const state = states.get(rootId);
		if (!state || (state.pendingCleanup === true) === pendingCleanup) {
			return;
		}
		const next = reduceLogicalState(state, { pendingCleanup });
		dirtyRoots.add(rootId);
		states.set(rootId, next);
		if (latest?.rootId === rootId) {
			latest = next;
		}
	}
	return { resolve, save, stateFor, noteCleanup, getLogicalState: () => latest };
}
function serialQueue() {
	let tail = Promise.resolve();
	return <T>(job: () => Promise<T>): Promise<T> => {
		const result = tail.then(job);
		tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	};
}
async function accountId(machine: Machine): Promise<string> {
	const { envVars = {} } = machine;
	const uid = nonEmptyString(envVars.UID);
	if (uid !== undefined && /^\d+$/u.test(uid)) {
		return uid;
	}
	if (machine.env.exec) {
		const info = await exec(machine, { argv: ["id", "-u"], cwd: machine.cwd, timeoutMs: 5000 });
		if (info.exitCode === 0 && /^\d+$/u.test(info.stdout.trim())) {
			return info.stdout.trim();
		}
	}
	return hash(envVars.USER ?? envVars.LOGNAME ?? envVars.USERNAME ?? "anon");
}
async function writableRoot(machine: Machine, root: string): Promise<boolean> {
	const { env, context } = machine;
	const found = await env.exists(root, context);
	if (!found.ok && found.error.code === "permission_denied") {
		return false;
	}
	if (!unwrap(found)) {
		// XDG_RUNTIME_DIR and the target's temp space may be on different filesystems.
		if (!env.exec) {
			return false;
		}
		const created = await exec(machine, {
			argv: ["mkdir", "-m", "700", root],
			cwd: machine.cwd,
			timeoutMs: 5000,
		});
		if (created.exitCode !== 0 && !unwrap(await env.exists(root, context))) {
			return false;
		}
	}
	const probe = await join(env, context, root, DURABLE_TABS_DIR, ".probe-" + randomUUID());
	const result = await env.writeFile(probe, "", context);
	if (!result.ok && result.error.code === "permission_denied") {
		return false;
	}
	unwrap(result);
	unwrap(await env.remove(probe, { force: true }, cleanupMachine(machine).context));
	return true;
}
async function tempProfileRoot(machine: Machine): Promise<string> {
	const { env, context, envVars = {} } = machine;
	if (!env.createTempDir) {
		throw new Error("Supply homeDir or profileRoot on this machine.");
	}
	const runtime = nonEmptyString(envVars.XDG_RUNTIME_DIR);
	const suffix =
		runtime !== undefined ? hash(env.id) : (await accountId(machine)) + "-" + hash(env.id);
	// ExecutionEnv.createDir has no mode argument. Promote a private mkdtemp directory instead.
	const stage = unwrap(await env.createTempDir("piab-", context));
	const cleanup = cleanupMachine(machine).context;
	let keep = false;
	try {
		const base =
			runtime ??
			nonEmptyString(envVars.TMPDIR) ??
			nonEmptyString(envVars.TEMP) ??
			nonEmptyString(envVars.TMP) ??
			(await join(env, context, stage, ".."));
		const root = await join(env, context, base, "pi-agent-browser-state-" + suffix);
		const promoted = await env.renameFile(stage, root, context);
		if (promoted.ok) {
			keep = true;
			return root;
		}
		if (!(await writableRoot(machine, root))) {
			keep = true;
			return stage;
		}
		return root;
	} finally {
		if (!keep) {
			unwrap(await env.remove(stage, { recursive: true, force: true }, cleanup));
		}
	}
}
function closedMarker(
	result: ReleaseResult,
	route: Plan,
	state: AgentBrowserLogicalState,
	parsed: BrowserCall["parsed"],
): LogicalStateUpdate {
	if (result.removed === true) {
		return {
			...(route.shared ? { tabMarker: null } : {}),
			...((state.approval?.sessionName ?? state.rootId) === route.session
				? { approval: null }
				: {}),
			...(route.fresh ? { activeFreshSession: null } : {}),
		};
	}
	if (route.shared && result.status === "closed" && result.retain === true && result.marker) {
		return logicalMarker(
			{ marker: result.marker, proc: synthetic({ closed: true }) },
			state,
			parsed,
			true,
		);
	}
	return {};
}
function routedProfile(route: Plan, config: BrowserConfig): { profile?: string | null } {
	if (route.shared) {
		return { profile: logicalProfile(route.profile) ?? null };
	}
	if (!route.idle && config.mode === "profile" && config.defaultProfile?.policy === "always") {
		return { profile: logicalProfile(config.defaultProfile.name) ?? null };
	}
	return {};
}
export function createEnvBrowserRuntime(options: EnvBrowserOptions): EnvBrowserRuntime {
	const roots = createRoots(options);
	const owner = randomUUID();
	type Binding = MarkerAddress & {
		readonly explicitCloseOnly?: boolean;
		readonly pendingCleanup?: boolean;
	};
	const bindings = new Map<string, Binding>();
	const hearts = new Map<string, ReturnType<typeof heartbeat>>();
	const tempRoots = new Map<string, string>();
	const queue = serialQueue();
	let ending: Promise<void> | undefined;
	let disposed = false;
	let fullyCleaned = false;
	function active(): void {
		if (disposed) {
			throw new Error("Browser runtime has been disposed.");
		}
	}
	function hasOutstandingBindings(rootId: string): boolean {
		return [...bindings.values()].some(
			(binding) => binding.rootId === rootId && binding.pendingCleanup === true,
		);
	}
	async function stopHeartbeat(key: string): Promise<void> {
		await hearts.get(key)?.();
		hearts.delete(key);
	}
	async function close(binding: Binding): Promise<boolean> {
		const key = binding.path + "\0" + binding.machineId;
		bindings.set(key, { ...binding, pendingCleanup: true });
		let released = false;
		try {
			const { status, retain } = await release(
				binding,
				!disposed && binding.explicitCloseOnly === true ? "retry-close" : "dispose",
			);
			released = status === "closed" && retain !== true;
		} finally {
			if (released || disposed) {
				await stopHeartbeat(key);
			}
		}
		if (released) {
			bindings.delete(key);
		}
		return released;
	}
	async function cleanup(select?: (binding: Binding) => boolean): Promise<boolean> {
		let complete = true;
		const affected = new Set<string>();
		for (const binding of bindings.values()) {
			if (select && !select(binding)) {
				continue;
			}
			affected.add(binding.rootId);
			if (!(await close(binding).catch(() => false))) {
				complete = false;
			}
		}
		for (const rootId of affected) {
			roots.noteCleanup(rootId, hasOutstandingBindings(rootId));
		}
		return complete;
	}
	async function load(
		execution: BrowserExecutionContext,
		machine = useMachine(options, execution),
	): Promise<Loaded> {
		active();
		const { api, context } = execution;
		context.abortSignal?.throwIfAborted();
		const root = await roots.resolve(api.conversationId, api, context);
		const previous = roots.stateFor(root);
		const moved = isCrossMachineMove(previous, machine.env.id);
		const layers = configured(machine, options);
		const { browser, webSearch: search } = await loadEnvConfig(layers);
		context.abortSignal?.throwIfAborted();
		await cleanup((binding) => binding.rootId === root.id && binding.machineId !== machine.env.id);
		const config = { ...browser, mode: options.mode ?? browser.mode };
		const surfaceGating = {
			projectTrusted: layers.trust === true,
			searchVisible: hasConfiguredEnvSearchProvider(search, machine.envVars),
		};
		const state = reduceLogicalState(previous, {
			lastMachineId: machine.env.id,
			mode: config.mode,
			surfaceGating,
			pendingCleanup: hasOutstandingBindings(root.id),
			...(moved
				? {
						incrementGeneration: true,
						activeFreshSession: null,
						approval: null,
						expiredApprovalId: previous.approval?.id ?? previous.expiredApprovalId ?? null,
						tabMarker: null,
					}
				: {}),
		});
		return { root, machine, config, search, state };
	}
	async function profileRoot(machine: Machine): Promise<string> {
		const { env, context, envVars, homeDir } = machine;
		const root = machine.profileRoot ?? envVars?.PI_AGENT_BROWSER_PROFILE_ROOT;
		if (root !== undefined) {
			return unwrap(await env.absolutePath(root, context));
		}
		const home = homeDir ?? nonEmptyString(envVars?.HOME) ?? nonEmptyString(envVars?.USERPROFILE);
		if (home !== undefined) {
			return join(env, context, home, ".pi", "agent-browser");
		}
		const existing = tempRoots.get(env.id);
		if (existing !== undefined) {
			return existing;
		}
		const temp = await tempProfileRoot(machine);
		tempRoots.set(env.id, temp);
		return temp;
	}
	function keepLease(key: string, bound: Binding): void {
		if (!hearts.has(key)) {
			hearts.set(key, heartbeat(bound));
		}
	}
	async function closeRoot(key: string, bound: Binding): Promise<ReleaseResult> {
		const previous = bindings.get(key);
		const binding = {
			...bound,
			pendingCleanup: true,
			explicitCloseOnly: previous === undefined || previous.explicitCloseOnly === true,
		};
		bindings.set(key, binding);
		const result = await release(bound, "close");
		if (result.status !== "closed") {
			return result;
		}
		if (result.retain === true) {
			binding.pendingCleanup = false;
			binding.explicitCloseOnly = false;
			keepLease(key, bound);
		} else {
			await stopHeartbeat(key);
			bindings.delete(key);
		}
		return result;
	}
	function selectedProfile(call: BrowserCall, { state, config }: Loaded): string | undefined {
		const override = nonEmptyString(call.params.profile);
		const profile = options.profile;
		if (override !== undefined || profile === "") {
			return override;
		}
		return nonEmptyString(profile) ?? state.profile ?? config.sharedProfile;
	}
	async function managed(
		call: BrowserCall,
		loaded: Loaded,
		execution: BrowserExecutionContext,
	): Promise<DurableToolResult> {
		const { root, state, machine, config } = loaded;
		const profile = selectedProfile(call, loaded);
		const initial = await plan(call, config, state, profile);
		if (initial.shared && call.parsed.explicitJson === false) {
			throw new Error(
				"Shared browser commands require JSON to track approvals. Remove --json false.",
			);
		}
		const base = await profileRoot(machine);
		const requested = await markerAddress(
			machine,
			base,
			root.id,
			initial.session,
			owner,
			call.parsed.namespace,
		);
		const { route, address } = await routeApproval(call, initial, requested);
		active();
		const bound = { ...address, machine: cleanupMachine(machine) };
		const key = address.path + "\0" + machine.env.id;
		const mode = route.shared ? "shared" : state.mode;
		if (call.parsed.isClose) {
			const result = await closeRoot(key, bound);
			const complete = result.status === "closed";
			const next = reduceLogicalState(state, {
				pendingCleanup: !complete || hasOutstandingBindings(root.id),
				...closedMarker(result, route, state, call.parsed),
			});
			await roots.save(root, next, execution);
			if (!complete) {
				throw new Error("Could not verify browser cleanup. The marker was kept for retry.");
			}
			return browserResult(call, synthetic({ closed: true }), route.session);
		}
		const existing = bindings.get(key);
		const binding = {
			...bound,
			pendingCleanup: existing?.pendingCleanup === true,
			explicitCloseOnly: existing?.explicitCloseOnly === true,
		};
		bindings.set(key, binding);
		const session = await runSession({
			...call,
			onLeaseAcquired() {
				binding.explicitCloseOnly = false;
				keepLease(key, bound);
			},
			logicalState: state,
			plan: route,
			profileRoot: base,
			config,
			address,
		});
		const result = await browserResult(call, session.proc, route.session);
		if (!result.isError && session.marker.pendingApproval === undefined) {
			bindings.set(key, bound);
		}
		const next = reduceLogicalState(state, {
			mode,
			pendingCleanup: hasOutstandingBindings(root.id),
			...routedProfile(route, config),
			...logicalMarker(session, state, call.parsed, route.shared),
			...(route.fresh &&
			session.proc.spawnError === undefined &&
			!session.proc.aborted &&
			!session.proc.timedOut
				? { activeFreshSession: route.session }
				: {}),
		});
		await roots.save(root, next, execution).catch((error: unknown) => {
			if (!session.proc.aborted && execution.context.abortSignal?.aborted !== true) {
				throw error;
			}
		});
		return result;
	}
	async function executeBrowser(
		args: unknown,
		execution: BrowserExecutionContext,
	): Promise<DurableToolResult> {
		active();
		const params = parseBrowserToolArgs(args);
		const parsed = parseArgv(
			params.args,
			params.stdin === undefined ? {} : { batchStdin: params.stdin },
		);
		if (parsed.unsupportedWaitTimeout !== undefined) {
			throw new Error(
				`Unsupported wait option ${parsed.unsupportedWaitTimeout}. Use "--timeout <ms>" instead.`,
			);
		}
		const machine = useMachine(options, execution);
		if (!machine.processRunner && !machine.env.exec) {
			throw new Error("Supply a BrowserProcessRunner or an ExecutionEnv with exec.");
		}
		await requireStdin(
			machine,
			params.stdin,
			resolveWatchdogTimeoutMs(params.timeoutMs, parsed.evalTimeoutMs),
		);
		const loaded = await load(execution, machine);
		const { root, state } = loaded;
		const call = { machine, rootId: root.id, params, parsed };
		if (
			parsed.isInspection ||
			parsed.isStatelessLocal ||
			parsed.isCloseAll ||
			parsed.explicitSession !== undefined
		) {
			await roots.save(root, state, execution);
			return browserResult(call, await invoke(call, [], false), parsed.explicitSession);
		}
		return managed(call, loaded, execution);
	}
	async function executeSearch(
		args: unknown,
		execution: BrowserExecutionContext,
	): Promise<DurableToolResult> {
		active();
		const machine = useMachine(options, execution);
		if (!machine.fetcher) {
			throw new Error("Web search requires a BrowserFetcher on this machine.");
		}
		const { search: config } = await queue(async () => {
			const loaded = await load(execution, machine);
			await roots.save(loaded.root, loaded.state, execution);
			return loaded;
		});
		return executeEnvWebSearch(args, {
			...machine,
			fetcher: machine.fetcher,
			config,
			...(options.runSecretCommand ? { runSecretCommand: options.runSecretCommand } : {}),
		});
	}
	return {
		resolveRootId: async (id, api, context) => (await roots.resolve(id, api, context)).id,
		getLogicalState: roots.getLogicalState,
		executeBrowser: (args, execution) =>
			queue(() => executeBrowser(args, execution)).catch(failure),
		executeWebSearch: (args, execution) => executeSearch(args, execution).catch(failure),
		async hasWebSearchProvider(env, cwd, capabilities = {}, context = {}) {
			if (disposed || options.webSearch === false) {
				return false;
			}
			const machine = useMachine(options, {
				api: { conversationId: 1, env },
				context,
				capabilities,
			});
			const { webSearch } = await loadEnvConfig(configured(machine, options, cwd));
			return hasConfiguredEnvSearchProvider(webSearch, machine.envVars);
		},
		releaseMachine: (machineId) =>
			queue(async () => {
				await cleanup((binding) => binding.machineId === machineId);
			}),
		dispose() {
			disposed = true;
			if (fullyCleaned) {
				return Promise.resolve();
			}
			ending ??= queue(async () => {
				fullyCleaned = await cleanup();
			}).finally(() => {
				ending = undefined;
			});
			return ending;
		},
	};
}
