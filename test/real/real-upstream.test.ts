import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { isRecord } from "../../src/portable/schemas.js";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { initRuntime } from "../../extensions/agent-browser/lib/managed-sessions.js";
import { loadConfig } from "../../extensions/agent-browser/lib/config.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import { stopSharedHost } from "../../extensions/agent-browser/lib/shared-profile-host.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	listenOnLoopback,
} from "../helpers.js";

const profile = "real-test";

async function listLiveHostPages(
	tempDir: string,
): Promise<Array<{ readonly id: string; readonly url: string }>> {
	const portText = readFileSync(
		join(tempDir, "profiles", "profiles", profile, "DevToolsActivePort"),
		"utf8",
	);
	const port = Number.parseInt(portText.split(/\r?\n/u)[0] ?? "", 10);
	assert.ok(
		Number.isInteger(port) && port > 0 && port <= 65_535,
		`Invalid DevToolsActivePort value: ${portText.trim()}`,
	);
	const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
		signal: AbortSignal.timeout(5_000),
	});
	assert.ok(resp.ok, `Expected HTTP 2xx from /json/list, got ${resp.status}`);
	const rawTargets: unknown = await resp.json();
	assert.ok(Array.isArray(rawTargets), "expected /json/list array");
	const pages: Array<{ readonly id: string; readonly url: string }> = [];
	for (const entry of rawTargets) {
		if (
			isRecord(entry) &&
			entry["type"] === "page" &&
			typeof entry["id"] === "string" &&
			typeof entry["url"] === "string"
		) {
			pages.push({ id: entry["id"], url: entry["url"] });
		}
	}
	return pages;
}

const writeStorage = `(async () => {
	document.cookie = 'pi_auth=alive; path=/; max-age=86400; SameSite=Lax';
	localStorage.setItem('pi_ls', 'ls_ok');
	await new Promise((res, rej) => {
		const r = indexedDB.open('pi_real_db', 1);
		r.onupgradeneeded = () => r.result.createObjectStore('kv');
		r.onblocked = () => rej(new Error('indexedDB open blocked'));
		r.onsuccess = () => {
			const tx = r.result.transaction('kv', 'readwrite');
			tx.objectStore('kv').put('idb_ok', 'k');
			tx.oncomplete = () => { r.result.close(); res(); };
			tx.onerror = () => { r.result.close(); rej(tx.error ?? new Error('indexedDB tx error')); };
			tx.onabort = () => { r.result.close(); rej(tx.error ?? new Error('indexedDB tx aborted')); };
		};
		r.onerror = () => rej(r.error ?? new Error('indexedDB open error'));
	});
	return document.querySelector('#box').value;
})()`;

const readStorage = `(async () => {
	const idb = await new Promise((res, rej) => {
		const r = indexedDB.open('pi_real_db', 1);
		r.onblocked = () => rej(new Error('indexedDB open blocked'));
		r.onsuccess = () => {
			const tx = r.result.transaction('kv', 'readonly');
			const g = tx.objectStore('kv').get('k');
			g.onsuccess = () => { r.result.close(); res(g.result); };
			g.onerror = () => { r.result.close(); rej(g.error ?? new Error('indexedDB get error')); };
			tx.onerror = () => { r.result.close(); rej(tx.error ?? new Error('indexedDB tx error')); };
			tx.onabort = () => { r.result.close(); rej(tx.error ?? new Error('indexedDB tx aborted')); };
		};
		r.onerror = () => rej(r.error ?? new Error('indexedDB open error'));
	});
	return { signedIn: document.cookie.includes("pi_auth=alive"), ls: localStorage.getItem('pi_ls'), idb, webdriver: navigator.webdriver };
})()`;

await it("isolates tabs and fresh sessions, persists storage, and recovers the same tab after daemon exit", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "pa-"));
	const cwd = dir.path;
	const env = createIsolatedTestEnv({
		PI_AGENT_BROWSER_PROFILE_ROOT: join(cwd, "profiles"),
		PI_AGENT_BROWSER_MODE: "shared",
		PI_AGENT_BROWSER_GLOBAL_CONFIG: join(cwd, "no-config.json"),
		AGENT_BROWSER_SOCKET_DIR: cwd,
		...(process.platform === "darwin" ? { AGENT_BROWSER_ARGS: "--use-mock-keychain" } : {}),
	});
	const runtime = initRuntime({});
	const tool = createBrowserTool(createTestEventsPi(), runtime, { env });
	const sessions = new Set<string>();
	const stopHost = () =>
		stopSharedHost({
			config: loadConfig({ cwd, isProjectTrusted: false, env }).browser,
			profileOverride: profile,
			cwd,
			env,
		});
	const disconnect = (session: string) =>
		runAgentBrowser({ args: ["--session", session, "close"], cwd, env });

	async function agent(name: string) {
		const ctx = await createTestToolContext(cwd, name);
		return async (args: string[], stdin?: string, fresh = false) => {
			const result = await tool.execute(
				`${name}:${args.join(" ")}`,
				{
					args,
					...(stdin === undefined ? {} : { stdin }),
					...(fresh ? { sessionMode: "fresh" as const } : { profile }),
				},
				undefined,
				undefined,
				ctx,
			);
			const session = result.details.session;
			if (session !== undefined) {
				sessions.add(session);
			}
			assert.equal(result.isError, false, getFirstText(result.content));
			return result;
		};
	}
	const evaluate = async (run: Awaited<ReturnType<typeof agent>>, script: string) => {
		const result = await run(["eval", "--stdin"], script);
		return expectRecord(expectRecord(result.structuredContent)["data"])["result"];
	};

	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end('<!doctype html><input id="box">');
	});
	const port = await listenOnLoopback(server);
	const alpha = `http://127.0.0.1:${port}/alpha`;
	try {
		const a = await agent("real-agent-A");
		const b = await agent("real-agent-B");
		await a(["open", alpha]);
		await a(["fill", "#box", "|"]);
		assert.equal(await evaluate(a, writeStorage), "|");
		await b(["open", `http://127.0.0.1:${port}/beta`]);
		assert.ok(getFirstText((await a(["get", "url"])).content).includes(alpha));
		await b(["open", alpha]);
		const stored = { signedIn: true, ls: "ls_ok", idb: "idb_ok", webdriver: false };
		assert.deepEqual(await evaluate(b, readStorage), stored);
		assert.ok((await b(["screenshot"])).content.some((block) => block.type === "image"));

		const fresh = await b(
			["batch", "--bail"],
			JSON.stringify([
				["open", alpha],
				["eval", "document.cookie + '|' + localStorage.getItem('pi_ls')"],
			]),
			true,
		);
		assert.match(getFirstText(fresh.content), /"\|null"/u);
		await b(["close"], undefined, true);
		await a(["close"]);
		await b(["close"]);
		await stopHost();

		const c = await agent("real-agent-C");
		const opened = await c(["open", alpha]);
		assert.deepEqual(await evaluate(c, readStorage), stored);
		const session = opened.details.session;
		assert.ok(session !== undefined && session.length > 0);
		// Observe Chromium directly: the disconnected daemon can have stale tab state.
		const before = await listLiveHostPages(cwd);
		const target = before.find((page) => page.url === alpha);
		assert.ok(target);
		const closed = await disconnect(session);
		assert.equal(closed.exitCode, 0, closed.stderr);
		assert.ok(getFirstText((await c(["get", "url"])).content).includes(alpha));
		const after = await listLiveHostPages(cwd);
		assert.equal(after.length, before.length);
		assert.ok(after.some((page) => page.id === target.id && page.url === alpha));
		assert.equal(await evaluate(c, "document.cookie.includes('pi_auth=alive')"), true);
		await c(["close"]);
	} finally {
		try {
			await stopHost();
		} finally {
			await Promise.allSettled(
				[...new Set([...sessions, ...runtime.activeFreshSessions.values()])].map(disconnect),
			);
			await closeServer(server);
		}
	}
});
