import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { readPsCreationTimesAsync } from "../../extensions/agent-browser/lib/process-identity-ps.js";
import {
	readProcessCreationTimeSync,
	runWithProcessIdentityPassAsync,
} from "../../extensions/agent-browser/lib/process-observation.js";
import { fakeProcessQuery, PS_START } from "./process-identity-fixtures.js";

await it(
	"reuses a ps observation only within the same pass and keeps diagnostics off stderr",
	{ skip: process.platform === "win32" },
	(t) => {
		const query = fakeProcessQuery(t, "ps");
		query.reply(PS_START);
		query.install('echo "ps diagnostic" >&2\nexec /bin/cat "$QUERY_OUTPUT"');
		const moduleUrl = new URL(
			"../../extensions/agent-browser/lib/process-observation.ts",
			import.meta.url,
		).href;
		const script = `
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { readProcessCreationTimeSync, runWithProcessIdentityPass } from ${JSON.stringify(moduleUrl)};
const read = () => readProcessCreationTimeSync(${process.pid}, process.env, "darwin");
const start = ${JSON.stringify(PS_START)};
const recycled = "Wed Jan  2 04:05:06 2031";
assert.equal(read(), start);
runWithProcessIdentityPass(() => {
	assert.equal(read(), start);
	writeFileSync(process.env.QUERY_OUTPUT, recycled);
	assert.equal(read(), start);
});
assert.equal(read(), recycled);
`;
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ env: query.env, encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
	},
);

for (const { program, platform } of [
	{ program: "ps", platform: "darwin" },
	{ program: "powershell.exe", platform: "win32" },
] as const) {
	await it(
		`bounds parallel ${program} queries and excludes dead or invalid PIDs`,
		{ skip: process.platform === "win32" },
		async (t) => {
			const query = fakeProcessQuery(t, program);
			const log = join(query.dir, "queries");
			const env = { ...query.env, QUERY_LOG: log };
			const live = [101, 102, 103, 104, 105, 106];
			const dead = 107;
			const invalid = [0, -1, 1.5, 2_147_483_648];
			t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
				assert.equal(signal, 0);
				if (pid === dead) {
					throw Object.assign(new Error("No such process"), { code: "ESRCH" });
				}
				assert.ok(live.includes(pid), `probed unexpected PID ${pid}`);
				return true;
			});
			query.install(`
case "$*" in
  *${dead}*|*2147483648*) echo unexpected >> "$QUERY_LOG"; exit 1;;
  *"pid=,lstart="*) exit 1;;
esac
printf 'start\\n' >> "$QUERY_LOG"
/bin/sleep 0.2
printf 'end\\n' >> "$QUERY_LOG"
exec /bin/cat "$QUERY_OUTPUT"`);
			query.reply(platform === "win32" ? JSON.stringify({ CreationDate: PS_START }) : PS_START);
			const pids = [...live, dead, ...invalid];
			const times = await runWithProcessIdentityPassAsync(
				pids,
				() => pids.map((pid) => readProcessCreationTimeSync(pid, env, platform)),
				env,
				platform,
			);
			assert.deepEqual(times, [
				...live.map(() => PS_START),
				...[dead, ...invalid].map(() => undefined),
			]);
			let active = 0;
			const events = readFileSync(log, "utf8").trim().split("\n");
			for (const event of events) {
				assert.ok(event === "start" || event === "end", event);
				active += event === "start" ? 1 : -1;
				assert.ok(active >= 0 && active <= 4, `saw ${active} concurrent ${program} queries`);
			}
			assert.equal(active, 0);
			assert.equal(
				events.length,
				2 * live.length,
				"do not repeat prefetch queries in the sync pass",
			);
		},
	);
}

await it(
	"does not retry a timed-out ps batch per PID",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		const log = join(query.dir, "queries");
		query.install(`
printf 'x' >> "$QUERY_LOG"
case "$5" in
  pid=,lstart=) exec /bin/sleep 5;;
  *) exec /bin/cat "$QUERY_OUTPUT";;
esac`);
		query.reply(PS_START);
		const times = await readPsCreationTimesAsync([101, 102], { ...query.env, QUERY_LOG: log });
		assert.deepEqual(
			[...times.values()].filter((time) => time !== undefined),
			[],
		);
		assert.equal(readFileSync(log, "utf8"), "x");
	},
);

await it(
	"splits an oversized ps batch without discarding creation times or falling back to single lookups",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		query.reply("x".repeat(2 * 1024 * 1024));
		query.install(`
case "$3:$5" in
  101,102,103,104:pid=,lstart=) exec /bin/cat "$QUERY_OUTPUT";;
  *,*:pid=,lstart=)
    IFS=,
    for pid in $3; do printf '%s %s\\n' "$pid" '${PS_START}'; done;;
  *) exit 1;;
esac`);
		const pids = [101, 102, 103, 104];
		assert.deepEqual(
			await readPsCreationTimesAsync(pids, query.env),
			new Map(pids.map((pid) => [pid, PS_START])),
		);
	},
);

await it(
	"salvages good ps rows from a failed batch and retries only the malformed row",
	{ skip: process.platform === "win32" },
	async (t) => {
		const query = fakeProcessQuery(t, "ps");
		const log = join(query.dir, "queries");
		const second = "Wed Jan  2 04:05:06 2031";
		query.install(`
printf '%s\\n' "$3" >> "$QUERY_LOG"
case "$5:$3" in
  pid=,lstart=:101,102)
    printf '101 %s\\n102 invalid\\n' '${PS_START}'
    exit 1;;
  lstart=:102) printf '%s\\n' '${second}';;
  *) exit 1;;
esac`);
		const times = await readPsCreationTimesAsync([101, 102], { ...query.env, QUERY_LOG: log });
		assert.deepEqual(
			times,
			new Map([
				[101, PS_START],
				[102, second],
			]),
		);
		assert.equal(readFileSync(log, "utf8"), "101,102\n102\n");
	},
);
