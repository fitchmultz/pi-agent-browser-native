import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { ImageContent, JsonValue, TextContent } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { parseArgv } from "./argv.js";
import { loadConfig } from "./config.js";
import {
	BROWSER_PROMPT_GUIDELINES,
	BROWSER_PROMPT_SNIPPET,
	BROWSER_TOOL_DESCRIPTION,
} from "./guidance.js";
import {
	DEFAULT_TIMEOUT_MS,
	runAgentBrowser,
	withBackgroundEnv,
	type RunProcessResult,
} from "./process.js";
import { renderOverflow } from "./spill.js";
import { redactArgv, redactText, redactValue } from "./redact.js";
import {
	isDirectoryAvailable,
	planSessionRoute,
	resolveExecutionCwd,
	resolveOwnerPid,
	resolveRootSessionId,
	type SessionMode,
} from "./session.js";
import {
	closeSharedAttachedSession,
	didUnexpectedlyLaunchLocalBrowser,
	ensureSessionAttachedToSharedHost,
	ensureSharedHost,
	isStaleCdpError,
} from "./shared-browser.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BATCH_IMAGES = 4;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
};

export const AgentBrowserParamsSchema = Type.Object({
	args: Type.Array(Type.String(), {
		minItems: 1,
		description:
			'Raw `agent-browser` CLI arguments without the binary name, e.g. `["open", "https://example.com"]` or `["snapshot", "-i"]`.',
	}),
	stdin: Type.Optional(
		Type.String({
			description:
				"Optional stdin payload (for `eval --stdin`, `batch`, `auth save --password-stdin`, etc.).",
		}),
	),
	sessionMode: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("fresh")], {
			description:
				'Session routing mode: `"auto"` (default, persistent shared browser in an isolated tab) or `"fresh"` (clean unauthenticated browser).',
		}),
	),
	profile: Type.Optional(
		Type.String({
			description:
				'Optional named persistent shared profile (e.g. `"work"` or `"personal"`) when using shared browser mode.',
		}),
	),
	outputPath: Type.Optional(
		Type.String({
			description:
				"Write the full command output to this file path (relative to cwd or absolute) and return a concise summary.",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			minimum: 1_000,
			maximum: 600_000,
			description: "Command timeout in milliseconds (default: 60000).",
		}),
	),
});

export const AgentBrowserOutputSchema = Type.Object({
	ok: Type.Boolean(),
	command: Type.Optional(Type.String()),
	session: Type.Optional(Type.String()),
	exitCode: Type.Number(),
	data: Type.Optional(Type.Unknown()),
	text: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	outputPath: Type.Optional(Type.String()),
	screenshotPath: Type.Optional(Type.String()),
});

export type AgentBrowserParams = Static<typeof AgentBrowserParamsSchema>;

export interface AgentBrowserDetails {
	readonly command?: string;
	readonly session?: string;
	readonly mode: string;
	readonly exitCode: number;
	readonly inspection?: boolean;
	readonly timedOut?: boolean;
	readonly aborted?: boolean;
	readonly errorCode?: string;
	readonly outputPath?: string;
	readonly screenshotPaths?: readonly string[];
	readonly args: readonly string[];
}

interface ParsedEnvelope {
	readonly ok: boolean;
	readonly data: unknown;
	readonly error: string | undefined;
	readonly code: string | undefined;
	readonly warning: string | undefined;
	readonly isBatch: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip verbose `lifecycle` telemetry from parsed upstream objects so model context stays lean. */
function stripLifecycleNoise(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => stripLifecycleNoise(item));
	}
	if (!isRecord(value)) {
		return value;
	}
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(value)) {
		if (key === "lifecycle") {
			continue;
		}
		out[key] = stripLifecycleNoise(val);
	}
	return out;
}

function parseUpstreamJson(stdout: string): ParsedEnvelope | undefined {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (Array.isArray(parsed)) {
		const cleaned = stripLifecycleNoise(parsed);
		const failed = parsed.some(
			(step) => isRecord(step) && typeof step.error === "string" && step.error.length > 0,
		);
		return {
			ok: !failed,
			data: cleaned,
			error: failed ? "One or more batch steps failed." : undefined,
			code: undefined,
			warning: undefined,
			isBatch: true,
		};
	}
	if (isRecord(parsed) && typeof parsed.success === "boolean") {
		const cleanedData = stripLifecycleNoise(parsed.data);
		const error =
			typeof parsed.error === "string" && parsed.error.length > 0 ? parsed.error : undefined;
		const code =
			typeof parsed.code === "string" && parsed.code.length > 0 ? parsed.code : undefined;
		const warning =
			typeof parsed.warning === "string" && parsed.warning.length > 0 ? parsed.warning : undefined;
		return {
			ok: parsed.success,
			data: cleanedData,
			error,
			code,
			warning,
			isBatch: false,
		};
	}
	return undefined;
}

/** Extract explicit `eval --timeout <ms>` so the default wrapper watchdog grants headroom. */
function parseEvalTimeoutMs(args: readonly string[]): number | undefined {
	const evalIndex = args.indexOf("eval");
	if (evalIndex === -1) return undefined;
	for (let i = evalIndex + 1; i < args.length; i++) {
		const token = args[i];
		if (token === "--") break;
		if (token === "-b" || token === "--base64" || token === "--stdin") continue;
		if (token === "--timeout") {
			const raw = args[i + 1];
			const ms = raw ? Number(raw) : Number.NaN;
			return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
		}
		if (token?.startsWith("--timeout=")) {
			const ms = Number(token.slice("--timeout=".length));
			return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
		}
		break;
	}
	return undefined;
}

function collectScreenshotPaths(
	command: string | undefined,
	explicitArgPath: string | undefined,
	envelope: ParsedEnvelope | undefined,
	cwd: string,
): string[] {
	const paths: string[] = [];
	const pushIfReal = (candidate: unknown) => {
		if (typeof candidate !== "string" || candidate.trim().length === 0) {
			return;
		}
		const resolved = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
		const ext = extname(resolved).toLowerCase();
		if (!(ext in IMAGE_MIME_BY_EXT)) {
			return;
		}
		if (!paths.includes(resolved) && existsSync(resolved)) {
			paths.push(resolved);
		}
	};

	if (envelope?.isBatch && Array.isArray(envelope.data)) {
		for (const step of envelope.data) {
			if (!isRecord(step) || step.error) {
				continue;
			}
			const result = step.result;
			if (isRecord(result) && result.changed !== false && typeof result.path === "string") {
				pushIfReal(result.path);
				if (paths.length >= MAX_BATCH_IMAGES) {
					break;
				}
			}
		}
		return paths;
	}

	if (command === "screenshot") {
		if (envelope && isRecord(envelope.data)) {
			if (envelope.data.changed === false) {
				return [];
			}
			if (typeof envelope.data.path === "string") {
				pushIfReal(envelope.data.path);
			}
		}
		if (paths.length === 0 && explicitArgPath) {
			pushIfReal(explicitArgPath);
		}
	}
	return paths;
}

function loadImageAttachments(paths: readonly string[]): ImageContent[] {
	const images: ImageContent[] = [];
	for (const filePath of paths) {
		const mimeType = IMAGE_MIME_BY_EXT[extname(filePath).toLowerCase()];
		if (!mimeType) {
			continue;
		}
		try {
			const stats = statSync(filePath);
			if (!stats.isFile() || stats.size === 0 || stats.size > MAX_IMAGE_BYTES) {
				continue;
			}
			const data = readFileSync(filePath).toString("base64");
			images.push({ type: "image", data, mimeType });
		} catch {
			// Skip unreadable screenshot files cleanly.
		}
	}
	return images;
}

function formatCleanData(data: unknown): string {
	if (data === null || data === undefined) {
		return "OK";
	}
	if (typeof data === "string") {
		return data.length > 0 ? data : "(empty)";
	}
	if (isRecord(data)) {
		// Unwrap common single-field upstream payloads for crisp model readability.
		const entries = Object.entries(data);
		if (entries.length === 1) {
			const [onlyKey, onlyVal] = entries[0] ?? [];
			if (
				(onlyKey === "snapshot" ||
					onlyKey === "text" ||
					onlyKey === "html" ||
					onlyKey === "url" ||
					onlyKey === "title") &&
				typeof onlyVal === "string"
			) {
				return onlyVal.length > 0 ? onlyVal : "(empty)";
			}
		}
	}
	return JSON.stringify(data, null, 2);
}

function writeSpillFile(content: string): string {
	const dir = join(tmpdir(), "pi-agent-browser-output");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const filePath = join(dir, `output-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
	writeFileSync(filePath, content, { mode: 0o600 });
	return filePath;
}

function applyOutputPathOrTruncate(
	fullText: string,
	outputPath: string | undefined,
	cwd: string,
): { readonly visibleText: string; readonly savedPath?: string } {
	if (outputPath && outputPath.trim().length > 0) {
		const resolved = isAbsolute(outputPath) ? outputPath : resolve(cwd, outputPath);
		mkdirSync(dirname(resolved), { recursive: true });
		writeFileSync(resolved, fullText, "utf8");
		const preview =
			fullText.length > 800
				? `${fullText.slice(0, 800)}\n... (${formatSize(Buffer.byteLength(fullText, "utf8"))} total)`
				: fullText;
		return {
			visibleText: `Saved output (${formatSize(Buffer.byteLength(fullText, "utf8"))}) to ${resolved}\n\n${preview}`,
			savedPath: resolved,
		};
	}

	const truncated = truncateHead(fullText, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: DEFAULT_MAX_LINES,
	});
	if (!truncated.truncated) {
		return { visibleText: fullText };
	}

	const spillPath = writeSpillFile(fullText);
	return {
		visibleText: `${truncated.content}\n\n[Output truncated: showing ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)}); full output saved to ${spillPath}]`,
		savedPath: spillPath,
	};
}

function toJsonValue(value: unknown, depth = 0): JsonValue {
	if (depth > 20 || value === null || value === undefined) {
		return null;
	}
	if (typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (Array.isArray(value)) {
		return value.map((item) => toJsonValue(item, depth + 1));
	}
	if (isRecord(value)) {
		const out: { [key: string]: JsonValue } = {};
		for (const [k, v] of Object.entries(value)) {
			if (v !== undefined) {
				out[k] = toJsonValue(v, depth + 1);
			}
		}
		return out;
	}
	return null;
}

export interface BrowserToolRuntime {
	readonly freshSessions: Set<string>;
}

/** Create the lean, native `agent_browser` tool definition. */
export function createBrowserTool(
	pi: Pick<ExtensionAPI, "events">,
	runtime: BrowserToolRuntime,
): ToolDefinition<typeof AgentBrowserParamsSchema, AgentBrowserDetails> {
	return {
		name: "agent_browser",
		label: "Browser",
		description: BROWSER_TOOL_DESCRIPTION,
		promptSnippet: BROWSER_PROMPT_SNIPPET,
		promptGuidelines: [...BROWSER_PROMPT_GUIDELINES],
		parameters: AgentBrowserParamsSchema,
		outputSchema: AgentBrowserOutputSchema,

		async execute(
			_toolCallId: string,
			params: AgentBrowserParams,
			signal: AbortSignal | undefined,
			_onUpdate,
			ctx: ExtensionToolContext,
		): Promise<AgentToolResult<AgentBrowserDetails>> {
			const cwd = resolveExecutionCwd(pi, ctx);
			if (!isDirectoryAvailable(cwd)) {
				const msg = `Execution directory does not exist: ${cwd}`;
				return {
					isError: true,
					content: [{ type: "text", text: msg }],
					details: { mode: "error", exitCode: 1, args: redactArgv(params.args) },
				};
			}

			const config = loadConfig({
				cwd,
				isProjectTrusted:
					typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
			});
			const parsed = parseArgv(params.args);
			const sessionMode: SessionMode = params.sessionMode ?? "auto";
			const rootId = resolveRootSessionId(
				ctx.sessionManager?.getSessionId?.(),
				process.env,
				resolveOwnerPid(ctx),
			);
			const route = planSessionRoute({
				parsed,
				config: config.browser,
				rootSessionId: rootId,
				sessionMode,
				...(params.profile ? { profileOverride: params.profile } : {}),
			});

			const redactedArgs = redactArgv(params.args);
			const explicitEvalTimeoutMs =
				parsed.command === "eval" ? parseEvalTimeoutMs(params.args) : undefined;
			const timeoutMs =
				params.timeoutMs ??
				(explicitEvalTimeoutMs !== undefined
					? Math.min(600_000, Math.max(DEFAULT_TIMEOUT_MS, explicitEvalTimeoutMs + 15_000))
					: DEFAULT_TIMEOUT_MS);

			// Track process-owned fresh sessions for clean shutdown cleanup.
			if (route.isFresh && route.sessionName) {
				runtime.freshSessions.add(route.sessionName);
			}

			// Handle `close` on a shared-browser-attached session safely (close agent tab + daemon only).
			if (route.kind === "shared" && parsed.isClose && route.sessionName) {
				const closed = await closeSharedAttachedSession({
					sessionName: route.sessionName,
					config: config.browser,
					...(params.profile ? { profileOverride: params.profile } : {}),
					cwd,
				});
				const text = closed.closed
					? `Closed session tab and disconnected ${route.sessionName} (shared persistent browser kept running).`
					: redactText((closed.stderr || closed.stdout || "Failed to close session.").trim());
				return {
					isError: !closed.closed,
					content: [{ type: "text", text }],
					structuredContent: {
						ok: closed.closed,
						command: parsed.command ?? "close",
						session: route.sessionName,
						exitCode: closed.closed ? 0 : 1,
						text,
					},
					details: {
						...(parsed.command ? { command: parsed.command } : {}),
						session: route.sessionName,
						mode: route.effectiveMode,
						exitCode: closed.closed ? 0 : 1,
						args: redactedArgs,
					},
				};
			}

			// Build effective upstream argv: prepend route flags + `--json` unless plain-text inspection.
			const useJsonEnvelope = !parsed.isInspection && !parsed.isStatelessLocal;
			const enableBackground =
				useJsonEnvelope && !parsed.explicitHeaded && parsed.explicitBackground !== false;
			const childEnv = withBackgroundEnv(process.env, enableBackground);
			const buildEffectiveArgs = (): string[] => {
				const prefix = [...route.injectedFlags];
				if (useJsonEnvelope && !parsed.explicitJson) {
					prefix.push("--json");
				}
				return [...prefix, ...params.args];
			};

			const overflow: NonNullable<Parameters<typeof runAgentBrowser>[0]["renderOverflow"]> = (
				out,
				err,
				code,
			) =>
				renderOverflow(out, err, code, {
					json: useJsonEnvelope,
					explicitJson: parsed.explicitJson,
					cwd,
					maxScreenshots: MAX_BATCH_IMAGES,
					...(parsed.command === "batch" || parsed.command === "screenshot"
						? {
								screenshot: (path: string | undefined, batch: boolean) => {
									return collectScreenshotPaths(
										"screenshot",
										path ?? (batch ? undefined : parsed.screenshotPath),
										undefined,
										cwd,
									)[0];
								},
							}
						: {}),
					...(params.outputPath ? { outputPath: params.outputPath } : {}),
				});

			let proc: RunProcessResult;
			try {
				if (route.kind === "shared" && route.sessionName) {
					const host = await ensureSharedHost({
						config: config.browser,
						...(params.profile ? { profileOverride: params.profile } : {}),
						cwd,
						...(signal ? { signal } : {}),
					});
					await ensureSessionAttachedToSharedHost({
						ownerPid: resolveOwnerPid(ctx),
						sessionName: route.sessionName,
						host,
						cwd,
						env: childEnv,
						background: enableBackground,
						...(signal ? { signal } : {}),
					});
					proc = await runAgentBrowser({
						args: buildEffectiveArgs(),
						renderOverflow: overflow,
						cwd,
						env: childEnv,
						...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
						timeoutMs,
						...(signal ? { signal } : {}),
					});
					// Transparent one-shot recovery if the shared browser restarted or the pinned daemon exited
					// and upstream silently launched an unattached local browser instead of talking to the host.
					const needsReattach =
						(proc.exitCode !== 0 && isStaleCdpError(`${proc.stderr}\n${proc.stdout}`)) ||
						(proc.exitCode === 0 && didUnexpectedlyLaunchLocalBrowser(proc.stdout));
					if (needsReattach) {
						const refreshedHost = await ensureSharedHost({
							config: config.browser,
							...(params.profile ? { profileOverride: params.profile } : {}),
							cwd,
							...(signal ? { signal } : {}),
						});
						await ensureSessionAttachedToSharedHost({
							ownerPid: resolveOwnerPid(ctx),
							sessionName: route.sessionName,
							host: refreshedHost,
							cwd,
							env: childEnv,
							background: enableBackground,
							forceReattach: true,
							...(signal ? { signal } : {}),
						});
						proc = await runAgentBrowser({
							args: buildEffectiveArgs(),
							renderOverflow: overflow,
							cwd,
							env: childEnv,
							...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
							timeoutMs,
							...(signal ? { signal } : {}),
						});
					}
				} else {
					proc = await runAgentBrowser({
						args: buildEffectiveArgs(),
						renderOverflow: overflow,
						cwd,
						env: childEnv,
						...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
						timeoutMs,
						...(signal ? { signal } : {}),
					});
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					isError: true,
					content: [{ type: "text", text: redactText(message) }],
					details: {
						...(parsed.command ? { command: parsed.command } : {}),
						...(route.sessionName ? { session: route.sessionName } : {}),
						mode: route.effectiveMode,
						exitCode: 1,
						args: redactedArgs,
					},
				};
			}

			if (parsed.isClose && route.isFresh && route.sessionName) {
				runtime.freshSessions.delete(route.sessionName);
			}

			if (proc.spawnError) {
				return {
					isError: true,
					content: [{ type: "text", text: proc.spawnError }],
					details: {
						...(parsed.command ? { command: parsed.command } : {}),
						...(route.sessionName ? { session: route.sessionName } : {}),
						mode: route.effectiveMode,
						exitCode: proc.exitCode,
						args: redactedArgs,
					},
				};
			}

			if (proc.aborted || proc.timedOut) {
				const reason = proc.aborted
					? "Browser command aborted."
					: `Browser wrapper timed out after ${timeoutMs}ms (CLI terminated; the command may still have run in the daemon).`;
				const extra = proc.spill
					? `Full output saved to ${proc.spill.path}.`
					: redactText((proc.stderr || proc.stdout).trim());
				const text = extra ? `${reason}\n${extra}` : reason;
				return {
					isError: true,
					content: [{ type: "text", text }],
					details: {
						...(parsed.command ? { command: parsed.command } : {}),
						...(route.sessionName ? { session: route.sessionName } : {}),
						mode: route.effectiveMode,
						exitCode: proc.exitCode,
						timedOut: proc.timedOut,
						aborted: proc.aborted,
						...(proc.spill ? { outputPath: proc.spill.path } : {}),
						args: redactedArgs,
					},
				};
			}

			if (proc.spill) {
				const { path, head, bytes, lines, ok } = proc.spill;
				const preview = truncateHead(head, {
					maxBytes: DEFAULT_MAX_BYTES,
					maxLines: DEFAULT_MAX_LINES,
				});
				const text = parsed.explicitJson
					? bytes <= DEFAULT_MAX_BYTES && lines <= DEFAULT_MAX_LINES && !params.outputPath
						? head
						: JSON.stringify({ success: ok, outputPath: path, bytes, lines })
					: params.outputPath
						? `Saved output (${formatSize(bytes)}) to ${path}\n\n${head.slice(0, 800)}`
						: `${preview.content}\n\n[Output truncated: showing ${preview.outputLines} of ${lines} lines (${formatSize(preview.outputBytes)} of ${formatSize(bytes)}); full output saved to ${path}]`;
				const common = {
					...(parsed.command ? { command: parsed.command } : {}),
					...(route.sessionName ? { session: route.sessionName } : {}),
					exitCode: proc.exitCode,
					outputPath: path,
				};
				const paths = proc.spill.screenshots ?? [];
				return {
					isError: !ok,
					content: [{ type: "text", text }, ...loadImageAttachments(paths)],
					...(ok
						? {
								structuredContent: {
									ok,
									...common,
									...(paths[0] ? { screenshotPath: paths[0] } : {}),
								},
							}
						: {}),
					details: {
						...common,
						...(paths.length ? { screenshotPaths: paths } : {}),
						mode: route.effectiveMode,
						args: redactedArgs,
						...(parsed.isInspection ? { inspection: true } : {}),
					},
				};
			}

			// Plain-text inspection (`--help`, `--version`) or stateless local commands.
			if (!useJsonEnvelope) {
				const rawText = redactText((proc.stdout || proc.stderr).trim());
				const isError = proc.exitCode !== 0;
				const { visibleText, savedPath } = applyOutputPathOrTruncate(
					rawText,
					params.outputPath,
					cwd,
				);
				return {
					isError,
					content: [
						{
							type: "text",
							text: visibleText || (isError ? `Command exited ${proc.exitCode}` : "OK"),
						},
					],
					...(isError
						? {}
						: {
								structuredContent: {
									ok: true,
									...(parsed.command ? { command: parsed.command } : {}),
									exitCode: proc.exitCode,
									...(savedPath && Buffer.byteLength(rawText) > DEFAULT_MAX_BYTES
										? {}
										: { text: rawText }),
									...(savedPath ? { outputPath: savedPath } : {}),
								},
							}),
					details: {
						...(parsed.command ? { command: parsed.command } : {}),
						mode: route.effectiveMode,
						exitCode: proc.exitCode,
						...(parsed.isInspection ? { inspection: true } : {}),
						...(savedPath ? { outputPath: savedPath } : {}),
						args: redactedArgs,
					},
				};
			}

			const envelope = parseUpstreamJson(proc.stdout);
			const ok = proc.exitCode === 0 && (envelope ? envelope.ok : true);
			const redactedData = envelope ? redactValue(envelope.data) : undefined;
			const screenshotPaths = ok
				? collectScreenshotPaths(parsed.command, parsed.screenshotPath, envelope, cwd)
				: [];
			const images = loadImageAttachments(screenshotPaths);

			let fullText: string;
			if (parsed.explicitJson) {
				// Preserve strict machine-parseable JSON when the caller explicitly requested `--json`.
				if (envelope) {
					const payload = envelope.isBatch
						? redactedData
						: {
								success: envelope.ok,
								data: redactedData ?? null,
								error: envelope.error ? redactText(envelope.error) : null,
								...(envelope.code ? { code: envelope.code } : {}),
								...(envelope.warning ? { warning: redactText(envelope.warning) } : {}),
							};
					fullText = JSON.stringify(payload, null, 2);
				} else {
					fullText = redactText((proc.stdout || proc.stderr).trim());
				}
			} else if (!ok) {
				const errText =
					envelope?.error ??
					(proc.stderr.trim() || proc.stdout.trim() || `Command exited ${proc.exitCode}`);
				fullText = redactText(errText);
			} else if (envelope) {
				const rendered = formatCleanData(redactedData);
				fullText = envelope.warning
					? `Warning: ${redactText(envelope.warning)}\n${rendered}`
					: rendered;
			} else {
				fullText = redactText((proc.stdout || proc.stderr).trim() || "OK");
			}

			const { visibleText, savedPath } = applyOutputPathOrTruncate(
				fullText,
				params.outputPath,
				cwd,
			);
			const content: (TextContent | ImageContent)[] = [
				{
					type: "text",
					text:
						parsed.explicitJson && savedPath
							? JSON.stringify({ success: ok, outputPath: savedPath })
							: visibleText.length > 0
								? visibleText
								: "(empty)",
				},
				...images,
			];

			return {
				isError: !ok,
				content,
				...(ok
					? {
							structuredContent: {
								ok: true,
								...(parsed.command ? { command: parsed.command } : {}),
								...(route.sessionName ? { session: route.sessionName } : {}),
								exitCode: proc.exitCode,
								...(redactedData !== undefined &&
								!(savedPath && Buffer.byteLength(JSON.stringify(redactedData)) > DEFAULT_MAX_BYTES)
									? { data: toJsonValue(redactedData) }
									: {}),
								...(savedPath ? { outputPath: savedPath } : {}),
								...(screenshotPaths[0] ? { screenshotPath: screenshotPaths[0] } : {}),
							},
						}
					: {}),
				details: {
					...(parsed.command ? { command: parsed.command } : {}),
					...(route.sessionName ? { session: route.sessionName } : {}),
					mode: route.effectiveMode,
					exitCode: proc.exitCode,
					...(envelope?.code ? { errorCode: envelope.code } : {}),
					...(savedPath ? { outputPath: savedPath } : {}),
					...(screenshotPaths.length > 0 ? { screenshotPaths } : {}),
					args: redactedArgs,
				},
			};
		},
	};
}
