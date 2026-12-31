import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type * as adapter from "../../src/durable/index.js";
import type { Machine } from "../../src/env/browser-process.js";
import { markerAddress, type Marker, type MarkerAddress } from "../../src/env/markers.js";
import { ok } from "../durable-adapter-fixtures.js";

export class Local extends NodeExecutionEnv {
	readonly calls: adapter.BrowserProcessRunOptions[] = [];
	readonly context: adapter.BrowserExecutionContext & {
		api: { env: Local; conversationId: number };
		capabilities: { processRunner: adapter.BrowserProcessRunner; profileRoot: string };
	};
	response = (): adapter.BrowserProcessResult => ok({ title: "Page" });
	readonly runner: adapter.BrowserProcessRunner = {
		supportsStdin: true,
		run: async (env, options) => {
			assert.equal(env, this);
			this.calls.push(options);
			return options.argv.includes("close") ? ok({ closed: true }) : this.response();
		},
	};
	constructor(cwd: string) {
		super({ cwd });
		this.context = {
			api: { env: this, conversationId: 1 },
			context,
			capabilities: { processRunner: this.runner, profileRoot: join(cwd, "private") },
		};
	}
}
export function localMachine(env: Local, ctx: adapter.DurableContext = context): Machine {
	return { env, cwd: env.cwd, context: ctx };
}
export async function seedMarker(
	env: Local,
	rootId: string,
	overrides: Partial<Marker> = {},
): Promise<MarkerAddress> {
	const session = overrides.sessionName ?? rootId;
	const address = await markerAddress(
		localMachine(env),
		env.context.capabilities.profileRoot,
		rootId,
		session,
		"fixture-owner",
	);
	await mkdir(address.directory, { recursive: true });
	await writeFile(
		address.path,
		JSON.stringify({
			rootId,
			sessionName: session,
			machineId: env.id,
			ownerInstanceId: "crashed",
			leases: [],
			ownedTargetIds: [],
			...overrides,
		}),
	);
	return address;
}
