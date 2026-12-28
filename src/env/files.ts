import type { DurableContext, DurableExecutionEnv, EnvResult } from "../portable/env-types.js";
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
export async function spill(
	env: DurableExecutionEnv,
	context: DurableContext,
	text: string,
	prefix: string,
): Promise<string> {
	const path = unwrap(await env.createTempFile({ prefix, suffix: ".txt" }, context));
	unwrap(await env.writeFile(path, text, context));
	return path;
}
