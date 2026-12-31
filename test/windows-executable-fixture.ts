import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function peHeader(): Buffer {
	const bytes = Buffer.alloc(256);
	bytes.writeUInt16LE(0x5a4d, 0);
	bytes.writeUInt32LE(64, 60);
	bytes.writeUInt32LE(0x00004550, 64);
	bytes.writeUInt16LE(0x8664, 68);
	bytes.writeUInt16LE(1, 70);
	bytes.writeUInt16LE(112, 84);
	bytes.writeUInt16LE(0x0002, 86);
	bytes.writeUInt16LE(0x20b, 88);
	return bytes;
}

export function writeWindowsExecutable(path: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, peHeader());
	return path;
}
