import { addAbortListener } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { browserTiming, CDP_CLOSE_TIMEOUT_MS } from "./browser-timing.js";

export interface BrowserEndpoint {
	readonly port: number;
	readonly browserId: string;
}

export function parseBrowserEndpoint(
	port: unknown,
	browserId: unknown,
): BrowserEndpoint | undefined {
	return typeof port === "number" &&
		Number.isInteger(port) &&
		port > 0 &&
		port <= 65_535 &&
		typeof browserId === "string" &&
		/^\/devtools\/browser\/[\w-]+$/u.test(browserId)
		? { port, browserId }
		: undefined;
}

export function readBrowserEndpointFile(profileDir: string): BrowserEndpoint | undefined {
	const [port, browserId] = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8")
		.trim()
		.split(/\r?\n/u);
	return port !== undefined && /^\d+$/u.test(port)
		? parseBrowserEndpoint(Number(port), browserId)
		: undefined;
}

export function readBrowserEndpoint(profileDir: string): BrowserEndpoint | undefined {
	try {
		return readBrowserEndpointFile(profileDir);
	} catch {
		return undefined;
	}
}

export function browserWebSocketUrl(endpoint: BrowserEndpoint): string {
	return `ws://127.0.0.1:${endpoint.port}${endpoint.browserId}`;
}

export function isCdpConnectionRefused(error: unknown): boolean {
	const cause: unknown = error instanceof Error ? error.cause : undefined;
	return (
		typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ECONNREFUSED"
	);
}

function readProbedBrowserId(info: unknown, port: number): string | undefined {
	if (
		typeof info !== "object" ||
		info === null ||
		!("webSocketDebuggerUrl" in info) ||
		typeof info.webSocketDebuggerUrl !== "string"
	) {
		return undefined;
	}
	const url = URL.parse(info.webSocketDebuggerUrl);
	const actual = parseBrowserEndpoint(port, url?.pathname);
	return actual !== undefined && url?.href === browserWebSocketUrl(actual)
		? actual.browserId
		: undefined;
}

export function cdpProbeSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(browserTiming.cdpProbeMs);
	return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

export async function verifyBrowserEndpoint(
	endpoint: BrowserEndpoint,
	signal?: AbortSignal,
): Promise<"match" | "mismatch" | "inconclusive"> {
	signal?.throwIfAborted();
	try {
		const response = await fetch(`http://127.0.0.1:${endpoint.port}/json/version`, {
			redirect: "error",
			signal: cdpProbeSignal(signal),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return "inconclusive";
		}
		const browserId = readProbedBrowserId(await response.json(), endpoint.port);
		if (browserId === undefined) {
			return "inconclusive";
		}
		return browserId === endpoint.browserId ? "match" : "mismatch";
	} catch (error) {
		signal?.throwIfAborted();
		return isCdpConnectionRefused(error) ? "mismatch" : "inconclusive";
	}
}

/**
 * Gracefully shut down the recorded CDP browser so Chromium flushes profile data.
 */
export async function closeHostViaCdp(
	endpoint: BrowserEndpoint,
	signal?: AbortSignal,
): Promise<boolean> {
	signal?.throwIfAborted();
	if ((await verifyBrowserEndpoint(endpoint, signal)) !== "match") {
		return false;
	}
	const { WebSocket } = await import("ws");
	signal?.throwIfAborted();
	const timeout = AbortSignal.timeout(CDP_CLOSE_TIMEOUT_MS);
	const closeSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
	const ws = new WebSocket(browserWebSocketUrl(endpoint));
	const { promise, resolve } = Promise.withResolvers<undefined>();
	let sent = false;
	const sendClose = (): void => {
		ws.send('{"id":1,"method":"Browser.close"}');
		sent = true;
	};
	const ignoreError = (): void => {
		// A failed socket emits close too, including when terminated during its handshake.
	};
	ws.once("open", sendClose);
	ws.once("close", () => resolve(undefined));
	ws.on("error", ignoreError);
	// close() would wait for the peer's WebSocket handshake after the deadline.
	using _abort = addAbortListener(closeSignal, () => ws.terminate());
	try {
		await promise;
		if (closeSignal.aborted && closeSignal.reason !== timeout.reason) {
			closeSignal.throwIfAborted();
		}
		return sent;
	} finally {
		ws.off("open", sendClose);
		ws.off("error", ignoreError);
	}
}
