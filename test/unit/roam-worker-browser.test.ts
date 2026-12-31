import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import * as sdk from "@earendil-works/pi-roam/v1/worker";
import { DEFAULTS } from "../../roam/contract.ts";
import { forTranscript } from "../../roam/worker.ts";
import { browserResult } from "../../src/env/browser-result.ts";
import { parseArgv } from "../../src/portable/argv.ts";
import { fixture, loopback, session } from "../roam-plugin-fixtures.ts";
import { invoke, loadedWorker, withBrowser } from "./roam-worker-test-support.ts";

const fresh = { ...DEFAULTS, defaultMode: "ephemeral" } as const;
const title = { code: 'return await tools.agent_browser({ args: ["get", "title"] });' };

await test("a reopened Roam session routes stdin and screenshot batches to the selected machine and folder", async (t) => {
	await withBrowser(t, fresh, async ({ held, objects }) => {
		const { start, dir, machine } = await loadedWorker(t);
		const worker = await start();
		const part = (await worker.browser())([held], objects);
		const file = join(dir, "session.sqlite");
		const project = join(dir, "project");
		await mkdir(project);
		const first = await invoke(
			part,
			dir,
			"codemode",
			{
				code: 'return await tools.agent_browser({ args: ["eval", "--stdin"], stdin: "document.title" });',
			},
			project,
			{ file, remote: false },
		);
		assert.match(first.output, /Browser fixture/u);
		assert.match(first.prompt ?? "", /agent_browser\b/u);
		assert.doesNotMatch(first.prompt ?? "", /agent_browser_web_search/u);
		assert.equal(first.state?.sessionNamespace, session);
		assert.deepEqual(machine.writes, ["document.title"]);
		await worker.close();

		const next = await start();
		const resumed = (await next.browser())([held], objects);
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const image = { type: "image", data: png, mimeType: "image/png" };
		for (const path of ["first.png", "second.png"]) {
			await writeFile(join(project, path), Buffer.from(png, "base64"));
		}
		const batch = JSON.stringify([
			["screenshot", "first.png"],
			["screenshot", "second.png"],
		]);
		const screenshots = await invoke(
			resumed,
			dir,
			"codemode",
			{
				code: `const result = await tools.agent_browser({ args: ["batch", ${JSON.stringify(batch)}] });
				for (const block of result.images) image(block);`,
			},
			project,
			{ file, remote: true },
		);
		assert.deepEqual(screenshots.images, [image, image], screenshots.output);
		assert.equal(screenshots.id, first.id);
		assert.equal(screenshots.state?.rootId, first.state.rootId);
		assert.equal(screenshots.state.lastMachineId, "remote");
		assert.equal(screenshots.state.routeGeneration, first.state.routeGeneration + 1);
	});
});

await test("browser calls recheck mode and access after machine setup", async (t) => {
	await withBrowser(t, DEFAULTS, async ({ thing, store, held, objects, ctx }) => {
		const { start, dir, machine } = await loadedWorker(t);
		const worker = await start();
		const part = await worker.browser();
		const duringSetup = (change: () => Promise<unknown>) => {
			const env = new sdk.NodeExecutionEnv({ cwd: dir });
			const absolutePath = env.absolutePath.bind(env);
			const stub = t.mock.method(
				env,
				"absolutePath",
				async (...[path, callContext]: Parameters<typeof env.absolutePath>) => {
					if (path === "~") {
						stub.mock.restore();
						await change();
					}
					return absolutePath(path, callContext);
				},
			);
			return invoke(part([held], objects), env, "codemode", title);
		};
		const switched = await duringSetup(() =>
			store.setSettings({ thing, change: { defaultMode: "ephemeral" } }, ctx),
		);
		assert.equal(switched.state?.mode, "ephemeral");
		const before = machine.calls.length;
		const revoked = await duringSetup(() =>
			store.switchTool({ thing, change: { tool: "browser", on: false } }, ctx),
		);
		assert.match(revoked.output, /no longer available/u);
		assert.equal(machine.calls.length, before);
	});
});

await test("switching away from shared mode closes the old tab and worker disposal closes the next one", async (t) => {
	await withBrowser(t, DEFAULTS, async ({ thing, store, held, objects, ctx }) => {
		const { start, dir, machine } = await loadedWorker(t);
		const worker = await start();
		const part = await worker.browser();
		const stateFile = { file: join(dir, "session.sqlite"), remote: false };
		const run = () => invoke(part([held], objects), dir, "codemode", title, dir, stateFile);
		const home = join(dir, ".pi", "agent-browser");
		for (const profile of [join(home, "profiles", "work"), join(home, "profile")]) {
			await mkdir(profile, { recursive: true });
			await writeFile(join(profile, "DevToolsActivePort"), "9888\n/devtools/browser/fixture");
		}
		await store.setSettings({ thing, change: { sharedProfile: "work" } }, ctx);
		const shared = await run();
		assert.match(shared.output, /Browser fixture/u);
		assert.equal(shared.state?.profile, "work");
		const sharedSession = shared.state.rootId;
		assert.ok(!machine.requests.includes(loopback + "close/target"));
		await store.setSettings({ thing, change: { defaultMode: "ephemeral" } }, ctx);
		const ephemeral = await run();
		assert.ok(ephemeral.state?.activeFreshSession !== undefined);
		assert.notEqual(ephemeral.state.activeFreshSession, sharedSession);
		assert.equal(ephemeral.state.tabMarker, undefined);
		assert.ok(machine.requests.includes(loopback + "close/target"));
		assert.ok(machine.calls.some((args) => args.includes(sharedSession) && args.includes("close")));

		await store.setSettings({ thing, change: { defaultMode: "shared", sharedProfile: "" } }, ctx);
		const unnamed = await run();
		assert.match(unnamed.output, /Browser fixture/u);
		assert.equal(unnamed.state?.profile, undefined);
		const before = machine.cleanup.length;
		await worker.close();
		assert.ok(machine.cleanup.slice(before).includes(loopback + "close/target"));
	});
});

await test("settled nested browser calls forward pending approval to the transcript", async (t) => {
	await withBrowser(t, fresh, async ({ held, objects }) => {
		const { start, dir } = await loadedWorker(t);
		const worker = await start();
		const part = (await worker.browser())([held], objects);
		const result = await invoke(part, dir, "codemode", {
			code: 'return await tools.agent_browser({ args: ["click", "@e3"] });',
		});
		assert.match(result.output, /Confirmation required/u);
		assert.partialDeepStrictEqual(result.details, {
			calls: [
				{
					name: "agent_browser",
					status: "ok",
					subject: {
						confirmationRequired: true,
						confirmationAction: "click",
						confirmationId: "approval-3",
					},
				},
			],
		});
	});
});

await test("failed browser spills preserve bounded fallback text and in-budget code-mode data", async (t) => {
	await withBrowser(t, fresh, async ({ held, objects }) => {
		const { start, dir } = await loadedWorker(t);
		const worker = await start();
		const part = (await worker.browser())([held], objects);
		const blocker = join(dir, "unwritable-output");
		await writeFile(blocker, "blocks the output directory");
		const result = await invoke(part, dir, "codemode", {
			code: `return await tools.agent_browser({ args: ["snapshot"], outputPath: ${JSON.stringify(join(blocker, "snapshot.txt"))} });`,
		});
		assert.match(result.output, /Could not save the full browser output/u);
		assert.match(result.output, /button/u);
		assert.ok(Buffer.byteLength(result.output) <= 52 * 1024);
		assert.doesNotMatch(result.output, /"outputPath"/u);
		const dataResult = await invoke(part, dir, "codemode", {
			code: `const r = await tools.agent_browser({ args: ["get", "report"], outputPath: ${JSON.stringify(join(blocker, "report.json"))} });
				return { reportLength: r.data?.report?.length, text: r.text };`,
		});
		assert.match(dataResult.output, /"reportLength":30720/u);
		assert.match(dataResult.output, /Could not save the full browser output/u);
	});
});

await test("a spilled batch retains its pending approval in the browser transcript", async (t) => {
	const dir = await fixture(t);
	const outputPath = join(dir, "full.txt");
	const args = ["batch"];
	const stdin = JSON.stringify([
		["get", "html"],
		["click", "@e3"],
	]);
	const result = forTranscript(
		await browserResult(
			{
				machine: { env: new sdk.NodeExecutionEnv({ cwd: dir }), cwd: dir, context },
				parsed: parseArgv(args, { batchStdin: stdin }),
				params: { args, stdin, outputPath },
				rootId: "root",
			},
			{
				stdout: JSON.stringify([
					{ success: true, command: ["get", "html"], result: { html: "x".repeat(60 * 1024) } },
					{
						success: true,
						command: ["click", "@e3"],
						result: { confirmation_required: true, action: "click", confirmation_id: "approval-3" },
					},
				]),
				stderr: "",
				exitCode: 0,
				timedOut: false,
				aborted: false,
			},
		),
	);
	assert.partialDeepStrictEqual(result.structuredOutput, { outputPath });
	assert.partialDeepStrictEqual(result.details, {
		confirmationRequired: true,
		confirmationAction: "click",
		confirmationId: "approval-3",
	});
});
