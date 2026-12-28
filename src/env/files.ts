import { nonEmptyString } from "../portable/config-sources.js";
import type {
	DurableContext,
	DurableExecutionEnv,
	EnvResult,
	EnvVars,
} from "../portable/env-types.js";
import { withContextSignal, type Machine } from "./browser-process.js";
export function unwrap<T>(result: EnvResult<T, { message: string }>): T {
	if (!result.ok) {
		throw new Error(result.error.message);
	}
	return result.value;
}
export async function join(
	env: DurableExecutionEnv,
	context: DurableContext,
	...parts: string[]
): Promise<string> {
	return unwrap(await env.joinPath(parts, context));
}
export async function targetHome(
	env: DurableExecutionEnv,
	context: DurableContext,
	homeDir: string | undefined,
	envVars: EnvVars | undefined,
): Promise<string | undefined> {
	const explicit =
		nonEmptyString(homeDir) ??
		nonEmptyString(envVars?.HOME) ??
		nonEmptyString(envVars?.USERPROFILE);
	if (explicit !== undefined) {
		return explicit;
	}
	const resolved = await env.absolutePath("~", context);
	return resolved.ok ? nonEmptyString(resolved.value) : undefined;
}
function isAbsolutePath(path: string): boolean {
	return /^(?:\/|\\\\|[A-Za-z]:[\\/]|file:\/\/)/u.test(path);
}
export async function resolveTargetPath(
	env: DurableExecutionEnv,
	context: DurableContext,
	cwd: string,
	rawPath: string,
	home: string | undefined,
): Promise<string> {
	let expanded = rawPath;
	if (
		home !== undefined &&
		(rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\"))
	) {
		expanded = rawPath === "~" ? home : await join(env, context, home, rawPath.slice(2));
	}
	const candidate = isAbsolutePath(expanded) ? expanded : await join(env, context, cwd, expanded);
	return unwrap(await env.absolutePath(candidate, context));
}
export async function resolveMachinePath(
	{ env, context, cwd, homeDir, envVars }: Machine,
	path: string,
): Promise<string> {
	const home = path.startsWith("~") ? await targetHome(env, context, homeDir, envVars) : undefined;
	return resolveTargetPath(env, context, cwd, path, home);
}
function isAbortFailure(
	error: { message: string; code?: string },
	context: DurableContext,
): boolean {
	return (
		context.abortSignal?.aborted === true ||
		error.code === "aborted" ||
		error.code === "AbortError" ||
		/^abort(?:ed)?\b/iu.test(error.message)
	);
}
export async function spill(
	env: DurableExecutionEnv,
	context: DurableContext,
	text: string,
	prefix: string,
): Promise<string> {
	const path = unwrap(await env.createTempFile({ prefix, suffix: ".txt" }, context));
	const cleanup = () =>
		env.remove(path, { force: true }, withContextSignal(context, undefined)).catch(() => undefined);
	let written: Awaited<ReturnType<DurableExecutionEnv["writeFile"]>>;
	try {
		written = await env.writeFile(path, text, context);
	} catch (error) {
		await cleanup();
		throw error;
	}
	if (!written.ok) {
		await cleanup();
		if (isAbortFailure(written.error, context)) {
			if (context.abortSignal?.aborted === true) {
				context.abortSignal.throwIfAborted();
			}
			throw new Error("The operation was aborted.");
		}
		throw new Error(written.error.message);
	}
	return path;
}
