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
import { join } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);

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
			await setTimeout(180);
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
