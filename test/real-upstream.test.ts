import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createBrowserTool } from "../extensions/agent-browser/lib/browser-tool.js";
import { loadConfig } from "../extensions/agent-browser/lib/config.js";
import { runAgentBrowser } from "../extensions/agent-browser/lib/process.js";
import { stopSharedHost } from "../extensions/agent-browser/lib/shared-browser.js";

const ENABLED = process.env.PI_AGENT_BROWSER_REAL_UPSTREAM === "1";

describe("real agent-browser upstream integration (opt-in)", { skip: !ENABLED }, () => {
	let server: Server;
	let baseUrl: string;
	let tempDir: string;
	const savedProfileRoot = process.env.PI_AGENT_BROWSER_PROFILE_ROOT;
	const savedMode = process.env.PI_AGENT_BROWSER_MODE;
	const savedGlobalCfg = process.env.PI_AGENT_BROWSER_GLOBAL_CONFIG;

	before(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "piab-real-upstream-"));
		process.env.PI_AGENT_BROWSER_PROFILE_ROOT = join(tempDir, "profiles");
		process.env.PI_AGENT_BROWSER_MODE = "shared";
		process.env.PI_AGENT_BROWSER_GLOBAL_CONFIG = join(tempDir, "no-config.json");

		server = createServer((req, res) => {
			if (req.url === "/alpha") {
				res.writeHead(200, { "content-type": "text/html" });
				res.end(
					`<!doctype html><title>Alpha</title><input id="box" type="text"><button id="go">Go</button>`,
				);
				return;
			}
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<!doctype html><title>Beta</title><h1>Beta Page</h1>`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		baseUrl = `http://127.0.0.1:${port}`;
	});

	after(async () => {
		// Clean up test-owned shared host & sessions.
		const cfg = loadConfig({ cwd: tempDir, isProjectTrusted: false });
		await stopSharedHost({ config: cfg.browser, profileOverride: "real-test", cwd: tempDir });
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tempDir, { recursive: true, force: true });
		if (savedProfileRoot === undefined) {
			delete process.env.PI_AGENT_BROWSER_PROFILE_ROOT;
		} else {
			process.env.PI_AGENT_BROWSER_PROFILE_ROOT = savedProfileRoot;
		}
		if (savedMode === undefined) {
			delete process.env.PI_AGENT_BROWSER_MODE;
		} else {
			process.env.PI_AGENT_BROWSER_MODE = savedMode;
		}
		if (savedGlobalCfg === undefined) {
			delete process.env.PI_AGENT_BROWSER_GLOBAL_CONFIG;
		} else {
			process.env.PI_AGENT_BROWSER_GLOBAL_CONFIG = savedGlobalCfg;
		}
	});

	function makeCtx(sessionId: string): ExtensionToolContext {
		return {
			cwd: tempDir,
			isProjectTrusted: () => false,
			sessionManager: { getSessionId: () => sessionId },
		} as unknown as ExtensionToolContext;
	}

	const pi = { events: { emit: () => undefined } } as unknown as Pick<ExtensionAPI, "events">;

	it("shares cookies/localStorage/IndexedDB across concurrent isolated agent tabs and persists across host restart", async () => {
		const runtime = { freshSessions: new Set<string>() };
		const tool = createBrowserTool(pi, runtime);
		const ctxA = makeCtx("real-agent-A");
		const ctxB = makeCtx("real-agent-B");

		// Agent A opens /alpha, fills "|", and sets cookie + localStorage + IndexedDB.
		const openA = await tool.execute(
			"r1",
			{ args: ["open", `${baseUrl}/alpha`], profile: "real-test" },
			undefined,
			undefined,
			ctxA,
		);
		assert.equal(
			openA.isError,
			false,
			openA.content[0]?.type === "text" ? openA.content[0].text : "",
		);

		const fillPipe = await tool.execute(
			"r2",
			{ args: ["fill", "#box", "|"], profile: "real-test" },
			undefined,
			undefined,
			ctxA,
		);
		assert.equal(fillPipe.isError, false);

		const writeAuth = await tool.execute(
			"r3",
			{
				args: ["eval", "--stdin"],
				profile: "real-test",
				stdin: `(async () => {
					document.cookie = 'pi_auth=alive; path=/; max-age=86400; SameSite=Lax';
					localStorage.setItem('pi_ls', 'ls_ok');
					await new Promise((res, rej) => {
						const r = indexedDB.open('pi_real_db', 1);
						r.onupgradeneeded = () => r.result.createObjectStore('kv');
						r.onsuccess = () => {
							const tx = r.result.transaction('kv', 'readwrite');
							tx.objectStore('kv').put('idb_ok', 'k');
							tx.oncomplete = () => { r.result.close(); res(); };
						};
						r.onerror = () => rej(r.error);
					});
					return document.querySelector('#box').value;
				})()`,
			},
			undefined,
			undefined,
			ctxA,
		);
		assert.equal(writeAuth.isError, false);
		assert.equal(
			(writeAuth.structuredContent as { data?: { result?: string } })?.data?.result,
			"|",
		);

		// Agent B opens /beta in ITS OWN tab — Agent A must STILL be on /alpha!
		const openB = await tool.execute(
			"r4",
			{ args: ["open", `${baseUrl}/beta`], profile: "real-test" },
			undefined,
			undefined,
			ctxB,
		);
		assert.equal(openB.isError, false);

		const urlA = await tool.execute(
			"r5",
			{ args: ["get", "url"], profile: "real-test" },
			undefined,
			undefined,
			ctxA,
		);
		assert.ok(urlA.content[0]?.type === "text" && urlA.content[0].text.includes("/alpha"));

		// Agent B navigates to /alpha and reads A's live auth + takes a native screenshot!
		await tool.execute(
			"r6",
			{ args: ["open", `${baseUrl}/alpha`], profile: "real-test" },
			undefined,
			undefined,
			ctxB,
		);
		const readB = await tool.execute(
			"r7",
			{
				args: ["eval", "--stdin"],
				profile: "real-test",
				stdin: `JSON.stringify({ cookie: document.cookie, ls: localStorage.getItem('pi_ls') })`,
			},
			undefined,
			undefined,
			ctxB,
		);
		assert.ok(
			readB.content[0]?.type === "text" &&
				readB.content[0].text.includes("pi_auth=alive") &&
				readB.content[0].text.includes("ls_ok"),
		);

		const shot = await tool.execute(
			"r8",
			{ args: ["screenshot"], profile: "real-test" },
			undefined,
			undefined,
			ctxB,
		);
		assert.equal(shot.isError, false);
		assert.ok(shot.content.some((b) => b.type === "image"));

		// Fresh session must be completely clean/unauthenticated.
		const fresh = await tool.execute(
			"r9",
			{
				args: ["batch", "--bail"],
				stdin: JSON.stringify([
					["open", `${baseUrl}/alpha`],
					["eval", "document.cookie + '|' + localStorage.getItem('pi_ls')"],
				]),
				sessionMode: "fresh",
			},
			undefined,
			undefined,
			ctxB,
		);
		assert.equal(fresh.isError, false);
		assert.ok(
			fresh.content[0]?.type === "text" && !fresh.content[0].text.includes("pi_auth=alive"),
		);
		await Promise.all(
			[...runtime.freshSessions].map((freshSession) =>
				runAgentBrowser({
					args: ["--session", freshSession, "close"],
					cwd: tempDir,
				}),
			),
		);
		runtime.freshSessions.clear();

		// Close A & B, gracefully restart shared host, and verify C still has all 3 auth stores persisted
		// with navigator.webdriver === false!
		await tool.execute(
			"r10",
			{ args: ["close"], profile: "real-test" },
			undefined,
			undefined,
			ctxA,
		);
		await tool.execute(
			"r11",
			{ args: ["close"], profile: "real-test" },
			undefined,
			undefined,
			ctxB,
		);
		const cfg = loadConfig({ cwd: tempDir, isProjectTrusted: false });
		await stopSharedHost({ config: cfg.browser, profileOverride: "real-test", cwd: tempDir });

		const ctxC = makeCtx("real-agent-C");
		await tool.execute(
			"r12",
			{ args: ["open", `${baseUrl}/alpha`], profile: "real-test" },
			undefined,
			undefined,
			ctxC,
		);
		const readC = await tool.execute(
			"r13",
			{
				args: ["eval", "--stdin"],
				profile: "real-test",
				stdin: `(async () => {
					const idb = await new Promise((res, rej) => {
						const r = indexedDB.open('pi_real_db', 1);
						r.onsuccess = () => {
							const tx = r.result.transaction('kv', 'readonly');
							const g = tx.objectStore('kv').get('k');
							g.onsuccess = () => { r.result.close(); res(g.result); };
						};
						r.onerror = () => rej(r.error);
					});
					return JSON.stringify({ cookie: document.cookie, ls: localStorage.getItem('pi_ls'), idb, webdriver: navigator.webdriver });
				})()`,
			},
			undefined,
			undefined,
			ctxC,
		);
		assert.equal(readC.isError, false);
		const cText = readC.content[0]?.type === "text" ? readC.content[0].text : "";
		const outer = JSON.parse(cText) as { result?: string };
		const inner = JSON.parse(outer.result ?? "{}") as {
			cookie?: string;
			ls?: string;
			idb?: string;
			webdriver?: boolean;
		};
		assert.ok(
			inner.cookie?.includes("pi_auth=alive") &&
				inner.ls === "ls_ok" &&
				inner.idb === "idb_ok" &&
				inner.webdriver === false,
			`Expected persisted auth + webdriver=false, got: ${cText}`,
		);

		// Simulate unexpected daemon exit behind the wrapper's back: follow-up call must
		// reuse the pinned tab via the live host without growing the live CDP page count,
		// and still read shared cookies. Query Chromium's /json/list directly to avoid host daemon cache lag.
		const listLiveHostPages = async (): Promise<
			Array<{ readonly id: string; readonly url: string }>
		> => {
			const portText = readFileSync(
				join(tempDir, "profiles", "profiles", "real-test", "DevToolsActivePort"),
				"utf8",
			);
			const port = Number.parseInt(portText.split(/\r?\n/u)[0] ?? "", 10);
			const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
			const targets = (await resp.json()) as Array<{ id: string; type: string; url: string }>;
			return targets.filter((t) => t.type === "page").map((t) => ({ id: t.id, url: t.url }));
		};
		const pagesBeforeCrash = await listLiveHostPages();
		const oldTarget = pagesBeforeCrash.find((p) => p.url.includes("/alpha"));
		assert.ok(oldTarget, "expected live /alpha page target before simulated daemon exit");
		const cSession = (readC.details as { session?: string } | undefined)?.session;
		assert.ok(cSession, "expected resolved session name on details");
		await runAgentBrowser({
			args: ["--session", cSession, "close"],
			cwd: tempDir,
		});
		const reopenC = await tool.execute(
			"r13b",
			{ args: ["get", "url"], profile: "real-test" },
			undefined,
			undefined,
			ctxC,
		);
		assert.equal(reopenC.isError, false);
		const pagesAfterRecover = await listLiveHostPages();
		assert.ok(
			pagesAfterRecover.some((p) => p.id === oldTarget.id && p.url === oldTarget.url),
			`reattach must preserve target ${oldTarget.id}`,
		);
		assert.equal(
			pagesAfterRecover.length,
			pagesBeforeCrash.length,
			`reattach must not grow live host page count (${pagesBeforeCrash.length} -> ${pagesAfterRecover.length})`,
		);
		const cookieAfterRecover = await tool.execute(
			"r13c",
			{ args: ["eval", "document.cookie"], profile: "real-test" },
			undefined,
			undefined,
			ctxC,
		);
		assert.equal(cookieAfterRecover.isError, false);
		assert.ok(
			cookieAfterRecover.content[0]?.type === "text" &&
				cookieAfterRecover.content[0].text.includes("pi_auth=alive"),
			"recovered session must still be attached to the authenticated shared host",
		);
		await tool.execute(
			"r14",
			{ args: ["close"], profile: "real-test" },
			undefined,
			undefined,
			ctxC,
		);
	});
});
