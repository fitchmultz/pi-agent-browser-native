import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { FileError } from "@earendil-works/pi-durable/env";
import { compile } from "@earendil-works/pi-schema";
import type * as adapter from "../../src/durable/index.js";
import { BROWSER_TOOL_OUTPUT_SCHEMA } from "../../src/durable/index.js";
import { MAX_IMAGE_BYTES } from "../../src/portable/browser-output.js";
import { parseArgv } from "../../src/portable/argv.js";
import { DEFAULT_MAX_BYTES } from "../../src/portable/text.js";
import { browserResult } from "../../src/env/browser-result.js";
import { resolveMachinePath, spill, targetHome } from "../../src/env/files.js";
import { LOCK_LEASE_LOST } from "../../src/env/locks.js";
import {
	createFixtures,
	ok,
	plain,
	result,
	runtime,
	success,
} from "../durable-adapter-fixtures.js";
import { Local, localMachine } from "./durable-adapter-local-fixture.js";

await describe("Durable browser output", async () => {
	const { temp, cleanup } = await createFixtures();
	after(cleanup);

	const posixOnly = { skip: process.platform === "win32" };

	function render(
		env: Local,
		params: adapter.BrowserToolArgs,
		proc: adapter.BrowserProcessResult,
		ctx: adapter.DurableContext = context,
	) {
		return browserResult(
			{
				machine: localMachine(env, ctx),
				rootId: "fixture",
				params,
				parsed: parseArgv(params.args),
			},
			proc,
		);
	}

	await test("inline snapshots prune only duplicate refs; saved, JSON, and structured data keep them and redact secrets", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { mode: "ephemeral" });
		const args = ["snapshot", "-i"];
		env.response = () =>
			ok({
				snapshot: '- button "Next" [ref=e1]',
				refs: { e1: { role: "button", name: "Next" } },
				token: "secretValue",
				cookies: [{ value: "secretCookie" }],
				capabilities: { url: "secretCapability" },
			});
		const inline = await r.executeBrowser({ args }, env.context);
		const structured = success(inline);
		assert.doesNotMatch(plain(inline), /"refs"/u);
		assert.match(plain(inline), /ref=e1/u);
		assert.match(JSON.stringify(structured), /"refs"/u);
		assert.equal(compile(BROWSER_TOOL_OUTPUT_SCHEMA).validate(structured).ok, true);
		assert.doesNotMatch(JSON.stringify(inline), /secret(Value|Cookie|Capability)/u);
		assert.match(
			plain(await r.executeBrowser({ args: ["--json", ...args] }, env.context)),
			/"refs"/u,
		);
		const saved = await r.executeBrowser({ args, outputPath: "snapshot.txt" }, env.context);
		assert.equal(success(saved)["outputPath"], join(env.cwd, "snapshot.txt"));
		const full = await readFile(join(env.cwd, "snapshot.txt"), "utf8");
		assert.match(full, /"refs"/u);
		assert.doesNotMatch(full, /secret/u);
		env.response = () => ok({ text: "x".repeat(75_000), password: "raw-value" });
		const spilled = success(await r.executeBrowser({ args: ["get", "text"] }, env.context));
		assert.ok(Buffer.byteLength(JSON.stringify(spilled)) <= 51200);
		const outputPath = spilled["outputPath"];
		assert.ok(typeof outputPath === "string");
		t.after(() => rm(outputPath, { force: true }));
		const text = await readFile(outputPath, "utf8");
		assert.ok(text.length > 75_000);
		assert.doesNotMatch(text, /raw-value/u);
	});

	await test("screenshot bytes come from the target and batch eval paths never produce attachments", async (t) => {
		const env = new Local(await temp(t));
		const r = runtime(t, { mode: "ephemeral" });
		await writeFile(join(env.cwd, "capture.png"), new Uint8Array([1, 2, 3]));
		const image = { type: "image", data: "AQID", mimeType: "image/png" };
		env.response = () => ok({ path: join(env.cwd, "capture.png") });
		assert.equal(
			(await r.executeBrowser({ args: ["eval", "script"] }, env.context)).output.length,
			1,
		);
		const results = [["eval", "script"], ["screenshot"]].map((command) => ({
			command,
			result: { path: "capture.png" },
			success: true,
		}));
		const failed = result(
			[...results, { command: ["click", "@e1"], success: false, error: "gone" }],
			1,
		);
		for (const response of [ok({ results }), failed]) {
			env.response = () => response;
			const both = await r.executeBrowser(
				{ args: ["batch"], stdin: '[["eval","script"],["screenshot"]]' },
				env.context,
			);
			assert.deepEqual(both.output.slice(1), [image]);
		}
	});

	await test("single screenshots fall back to the CLI path and skip unreadable files", async (t) => {
		const env = new Local(await temp(t));
		const shot = join(env.cwd, "shot.png");
		const args = ["screenshot", "shot.png"];
		await writeFile(shot, new Uint8Array([1, 2, 3]));
		await writeFile(join(env.cwd, "empty.png"), "");
		const info = env.fileInfo.bind(env);
		t.mock.method(env, "fileInfo", (path: string, ctx: typeof context) =>
			path === join(env.cwd, "denied.png")
				? Promise.resolve({
						ok: false as const,
						error: new FileError("permission_denied", "can't stat"),
					})
				: info(path, ctx),
		);
		const read = t.mock.method(env, "readBinaryFile", async () => ({
			ok: true as const,
			// The view, rather than its entire backing buffer, is the image.
			value: new Uint8Array([0, 1, 2, 3, 0]).subarray(1, 4),
		}));
		for (const response of [ok(null), ok({ path: "denied.png" }), ok({ path: "empty.png" })]) {
			const reply = await render(env, { args }, response);
			assert.equal(success(reply)["screenshotPath"], shot);
			assert.deepEqual(reply.output[1], { type: "image", mimeType: "image/png", data: "AQID" });
		}
		const suppressed = await render(env, { args }, ok({ changed: false, path: "missing.png" }));
		assert.equal(suppressed.output.length, 1);
		assert.deepEqual(
			read.mock.calls.map((call) => call.arguments[0]),
			[shot, shot, shot],
		);
	});

	await test(
		"symlinked screenshots check target type and size before reading",
		posixOnly,
		async (t) => {
			const env = new Local(await temp(t));
			const shot = join(env.cwd, "shot.png");
			const oversized = join(env.cwd, "oversized.png");
			const empty = join(env.cwd, "empty.png");
			await writeFile(shot, new Uint8Array([1, 2, 3]));
			await writeFile(oversized, "");
			await truncate(oversized, MAX_IMAGE_BYTES + 1);
			await writeFile(empty, "");
			const read = t.mock.method(env, "readBinaryFile");
			for (const target of [oversized, empty, env.cwd, join(env.cwd, "missing.png")]) {
				const link = join(env.cwd, "unchecked.png");
				await symlink(target, link);
				const reply = await render(env, { args: ["screenshot", link] }, ok({ path: link }));
				assert.equal(reply.output.length, 1);
				assert.equal(read.mock.callCount(), 0);
				await rm(link);
			}
			const link = join(env.cwd, "linked.png");
			await symlink(shot, link);
			const reply = await render(env, { args: ["screenshot", link] }, ok({ path: link }));
			assert.equal(success(reply)["screenshotPath"], link);
			assert.deepEqual(reply.output[1], { type: "image", mimeType: "image/png", data: "AQID" });
			assert.equal(read.mock.callCount(), 1);

			t.mock.method(env, "canonicalPath", async () => ({
				ok: false as const,
				error: new FileError("aborted", "cancelled resolving screenshot link"),
			}));
			await assert.rejects(render(env, { args: ["screenshot", link] }, ok({ path: link })), {
				code: "aborted",
				message: "cancelled resolving screenshot link",
			});
			assert.equal(read.mock.callCount(), 1);
		},
	);

	await test(
		"batch screenshots load concurrently in input order and propagate host aborts",
		{ timeout: 5_000 },
		async (t) => {
			const env = new Local(await temp(t));
			const first = join(env.cwd, "first.png");
			const second = join(env.cwd, "second.png");
			await writeFile(first, "\x01");
			await writeFile(second, "\x02");
			const read = env.readBinaryFile.bind(env);
			const later = Promise.withResolvers<undefined>();
			const mocked = t.mock.method(
				env,
				"readBinaryFile",
				async (path: string, ctx: typeof context) => {
					if (path === first) {
						await later.promise;
					}
					const image = await read(path, ctx);
					if (path === second) {
						later.resolve(undefined);
					}
					return image;
				},
			);
			const args = ["batch", "screenshot first.png", "screenshot second.png"];
			const data = [first, second].map((path) => ({
				command: ["screenshot"],
				success: true,
				data: { path },
			}));
			const reply = await render(env, { args }, ok({ results: data }));
			assert.equal(success(reply)["screenshotPath"], first);
			assert.deepEqual(
				reply.output.slice(1).map((item) => item.type === "image" && item.data),
				["AQ==", "Ag=="],
			);
			mocked.mock.mockImplementation(async () => ({
				ok: false as const,
				error: new FileError("aborted", "host cancelled screenshot read"),
			}));
			await assert.rejects(render(env, { args: ["screenshot", first] }, ok(null)), {
				code: "aborted",
				message: "host cancelled screenshot read",
			});
		},
	);

	await test("explicit browser output is atomic and cleans temporary siblings after aborted or fenced writes", async (t) => {
		const env = new Local(await temp(t));
		const outputPath = join(env.cwd, "browser.txt");
		await writeFile(outputPath, "original");
		const params = { args: ["get", "title"], outputPath };
		const proc = ok({ title: "replacement" });
		const reason = new Error("cancelled during rename");
		const abort = new AbortController();
		const rename = env.renameFile.bind(env);
		const hostRename = t.mock.method(env, "renameFile", async (from: string, to: string) => {
			assert.equal(to, outputPath);
			assert.equal(await readFile(to, "utf8"), "original");
			assert.equal(await readFile(from, "utf8"), "replacement");
			abort.abort(reason);
			return { ok: false as const, error: new FileError("aborted", "atomic rename aborted") };
		});
		const remove = t.mock.method(env, "remove");
		await assert.rejects(render(env, params, proc, { abortSignal: abort.signal }), {
			message: reason.message,
		});
		assert.equal(remove.mock.calls[0]?.arguments[2].abortSignal, undefined);
		assert.deepEqual(await readdir(env.cwd), ["browser.txt"]);
		assert.equal(await readFile(outputPath, "utf8"), "original");
		hostRename.mock.mockImplementation(async () => {
			throw new Error(LOCK_LEASE_LOST);
		});
		await assert.rejects(render(env, params, proc), { message: LOCK_LEASE_LOST });
		assert.deepEqual(await readdir(env.cwd), ["browser.txt"]);

		hostRename.mock.mockImplementation(rename);
		assert.equal(success(await render(env, params, proc))["outputPath"], outputPath);
		assert.equal(await readFile(outputPath, "utf8"), "replacement");
	});

	await test("nonblank output filenames preserve literal trailing spaces", posixOnly, async (t) => {
		const env = new Local(await temp(t));
		await writeFile(join(env.cwd, "report.txt"), "original");
		env.response = () => ok({ title: "new report" });
		const r = runtime(t, { mode: "ephemeral" });
		const reply = await r.executeBrowser(
			{ args: ["get", "title"], outputPath: "report.txt " },
			env.context,
		);
		assert.equal(success(reply)["outputPath"], join(env.cwd, "report.txt "));
		assert.equal(await readFile(join(env.cwd, "report.txt "), "utf8"), "new report");
		assert.equal(await readFile(join(env.cwd, "report.txt"), "utf8"), "original");
	});

	await test("long single lines get a UTF-8-safe preview on both spill success and spill failure", async (t) => {
		const env = new Local(await temp(t));
		const args = ["get", "text"];
		const value = "a" + "🌎".repeat(DEFAULT_MAX_BYTES);
		const proc = ok({ text: value });
		const spilled = await render(env, { args, outputPath: "  " }, proc);
		const saved = success(spilled)["outputPath"];
		assert.ok(typeof saved === "string");
		try {
			assert.ok(plain(spilled).startsWith("a🌎"));
			assert.match(plain(spilled), /Full output saved/u);
			assert.equal(await readFile(saved, "utf8"), value);
		} finally {
			await rm(saved);
		}
		await mkdir(join(env.cwd, "directory"));
		const unwritable = await render(env, { args, outputPath: "directory" }, proc);
		const fallback = plain(unwritable);
		assert.ok(fallback.startsWith("a🌎"));
		assert.match(fallback, /Could not save/u);
		assert.doesNotMatch(fallback, /�/u);
		assert.ok(Buffer.byteLength(fallback) <= DEFAULT_MAX_BYTES);
	});

	await test("file results preserve causes and codes, and literal tilde prefixes do not look up home", async (t) => {
		const env = new Local(await temp(t));
		const hostError = new FileError("aborted", "home lookup interrupted");
		const absolute = env.absolutePath.bind(env);
		const mocked = t.mock.method(env, "absolutePath", (path: string, ctx: typeof context) =>
			path === "~"
				? Promise.resolve({ ok: false as const, error: hostError })
				: absolute(path, ctx),
		);
		await assert.rejects(targetHome(env, context, undefined, {}), {
			code: "aborted",
			cause: hostError,
		});
		assert.equal(
			await resolveMachinePath(localMachine(env), "~draft.txt"),
			join(env.cwd, "~draft.txt"),
		);
		assert.equal(mocked.mock.calls.filter(({ arguments: [path] }) => path === "~").length, 1);
		assert.equal(
			await resolveMachinePath(
				{ ...localMachine(env), homeDir: join(env.cwd, "home") },
				"~/draft.txt",
			),
			join(env.cwd, "home", "draft.txt"),
		);
	});

	await test("spill deletes partially written files on failure and clears the signal for abort cleanup", async (t) => {
		const env = new Local(await temp(t));
		const output = join(env.cwd, "spill.txt");
		t.mock.method(env, "createTempFile", async () => ({ ok: true as const, value: output }));
		const remove = t.mock.method(env, "remove");
		const hostError = new FileError("unknown", "Aborted conversion, disk is full");
		const abort = new AbortController();
		const reason = new Error("stopped saving spill");
		const written = t.mock.method(env, "writeFile", async () => {
			await writeFile(output, "partial");
			return { ok: false as const, error: hostError };
		});
		await assert.rejects(spill(env, context, "payload", "fixture-"), {
			code: hostError.code,
			cause: hostError,
		});
		assert.deepEqual(await readdir(env.cwd), []);
		written.mock.mockImplementation(async () => {
			await writeFile(output, "partial");
			abort.abort(reason);
			throw reason;
		});
		await assert.rejects(spill(env, { abortSignal: abort.signal }, "payload", "fixture-"), {
			message: reason.message,
		});
		assert.equal(remove.mock.calls[1]?.arguments[2].abortSignal, undefined);
		assert.deepEqual(await readdir(env.cwd), []);
	});
});
