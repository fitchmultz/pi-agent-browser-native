import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	absolutePathDirectories,
	detectWindowsBrowser,
	isWindowsExecutable,
	resolveWindowsAgentBrowser,
} from "../../scripts/windows-paths.mjs";

import { peHeader, writeWindowsExecutable } from "../windows-executable-fixture.js";

function writeShim(bin: string, target: string): void {
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "agent-browser.cmd"), `@"${target}" %*\r\n`);
}

for (const kind of [
	"package executable",
	"hoisted native executable",
	"quoted absolute target with spaces",
]) {
	await it(`resolves a pnpm Windows shim from its ${kind}`, () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "piab-pnpm-shim-"));
		const root = realpathSync(dir.path);
		const bin = join(root, "pnpm bin");
		const modules = join(root, "store root", "node_modules");
		const packageRoot = join(modules, "agent-browser");
		mkdirSync(join(packageRoot, "bin"), { recursive: true });
		const relative = "..\\store root\\node_modules\\agent-browser\\bin\\agent-browser.js";
		const target =
			kind === "quoted absolute target with spaces"
				? join(packageRoot, "bin", "agent-browser.js").replaceAll("/", "\\")
				: `${kind === "hoisted native executable" ? "%~dp0" : "%dp0%"}\\${relative}`;
		writeShim(bin, target);
		const nativePath =
			kind === "hoisted native executable"
				? join(modules, "@agent-browser", "cli-win32-x64-msvc", "bin", "agent-browser.exe")
				: join(packageRoot, "bin", "agent-browser-win32-x64.exe");
		const expected = writeWindowsExecutable(nativePath);
		assert.equal(resolveWindowsAgentBrowser({ PATH: bin }, "x64"), expected);
	});
}

await it("prefers the sibling npm package to the shim target, including ARM64 fallback to x64", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-win-sibling-"));
	const root = realpathSync(dir.path);
	const bin = join(root, "npm");
	const other = join(root, "other", "node_modules", "agent-browser", "bin");
	const override = writeWindowsExecutable(join(other, "agent-browser-win32-x64.exe"));
	writeShim(bin, join(other, "agent-browser.js"));
	const executable = writeWindowsExecutable(
		join(bin, "node_modules", "agent-browser", "bin", "agent-browser-win32-x64.exe"),
	);
	assert.equal(resolveWindowsAgentBrowser({ PATH: bin }, "arm64"), executable);
	assert.equal(
		resolveWindowsAgentBrowser({ PATH: bin, PI_AGENT_BROWSER_BIN: `'${override}'` }, "arm64"),
		override,
	);
});

await it("finds browsers in case-insensitive ProgramFiles and prefers a quoted explicit override", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-win-env-"));
	const brave = writeWindowsExecutable(
		join(dir.path, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
	);
	assert.equal(detectWindowsBrowser({ PROGRAMFILES: dir.path }), brave);
	const override = writeWindowsExecutable(join(dir.path, "custom browser.exe"));
	assert.equal(
		detectWindowsBrowser({
			PROGRAMFILES: dir.path,
			AGENT_BROWSER_EXECUTABLE_PATH: `"${override}"`,
		}),
		override,
	);
});

await it("accepts only drive-qualified and UNC entries in the case-insensitive Windows PATH", () => {
	const path =
		'C:\\Tools;"D:\\Program Files\\Bin";\\\\server\\share\\bin;relative;\\drive-rel;C:drive-rel;/posix-style;';
	assert.deepEqual(
		[...absolutePathDirectories({ Path: path }, "win32")],
		["C:\\Tools", "D:\\Program Files\\Bin", "\\\\server\\share\\bin"],
	);
});

await it("rejects DLLs and malformed PE executables before launch", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-pe-"));
	const path = writeWindowsExecutable(join(dir.path, "agent-browser.exe"));
	assert.equal(isWindowsExecutable(path), true);
	const dll = peHeader();
	dll.writeUInt16LE(0x2002, 86);
	const noSections = peHeader();
	noSections.writeUInt16LE(0, 70);
	const shortOptional = peHeader();
	shortOptional.writeUInt16LE(96, 84);
	for (const [label, bytes] of [
		["DLL flag", dll],
		["truncated DOS header", peHeader().subarray(0, 32)],
		["truncated section table", peHeader().subarray(0, 120)],
		["zero sections", noSections],
		["undersized optional header", shortOptional],
	] as const) {
		writeFileSync(path, bytes);
		assert.equal(isWindowsExecutable(path), false, label);
	}
});
