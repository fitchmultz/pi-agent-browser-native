import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { resolveWindowsAgentBrowser } from "../../scripts/windows-paths.mjs";

function writeWindowsExe(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const buffer = Buffer.alloc(256);
	buffer.writeUInt16LE(0x5a4d, 0);
	buffer.writeUInt32LE(64, 60);
	buffer.writeUInt32LE(0x00004550, 64);
	buffer.writeUInt16LE(0x8664, 68);
	buffer.writeUInt16LE(1, 70);
	buffer.writeUInt16LE(96, 84);
	buffer.writeUInt16LE(0x0002, 86);
	buffer.writeUInt16LE(0x10b, 88);
	writeFileSync(path, buffer);
}

nodeDescribe("Windows agent-browser resolution", () => {
	nodeIt("follows a pnpm cmd shim target to its package root", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-pnpm-shim-"));
		const shimDir = join(dir.path, "pnpm");
		mkdirSync(shimDir);
		writeFileSync(
			join(shimDir, "agent-browser.cmd"),
			'@"%dp0%\\..\\store\\agent-browser@1\\node_modules\\agent-browser\\bin\\agent-browser.js" %*\r\n',
		);
		const executable = join(
			dir.path,
			"store",
			"agent-browser@1",
			"node_modules",
			"agent-browser",
			"bin",
			"agent-browser-win32-x64.exe",
		);
		writeWindowsExe(executable);
		assert.equal(resolveWindowsAgentBrowser({ PATH: shimDir }, "x64"), realpathSync(executable));
	});

	nodeIt("resolves the hoisted native package beside a pnpm store package", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-pnpm-hoisted-"));
		const shimDir = join(dir.path, "pnpm");
		mkdirSync(shimDir);
		writeFileSync(
			join(shimDir, "agent-browser.cmd"),
			'@"%~dp0\\..\\store\\agent-browser@1\\node_modules\\agent-browser\\bin\\agent-browser.js" %*\r\n',
		);
		const packageRoot = join(dir.path, "store", "agent-browser@1", "node_modules", "agent-browser");
		mkdirSync(join(packageRoot, "bin"), { recursive: true });
		const executable = join(
			dir.path,
			"store",
			"agent-browser@1",
			"node_modules",
			"@agent-browser",
			"cli-win32-x64-msvc",
			"bin",
			"agent-browser.exe",
		);
		writeWindowsExe(executable);
		assert.equal(resolveWindowsAgentBrowser({ PATH: shimDir }, "x64"), realpathSync(executable));
	});

	nodeIt("preserves quoted absolute shim paths containing spaces", () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-pnpm-spaces-"));
		const shimDir = join(dir.path, "pnpm bin");
		mkdirSync(shimDir);
		const packageRoot = join(dir.path, "store root", "Jane Doe", "node_modules", "agent-browser");
		const target = join(packageRoot, "bin", "agent-browser.js").replaceAll("/", "\\");
		writeFileSync(join(shimDir, "agent-browser.cmd"), `@"${target}" %*\r\n`);
		const executable = join(packageRoot, "bin", "agent-browser-win32-x64.exe");
		writeWindowsExe(executable);
		assert.equal(resolveWindowsAgentBrowser({ PATH: shimDir }, "x64"), realpathSync(executable));
	});
});
