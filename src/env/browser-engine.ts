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
import { isValidProfileName } from "../portable/config-shared.js";
import {
	loadEnvConfig,
	hasConfiguredEnvSearchProvider,
	projectTrusted,
	type ConfigOptions,
	type SecretCommand,
	type WebSearchConfig,
	type BrowserConfig,
} from "./config-loader.js";
import {
	dispatchEnvWebSearch,
	prepareEnvWebSearch,
	type EnvWebSearchDispatch,
	type EnvWebSearchOptions,
} from "./search-engine.js";
import { join, resolveMachinePath, targetHome, unwrap } from "./files.js";
import {
	DURABLE_TABS_DIR,
	hash,
	heartbeat,
	markerAddress,
	pendingCleanupPeers,
	peerAddress,
	type MarkerAddress,
} from "./markers.js";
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
import {
	addModeFlags,
	logicalMarker,
	plan,
	routeApproval,
	runSession,
	type Plan,
} from "./browser-session.js";
import { assertIsolatedProfilePath, hostFor, type Host } from "./host-profile.js";
import { release, type ReleaseResult } from "./shared-host.js";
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
	readonly cwd?: string;
	readonly stateDoc?: DurableStateDocHandle;
	readonly runSecretCommand?: SecretCommand;
}
export interface BrowserExecutionContext {
	readonly api: DurableToolExecutionApi;
	readonly context: DurableContext;
	readonly capabilities?: BrowserMachineCapabilities;
	readonly cwd?: string;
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
	readonly previous: AgentBrowserLogicalState;
	readonly moved: boolean;
	readonly config: BrowserConfig;
	readonly search: WebSearchConfig;
	readonly surfaceGating: {
		readonly projectTrusted: boolean;
		readonly searchVisible: boolean;
	};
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
function machineLease(options: EnvBrowserOptions): Partial<Machine> {
	return {
		leaseTtlMs: options.leaseTtlMs ?? 1_800_000,
		...(options.ownerPid !== undefined ? { ownerPid: options.ownerPid } : {}),
		...(options.ownerCreationTime !== undefined
			? { ownerCreationTime: options.ownerCreationTime }
			: {}),
		...(options.isLeaseAlive ? { isLeaseAlive: options.isLeaseAlive } : {}),
	};
}
function machineOptionalCapabilities(options: EnvBrowserOptions): Partial<Machine> {
	return {
		...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
		...(options.profileRoot !== undefined ? { profileRoot: options.profileRoot } : {}),
		...(options.processRunner ? { processRunner: options.processRunner } : {}),
		...(options.fetcher ? { fetcher: options.fetcher } : {}),
		...(options.cleanupRunner ? { cleanupRunner: options.cleanupRunner } : {}),
		...(options.cleanupFetcher ? { cleanupFetcher: options.cleanupFetcher } : {}),
	};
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
	const cwd = nonEmptyString(execution.cwd) ?? nonEmptyString(options.cwd) ?? env.cwd;
	const envVars = capabilities?.envVars !== undefined ? capabilities.envVars : { ...options.env };
	return {
		env,
		context,
		cwd,
		...machineLease(options),
		...machineOptionalCapabilities(options),
		...capabilities,
		envVars,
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
export async function hasEnvWebSearchProvider(
	env: DurableExecutionEnv,
	cwd: string,
	options: EnvBrowserOptions,
	capabilities: BrowserMachineCapabilities = {},
	context: DurableContext = {},
): Promise<boolean> {
	if (options.webSearch === false) {
		return false;
	}
	const machine = useMachine(options, {
		api: { conversationId: 1, env },
		context,
		capabilities,
		cwd,
	});
	const { webSearch } = await loadEnvConfig(configured(machine, options));
	return hasConfiguredEnvSearchProvider(webSearch, machine.envVars);
}
function logicalProfile(value: string | undefined): string | undefined {
	const name = nonEmptyString(value);
	return name !== undefined && isValidProfileName(name) ? name : undefined;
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
function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new Error("The browser operation was aborted.", { cause: signal.reason });
}
function serialQueue() {
	let tail = Promise.resolve();
	return <T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		if (signal?.aborted === true) {
			return Promise.reject(abortReason(signal));
		}
		const run = tail.then(() => {
			signal?.throwIfAborted();
			return job();
		});
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		if (signal === undefined) {
			return run;
		}
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			const cleanup = (): void => signal.removeEventListener("abort", onAbort);
			const onAbort = (): void => {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				reject(abortReason(signal));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			run
				.then(
					(value) => {
						if (settled) {
							return;
						}
						settled = true;
						cleanup();
						resolve(value);
					},
					(error: unknown) => {
						if (settled) {
							return;
						}
						settled = true;
						cleanup();
						reject(error);
					},
				)
				.catch((error: unknown) => {
					if (!settled) {
						settled = true;
						cleanup();
						reject(error);
					}
				});
		});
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
		readonly shared?: boolean;
	};
	const bindings = new Map<string, Binding>();
	const hearts = new Map<string, ReturnType<typeof heartbeat>>();
	const tempRoots = new Map<string, string>();
	const searches = new Set<Promise<DurableToolResult>>();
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
		const intent = !disposed && binding.explicitCloseOnly === true ? "retry-close" : "dispose";
		let released = false;
		let completed = false;
		try {
			const { status, retain } = await release(binding, intent, {
				retainExplicit: binding.shared !== false,
			});
			completed = true;
			released = status === "closed" && retain !== true;
		} finally {
			if (released || disposed || (completed && intent === "dispose")) {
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
	async function preflight(execution: BrowserExecutionContext, machine: Machine): Promise<Loaded> {
		active();
		const { api, context } = execution;
		context.abortSignal?.throwIfAborted();
		const root = await roots.resolve(api.conversationId, api, context);
		const previous = roots.stateFor(root);
		const moved = isCrossMachineMove(previous, machine.env.id);
		const layers = configured(machine, options);
		const { browser, webSearch: search } = await loadEnvConfig(layers);
		context.abortSignal?.throwIfAborted();
		const config = { ...browser, mode: options.mode ?? browser.mode };
		const surfaceGating = {
			projectTrusted: layers.trust === true,
			searchVisible: hasConfiguredEnvSearchProvider(search, machine.envVars),
		};
		return { root, machine, previous, moved, config, search, surfaceGating };
	}
	function baseState(
		loaded: Loaded,
		updates: {
			readonly mode: AgentBrowserLogicalState["mode"];
			readonly profile?: string | null;
			readonly pendingCleanup: boolean;
		},
	): AgentBrowserLogicalState {
		const { previous, machine, moved } = loaded;
		const nextProfile =
			updates.profile === undefined ? previous.profile : (updates.profile ?? undefined);
		const modeChanged = previous.mode !== updates.mode;
		const profileChanged = nextProfile !== previous.profile;
		return reduceLogicalState(previous, {
			lastMachineId: machine.env.id,
			mode: updates.mode,
			...(updates.profile !== undefined ? { profile: updates.profile } : {}),
			surfaceGating: loaded.surfaceGating,
			pendingCleanup: updates.pendingCleanup,
			incrementGeneration: moved || modeChanged || profileChanged,
			...(moved
				? {
						activeFreshSession: null,
						approval: null,
						expiredApprovalId: previous.approval?.id ?? previous.expiredApprovalId ?? null,
						tabMarker: null,
					}
				: {}),
		});
	}
	async function cleanupMoved(loaded: Loaded, releaseShared = false): Promise<void> {
		loaded.machine.context.abortSignal?.throwIfAborted();
		await cleanup(
			(binding) =>
				binding.rootId === loaded.root.id &&
				(binding.machineId !== loaded.machine.env.id || (releaseShared && binding.shared === true)),
		);
	}
	async function reconcilePersistedCleanup(
		machine: Machine,
		rootId: string,
		base: string,
	): Promise<boolean> {
		const probe = await markerAddress(machine, base, rootId, rootId, owner);
		const peers = await pendingCleanupPeers(probe);
		for (const peer of peers) {
			try {
				const intent = peer.marker.rootTargetClosed === true ? "close" : "dispose";
				await release(peerAddress(probe, peer), intent, { retainExplicit: true });
			} catch (error) {
				if (machine.context.abortSignal?.aborted === true) {
					throw error;
				}
			}
		}
		return (await pendingCleanupPeers(probe)).length > 0;
	}
	async function profileRoot(machine: Machine): Promise<string> {
		const { env, context, envVars, homeDir } = machine;
		const configuredRoot =
			nonEmptyString(machine.profileRoot) ?? nonEmptyString(envVars?.PI_AGENT_BROWSER_PROFILE_ROOT);
		if (configuredRoot !== undefined) {
			const resolved = await resolveMachinePath(machine, configuredRoot);
			await assertIsolatedProfilePath(machine, resolved);
			return resolved;
		}
		const home = await targetHome(env, context, homeDir, envVars);
		if (home !== undefined) {
			const resolved = await join(env, context, home, ".pi", "agent-browser");
			await assertIsolatedProfilePath(machine, resolved);
			return resolved;
		}
		const existing = tempRoots.get(env.id);
		if (existing !== undefined) {
			return existing;
		}
		const temp = await tempProfileRoot(machine);
		await assertIsolatedProfilePath(machine, temp);
		tempRoots.set(env.id, temp);
		return temp;
	}
	function keepLease(key: string, bound: Binding): void {
		if (!hearts.has(key)) {
			hearts.set(key, heartbeat(bound));
		}
	}
	async function closeRoot(key: string, bound: Binding, shared: boolean): Promise<ReleaseResult> {
		const previous = bindings.get(key);
		const binding = {
			...bound,
			pendingCleanup: true,
			explicitCloseOnly: previous === undefined || previous.explicitCloseOnly === true,
			shared,
		};
		bindings.set(key, binding);
		const result = await release(bound, "close", { retainExplicit: shared });
		if (result.status !== "closed") {
			return result;
		}
		if (result.retain === true) {
			binding.pendingCleanup = false;
			binding.explicitCloseOnly = false;
			keepLease(key, { ...bound, shared });
		} else {
			await stopHeartbeat(key);
			bindings.delete(key);
		}
		return result;
	}
	function selectedProfile(
		call: BrowserCall,
		config: BrowserConfig,
		previous: AgentBrowserLogicalState,
	): string | undefined {
		const override = nonEmptyString(call.params.profile);
		const profile = options.profile;
		if (override !== undefined || profile === "") {
			return override;
		}
		return (
			nonEmptyString(profile) ??
			(previous.mode === "shared" ? logicalProfile(previous.profile) : undefined) ??
			config.sharedProfile
		);
	}
	interface PreparedManaged {
		readonly base: string;
		readonly route: Plan;
		readonly address: MarkerAddress;
		readonly host?: Host;
	}
	async function preflightManaged(call: BrowserCall, loaded: Loaded): Promise<PreparedManaged> {
		const { root, machine, config, previous } = loaded;
		const profile = selectedProfile(call, config, previous);
		const initial = plan(call, config, profile);
		await addModeFlags(initial, call, config);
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
		const needsHost = route.shared && !call.parsed.readsExplicitUrl && !call.parsed.isClose;
		if (needsHost && !machine.fetcher) {
			throw new Error(
				"Shared mode requires a BrowserFetcher on this machine to verify CDP. Supply fetcher or use sessionMode: fresh.",
			);
		}
		const host = needsHost
			? await hostFor(machine, base, config, route.profile ?? config.sharedProfile)
			: undefined;
		return { base, route, address, ...(host !== undefined ? { host } : {}) };
	}
	async function managed(
		call: BrowserCall,
		loaded: Loaded,
		state: AgentBrowserLogicalState,
		prepared: PreparedManaged,
		execution: BrowserExecutionContext,
	): Promise<DurableToolResult> {
		const { root, machine, config } = loaded;
		const { base, route, address, host } = prepared;
		const bound = { ...address, machine: cleanupMachine(machine) };
		const key = address.path + "\0" + machine.env.id;
		const persistedPending = state.pendingCleanup === true;
		if (call.parsed.isClose) {
			const result = await closeRoot(key, bound, route.shared);
			const complete = result.status === "closed";
			const next = reduceLogicalState(state, {
				pendingCleanup: !complete || persistedPending || hasOutstandingBindings(root.id),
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
			shared: route.shared,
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
			...(host !== undefined ? { host } : {}),
		});
		const result = await browserResult(call, session.proc, route.session);
		if (!result.isError && session.marker.pendingApproval === undefined) {
			bindings.set(key, { ...bound, shared: route.shared });
		}
		const next = reduceLogicalState(state, {
			pendingCleanup: persistedPending || hasOutstandingBindings(root.id),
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
	async function managedState(
		call: BrowserCall,
		loaded: Loaded,
		{ route, base }: PreparedManaged,
	): Promise<AgentBrowserLogicalState> {
		const { machine, root, config, previous } = loaded;
		const persistedPending = await reconcilePersistedCleanup(machine, root.id, base);
		const isolated = route.fresh && config.mode === "ephemeral";
		// A one-off fresh call keeps the shared attachment. Changing the default releases it.
		await cleanupMoved(loaded, isolated);
		const temporary = (route.fresh && !isolated) || call.parsed.bypassesSharedHost;
		const state = baseState(loaded, {
			mode: temporary ? previous.mode : config.mode,
			...(isolated ? { profile: null } : routedProfile(route, config)),
			pendingCleanup: persistedPending || hasOutstandingBindings(root.id),
		});
		if (!isolated) {
			return state;
		}
		return reduceLogicalState(state, {
			tabMarker: null,
			...((state.approval?.sessionName ?? state.rootId) === root.id ? { approval: null } : {}),
		});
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
		const loaded = await preflight(execution, machine);
		const { root } = loaded;
		const call = { machine, rootId: root.id, params, parsed };
		if (
			parsed.isInspection ||
			parsed.isStatelessLocal ||
			parsed.isCloseAll ||
			parsed.explicitSession !== undefined
		) {
			await cleanupMoved(loaded);
			const pending =
				hasOutstandingBindings(root.id) ||
				(!loaded.moved && loaded.previous.pendingCleanup === true);
			const state = baseState(loaded, {
				mode: loaded.config.mode,
				pendingCleanup: pending,
			});
			await roots.save(root, state, execution);
			return browserResult(call, await invoke(call, [], false), parsed.explicitSession);
		}
		const prepared = await preflightManaged(call, loaded);
		const state = await managedState(call, loaded, prepared);
		return managed(call, loaded, state, prepared, execution);
	}
	type SearchGate =
		| { readonly result: DurableToolResult }
		| {
				readonly dispatch: EnvWebSearchDispatch;
				readonly options: EnvWebSearchOptions;
		  };
	async function executeSearch(
		args: unknown,
		execution: BrowserExecutionContext,
	): Promise<DurableToolResult> {
		active();
		const machine = useMachine(options, execution);
		const fetcher = machine.fetcher;
		if (!fetcher) {
			throw new Error("Web search requires a BrowserFetcher on this machine.");
		}
		const gate = await queue<SearchGate>(async () => {
			const loaded = await preflight(execution, machine);
			const searchOptions: EnvWebSearchOptions = {
				env: machine.env,
				...(machine.envVars !== undefined ? { envVars: machine.envVars } : {}),
				fetcher,
				context: machine.context,
				config: loaded.search,
				...(options.runSecretCommand !== undefined
					? { runSecretCommand: options.runSecretCommand }
					: {}),
			};
			const prepared = await prepareEnvWebSearch(args, searchOptions);
			if (!prepared.ok) {
				if (
					!loaded.moved &&
					execution.context.abortSignal?.aborted !== true &&
					loaded.machine.context.abortSignal?.aborted !== true
				) {
					const pending =
						hasOutstandingBindings(loaded.root.id) || loaded.previous.pendingCleanup === true;
					const state = baseState(loaded, {
						mode: loaded.config.mode,
						pendingCleanup: pending,
					});
					await roots.save(loaded.root, state, execution);
				}
				return { result: prepared.result };
			}
			await cleanupMoved(loaded);
			const pending =
				hasOutstandingBindings(loaded.root.id) ||
				(!loaded.moved && loaded.previous.pendingCleanup === true);
			const state = baseState(loaded, {
				mode: loaded.config.mode,
				pendingCleanup: pending,
			});
			await roots.save(loaded.root, state, execution);
			return { dispatch: prepared.dispatch, options: searchOptions };
		}, execution.context.abortSignal);
		if ("result" in gate) {
			return gate.result;
		}
		return dispatchEnvWebSearch(gate.dispatch, gate.options);
	}
	return {
		resolveRootId: async (id, api, context) => (await roots.resolve(id, api, context)).id,
		getLogicalState: roots.getLogicalState,
		executeBrowser: (args, execution) =>
			queue(() => executeBrowser(args, execution), execution.context.abortSignal).catch(failure),
		executeWebSearch(args, execution) {
			const task = executeSearch(args, execution)
				.catch(failure)
				.finally(() => {
					searches.delete(task);
				});
			searches.add(task);
			return task;
		},
		async hasWebSearchProvider(env, cwd, capabilities = {}, context = {}) {
			if (disposed) {
				return false;
			}
			return hasEnvWebSearchProvider(env, cwd, options, capabilities, context);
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
				await Promise.allSettled(searches);
				fullyCleaned = await cleanup();
			}).finally(() => {
				ending = undefined;
			});
			return ending;
		},
	};
}
