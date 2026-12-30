import { randomUUID } from "node:crypto";
import { nonEmptyString } from "../portable/config-sources.js";
import type {
	DurableContext,
	DurableExecutionEnv,
	EnvResult,
	EnvVars,
} from "../portable/env-types.js";
import {
	cleanupMachine,
	exec,
	isAbortFailure,
	throwIfProcessAborted,
	withContextSignal,
	type Machine,
} from "./browser-process.js";
export function unwrap<T>(result: EnvResult<T, { message: string; code?: string }>): T {
	if (!result.ok) {
		const { error } = result;
		throw Object.assign(new Error(error.message, { cause: error }), { code: error.code });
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
	context.abortSignal?.throwIfAborted();
	const explicit =
		nonEmptyString(homeDir) ??
		nonEmptyString(envVars?.["HOME"]) ??
		nonEmptyString(envVars?.["USERPROFILE"]);
	if (explicit !== undefined) {
		return explicit;
	}
	const resolved = await env.absolutePath("~", context);
	context.abortSignal?.throwIfAborted();
	if (!resolved.ok && isAbortFailure(resolved.error)) {
		unwrap(resolved);
	}
	return resolved.ok ? nonEmptyString(resolved.value) : undefined;
}
function isAbsolutePath(path: string): boolean {
	return /^(?:\/|\\\\|[A-Za-z]:[\\/]|file:\/\/)/u.test(path);
}
function usesHome(path: string): boolean {
	return path === "~" || path.startsWith("~/") || path.startsWith("~\\");
}
export async function resolveTargetPath(
	env: DurableExecutionEnv,
	context: DurableContext,
	cwd: string,
	rawPath: string,
	home: string | undefined,
): Promise<string> {
	let expanded = rawPath;
	if (home !== undefined && usesHome(rawPath)) {
		expanded = rawPath === "~" ? home : await join(env, context, home, rawPath.slice(2));
	}
	const candidate = isAbsolutePath(expanded) ? expanded : await join(env, context, cwd, expanded);
	return unwrap(await env.absolutePath(candidate, context));
}
export async function resolveMachinePath(
	{ env, context, cwd, homeDir, envVars }: Machine,
	path: string,
): Promise<string> {
	const home = usesHome(path) ? await targetHome(env, context, homeDir, envVars) : undefined;
	return resolveTargetPath(env, context, cwd, path, home);
}
export async function accountId(machine: Machine): Promise<string | undefined> {
	const { context, envVars = {} } = machine;
	context.abortSignal?.throwIfAborted();
	const uid = nonEmptyString(envVars["UID"]);
	if (uid !== undefined && /^\d+$/u.test(uid)) {
		return uid;
	}
	if (machine.env.exec) {
		const info = await exec(machine, { argv: ["id", "-u"], cwd: machine.cwd, timeoutMs: 5000 });
		throwIfProcessAborted(context, info.aborted);
		if (info.exitCode === 0 && /^\d+$/u.test(info.stdout.trim())) {
			return info.stdout.trim();
		}
	}
	return undefined;
}
function unwritable(code: string | undefined): boolean {
	return ["permission_denied", "EROFS", "not_directory", "is_directory", "unknown"].includes(
		code ?? "",
	);
}
async function writableRoot(machine: Machine, root: string, markerDir: string): Promise<boolean> {
	const { env, context } = machine;
	const exists = async () => {
		const result = await env.exists(root, context);
		context.abortSignal?.throwIfAborted();
		return !result.ok && unwritable(result.error.code) ? undefined : unwrap(result);
	};
	const found = await exists();
	if (found === undefined) {
		return false;
	}
	if (!found) {
		// XDG_RUNTIME_DIR and the target's temp space may be on different filesystems.
		if (!env.exec) {
			return false;
		}
		const created = await exec(machine, {
			argv: ["mkdir", "-m", "700", root],
			cwd: machine.cwd,
			timeoutMs: 5000,
		});
		throwIfProcessAborted(context, created.aborted);
		if (created.exitCode !== 0 && (await exists()) !== true) {
			return false;
		}
	}
	const probe = await join(env, context, root, markerDir, ".probe-" + randomUUID());
	try {
		const result = await env.writeFile(probe, "", context);
		context.abortSignal?.throwIfAborted();
		if (!result.ok && unwritable(result.error.code)) {
			return false;
		}
		unwrap(result);
		return true;
	} finally {
		await env
			.remove(probe, { force: true }, cleanupMachine(machine).context)
			.catch(() => undefined);
	}
}
export async function promotePrivateDir(
	machine: Machine,
	name: string,
	markerDir: string,
): Promise<string> {
	const { env, context, envVars = {} } = machine;
	context.abortSignal?.throwIfAborted();
	if (!env.createTempDir) {
		throw new Error("Supply homeDir or profileRoot on this machine.");
	}
	const runtime = nonEmptyString(envVars["XDG_RUNTIME_DIR"]);
	// ExecutionEnv.createDir has no mode argument. Promote a private mkdtemp directory instead.
	const stage = unwrap(await env.createTempDir("piab-", context));
	const cleanup = cleanupMachine(machine).context;
	let keep = false;
	try {
		context.abortSignal?.throwIfAborted();
		const base =
			runtime ??
			nonEmptyString(envVars["TMPDIR"]) ??
			nonEmptyString(envVars["TEMP"]) ??
			nonEmptyString(envVars["TMP"]) ??
			(await join(env, context, stage, ".."));
		const root = await join(env, context, base, name);
		const promoted = await env.renameFile(stage, root, context);
		context.abortSignal?.throwIfAborted();
		if (promoted.ok) {
			keep = true;
			return root;
		}
		if (isAbortFailure(promoted.error)) {
			unwrap(promoted);
		}
		const writable = await writableRoot(machine, root, markerDir);
		context.abortSignal?.throwIfAborted();
		if (!writable) {
			keep = true;
			return stage;
		}
		return root;
	} finally {
		if (!keep) {
			await env.remove(stage, { recursive: true, force: true }, cleanup).catch(() => undefined);
		}
	}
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
	try {
		const written = await env.writeFile(path, text, context);
		context.abortSignal?.throwIfAborted();
		if (!written.ok && isAbortFailure(written.error)) {
			throw Object.assign(new Error("The operation was aborted.", { cause: written.error }), {
				code: "aborted",
			});
		}
		unwrap(written);
	} catch (error) {
		await cleanup();
		throw error;
	}
	return path;
}
