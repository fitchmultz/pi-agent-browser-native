import { addAbortListener } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionHandler,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { browserTiming, describeShutdownFailure } from "./lib/browser-timing.js";
import { LogicalLedger } from "./lib/logical-ledger.js";
import type { AgentBrowserLogicalState } from "../../src/portable/logical-state.js";
import { createBrowserTool } from "./lib/browser-tool.js";
import {
	createStartupConfigLoader,
	getSharedProfilesRoot,
	isExistingDirectory,
	isTrustedDirectory,
	loadConfig,
	resolveWorkingDirectory,
	type WebSearchConfig,
} from "./lib/config-layers.js";
import type { BrowserToolRuntime } from "./lib/managed-sessions.js";
import { retiredMarkerPathsForSession } from "./lib/retired-handoffs.js";
import {
	buildRootSessionName,
	managedHostReady,
	resolveOwnerPid,
	resolveRootSessionId,
} from "./lib/session-identity.js";
import {
	createWebSearchTool,
	hasConfiguredSearchProvider,
	type WebSearchToolOptions,
} from "./lib/web-search-tool.js";

const AUTH_COMMAND_USAGE = "Usage: /browser-auth [url] [--profile <name>] [--headless]";

type ParsedAuthCommand =
	| {
			readonly ok: true;
			readonly help?: boolean;
			readonly url?: string;
			readonly profile?: string;
			readonly headless: boolean;
	  }
	| { readonly ok: false; readonly error: string };

function consumeQuotedChar(
	raw: string,
	index: number,
	current: string,
	quote: '"' | "'",
): { readonly current: string; readonly nextIndex: number } {
	const char = raw[index] ?? "";
	if (char === quote) {
		return { current, nextIndex: index + 1 };
	}
	if (char === "\\" && quote === '"' && index + 1 < raw.length) {
		return { current: current + (raw[index + 1] ?? ""), nextIndex: index + 2 };
	}
	return { current: current + char, nextIndex: index + 1 };
}

function opensQuotedToken(char: string, current: string, started: boolean): char is '"' | "'" {
	if (char !== '"' && char !== "'") {
		return false;
	}
	return !started || (current.startsWith("-") && current.endsWith("="));
}

function tokenizeAuthArgs(
	raw: string,
):
	| { readonly ok: true; readonly tokens: string[] }
	| { readonly ok: false; readonly error: string } {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	let started = false;
	for (let i = 0; i < raw.length;) {
		const char = raw[i] ?? "";
		if (quote !== undefined) {
			const consumed = consumeQuotedChar(raw, i, current, quote);
			if (char === quote) {
				quote = undefined;
			}
			current = consumed.current;
			i = consumed.nextIndex;
			continue;
		}
		i += 1;
		if (opensQuotedToken(char, current, started)) {
			quote = char;
			started = true;
		} else if (/\s/u.test(char)) {
			if (started) {
				tokens.push(current);
				current = "";
				started = false;
			}
		} else {
			current += char;
			started = true;
		}
	}
	if (quote !== undefined) {
		return { ok: false, error: `Unterminated ${quote} quote.` };
	}
	if (started) {
		tokens.push(current);
	}
	return { ok: true, tokens };
}

type ProfileTokenResult =
	| { readonly kind: "none" }
	| { readonly kind: "error"; readonly error: string }
	| { readonly kind: "value"; readonly profile: string; readonly nextIndex: number };

function isAuthOptionToken(value: string): boolean {
	return (
		value === "--profile" ||
		value.startsWith("--profile=") ||
		value === "--help" ||
		value === "-h" ||
		value === "--headless"
	);
}

function parseProfileToken(tokens: readonly string[], index: number): ProfileTokenResult {
	const token = tokens[index] ?? "";
	if (token === "--profile") {
		const value = tokens[index + 1];
		if (value === undefined) {
			return { kind: "error", error: "--profile requires a profile name." };
		}
		if (value.trim().length === 0 || isAuthOptionToken(value)) {
			return { kind: "error", error: "--profile requires a non-empty profile name." };
		}
		return { kind: "value", profile: value.trim(), nextIndex: index + 1 };
	}
	if (!token.startsWith("--profile=")) {
		return { kind: "none" };
	}
	const value = token.slice("--profile=".length).trim();
	return value.length === 0
		? { kind: "error", error: "--profile requires a non-empty profile name." }
		: { kind: "value", profile: value, nextIndex: index };
}

function parseAuthCommandArgs(raw: string): ParsedAuthCommand {
	const tokenized = tokenizeAuthArgs(raw);
	if (!tokenized.ok) {
		return tokenized;
	}
	const tokens = tokenized.tokens;
	let url: string | undefined;
	let profile: string | undefined;
	let headless = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token === "--help" || token === "-h") {
			return { ok: true, help: true, headless };
		}
		if (token === "--headless") {
			headless = true;
			continue;
		}
		const parsedProfile = parseProfileToken(tokens, i);
		if (parsedProfile.kind === "error") {
			return { ok: false, error: parsedProfile.error };
		}
		if (parsedProfile.kind === "value") {
			profile = parsedProfile.profile;
			i = parsedProfile.nextIndex;
			continue;
		}
		if (token.startsWith("-")) {
			return { ok: false, error: `Unknown option "${token}".` };
		}
		if (url !== undefined) {
			return { ok: false, error: `Unexpected argument "${token}".` };
		}
		const trimmedUrl = token.trim();
		if (trimmedUrl.length === 0) {
			return { ok: false, error: "URL must not be empty." };
		}
		url = trimmedUrl;
	}
	return {
		ok: true,
		...(url !== undefined ? { url } : {}),
		...(profile !== undefined ? { profile } : {}),
		headless,
	};
}

interface BranchSessionManager {
	readonly getBranch?: (
		fromId?: string,
		options?: { readonly images: "defer" },
	) => readonly unknown[];
}

function readDeferredBranch(sessionManager: BranchSessionManager | undefined): readonly unknown[] {
	return sessionManager?.getBranch?.(undefined, { images: "defer" }) ?? [];
}

interface ShutdownTabScan {
	readonly hasCandidates: boolean;
	readonly markerFiles?: readonly string[];
}

function matchesRootEntryName(entry: string, rootSessionName: string, suffix: string): boolean {
	return (
		entry === `${rootSessionName}${suffix}` ||
		entry.startsWith(`${rootSessionName}.`) ||
		entry.startsWith(`${rootSessionName}-`)
	);
}

function markerReferencesRoot(filePath: string, rootSessionName: string): boolean {
	try {
		return readFileSync(filePath, "utf8").includes(rootSessionName);
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ENOENT");
	}
}

function isCandidateTabMarker(
	entry: string,
	filePath: string,
	rootSessionName: string,
	retiredPaths: ReadonlySet<string> | undefined,
): boolean {
	return (
		matchesRootEntryName(entry, rootSessionName, ".json") ||
		retiredPaths?.has(resolve(filePath)) === true ||
		markerReferencesRoot(filePath, rootSessionName)
	);
}

function scanShutdownTabs(
	rootSessionName: string,
	sessionId: string,
	env: NodeJS.ProcessEnv,
	checkOwnership: boolean,
): ShutdownTabScan {
	const tabsDir = join(getSharedProfilesRoot(env), ".pi-tabs");
	let entries: string[];
	try {
		entries = readdirSync(tabsDir);
	} catch (error) {
		const errCode = error instanceof Error && "code" in error ? error.code : undefined;
		if (errCode === "ENOENT" || errCode === "ENOTDIR") {
			return { hasCandidates: false, markerFiles: [] };
		}
		return { hasCandidates: true };
	}
	const retiredPaths = checkOwnership ? retiredMarkerPathsForSession(sessionId, env) : undefined;
	const markerFiles: string[] = [];
	let hasCandidates = !checkOwnership;
	for (const entry of entries) {
		if (entry.endsWith(".json")) {
			const filePath = join(tabsDir, entry);
			markerFiles.push(filePath);
			if (!hasCandidates && isCandidateTabMarker(entry, filePath, rootSessionName, retiredPaths)) {
				hasCandidates = true;
			}
		} else if (
			!hasCandidates &&
			entry.endsWith(".json.lock") &&
			matchesRootEntryName(entry, rootSessionName, ".json.lock")
		) {
			hasCandidates = true;
		}
	}
	return { hasCandidates, markerFiles };
}

function notifyShutdownWarning(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, "warning");
	}
}

const SHUTDOWN_CLEANUP_GRACE_MS = 600;

export async function withShutdownBudget<T>(
	budgetMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<
	{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
> {
	const signal = AbortSignal.timeout(budgetMs);
	const hardCutoff = Promise.withResolvers<never>();
	let graceTimer: NodeJS.Timeout | undefined;
	let settled = false;
	const graceMs = Math.min(SHUTDOWN_CLEANUP_GRACE_MS, Math.max(budgetMs * 5, 25));
	const listener = addAbortListener(signal, () => {
		if (settled) {
			return;
		}
		// Give cooperative operations (e.g. SIGTERM + profile lock release) a bounded grace window
		// before cutting off a truly hung promise that ignores `signal`.
		graceTimer = setTimeout(() => {
			hardCutoff.reject(signal.reason);
		}, graceMs);
		graceTimer.unref();
	});
	try {
		return {
			ok: true,
			value: await Promise.race([Promise.try(() => run(signal)), hardCutoff.promise]),
		};
	} catch (error) {
		if (!signal.aborted) {
			throw error;
		}
		return { ok: false, message: describeShutdownFailure(error, signal) };
	} finally {
		settled = true;
		listener[Symbol.dispose]();
		if (graceTimer !== undefined) {
			clearTimeout(graceTimer);
		}
	}
}

async function runSessionShutdown(options: {
	readonly event: SessionShutdownEvent;
	readonly ctx: ExtensionContext;
	readonly runtime: BrowserToolRuntime;
	readonly env: NodeJS.ProcessEnv;
	readonly release: boolean;
	readonly ownerPid: number;
	readonly sessionId: string;
	readonly root: string;
	readonly rootSessionName: string;
	readonly markerFiles: readonly string[] | undefined;
}): Promise<void> {
	const { event, ctx, runtime, env, release, ownerPid, sessionId, root, rootSessionName } = options;
	const timeoutMs = browserTiming.shutdownTimeoutMs;
	// An intentional exit retires rollback even when the replacement never became ready.
	if (!release) {
		const ready = await withShutdownBudget(timeoutMs, (signal) => managedHostReady(ctx, signal));
		if (!ready.ok || !ready.value) {
			return;
		}
	}
	const [{ initRuntime, shutdownManaged, keepsRootAttachment }, { closeSharedAttachedSession }] =
		await Promise.all([import("./lib/managed-sessions.js"), import("./lib/shared-browser.js")]);
	const safeCwd = resolveWorkingDirectory(ctx.cwd);
	const managed = initRuntime(runtime);
	const markerOption =
		options.markerFiles !== undefined ? { markerFiles: options.markerFiles } : {};

	const managedOutcome = await withShutdownBudget(timeoutMs, (signal) =>
		shutdownManaged({
			runtime: managed,
			cwd: safeCwd,
			env,
			ownerPid,
			sessionId,
			root,
			event,
			signal,
			...markerOption,
		}),
	);
	if (managedOutcome.ok) {
		for (const message of managedOutcome.value) {
			notifyShutdownWarning(ctx, message);
		}
	} else {
		notifyShutdownWarning(ctx, managedOutcome.message);
	}

	// Independent budget ensures a stalled managed lock never skips healthy shared handoffs/releases.
	const sharedOutcome = await withShutdownBudget(timeoutMs, (signal) =>
		closeSharedAttachedSession({
			instanceId: managed.instance,
			shutdown: true,
			handoff: keepsRootAttachment(event),
			sessionName: rootSessionName,
			sessionId,
			cwd: safeCwd,
			ownerPid,
			env,
			signal,
			...markerOption,
		}),
	);
	if (!sharedOutcome.ok) {
		notifyShutdownWarning(ctx, sharedOutcome.message);
	} else if (!sharedOutcome.value.closed) {
		const { stderr, stdout } = sharedOutcome.value;
		const stderrTrimmed = stderr.trim();
		const detail = stderrTrimmed.length > 0 ? stderrTrimmed : stdout.trim();
		notifyShutdownWarning(
			ctx,
			detail.length > 0 ? detail : "Failed to close shared browser session.",
		);
	}
}

export interface AgentBrowserExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly webSearch?: WebSearchToolOptions;
}

export interface AgentBrowserExtensionAPI {
	readonly appendEntry?: ExtensionAPI["appendEntry"];
	readonly registerTool: ExtensionAPI["registerTool"];
	readonly registerCommand: ExtensionAPI["registerCommand"];
	readonly events: ExtensionAPI["events"];
	readonly on: {
		(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
		(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): () => void;
		(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): () => void;
	};
}

export default function agentBrowserExtension(
	pi: AgentBrowserExtensionAPI,
	options: AgentBrowserExtensionOptions = {},
): void {
	const env = options.env ?? process.env;
	const ledger = new LogicalLedger(pi);
	const runtime: BrowserToolRuntime = { ledger };
	// A replacement worker can inherit a lease before it runs any tools. A forced
	// shutdown may also precede session_start, so only skip after a known fresh start.
	let mayHaveInherited = true;

	pi.registerTool(createBrowserTool(pi, runtime, { env }));

	const searchOptions = { env, ...options.webSearch };
	let searchTool: ReturnType<typeof createWebSearchTool> | undefined;
	let searchVisible = false;
	const syncWebSearch = (config: WebSearchConfig): void => {
		const visible = hasConfiguredSearchProvider(config, searchOptions.env);
		if (visible === searchVisible) {
			return;
		}
		ledger.surface = { ...ledger.surface, searchVisible: visible };
		searchTool ??= createWebSearchTool(searchOptions);
		// Pi withdraws a registered tool from both model and nested calls via hidden exposure.
		pi.registerTool({
			...searchTool,
			exposure: visible ? "direct" : "hidden",
		});
		searchVisible = visible;
	};

	// Pi applies explicit and restored tool selections before session_start.
	const startupConfig = createStartupConfigLoader(searchOptions.env);
	syncWebSearch(startupConfig().webSearch);
	const restore = (
		ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted"> & {
			readonly sessionManager?: BranchSessionManager;
		},
	) => {
		const projectTrusted = ctx.isProjectTrusted();
		const config = startupConfig({ cwd: ctx.cwd, isProjectTrusted: projectTrusted });
		syncWebSearch(config.webSearch);
		return ledger.restore(readDeferredBranch(ctx.sessionManager), {
			projectTrusted,
			searchVisible,
		});
	};
	let started = false;
	pi.on(
		"session_start",
		(event: SessionStartEvent & { restoredFromWorkingSession?: boolean }, ctx) => {
			const restored = restore(ctx);
			mayHaveInherited =
				(started && mayHaveInherited) ||
				runtime.instance !== undefined ||
				event.reason === "reload" ||
				event.restoredFromWorkingSession === true ||
				restored;
			started = true;
		},
	);
	const onTree: ExtensionHandler<SessionTreeEvent> = (_event, ctx): void => {
		if (restore(ctx)) {
			mayHaveInherited = true;
		}
	};
	pi.on("session_tree", onTree);
	const onSave = (event: {
		readonly appendEntry: (type: string, data: AgentBrowserLogicalState) => void;
	}) => {
		ledger.save(event);
		return {};
	};
	Reflect.apply(pi.on.bind(pi), undefined, ["working_session_save", onSave]);

	pi.registerCommand("browser-auth", {
		description:
			"Open the shared persistent browser in headed mode to sign in once for all agents (`/browser-auth [url] [--profile <name>] [--headless]`).",
		async handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
			const parsed = parseAuthCommandArgs(args);
			if (!parsed.ok) {
				ctx.ui.notify(`browser-auth: ${parsed.error}\n${AUTH_COMMAND_USAGE}`, "error");
				return;
			}
			if (parsed.help === true) {
				ctx.ui.notify(AUTH_COMMAND_USAGE, "info");
				return;
			}
			try {
				const [{ resolveExecutionCwd }, { formatBrowserAuthMessage, openSharedAuthWindow }] =
					await Promise.all([import("./lib/session.js"), import("./lib/shared-browser.js")]);
				const resolvedCwd = resolveExecutionCwd(pi, ctx);
				if (!isExistingDirectory(resolvedCwd)) {
					throw new Error(`Execution directory does not exist: ${resolvedCwd}`);
				}
				const config = loadConfig({
					cwd: resolvedCwd,
					isProjectTrusted: isTrustedDirectory(ctx, resolvedCwd),
					env,
				});
				const result = await openSharedAuthWindow({
					config: config.browser,
					...(parsed.profile !== undefined ? { profileOverride: parsed.profile } : {}),
					...(parsed.url !== undefined ? { url: parsed.url } : {}),
					headless: parsed.headless,
					cwd: resolvedCwd,
					env,
					authSurface: "slash",
				});
				ctx.ui.notify(
					formatBrowserAuthMessage(result, parsed.profile, config.browser.mode),
					"info",
				);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`browser-auth failed: ${msg}`, "error");
			}
		},
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const release = "disposition" in event && event.disposition === "release";
		if (!release && !mayHaveInherited && runtime.instance === undefined) {
			return;
		}
		const ownerPid = resolveOwnerPid(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const root = resolveRootSessionId(sessionId, env, ownerPid);
		const rootSessionName = buildRootSessionName(root);
		const scan = scanShutdownTabs(rootSessionName, sessionId, env, runtime.instance === undefined);
		if (runtime.instance === undefined && !scan.hasCandidates) {
			return;
		}
		await runSessionShutdown({
			event,
			ctx,
			runtime,
			env,
			release,
			ownerPid,
			sessionId,
			root,
			rootSessionName,
			markerFiles: scan.markerFiles,
		});
	});
}
