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
import { basename, dirname, join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { withProfileLock } from "../../extensions/agent-browser/lib/profile-lock.js";
import {
	DEFAULT_TIMEOUT_MS,
	MAX_DERIVED_EVAL_WATCHDOG_MS,
} from "../../extensions/agent-browser/lib/process.js";
import {
	closeSharedAttachedSession,
	withSharedSessionOwner,
} from "../../extensions/agent-browser/lib/shared-browser.js";
import { markerPath } from "../../extensions/agent-browser/lib/tab-sync.js";

const exec = promisify(execFile);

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
	const command = `${markerPath(dir, "command")}.lock`;
	const close = `${markerPath(dir, "close")}.lock`;
	const timed = `${markerPath(dir, "timed")}.lock`;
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
