import { isJson } from "../portable/browser-output.js";
import { isValidProfileName } from "../portable/config-shared.js";
import { nonEmptyString } from "../portable/config-sources.js";
import type {
	DurableContext,
	DurableStateDocHandle,
	DurableToolExecutionApi,
	DurableTx,
} from "../portable/env-types.js";
import {
	createInitialLogicalState,
	logicalStateEqual,
	parseLogicalState,
	reduceLogicalState,
	type AgentBrowserLogicalState,
	type LogicalBrowserMode,
} from "../portable/logical-state.js";
import { hash } from "./markers.js";

export interface Root {
	readonly id: string;
	readonly owner: number;
}

export interface RootStateOptions {
	readonly sessionId: string;
	readonly rootSessionId?: string;
	readonly mode?: LogicalBrowserMode;
	/** Empty selects the machine default instead of restoring a saved profile. */
	readonly profile?: string;
	readonly stateDoc?: DurableStateDocHandle;
}

export interface RootSaveContext {
	readonly api: DurableToolExecutionApi;
	readonly context: DurableContext;
}

export interface DurableRootState {
	readonly resolve: (
		id: number,
		api?: DurableToolExecutionApi,
		context?: DurableContext,
	) => Promise<Root>;
	readonly save: (
		root: Root,
		state: AgentBrowserLogicalState,
		execution: RootSaveContext,
	) => Promise<void>;
	readonly stateFor: (root: Root) => AgentBrowserLogicalState;
	readonly noteCleanup: (rootId: string, pendingCleanup: boolean) => void;
	readonly getLogicalState: () => AgentBrowserLogicalState | undefined;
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

export function logicalProfile(value: string | undefined): string | undefined {
	const name = nonEmptyString(value);
	return name !== undefined && isValidProfileName(name) ? name : undefined;
}

export function createRoots(options: RootStateOptions): DurableRootState {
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
		const key = JSON.stringify([
			namespace,
			nonEmptyString(options.rootSessionId) ?? null,
			String(id),
		]);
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
		const { root, loaded } = await api.commit(async (tx) => {
			const next = cached ?? rootFor(await ancestor(tx, id));
			if (!token || !tx.doc) {
				return { root: next };
			}
			const state = parseLogicalState((await tx.doc(token, next.owner)).state);
			const valid = state?.sessionNamespace === namespace && state.rootId === next.id;
			return { root: next, loaded: valid ? state : null };
		}, context);
		if (loaded === null) {
			states.delete(root.id);
			dirtyRoots.delete(root.id);
		} else if (loaded !== undefined) {
			states.set(root.id, loaded);
			if (latest === undefined || latest.rootId === root.id) {
				latest = loaded;
			}
		}
		roots.set(id, root);
		return root;
	}
	async function save(
		root: Root,
		state: AgentBrowserLogicalState,
		{ api, context }: RootSaveContext,
	): Promise<void> {
		if (!dirtyRoots.has(root.id) && logicalStateEqual(states.get(root.id), state)) {
			latest = state;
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
		latest = state;
	}
	function stateFor(root: Root): AgentBrowserLogicalState {
		const existing = states.get(root.id);
		if (existing !== undefined) {
			return existing;
		}
		const profile = logicalProfile(options.profile);
		const initial = createInitialLogicalState({
			sessionNamespace: namespace,
			rootId: root.id,
			mode: options.mode ?? "shared",
			...(profile !== undefined ? { profile } : {}),
		});
		states.set(root.id, initial);
		return initial;
	}
	function noteCleanup(rootId: string, pendingCleanup: boolean): void {
		const state = states.get(rootId);
		if (!state || (state.pendingCleanup === true) === pendingCleanup) {
			return;
		}
		const next = reduceLogicalState(state, { pendingCleanup });
		dirtyRoots.add(rootId);
		states.set(rootId, next);
		if (latest === undefined || latest.rootId === rootId) {
			latest = next;
		}
	}
	return { resolve, save, stateFor, noteCleanup, getLogicalState: () => latest };
}
