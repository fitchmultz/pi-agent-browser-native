import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	absolutePathDirectories,
	detectWindowsBrowser,
	isWindowsExecutable,
	resolveWindowsAgentBrowser,
} from "../../scripts/windows-paths.mjs";

interface PeFixtureOptions {
	readonly size?: number;
	readonly sectionCount?: number;
	readonly optionalSize?: number;
	readonly characteristics?: number;
	readonly magic?: number;
	readonly peOffset?: number;
}

function writeWindowsExe(path: string, options: PeFixtureOptions = {}): void {
	mkdirSync(dirname(path), { recursive: true });
	const size = options.size ?? 256;
	const peOffset = options.peOffset ?? 64;
	const buffer = Buffer.alloc(size);
	if (size >= 64) {
		buffer.writeUInt16LE(0x5a4d, 0);
		buffer.writeUInt32LE(peOffset, 60);
	}
	if (peOffset + 26 <= size) {
		buffer.writeUInt32LE(0x00004550, peOffset);
		buffer.writeUInt16LE(0x8664, peOffset + 4);
		buffer.writeUInt16LE(options.sectionCount ?? 1, peOffset + 6);
		buffer.writeUInt16LE(options.optionalSize ?? 112, peOffset + 20);
		buffer.writeUInt16LE(options.characteristics ?? 0x0002, peOffset + 22);
		buffer.writeUInt16LE(options.magic ?? 0x20b, peOffset + 24);
	}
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

	nodeIt(
		"prefers sibling node_modules/agent-browser before scanning agent-browser.cmd and supports arm64 fallback",
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-win-sibling-"));
			const shimDir = join(dir.path, "npm");
			mkdirSync(shimDir);
			const otherRoot = join(dir.path, "other", "node_modules", "agent-browser");
			const otherExe = join(otherRoot, "bin", "agent-browser-win32-x64.exe");
			writeWindowsExe(otherExe);
			writeFileSync(
				join(shimDir, "agent-browser.cmd"),
				`@"${join(otherRoot, "bin", "agent-browser.js")}" %*\r\n`,
			);
			const siblingExe = join(
				shimDir,
				"node_modules",
				"agent-browser",
				"bin",
				"agent-browser-win32-x64.exe",
			);
			writeWindowsExe(siblingExe);
			assert.equal(resolveWindowsAgentBrowser({ PATH: shimDir }, "x64"), realpathSync(siblingExe));
			// arm64 falls back to x64 when no arm64 native binary is present.
			assert.equal(
				resolveWindowsAgentBrowser({ PATH: shimDir }, "arm64"),
				realpathSync(siblingExe),
			);
		},
	);

	nodeIt(
		"strips matching surrounding quotes on overrides and resolves case-insensitive ProgramFiles",
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-win-env-"));
			const abExe = join(dir.path, "agent-browser.exe");
			writeWindowsExe(abExe);
			assert.equal(
				resolveWindowsAgentBrowser({ PI_AGENT_BROWSER_BIN: `"${abExe}"`, PATH: "" }, "x64"),
				abExe,
			);
			assert.equal(
				resolveWindowsAgentBrowser({ PI_AGENT_BROWSER_BIN: `'${abExe}'`, PATH: "" }, "x64"),
				abExe,
			);

			const braveExe = join(dir.path, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
			writeWindowsExe(braveExe);
			assert.equal(detectWindowsBrowser({ PROGRAMFILES: dir.path }), braveExe);
			assert.equal(
				detectWindowsBrowser({ AGENT_BROWSER_EXECUTABLE_PATH: `"${braveExe}"` }),
				braveExe,
			);
		},
	);

	nodeIt("parses win32 PATH with semicolon delimiters and drive/UNC qualification", () => {
		const dirs = [
			...absolutePathDirectories(
				{
					Path: 'C:\\Tools;"D:\\Program Files\\Bin";\\\\server\\share\\bin;relative;\\drive-rel;C:drive-rel;/posix-style;',
				},
				"win32",
			),
		];
		assert.deepEqual(dirs, ["C:\\Tools", "D:\\Program Files\\Bin", "\\\\server\\share\\bin"]);
	});

	nodeIt(
		"rejects invalid PE headers (DLL flag, truncated header, zero sections, undersized optional header)",
		() => {
			using dir = mkdtempDisposableSync(join(tmpdir(), "piab-pe-negative-"));
			const validExe = join(dir.path, "valid.exe");
			writeWindowsExe(validExe);
			assert.equal(isWindowsExecutable(validExe), true);

			const dllExe = join(dir.path, "library.exe");
			writeWindowsExe(dllExe, { characteristics: 0x2002 });
			assert.equal(isWindowsExecutable(dllExe), false);

			const truncatedDos = join(dir.path, "truncated-dos.exe");
			writeWindowsExe(truncatedDos, { size: 32 });
			assert.equal(isWindowsExecutable(truncatedDos), false);

			const truncatedSections = join(dir.path, "truncated-sections.exe");
			writeWindowsExe(truncatedSections, { size: 120 });
			assert.equal(isWindowsExecutable(truncatedSections), false);

			const zeroSections = join(dir.path, "zero-sections.exe");
			writeWindowsExe(zeroSections, { sectionCount: 0 });
			assert.equal(isWindowsExecutable(zeroSections), false);

			const badOptional = join(dir.path, "bad-optional.exe");
			writeWindowsExe(badOptional, { magic: 0x20b, optionalSize: 96 });
			assert.equal(isWindowsExecutable(badOptional), false);
		},
	);
});
