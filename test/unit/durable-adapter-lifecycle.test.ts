import assert from "node:assert/strict";
import { mkdtemp, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { FileError } from "@earendil-works/pi-durable/env";
import type * as adapter from "../../src/durable/index.js";
import { current, DURABLE_TABS_DIR, hash } from "../../src/env/markers.js";
import { hostFor } from "../../src/env/host-profile.js";
import {
	argument,
	createFixtures,
	ok,
	plain,
	Remote,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";
import { Local, seedMarker } from "./durable-adapter-local-fixture.js";

await describe("Durable browser lifecycle and profiles", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

	await test("profile paths use the target HOME and agent cwd without entering portable state", async (t) => {
		const env = new Local(await temp(t));
		const home = join(env.cwd, "home");
		const cwd = join(env.cwd, "project");
		const file = join(env.cwd, "config.json");
		const r = runtime(t, { env: { HOME: home, PI_AGENT_BROWSER_CONFIG: file } });
		const run = async (path: string) => {
			await writeFile(
				file,
				JSON.stringify({ browser: { mode: "profile", defaultProfile: { path } } }),
			);
			return r.executeBrowser({ args: ["get", "title"] }, { ...env.context, cwd });
		};
		for (const [path, base] of [
			["~/private-profile", home],
			["private-profile", cwd],
		] as const) {
			success(await run(path));
			const call = env.calls.findLast(({ argv }) => argv.includes("title"));
			assert.ok(call);
			assert.equal(argument(call.argv, "--profile"), join(base, "private-profile"));
			assert.equal(r.getLogicalState()?.mode, "profile");
			assert.equal(r.getLogicalState()?.profile, undefined);
			assert.doesNotMatch(JSON.stringify(r.getLogicalState()), /private-profile/u);
		}
		const before = env.calls.length;
		const rejected = await run("~/.config/google-chrome/Default");
		assert.equal(rejected.isError, true);
		assert.match(plain(rejected), /live system browser profile/u);
		assert.equal(env.calls.length, before);
	});

	await test("deep missing profile paths cannot hide a symlink to a live desktop profile", async (t) => {
		const env = new Local(await temp(t));
		const desktop = join(env.cwd, ".config", "google-chrome");
		const alias = join(env.cwd, "alias");
		await mkdir(desktop, { recursive: true });
		await symlink(desktop, alias, process.platform === "win32" ? "junction" : "dir");
		env.context.capabilities.profileRoot = join(alias, "a/".repeat(80));
		const rejected = await runtime(t).executeBrowser({ args: ["get", "title"] }, env.context);
		assert.equal(rejected.isError, true);
		assert.match(plain(rejected), /live system browser profile/u);
		assert.equal(env.calls.length, 0);
	});

	await test("shared read of an explicit URL needs no CDP fetcher or persistent host", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		success(await r.executeBrowser({ args: ["read", "https://example.org"] }, env.context));
		assert.equal(env.calls.length, 1);
		assert.match(argument(env.calls[0]?.argv ?? [], "--session"), /^pi-root-/u);
	});

	await test("persisted cleanup retains surviving peer tabs without acquiring an untracked lease", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { mode: "ephemeral" });
		const id = await r.resolveRootId(1);
		const endpoint = "ws://127.0.0.1:9999/devtools/browser/fixture";
		const peer = await seedMarker(env, id, {
			sessionName: "pi-old-peer",
			pendingCleanup: true,
			rootTargetClosed: true,
			ownedTargetIds: ["other-tab"],
			endpoint,
		});
		const fetcher: adapter.BrowserFetcher = async () =>
			Response.json({ webSocketDebuggerUrl: endpoint });
		success(
			await r.executeBrowser(
				{ args: ["get", "title"] },
				{ ...env.context, capabilities: { ...env.context.capabilities, fetcher } },
			),
		);
		const retained = await current(peer);
		assert.ok(retained);
		assert.deepEqual(retained.ownedTargetIds, ["other-tab"]);
		assert.deepEqual(retained.leases, []);
		assert.equal(retained.pendingCleanup, false);
	});

	await test("heartbeat unlink failure cannot fail a close or keep an already released binding", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { mode: "ephemeral" });
		const remove = env.remove.bind(env);
		let failedUnlink = false;
		t.mock.method(env, "remove", async (...args: Parameters<typeof remove>) => {
			if (args[0].includes(".hb-")) {
				failedUnlink = true;
				return { ok: false, error: new FileError("unknown", "transient unlink failure") };
			}
			return remove(...args);
		});
		success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
		success(await r.executeBrowser({ args: ["close"] }, env.context));
		assert.ok(failedUnlink);
		await r.dispose();
		assert.equal(env.calls.filter(({ argv }) => argv.includes("close")).length, 1);
		assert.equal(r.getLogicalState()?.pendingCleanup, undefined);
	});

	await test("an abort before acquiring a lease does not let disposal close an orphan", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		const rootId = await r.resolveRootId(1);
		const orphan = await seedMarker(env, rootId);
		const abort = new AbortController();
		const createDir = env.createDir.bind(env);
		t.mock.method(env, "createDir", (...args: Parameters<typeof createDir>) => {
			abort.abort(new Error("cancelled before ownership"));
			return createDir(...args);
		});
		const reply = await r.executeBrowser(
			{ args: ["read", "https://example.org"] },
			{ ...env.context, context: { abortSignal: abort.signal } },
		);
		assert.match(plain(reply), /cancelled before ownership/u);
		await r.dispose();
		assert.equal(env.calls.length, 0);
		assert.ok(await current(orphan));
	});

	await test("disposal can record cleanup failure even if the first call never saved state", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { mode: "ephemeral" });
		let refuseClose = true;
		env.context.capabilities.processRunner = {
			run: async (_env, { argv }) => {
				if (!argv.includes("close")) {
					throw new Error("browser runner failed after acquiring");
				}
				return { ...ok(null), timedOut: refuseClose };
			},
		};
		assert.match(
			plain(await r.executeBrowser({ args: ["get", "title"] }, env.context)),
			/failed after acquiring/u,
		);
		await r.dispose();
		assert.equal(r.getLogicalState()?.pendingCleanup, true);
		refuseClose = false;
		await r.dispose();
		assert.equal(r.getLogicalState()?.pendingCleanup, undefined);
	});

	await test("successful explicit close clears a persisted cleanup failure from earlier in the same call", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		await seedMarker(env, await r.resolveRootId(1), {
			pendingCleanup: true,
			rootTargetClosed: true,
		});
		let closes = 0;
		env.context.capabilities.processRunner = {
			run: async (_env, { argv }) => {
				assert.ok(argv.includes("close"));
				return { ...ok(null), timedOut: ++closes === 1 };
			},
		};
		success(await r.executeBrowser({ args: ["close"] }, env.context));
		assert.equal(closes, 2);
		assert.equal(r.getLogicalState()?.pendingCleanup, undefined);
	});

	function homeUnavailable(env: Local, t: TestContext): void {
		const absolute = env.absolutePath.bind(env);
		t.mock.method(env, "absolutePath", (path: string, ctx: typeof context) =>
			path === "~"
				? Promise.resolve({ ok: false as const, error: new FileError("not_found", "no home") })
				: absolute(path, ctx),
		);
	}

	await test("temporary profile falls back to its private stage when the shared root is read-only", async (t) => {
		const env = new Local(await temp(t));
		homeUnavailable(env, t);
		const stage = await mkdtemp(join(env.cwd, "stage-"));
		t.mock.method(env, "createTempDir", async () => ({ ok: true as const, value: stage }));
		const rename = env.renameFile.bind(env);
		t.mock.method(env, "renameFile", (from: string, to: string, ctx: typeof context) =>
			from === stage
				? Promise.resolve({
						ok: false as const,
						error: new FileError("unknown", "cannot promote"),
					})
				: rename(from, to, ctx),
		);
		const exists = env.exists.bind(env);
		const base = join(env.cwd, "pi-agent-browser-state-" + hash(env.id));
		Object.assign(env, {
			exists: async (path: string, ctx: typeof context) =>
				path === base
					? { ok: false, error: { code: "EROFS", message: "unwritable root" } }
					: exists(path, ctx),
		} satisfies Pick<adapter.DurableExecutionEnv, "exists">);
		const r = runtime(t, { mode: "ephemeral", env: { XDG_RUNTIME_DIR: env.cwd } });
		success(
			await r.executeBrowser(
				{ args: ["get", "title"] },
				{ ...env.context, capabilities: { processRunner: env.runner } },
			),
		);
		assert.ok((await stat(join(stage, DURABLE_TABS_DIR))).isDirectory());
	});

	await test("an aborted account probe or stage promotion cannot fall back to opening a browser", async (t) => {
		const env = new Local(await temp(t));
		homeUnavailable(env, t);
		const query = { args: ["get", "title"] };
		const execution = { ...env.context, capabilities: { processRunner: env.runner } };
		const stage = await mkdtemp(join(env.cwd, "stage-"));
		const create = t.mock.method(env, "createTempDir", async () => ({
			ok: true as const,
			value: stage,
		}));
		Object.assign(env, {
			exec: async () => ({
				ok: false,
				error: { code: "aborted", message: "remote account probe aborted" },
			}),
		} satisfies Pick<adapter.DurableExecutionEnv, "exec">);
		const account = await runtime(t, { mode: "ephemeral" }).executeBrowser(query, execution);
		assert.ok(account.isError);
		assert.match(plain(account), /aborted/u);
		assert.equal(create.mock.callCount(), 0);

		const abort = new AbortController();
		t.mock.method(env, "renameFile", async () => {
			abort.abort(new Error("cancelled moving private stage"));
			return { ok: false as const, error: new FileError("aborted", "stage move aborted") };
		});
		const remove = t.mock.method(env, "remove", async () => {
			throw new Error("stage unlink failed");
		});
		const r = runtime(t, { mode: "ephemeral", env: { XDG_RUNTIME_DIR: env.cwd } });
		const staged = await r.executeBrowser(query, {
			...execution,
			context: { abortSignal: abort.signal },
		});
		assert.equal(plain(staged), "cancelled moving private stage");
		await r.dispose();
		assert.equal(remove.mock.calls[0]?.arguments[2]?.abortSignal, undefined);
		assert.equal(remove.mock.calls[0]?.arguments[0], stage);
		assert.deepEqual(env.calls, []);
	});

	await test("blank per-call profiles clear the saved override and blank root hints hash like omission", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t);
		const id = await r.resolveRootId(1);
		const args = ["read", "https://example.org"];
		const blank = "  ";
		assert.equal(await runtime(t, { rootSessionId: blank }).resolveRootId(1), id);
		success(await r.executeBrowser({ args, profile: "work" }, env.context));
		assert.equal(r.getLogicalState()?.profile, "work");
		success(await r.executeBrowser({ args, profile: blank }, env.context));
		assert.equal(r.getLogicalState()?.profile, undefined);
	});

	await test("clearing the profile setting stops reusing a persisted per-call profile", async (t) => {
		const env = new Remote(await temp(t));
		const config = join(env.cwd, "config.json");
		await writeFile(config, "{}");
		const r = runtime(t, { profile: "", env: { PI_AGENT_BROWSER_CONFIG: config } });
		const args = ["get", "title"];
		success(await r.executeBrowser({ args, profile: "work" }, env.context));
		assert.equal(r.getLogicalState()?.profile, "work");
		success(await r.executeBrowser({ args }, env.context));
		assert.equal(r.getLogicalState()?.profile, undefined);
		assert.ok(env.calls.some(({ argv }) => argv.includes(join(env.profileRoot, "profile"))));
		await writeFile(config, JSON.stringify({ browser: { sharedProfile: "machine" } }));
		success(await r.executeBrowser({ args }, env.context));
		assert.equal(r.getLogicalState()?.profile, undefined);
		assert.ok(
			env.calls.some(({ argv }) => argv.includes(join(env.profileRoot, "profiles", "machine"))),
		);
	});

	await test("auto-connect ignores the executable configured for browser launches", async (t) => {
		const env = new Remote(await temp(t));
		const config = join(env.cwd, "config.json");
		await writeFile(config, JSON.stringify({ browser: { executablePath: "/launch-only" } }));
		const r = runtime(t, { mode: "auto-connect", env: { PI_AGENT_BROWSER_CONFIG: config } });
		success(await r.executeBrowser({ args: ["get", "title"] }, env.context));
		const command = env.calls.find(({ argv }) => argv.includes("title"));
		assert.ok(command);
		assert.ok(command.argv.includes("--auto-connect"));
		assert.ok(command.argv.includes("--pin-tab"));
		assert.ok(!command.argv.includes("--executable-path"));
	});

	await test("profile canonicalization only ascends missing paths and avoids unneeded home lookups", async (t) => {
		const env = new Remote(await temp(t));
		const machine = { env, context, cwd: env.cwd };
		const selected = join(env.cwd, "configured");
		const calls: string[] = [];
		const absolute = env.absolutePath.bind(env);
		t.mock.method(env, "absolutePath", async (...args: Parameters<typeof absolute>) => {
			calls.push(args[0]);
			return absolute(...args);
		});
		let error = "ENOENT";
		let base = env.cwd;
		t.mock.method(env, "canonicalPath", async (path: string) =>
			path === selected
				? { ok: false, error: { code: error, message: error } }
				: { ok: true, value: base },
		);
		const config = { mode: "shared", idleTimeoutMs: 1000, sharedProfileDir: selected } as const;
		const host = await hostFor(machine, env.profileRoot, config);
		assert.equal(host.profileDir, selected);
		assert.deepEqual(calls, [selected]);
		for (const code of ["permission_denied", "EACCES", "ELOOP"]) {
			error = code;
			await assert.rejects(hostFor(machine, env.profileRoot, config), { message: code });
		}
		error = "ENOENT";
		base = "";
		await assert.rejects(hostFor(machine, env.profileRoot, config), /canonical path is empty/u);
	});
});
