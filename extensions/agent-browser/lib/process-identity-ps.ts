import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PS_FALLBACK_CONCURRENCY = 4;

export function parsePsCreationTime(output: string): string {
	const start = /^\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}/u.exec(output.trim())?.[0];
	if (start === undefined) {
		throw new Error("Missing process start time");
	}
	return start;
}

function tryParsePsCreationTime(output: string): string | undefined {
	try {
		return parsePsCreationTime(output);
	} catch {
		return undefined;
	}
}

function parsePsCreationTimeRows(stdout: string): Map<number, string> {
	const found = new Map<number, string>();
	for (const line of stdout.split("\n")) {
		const match = /^\s*(\d+)\s+(.*\S)\s*$/u.exec(line);
		const pid = match === null ? undefined : Number(match[1]);
		const start = match === null ? undefined : tryParsePsCreationTime(match[2] ?? "");
		if (pid !== undefined && start !== undefined) {
			found.set(pid, start);
		}
	}
	return found;
}

async function readSinglePsCreationTimeAsync(
	pid: number,
	env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "lstart="], {
			encoding: "utf8",
			env: { ...env, LC_ALL: "C", TZ: "UTC" },
			timeout: 1_000,
		});
		return tryParsePsCreationTime(stdout);
	} catch {
		return undefined;
	}
}

function isRetryableBatchError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}
	if ("killed" in error && error.killed === true) {
		return false;
	}
	if ("signal" in error && typeof error.signal === "string" && error.signal.length > 0) {
		return false;
	}
	return (
		"code" in error &&
		(typeof error.code === "number" ||
			error.code === "E2BIG" ||
			error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
	);
}

function isOversizedBatchError(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		(error.code === "E2BIG" || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
	);
}

async function readPsCreationTimesPerPid(
	pids: readonly number[],
	env: NodeJS.ProcessEnv,
): Promise<Map<number, string | undefined>> {
	const values = new Map<number, string | undefined>();
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < pids.length) {
			const pid = pids[nextIndex];
			nextIndex += 1;
			if (pid !== undefined) {
				values.set(pid, await readSinglePsCreationTimeAsync(pid, env));
			}
		}
	};
	const workerCount = Math.min(PS_FALLBACK_CONCURRENCY, pids.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return values;
}

async function readSplitPsCreationTimesAsync(
	pids: readonly number[],
	env: NodeJS.ProcessEnv,
): Promise<Map<number, string | undefined>> {
	const middle = Math.ceil(pids.length / 2);
	const values = new Map<number, string | undefined>();
	for (const half of [pids.slice(0, middle), pids.slice(middle)]) {
		const halfValues = await readPsCreationTimesAsync(half, env);
		for (const [pid, creationTime] of halfValues) {
			values.set(pid, creationTime);
		}
	}
	return values;
}

function extractErrorStdout(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("stdout" in error)) {
		return undefined;
	}
	if (typeof error.stdout === "string") {
		return error.stdout;
	}
	if (Buffer.isBuffer(error.stdout)) {
		return error.stdout.toString("utf8");
	}
	return undefined;
}

export async function readPsCreationTimesAsync(
	pids: readonly number[],
	env: NodeJS.ProcessEnv,
): Promise<Map<number, string | undefined>> {
	const values = new Map<number, string | undefined>();
	if (pids.length === 0) {
		return values;
	}
	if (pids.length === 1) {
		const pid = pids[0];
		if (pid !== undefined) {
			values.set(pid, await readSinglePsCreationTimeAsync(pid, env));
		}
		return values;
	}
	try {
		const { stdout } = await execFileAsync(
			"ps",
			["-ww", "-p", pids.join(","), "-o", "pid=,lstart="],
			{ encoding: "utf8", env: { ...env, LC_ALL: "C", TZ: "UTC" }, timeout: 1_000 },
		);
		const found = parsePsCreationTimeRows(stdout);
		for (const pid of pids) {
			values.set(pid, found.get(pid));
		}
	} catch (error) {
		if (!isRetryableBatchError(error)) {
			// Missing ps executables and timed-out batches will fail the same way per PID.
			return values;
		}
		if (isOversizedBatchError(error)) {
			return readSplitPsCreationTimesAsync(pids, env);
		}
		const partialStdout = extractErrorStdout(error);
		const salvaged =
			partialStdout !== undefined && partialStdout.length > 0
				? parsePsCreationTimeRows(partialStdout)
				: new Map<number, string>();
		const missing: number[] = [];
		for (const pid of pids) {
			const hit = salvaged.get(pid);
			if (hit !== undefined) {
				values.set(pid, hit);
			} else {
				missing.push(pid);
			}
		}
		if (missing.length > 0) {
			const fallback = await readPsCreationTimesPerPid(missing, env);
			for (const pid of missing) {
				values.set(pid, fallback.get(pid));
			}
		}
	}
	return values;
}
