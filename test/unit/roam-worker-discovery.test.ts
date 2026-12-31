import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { FileError } from "@earendil-works/pi-durable/env";
import {
	BACKGROUND_CONTEXT as context,
	awaitWithContext,
	type InterfaceRef,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import * as kit from "@earendil-works/pi-roam/v1/testing";
import type * as sdk from "@earendil-works/pi-roam/v1/worker";
import {
	type HarnessPart,
	type InterfaceHeld,
	type SessionObjects,
	InterfaceHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import * as durable from "../../dist/durable/index.js";
import { DEFAULTS } from "../../roam/contract.ts";
import { searchAvailable } from "../../roam/worker.ts";
import { fixture, Remote, session } from "../roam-plugin-fixtures.ts";
import { environment, loadedWorker, withBrowser } from "./roam-worker-test-support.ts";

type MachineHarness = (
	held: readonly InterfaceHeld<typeof Machine>[],
	objects: SessionObjects,
) => HarnessPart;

function machinePart(value: unknown): value is MachineHarness {
	return typeof value === "function";
}

function followPart(give: () => HarnessPart, onGive: (part: HarnessPart) => void) {
	let stop: (() => void) | undefined;
	const refresh = () => {
		const part = give();
		const before = stop;
		stop = part.again?.(refresh);
		before?.();
		onGive(part);
	};
	refresh();
	return () => stop?.();
}

await test("search probes follow relevant revisions and stop with their give or worker", async (t) => {
	await withBrowser(t, DEFAULTS, async ({ thing, store, held, objects, ctx, workspace }) => {
		let resolved = 0;
		let pause: ((signal: AbortSignal) => Promise<sdk.ExecutionEnv | undefined>) | undefined;
		const { start, control } = await loadedWorker(t, async (env, _at, probeCtx) => {
			resolved++;
			assert.ok(probeCtx.abortSignal);
			return pause === undefined ? env : pause(probeCtx.abortSignal);
		});
		const worker = await start();
		const browserHarness = await worker.browser();
		const machineEntry = (await worker.host.registry(InterfaceHarnessParts, context)).value
			.get(Machine.name)
			?.at(0)?.value;
		assert.ok(machineEntry);
		const machineFn: unknown = machineEntry.part;
		if (!machinePart(machineFn)) {
			throw new Error("The machine harness part is not callable");
		}
		const machineHarness = machineFn;
		const machineThing = kit.ids.thing("local", Machine);
		const signals = control();
		const heldMachine = {
			thing: machineThing,
			workspace,
			depth: 0,
			kind: kit.ids.kind("test.machine"),
			implements: Machine.name,
			granted: new Set(["work"]),
			ref: {
				name: signals.watched.name,
				status: signals.watched.status,
				state: signals.state,
				granted: new Set(["work"]),
				retry: () => {},
				release: () => {},
			} satisfies InterfaceRef<typeof Machine>,
		} satisfies InterfaceHeld<typeof Machine>;
		const give = () => browserHarness([held], objects);
		let heldMachines = [heldMachine];
		const publishMachines = () => machineHarness(heldMachines, objects);
		const stops = new Set<() => void>();
		let latest: HarnessPart = {};
		let observed = Promise.withResolvers<undefined>();
		const waitForTools = async (count: number) => {
			const deadline = kit.within(`browser exposes ${count} tools`, ctx);
			while (kit.toolNames(latest).length !== count) {
				await awaitWithContext(observed.promise, deadline);
			}
		};
		try {
			stops.add(followPart(publishMachines, () => {}));
			const stopBrowser = followPart(give, (part) => {
				latest = part;
				observed.resolve(undefined);
				observed = Promise.withResolvers<undefined>();
			});
			stops.add(stopBrowser);
			await waitForTools(2);
			const first = resolved;
			const duplicate = kit.ids.conversation("duplicate");
			signals.locations.set({
				...signals.locations.value,
				[duplicate]: {
					machine: machineThing,
					folder: kit.ids.folder(signals.env.cwd),
				},
			});
			const other = { ...heldMachine, thing: kit.ids.thing("unrelated", Machine) };
			heldMachines = [heldMachine, other];
			publishMachines();
			const refreshed = observed.promise;
			await store.setSettings(
				{ thing, change: { defaultMode: "ephemeral", sharedProfile: "Team" } },
				ctx,
			);
			await awaitWithContext(refreshed, kit.within("refresh-only settings", ctx));
			assert.equal(resolved, first);
			heldMachines = [heldMachine];
			signals.status.set("unavailable");
			await waitForTools(1);
			signals.status.set("ready");
			await waitForTools(2);
			const entered = Promise.withResolvers<AbortSignal>();
			const result = Promise.withResolvers<sdk.ExecutionEnv | undefined>();
			pause = (signal) => {
				entered.resolve(signal);
				return result.promise;
			};
			signals.locations.set({
				[kit.ROOT_CONVERSATION]: {
					machine: machineThing,
					folder: kit.ids.folder(join(signals.env.cwd, "changed")),
				},
			});
			const pending = await awaitWithContext(
				entered.promise,
				kit.within("moved location probe", ctx),
			);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser"]);
			const cancelled = new AbortController();
			const readiness = latest.ready?.(withAbortSignal(cancelled.signal, ctx));
			assert.ok(readiness);
			cancelled.abort();
			await assert.rejects(readiness);
			assert.equal(pending.aborted, false);
			const next = Promise.withResolvers<AbortSignal>();
			pause = (signal) => {
				next.resolve(signal);
				return new Promise(() => {});
			};
			await store.setSettings({ thing, change: { searchProvider: "exa" } }, ctx);
			const superseding = await awaitWithContext(
				next.promise,
				kit.within("provider change probe", ctx),
			);
			assert.equal(pending.aborted, true);
			result.resolve(signals.env);
			assert.deepEqual(kit.toolNames(latest), ["agent_browser"]);
			stopBrowser();
			assert.equal(superseding.aborted, true);

			const closing = Promise.withResolvers<AbortSignal>();
			pause = (signal) => {
				closing.resolve(signal);
				return new Promise(() => {});
			};
			stops.add(followPart(give, () => {}));
			const outstanding = await awaitWithContext(closing.promise, kit.within("closing probe", ctx));
			await worker.close();
			// The object ends before the give's stop runs.
			assert.equal(outstanding.aborted, true);
		} finally {
			for (const stop of stops) {
				stop();
			}
		}
	});
});

await test("provider discovery skips offline machines and isolates remote environment credentials", async (t) => {
	const dir = await fixture(t);
	environment(t, { HOME: dir, EXA_API_KEY: "worker-only" });
	const env = new Remote({ cwd: dir });
	const at = { machine: kit.ids.thing("remote", Machine), folder: kit.ids.folder(dir) };
	const runtime = durable.createEnvBrowserRuntime({ sessionId: session });
	t.after(() => runtime.dispose());
	assert.equal(await searchAvailable(runtime, [at], async () => env, context), false);
	const config = join(dir, ".pi", "config", "pi-agent-browser-native");
	await mkdir(config, { recursive: true });
	await writeFile(
		join(config, "config.json"),
		JSON.stringify({ webSearch: { exaApiKey: "machine" } }),
	);
	assert.equal(
		await searchAvailable(
			runtime,
			[{ ...at, machine: kit.ids.thing("offline", Machine) }, at],
			async ({ machine }) => {
				if (machine !== at.machine) {
					throw new Error("offline");
				}
				return env;
			},
			context,
		),
		true,
	);
});

await test("provider discovery uses HOME or an explicit config when the machine cannot expand tilde", async (t) => {
	const dir = await fixture(t);
	const home = join(dir, "home");
	const homeConfig = join(home, ".pi", "config", "pi-agent-browser-native");
	const explicitConfig = join(dir, "search.json");
	const providerConfig = JSON.stringify({ webSearch: { exaApiKey: "fixture" } });
	await mkdir(homeConfig, { recursive: true });
	await writeFile(join(homeConfig, "config.json"), providerConfig);
	await writeFile(explicitConfig, providerConfig);

	const at = { machine: kit.ids.thing("remote", Machine), folder: kit.ids.folder(dir) };
	const runtime = durable.createEnvBrowserRuntime({ sessionId: session });
	t.after(() => runtime.dispose());
	for (const [envVars, expected] of [
		[{}, false],
		[{ HOME: home }, true],
		[{ PI_AGENT_BROWSER_CONFIG: explicitConfig }, true],
	] as const) {
		const env = Object.assign(new Remote({ cwd: dir }), { env: envVars });
		const absolutePath = env.absolutePath.bind(env);
		t.mock.method(
			env,
			"absolutePath",
			async (...[path, ctx]: Parameters<typeof env.absolutePath>) =>
				path === "~"
					? { ok: false, error: new FileError("not_supported", "Cannot expand tilde") }
					: absolutePath(path, ctx),
		);
		assert.equal(await searchAvailable(runtime, [at], async () => env, context), expected);
	}
});

await test("provider discovery cancels losing locations and preserves caller aborts", async () => {
	const env = new Remote({ cwd: "/" });
	const slow = { machine: kit.ids.thing("slow", Machine), folder: kit.ids.folder("/slow") };
	const fast = { machine: kit.ids.thing("fast", Machine), folder: kit.ids.folder("/fast") };
	const pending = Promise.withResolvers<boolean>();
	const entered = Promise.withResolvers<AbortSignal>();
	const runtime = {
		hasWebSearchProvider: async (
			_env: unknown,
			cwd: string,
			_caps: unknown,
			ctx?: durable.DurableContext,
		) => {
			if (cwd === fast.folder) {
				// Both machine probes must be running before either can complete.
				await entered.promise;
				return true;
			}
			assert.ok(ctx?.abortSignal);
			entered.resolve(ctx.abortSignal);
			return pending.promise;
		},
	};
	const limit = kit.within("parallel discovery", context);
	assert.equal(await searchAvailable(runtime, [slow, fast], async () => env, limit), true);
	assert.equal((await entered.promise).aborted, true);
	pending.resolve(false);

	const waiting = Promise.withResolvers<undefined>();
	const finish = Promise.withResolvers<boolean>();
	const failed = searchAvailable(
		{
			hasWebSearchProvider: async () => {
				waiting.resolve(undefined);
				return finish.promise;
			},
		},
		[fast],
		async () => env,
		limit,
	);
	await awaitWithContext(waiting.promise, limit);
	finish.resolve(false);
	assert.equal(await failed, false);

	const abort = new AbortController();
	const cancelled = searchAvailable(
		runtime,
		[slow],
		() => new Promise(() => {}),
		withAbortSignal(abort.signal, context),
	);
	const reason = new Error("caller cancelled");
	abort.abort(reason);
	await assert.rejects(cancelled, (error) => error === reason);
});
