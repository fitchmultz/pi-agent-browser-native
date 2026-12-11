import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface BrowserEndpoint {
	readonly port: number;
	readonly browserId: string;
}

export const CDP_PROBE_TIMEOUT_MS = 1_000;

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

export function readBrowserEndpoint(profileDir: string): BrowserEndpoint | undefined {
	try {
		const [port, browserId] = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8")
			.trim()
			.split(/\r?\n/u);
		return port !== undefined && /^\d+$/u.test(port)
			? parseBrowserEndpoint(Number(port), browserId)
			: undefined;
	} catch {
		return undefined;
	}
}

export function browserWebSocketUrl(endpoint: BrowserEndpoint): string {
	return `ws://127.0.0.1:${endpoint.port}${endpoint.browserId}`;
}

export async function verifyBrowserEndpoint(endpoint: BrowserEndpoint): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${endpoint.port}/json/version`, {
			redirect: "error",
			signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return false;
		}
		const info: unknown = await response.json();
		if (
			typeof info !== "object" ||
			info === null ||
			!("webSocketDebuggerUrl" in info) ||
			typeof info.webSocketDebuggerUrl !== "string"
		) {
			return false;
		}
		const url = new URL(info.webSocketDebuggerUrl);
		return url.href === browserWebSocketUrl(endpoint);
	} catch {
		return false;
	}
}
