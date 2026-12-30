import { hostname } from "node:os";

export function getLocalMachineId(env: NodeJS.ProcessEnv = process.env): string {
	const override = env["PI_AGENT_BROWSER_MACHINE_ID"]?.trim();
	return override !== undefined && override.length > 0
		? override
		: `${hostname()}:${process.platform}:${process.arch}`;
}

export function isLocalMachine(
	record: { readonly machineId?: string } | undefined,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return record?.machineId === undefined || record.machineId === getLocalMachineId(env);
}
