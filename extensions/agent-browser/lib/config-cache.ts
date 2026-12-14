import { statSync } from "node:fs";

const MAX_CONFIG_CACHE_ENTRIES = 32;

function statConfigFileSignature(filePath: string): string | undefined {
	try {
		const stat = statSync(filePath, { bigint: true });
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return "missing";
		}
		return undefined;
	}
}

export function buildConfigCacheKey(
	candidatePaths: readonly string[],
	envMode: string | undefined,
): string | undefined {
	const parts: string[] = [envMode ?? ""];
	for (const filePath of candidatePaths) {
		const sig = statConfigFileSignature(filePath);
		if (sig === undefined) {
			return undefined;
		}
		parts.push(`${filePath}=${sig}`);
	}
	return parts.join("\0");
}

export interface ConfigCache<T> {
	readonly get: (key: string) => T | undefined;
	readonly set: (key: string, value: T) => void;
	readonly clear: () => void;
}

export function createConfigCache<T>(): ConfigCache<T> {
	const entries = new Map<string, T>();
	return {
		get(key: string): T | undefined {
			return entries.get(key);
		},
		set(key: string, value: T): void {
			if (entries.size >= MAX_CONFIG_CACHE_ENTRIES && !entries.has(key)) {
				const oldestKey = entries.keys().next().value;
				if (oldestKey !== undefined) {
					entries.delete(oldestKey);
				}
			}
			entries.set(key, value);
		},
		clear(): void {
			entries.clear();
		},
	};
}
