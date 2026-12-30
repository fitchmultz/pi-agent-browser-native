export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export type EnvResult<T, E> = { ok: true; value: T } | { ok: false; error: E };
export interface DurableContext {
	readonly abortSignal?: AbortSignal | undefined;
}
export type SecretCommand = Call<
	[command: string, context: DurableContext],
	Promise<string | undefined>
>;
export type EnvVars = Readonly<Record<string, string | undefined>>;
export interface EnvError {
	readonly code?: string;
	readonly message: string;
}
export interface FileInfo {
	readonly name: string;
	readonly path: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
	readonly mtimeMs?: number;
}
// Host methods accept their own richer Context and branded conversation IDs. Pass the
// original objects back unchanged rather than manufacturing host-specific instances.
declare abstract class HostMethod<T extends (...args: never[]) => unknown> {
	abstract call(...args: Parameters<T>): ReturnType<T>;
}
type Call<A extends unknown[], R> = HostMethod<(...args: A) => R>["call"];
type EnvCall<A extends unknown[], R> = Call<
	[...A, DurableContext],
	Promise<EnvResult<R, EnvError>>
>;
export interface ExecOptions {
	cwd: string;
	env?: Record<string, string>;
	timeout: number;
	stdin?: string | Uint8Array;
	onOutput: (text: string, context: DurableContext, info?: { stream: "stdout" | "stderr" }) => void;
}
export interface DurableExecutionEnv {
	readonly id: string;
	readonly os?: string;
	cwd: string;
	readonly supportsStdin?: boolean;
	readonly readTextFile: EnvCall<[string], string>;
	readonly readBinaryFile: EnvCall<[string], Uint8Array>;
	readonly writeFile: EnvCall<[string, string | Uint8Array], void>;
	readonly renameFile: EnvCall<[string, string], void>;
	readonly fileInfo: EnvCall<[string], FileInfo>;
	readonly listDir: EnvCall<[string], FileInfo[]>;
	readonly createDir: EnvCall<[string, { recursive?: boolean }], void>;
	readonly remove: EnvCall<[string, { recursive?: boolean; force?: boolean }], void>;
	readonly createTempDir?: EnvCall<[string | undefined], string>;
	readonly createTempFile: EnvCall<[{ prefix?: string; suffix?: string }], string>;
	readonly exists: EnvCall<[string], boolean>;
	readonly canonicalPath?: EnvCall<[string], string>;
	readonly absolutePath: EnvCall<[string], string>;
	readonly joinPath: EnvCall<[string[]], string>;
	readonly exec?: EnvCall<
		[readonly string[], ExecOptions],
		{ exitCode: number; stdout?: string; stderr?: string }
	>;
	readonly cleanup?: Call<[DurableContext], Promise<void>>;
}
export interface BrowserProcessRunOptions {
	readonly argv: readonly string[];
	readonly cwd: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly stdin?: string;
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
}
export interface BrowserProcessResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	readonly aborted: boolean;
	readonly spawnError?: string;
}
export interface BrowserProcessRunner {
	readonly supportsStdin?: boolean;
	readonly run: Call<
		[env: DurableExecutionEnv, options: BrowserProcessRunOptions, context: DurableContext],
		Promise<BrowserProcessResult>
	>;
}
export type BrowserFetcher = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;
export interface BrowserMachineCapabilities {
	readonly processRunner?: BrowserProcessRunner;
	readonly fetcher?: BrowserFetcher;
	readonly cleanupRunner?: BrowserProcessRunner;
	readonly cleanupFetcher?: BrowserFetcher;
	readonly homeDir?: string;
	readonly profileRoot?: string;
	readonly envVars?: EnvVars;
	readonly leaseTtlMs?: number;
	readonly ownerPid?: number;
	readonly ownerCreationTime?: string;
	readonly isLeaseAlive?: (lease: BrowserLease) => boolean | Promise<boolean>;
}
export interface BrowserLease {
	readonly id: string;
	readonly expiresAt: number;
	readonly ownerPid?: number;
	readonly ownerCreationTime?: string;
}
export interface DurableConversationRecord {
	readonly id: number;
	readonly owner?: { readonly conversationId: number };
	readonly parent?: { readonly conversationId: number };
}
export interface DurableStateDocHandle {
	readonly definition: { readonly kind: string; readonly scope: "conversation" };
}
export interface DurableTx {
	readonly conversation: Call<[number], Promise<DurableConversationRecord | undefined>>;
	readonly doc?: Call<[DurableStateDocHandle, number], Promise<{ state?: JsonValue }>>;
}
declare abstract class CommitMethod {
	abstract commit<T>(
		change: (tx: DurableTx) => T | Promise<T>,
		context: DurableContext,
	): Promise<T>;
}
export interface DurableToolExecutionApi {
	readonly conversationId: number;
	readonly env?: DurableExecutionEnv | undefined;
	readonly commit?: CommitMethod["commit"];
}
export type ImageBlock = { type: "image"; data: string; mimeType: string };
export interface DurableToolResult {
	readonly output: ({ type: "text"; text: string } | ImageBlock)[];
	readonly isError: boolean;
	readonly structuredOutput?: JsonValue;
	readonly details?: JsonValue;
}
export type DurableToolOutcome = {
	readonly structuredOutput: JsonValue | undefined;
	readonly details: JsonValue | undefined;
};
export interface DurableToolRegistration {
	readonly name: string;
	readonly description: string;
	readonly parameters: object;
	readonly structuredOutputSchema: object;
	readonly replay?: "safe" | "unsafe";
	readonly executionMode: "parallel" | "sequential";
	readonly subject: (args: unknown, outcome?: DurableToolOutcome) => JsonObject;
	readonly execute: (
		args: unknown,
		api: DurableToolExecutionApi,
		context: DurableContext,
	) => Promise<DurableToolResult>;
}
export interface DurablePromptSection {
	readonly key: string;
	readonly render: (
		input: {
			readonly agent: {
				readonly tools: readonly { readonly name: string }[];
				readonly callable: readonly { readonly name: string }[];
			};
		},
		context: DurableContext,
	) => string | undefined;
}
export interface DurableExtension {
	readonly name: string;
	readonly tools: readonly DurableToolRegistration[];
	readonly sections: readonly DurablePromptSection[];
}
