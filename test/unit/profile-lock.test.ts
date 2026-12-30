import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
	withProfileLock,
	withSessionLock,
	withTabProfileLock,
} from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	DEFAULT_TIMEOUT_MS,
	MAX_DERIVED_EVAL_WATCHDOG_MS,
} from "../../extensions/agent-browser/lib/process.js";
import {
	closeSharedAttachedSession,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { sessionPath } from "../../extensions/agent-browser/lib/shared-session.js";

const exec = promisify(execFile);

await it("reclaims empty, dead-owner, and foreign session locks beside a regular marker file", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-reclaim-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = { PI_AGENT_BROWSER_MACHINE_ID: "local" };
	const empty = join(dir, "empty.lock");
	const dead = join(dir, "dead.lock");
	const marker = join(dir, "session.json");
	const foreign = `${marker}.lock`;
	for (const path of [empty, dead, foreign]) {
		mkdirSync(path);
	}
	const deadPid = 2_147_483_647;
	const kill = t.mock.method(process, "kill");
	writeFileSync(join(dead, "owner-dead"), `${deadPid}\n`);
	writeFileSync(marker, "{}");
	writeFileSync(join(foreign, "owner-foreign"), `${process.pid}\n\nforeign\n`);
	for (const path of [empty, dead, foreign]) {
		assert.equal(
			await withSessionLock(path, async () => "acquired", AbortSignal.timeout(1_000), env),
			"acquired",
		);
		assert.equal(existsSync(path), false);
	}
	assert.deepEqual(
		kill.mock.calls.map((call) => call.arguments[0]),
		[deadPid],
	);
	assert.equal(readFileSync(marker, "utf8"), "{}");
});

await it("cleans staging on abort during disk contention and checks abort without a profile", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-staged-abort-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lock = join(dir, "profile.lock");
	mkdirSync(lock);
	writeFileSync(join(lock, "owner-held"), `${process.pid}\n`);
	const controller = new AbortController();
	const reason = new Error("cancel the contended call");
	const unexpected = async () => assert.fail("aborted lock ran its callback");
	const result = assert.rejects(withProfileLock(lock, unexpected, controller.signal), reason);
	const ready = AbortSignal.timeout(2_500);
	try {
		while (!readdirSync(dir).some((name) => name.startsWith("profile.lock.pending-"))) {
			await sleep(1, undefined, { signal: ready });
		}
	} finally {
		controller.abort(reason);
	}
	await result;
	assert.deepEqual(readdirSync(dir), ["profile.lock"]);
	assert.deepEqual(readdirSync(lock), ["owner-held"]);
	await assert.rejects(withTabProfileLock(undefined, unexpected, controller.signal), reason);
});

await it("does not mask the callback's result or error when its owner file has vanished", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-missing-owner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lock = join(dir, "profile.lock");
	const removeOwner = () => {
		const [entry] = readdirSync(lock);
		assert.ok(entry !== undefined && entry.startsWith("owner-"));
		rmSync(join(lock, entry));
	};
	assert.equal(
		await withProfileLock(lock, async () => {
			removeOwner();
			return "completed";
		}),
		"completed",
	);
	const failure = new Error("callback failure");
	await assert.rejects(
		withProfileLock(lock, async () => {
			removeOwner();
			throw failure;
		}),
		(error) => error === failure,
	);
	assert.deepEqual(readdirSync(dir), []);
});

await it(
	"throttles creation-time reads but notices a dead lock owner on the next retry",
	{
		skip: process.platform !== "darwin",
	},
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "piab-lock-identity-retry-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		await withProfileLock(join(dir, "warm.lock"), async () => {});
		const lock = join(dir, "profile.lock");
		const ps = join(dir, "ps");
		const log = join(dir, "ps.log");
		const creationTime = "Tue Jan  1 01:02:03 2030";
		writeFileSync(
			ps,
			`#!/bin/sh\nprintf '%s\\n' '${creationTime}'\nprintf 'probe\\n' >> '${log}'\n`,
			{ mode: 0o700 },
		);
		mkdirSync(lock);
		const pid = process.pid;
		writeFileSync(join(lock, "owner-held"), `${pid}\n${creationTime}\n`);
		let probes = 0;
		t.mock.method(performance, "now", () => 0);
		t.mock.method(process, "kill", () => {
			if (++probes === 4) {
				throw Object.assign(new Error("dead"), { code: "ESRCH" });
			}
			return true;
		});
		await withProfileLock(lock, async () => {}, AbortSignal.timeout(1_000), { PATH: dir });
		assert.equal(probes, 4);
		assert.equal(readFileSync(log, "utf8"), "probe\n");
		assert.equal(existsSync(lock), false);
	},
);

await it("hands four local callers the same lock in FIFO order without polling", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-fifo-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lock = join(dir, "profile.lock");
	const order: number[] = [];
	// Exclude the one-time process identity lookup from the handoff measurement.
	await withProfileLock(lock, async () => "warm");
	const start = performance.now();
	await Promise.all(
		Array.from({ length: 4 }, (_, i) =>
			withProfileLock(lock, async () => {
				order.push(i);
				assert.deepEqual(readdirSync(dir), ["profile.lock"]);
				await sleep(5);
			}),
		),
	);
	const elapsed = performance.now() - start;
	assert.ok(elapsed < 250, `four 5 ms turns took ${elapsed} ms`);
	assert.deepEqual(order, [0, 1, 2, 3]);
	assert.deepEqual(readdirSync(dir), []);
});

await it("drops an aborted local waiter before staging and preserves the next turn", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-abort-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lock = join(dir, "profile.lock");
	const controller = new AbortController();
	const held: PromiseWithResolvers<void> = Promise.withResolvers();
	const release: PromiseWithResolvers<void> = Promise.withResolvers();
	const first = withProfileLock(lock, async () => {
		held.resolve();
		await release.promise;
	});
	await held.promise;
	const aborted = assert.rejects(
		withSessionLock(relative(process.cwd(), lock), async () => "unexpected", controller.signal),
		{ name: "AbortError" },
	);
	const next = withProfileLock(lock, async () => "next");
	try {
		controller.abort();
		await aborted;
		assert.deepEqual(readdirSync(dir), ["profile.lock"]);
	} finally {
		release.resolve();
		await first;
		assert.equal(await next, "next");
	}
	assert.deepEqual(readdirSync(dir), []);
});

await it("wakes promptly when a child releases a contended lock", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-wake-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lock = join(dir, "profile.lock");
	const program = `
		import { readdirSync } from 'node:fs';
		import { dirname } from 'node:path';
		import { setTimeout } from 'node:timers/promises';
		import { withProfileLock } from './extensions/agent-browser/lib/profile-lock.ts';
		const lock = process.argv[1];
		await withProfileLock(lock, async () => {
			while (!readdirSync(dirname(lock)).some(name => name.includes('.pending-'))) {
				await setTimeout(1);
			}
			await setTimeout(5);
			console.log(process.hrtime.bigint().toString());
		});`;
	const child = exec(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", program, lock],
		{ timeout: 5_000 },
	);
	const ready = AbortSignal.timeout(2_500);
	try {
		while (!existsSync(lock)) {
			await sleep(1, undefined, { signal: ready });
		}
		const acquired = await withProfileLock(lock, async () => process.hrtime.bigint());
		const elapsed = Number(acquired - BigInt((await child).stdout.trim())) / 1e6;
		assert.ok(elapsed >= 0 && elapsed < 250, `handoff took ${elapsed} ms`);
	} finally {
		await child;
	}
});

await it("lets session commands and close wait beyond the startup deadline", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-session-wait-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const env = { PI_AGENT_BROWSER_PROFILE_ROOT: dir, AGENT_BROWSER_SOCKET_DIR: dir };
	const options = {
		cwd: dir,
		env,
		config: { mode: "shared" as const, idleTimeoutMs: DEFAULT_TIMEOUT_MS },
	};
	const startup = join(dir, "profile.lock");
	const command = `${sessionPath("command", dir, env)}.lock`;
	const close = `${sessionPath("close", dir, env)}.lock`;
	const timed = `${sessionPath("timed", dir, env)}.lock`;
	for (const path of [startup, command, close, timed]) {
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "owner-held"), `${process.pid}\n`);
	}
	const run = (sessionName: string) =>
		withSharedSessionOwner({ ...options, sessionName, ownerPid: process.pid }, async () => "ran");
	const controller = new AbortController();
	const attemptingStartup = assert.rejects(
		withProfileLock(startup, async () => "unexpected"),
		/startup lock/u,
	);
	const attemptingCommand = run("command");
	const attemptingClose = closeSharedAttachedSession({
		cwd: dir,
		env,
		sessionName: "close",
		signal: controller.signal,
	});
	const attemptingTimed = run("timed");
	// Observe rejections immediately while changing the clock under independent contenders.
	const outcomes = Promise.allSettled([
		attemptingStartup,
		attemptingCommand,
		attemptingClose,
		attemptingTimed,
	]);
	const ready = AbortSignal.timeout(2_500);
	const queued = (path: string) =>
		readdirSync(dirname(path)).some((entry) => entry.startsWith(`${basename(path)}.pending-`));
	try {
		while (![startup, command, close, timed].every(queued)) {
			await sleep(10, undefined, { signal: ready });
		}
		t.mock.timers.setTime(DEFAULT_TIMEOUT_MS + 1);
		await attemptingStartup;
		// Give every contender a poll while the original owners still hold their locks.
		await sleep(150, undefined, { signal: ready });
		assert.ok(queued(command), "a session command should still be queued after 60 seconds");
		assert.ok(queued(close), "close should still be queued after 60 seconds");
		t.mock.timers.setTime(MAX_DERIVED_EVAL_WATCHDOG_MS - 1);
		rmSync(command, { recursive: true });
		assert.equal(await attemptingCommand, "ran");
		controller.abort();
		await assert.rejects(attemptingClose, { name: "AbortError" });
		t.mock.timers.setTime(MAX_DERIVED_EVAL_WATCHDOG_MS);
		await assert.rejects(attemptingTimed, /shared browser session lock/u);
	} finally {
		for (const path of [startup, command, close, timed]) {
			rmSync(path, { recursive: true, force: true });
		}
		await outcomes;
	}
});

await it("serializes independent processes racing to replace a recycled-PID lock", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "piab-lock-race-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lock = join(dir, "profile.lock");
	const counter = join(dir, "counter");
	const guard = join(dir, "in-critical-section");
	mkdirSync(lock);
	writeFileSync(join(lock, "owner-stale"), `${process.pid}\nold process creation identity\n`);
	writeFileSync(counter, "0");
	const program = `
		import { mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
		import { join } from 'node:path';
		import { setTimeout } from 'node:timers/promises';
		import { withProfileLock } from './extensions/agent-browser/lib/profile-lock.ts';
		const [lock, guard, counter] = process.argv.slice(1);
		await withProfileLock(lock, async () => {
			mkdirSync(guard); // EEXIST means two processes think they own the same lock.
			const [entry] = readdirSync(lock);
			const owner = join(lock, entry);
			const token = readFileSync(owner, 'utf8');
			if (!token.startsWith(process.pid + '\\n')) throw Error('Wrong lock owner');
			const count = Number(readFileSync(counter, 'utf8'));
			await setTimeout(40);
			if (readFileSync(owner, 'utf8') !== token) throw Error('Replacement owner was removed');
			writeFileSync(counter, String(count + 1));
			rmdirSync(guard);
		});`;
	const workers = await Promise.allSettled(
		Array.from({ length: 6 }, () =>
			exec(
				process.execPath,
				["--import", "tsx", "--input-type=module", "-e", program, lock, guard, counter],
				{ timeout: 12_000 },
			),
		),
	);
	for (const worker of workers) {
		if (worker.status === "rejected") {
			throw new Error("A lock contender failed", { cause: worker.reason });
		}
	}
	assert.equal(readFileSync(counter, "utf8"), "6");
	assert.equal(existsSync(lock), false);
	assert.deepEqual(readdirSync(dir), ["counter"]);
});
