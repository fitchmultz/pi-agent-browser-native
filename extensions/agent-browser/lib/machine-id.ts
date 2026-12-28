import { hostname } from "node:os";

export function getLocalMachineId(): string {
	const override = process.env.PI_AGENT_BROWSER_MACHINE_ID?.trim();
	return override !== undefined && override.length > 0
		? override
		: `${hostname()}:${process.platform}:${process.arch}`;
}

export function isLocalMachine(record: { readonly machineId?: string } | undefined): boolean {
	return record?.machineId === undefined || record.machineId === getLocalMachineId();
}
