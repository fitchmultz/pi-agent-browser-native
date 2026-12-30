import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe as nodeDescribe, it as nodeIt } from "node:test";
import { createBrowserTool } from "../../extensions/agent-browser/lib/browser-tool.js";
import { initRuntime } from "../../extensions/agent-browser/lib/managed-sessions.js";
import { loadConfig } from "../../extensions/agent-browser/lib/config.js";
import { runAgentBrowser } from "../../extensions/agent-browser/lib/process.js";
import { stopSharedHost } from "../../extensions/agent-browser/lib/shared-browser.js";
import {
	closeServer,
	createIsolatedTestEnv,
	createTestEventsPi,
	createTestToolContext,
	expectRecord,
	getFirstText,
	isRecord,
	listenOnLoopback,
} from "../helpers.js";

const ENABLED = process.env.PI_AGENT_BROWSER_REAL_UPSTREAM === "1";

async function listLiveHostPages(
	tempDir: string,
): Promise<Array<{ readonly id: string; readonly url: string }>> {
	const portText = readFileSync(
		join(tempDir, "profiles", "profiles", "real-test", "DevToolsActivePort"),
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
			entry.type === "page" &&
			typeof entry.id === "string" &&
			typeof entry.url === "string"
		) {
			pages.push({ id: entry.id, url: entry.url });
		}
	}
	return pages;
}

nodeDescribe("real agent-browser upstream integration (opt-in)", { skip: !ENABLED }, () => {
	let server: Server | undefined;
	let baseUrl = "";
	let tempDir: string | undefined;
	let env: NodeJS.ProcessEnv | undefined;
	const runtime = initRuntime({});
	const sessions = new Set<string>();

	function trackSession(session: string | undefined): void {
		if (session !== undefined) {
			sessions.add(session);
		}
	}

	before(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pa-"));
		env = createIsolatedTestEnv({
			PI_AGENT_BROWSER_PROFILE_ROOT: join(tempDir, "profiles"),
			PI_AGENT_BROWSER_MODE: "shared",
			PI_AGENT_BROWSER_GLOBAL_CONFIG: join(tempDir, "no-config.json"),
			AGENT_BROWSER_SOCKET_DIR: tempDir,
			...(process.platform === "darwin" ? { AGENT_BROWSER_ARGS: "--use-mock-keychain" } : {}),
		});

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
		const port = await listenOnLoopback(server);
		baseUrl = `http://127.0.0.1:${port}`;
	});

	after(async () => {
		// Clean up test-owned shared host & sessions.
		const workDir = tempDir;
		const runEnv = env;
		try {
			if (workDir !== undefined && runEnv !== undefined) {
				const cfg = loadConfig({ cwd: workDir, isProjectTrusted: false, env: runEnv });
				await stopSharedHost({
					config: cfg.browser,
					profileOverride: "real-test",
					cwd: workDir,
					env: runEnv,
				});
			}
		} finally {
			try {
				if (workDir !== undefined && runEnv !== undefined) {
					const uniqueSessions = new Set([...sessions, ...runtime.activeFreshSessions.values()]);
					await Promise.allSettled(
						[...uniqueSessions].map((session) =>
							runAgentBrowser({ args: ["--session", session, "close"], cwd: workDir, env: runEnv }),
						),
					);
				}
			} finally {
				try {
					if (server !== undefined) {
						await closeServer(server);
					}
				} finally {
					if (workDir !== undefined) {
						rmSync(workDir, { recursive: true, force: true });
					}
				}
			}
		}
	});

	nodeIt(
		"shares cookies/localStorage/IndexedDB across concurrent isolated agent tabs and persists across host restart",
		async () => {
			assert.ok(tempDir !== undefined && env !== undefined, "before() did not initialize fixture");
			const workDir = tempDir;
			const testEnv = env;
			const tool = createBrowserTool(createTestEventsPi(), runtime, { env: testEnv });
			const ctxA = await createTestToolContext(workDir, "real-agent-A");
			const ctxB = await createTestToolContext(workDir, "real-agent-B");

			// Agent A opens /alpha, fills "|", and sets cookie + localStorage + IndexedDB.
			const openA = await tool.execute(
				"r1",
				{ args: ["open", `${baseUrl}/alpha`], profile: "real-test" },
				undefined,
				undefined,
				ctxA,
			);
			trackSession(openA.details.session);
			assert.equal(openA.isError, false, getFirstText(openA.content));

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
				})()`,
				},
				undefined,
				undefined,
				ctxA,
			);
			assert.equal(writeAuth.isError, false);
			const writeData = expectRecord(
				expectRecord(writeAuth.structuredContent, "structuredContent").data,
				"writeAuth data",
			);
			assert.equal(writeData.result, "|");

			// Agent B opens /beta in ITS OWN tab — Agent A must STILL be on /alpha!
			const openB = await tool.execute(
				"r4",
				{ args: ["open", `${baseUrl}/beta`], profile: "real-test" },
				undefined,
				undefined,
				ctxB,
			);
			trackSession(openB.details.session);
			assert.equal(openB.isError, false);

			const urlA = await tool.execute(
				"r5",
				{ args: ["get", "url"], profile: "real-test" },
				undefined,
				undefined,
				ctxA,
			);
			assert.ok(getFirstText(urlA.content).includes("/alpha"));

			// Agent B navigates to /alpha and reads A's live auth + takes a native screenshot!
			const navB = await tool.execute(
				"r6",
				{ args: ["open", `${baseUrl}/alpha`], profile: "real-test" },
				undefined,
				undefined,
				ctxB,
			);
			assert.equal(navB.isError, false, getFirstText(navB.content));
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
			const bText = getFirstText(readB.content);
			assert.ok(bText.includes("pi_auth=alive"));
			assert.ok(bText.includes("ls_ok"));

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
			assert.ok(!getFirstText(fresh.content).includes("pi_auth=alive"));
			await Promise.all(
				[...runtime.activeFreshSessions.values()].map((freshSession) =>
					runAgentBrowser({
						args: ["--session", freshSession, "close"],
						cwd: workDir,
						env: testEnv,
					}),
				),
			);
			runtime.activeFreshSessions.clear();

			// Close A & B, restart shared host, and verify C still has all 3 auth stores persisted!
			const closeA = await tool.execute(
				"r10",
				{ args: ["close"], profile: "real-test" },
				undefined,
				undefined,
				ctxA,
			);
			assert.equal(closeA.isError, false, getFirstText(closeA.content));
			const closeB = await tool.execute(
				"r11",
				{ args: ["close"], profile: "real-test" },
				undefined,
				undefined,
				ctxB,
			);
			assert.equal(closeB.isError, false, getFirstText(closeB.content));
			const cfg = loadConfig({ cwd: workDir, isProjectTrusted: false, env: testEnv });
			await stopSharedHost({
				config: cfg.browser,
				profileOverride: "real-test",
				cwd: workDir,
				env: testEnv,
			});

			const ctxC = await createTestToolContext(workDir, "real-agent-C");
			const openC = await tool.execute(
				"r12",
				{ args: ["open", `${baseUrl}/alpha`], profile: "real-test" },
				undefined,
				undefined,
				ctxC,
			);
			trackSession(openC.details.session);
			assert.equal(openC.isError, false, getFirstText(openC.content));
			const readC = await tool.execute(
				"r13",
				{
					args: ["eval", "--stdin"],
					profile: "real-test",
					stdin: `(async () => {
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
					return JSON.stringify({ cookie: document.cookie, ls: localStorage.getItem('pi_ls'), idb, webdriver: navigator.webdriver });
				})()`,
				},
				undefined,
				undefined,
				ctxC,
			);
			assert.equal(readC.isError, false, getFirstText(readC.content));
			const cText = getFirstText(readC.content);
			const outer = expectRecord(JSON.parse(cText), "readC response");
			const inner = expectRecord(
				JSON.parse(typeof outer.result === "string" ? outer.result : "{}"),
				"readC inner payload",
			);
			assert.ok(
				typeof inner.cookie === "string" &&
					inner.cookie.includes("pi_auth=alive") &&
					inner.ls === "ls_ok" &&
					inner.idb === "idb_ok" &&
					inner.webdriver === false,
				`Expected persisted auth + webdriver=false, got: ${cText}`,
			);

			// Simulate unexpected daemon exit behind the wrapper's back: follow-up call must
			// reuse the pinned tab via the live host without growing the live CDP page count,
			// and still read shared cookies. Query Chromium's /json/list directly to avoid host daemon cache lag.
			const pagesBeforeCrash = await listLiveHostPages(workDir);
			const oldTarget = pagesBeforeCrash.find((p) => p.url.includes("/alpha"));
			assert.ok(oldTarget, "expected live /alpha page target before simulated daemon exit");
			const cSession = readC.details.session;
			assert.ok(
				cSession !== undefined && cSession.length > 0,
				"expected resolved session name on details",
			);
			await runAgentBrowser({
				args: ["--session", cSession, "close"],
				cwd: workDir,
				env: testEnv,
			});
			const reopenC = await tool.execute(
				"r13b",
				{ args: ["get", "url"], profile: "real-test" },
				undefined,
				undefined,
				ctxC,
			);
			assert.equal(reopenC.isError, false);
			const pagesAfterRecover = await listLiveHostPages(workDir);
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
				getFirstText(cookieAfterRecover.content).includes("pi_auth=alive"),
				"recovered session must still be attached to the authenticated shared host",
			);
			const closeC = await tool.execute(
				"r14",
				{ args: ["close"], profile: "real-test" },
				undefined,
				undefined,
				ctxC,
			);
			assert.equal(closeC.isError, false, getFirstText(closeC.content));
		},
	);
});
