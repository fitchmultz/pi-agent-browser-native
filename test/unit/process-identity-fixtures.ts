import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createIsolatedTestEnv } from "../helpers.js";

export const PS_START = "Tue Jan  1 01:02:03 2030";

interface ProcessQueryFixture {
	readonly dir: string;
	readonly env: NodeJS.ProcessEnv;
	readonly install: (body: string) => void;
	readonly reply: (stdout: string) => void;
}

export function fakeProcessQuery(
	t: TestContext,
	name: "ps" | "powershell.exe",
): ProcessQueryFixture {
	const dir = mkdtempDisposableSync(join(tmpdir(), "piab-process-query-"));
	t.after(() => dir.remove());
	const program = join(dir.path, name);
	const output = join(dir.path, "query-output");
	const env = createIsolatedTestEnv({ PATH: dir.path, QUERY_OUTPUT: output });
	return {
		dir: dir.path,
		env,
		install(body: string): void {
			writeFileSync(program, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		},
		reply(stdout: string): void {
			writeFileSync(output, `${stdout}\n`);
		},
	};
}
