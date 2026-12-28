import { readFileSync } from "node:fs";
import { join } from "node:path";
import { browserTiming } from "./browser-timing.js";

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

export async function verifyBrowserEndpoint(
	endpoint: BrowserEndpoint,
): Promise<"match" | "mismatch" | "inconclusive"> {
	try {
		const response = await fetch(`http://127.0.0.1:${endpoint.port}/json/version`, {
			redirect: "error",
			signal: AbortSignal.timeout(browserTiming.cdpProbeMs),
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
		return isCdpConnectionRefused(error) ? "mismatch" : "inconclusive";
	}
}
