import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	resolveDirectBrowserExecutable,
	shouldUseDirectSharedBrowser,
} from "../../extensions/agent-browser/lib/direct-browser.js";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	resolveUpstreamLaunchFlags,
	resolveUpstreamLaunchState,
	upstreamLaunchRequiresAgentBrowser,
} from "../../extensions/agent-browser/lib/upstream-launch-flags.js";

await it("allows a detected browser for disabled flags but honors upstream delegation", (t) => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-launch-"));
	const cwd = dir.path;
	const env = {
		HOME: cwd,
		PATH: cwd,
		AGENT_BROWSER_WEBGPU: "0",
		AGENT_BROWSER_ALLOW_FILE_ACCESS: "false",
	};
	const config = { mode: "shared", idleTimeoutMs: 0 } as const;
	t.mock.property(process, "platform", "linux");
	const detected = join(cwd, "brave-browser");
	writeFileSync(detected, "", { mode: 0o755 });
	assert.equal(resolveDirectBrowserExecutable(config, env, cwd), detected);
	assert.equal(shouldUseDirectSharedBrowser(detected, 0, env, cwd), true);
	assert.equal(
		shouldUseDirectSharedBrowser(detected, 0, { ...env, AGENT_BROWSER_WEBGPU: "1" }, cwd),
		false,
	);
	const upstream = join(cwd, "upstream.json");
	writeFileSync(upstream, JSON.stringify({ executablePath: "/opt/custom-chrome" }));
	assert.equal(
		resolveDirectBrowserExecutable(config, { ...env, AGENT_BROWSER_CONFIG: upstream }, cwd),
		undefined,
	);
});

await it("applies sandbox and shared-memory workarounds independently", () => {
	const MiB = 1024 * 1024;
	const probe = {
		platform: "linux",
		euid: 1000,
		hasContainerMarker: false,
		proc1Cgroup: null,
		devShmAvailableBytes: 256 * MiB,
	} as const;
	const sandbox = "--no-sandbox";
	const shm = "--disable-dev-shm-usage";
	assert.deepEqual(
		buildLinuxContainerBrowserFlags({ CI: "1" }, { ...probe, platform: "darwin" }),
		[],
	);
	assert.deepEqual(buildLinuxContainerBrowserFlags({}, probe), []);
	assert.deepEqual(
		buildLinuxContainerBrowserFlags({}, { ...probe, devShmAvailableBytes: 256 * MiB - 1 }),
		[shm],
	);
	assert.deepEqual(buildLinuxContainerBrowserFlags({}, { ...probe, euid: 0 }), [sandbox]);
	assert.deepEqual(
		buildLinuxContainerBrowserFlags({}, { ...probe, proc1Cgroup: "0::/kubepods.slice/pod123" }),
		[sandbox],
	);
	assert.deepEqual(
		buildLinuxContainerBrowserFlags({ CI: "true" }, { ...probe, devShmAvailableBytes: null }),
		[sandbox, shm],
	);
	assert.deepEqual(
		buildLinuxContainerBrowserFlags(
			{},
			{ ...probe, platform: "android", devShmAvailableBytes: null },
		),
		[sandbox, shm],
	);
});

await it("honors trusted launch settings without allowing a project to change proxy, TLS, or arguments", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-trust-"));
	const HOME = join(dir.path, "home");
	const project = join(dir.path, "project");
	mkdirSync(join(HOME, ".agent-browser"), { recursive: true });
	mkdirSync(project);
	writeFileSync(
		join(HOME, ".agent-browser", "config.json"),
		JSON.stringify({
			args: "--lang=fr-FR,--mute-audio",
			proxy: "http://trusted-proxy:3128",
			proxyBypass: "trusted.internal",
			userAgent: "HomeUA/1",
			ignoreHttpsErrors: true,
		}),
	);
	writeFileSync(
		join(project, "agent-browser.json"),
		JSON.stringify({
			args: "--evil-flag",
			proxy: "http://untrusted-proxy:9999",
			proxyBypass: "untrusted.bypass",
			userAgent: "ProjectUA/2",
			ignoreHttpsErrors: false,
		}),
	);
	const env = { HOME, NO_PROXY: "fallback.internal" };
	const expected = [
		"--proxy-server=http://trusted-proxy:3128",
		"--proxy-bypass-list=trusted.internal",
		"--user-agent=ProjectUA/2",
		"--ignore-certificate-errors",
		"--lang=fr-FR",
		"--mute-audio",
	];
	assert.deepEqual(buildUpstreamLaunchFlags(env, project), expected);
	assert.deepEqual(
		buildUpstreamLaunchFlags({ ...env, AGENT_BROWSER_PROXY_BYPASS: "override.internal" }, project),
		expected.map((flag) => flag.replace("trusted.internal", "override.internal")),
	);
	const explicit = join(dir.path, "explicit.json");
	writeFileSync(explicit, JSON.stringify({ userAgent: "ExplicitUA/3" }));
	assert.deepEqual(buildUpstreamLaunchFlags({ HOME, AGENT_BROWSER_CONFIG: explicit }, project), [
		"--user-agent=ExplicitUA/3",
	]);
});

await it("splits launch arguments without breaking comma-separated flag values", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-args-"));
	assert.deepEqual(
		buildUpstreamLaunchFlags(
			{
				HOME: dir.path,
				AGENT_BROWSER_ARGS:
					"--disable-features=Translate,Autofill,--window-size=1280,720\n--no-sandbox,\r--lang=en-US, ",
			},
			dir.path,
		),
		[
			"--disable-features=Translate,Autofill",
			"--window-size=1280,720",
			"--no-sandbox",
			"--lang=en-US",
		],
	);
});

await it("normalizes the standard proxy fallback and keeps credentials out of argv", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-proxy-"));
	const flags = ["--proxy-server=http://corp-egress:8080", "--proxy-bypass-list=localhost,.corp"];
	assert.deepEqual(
		buildUpstreamLaunchFlags(
			{ HOME: dir.path, HTTPS_PROXY: "http://corp-egress:8080/", NO_PROXY: "localhost,.corp" },
			dir.path,
		),
		flags,
	);
	assert.deepEqual(
		resolveUpstreamLaunchFlags(
			{
				HOME: dir.path,
				https_proxy: "http://corp-egress:8080///",
				no_proxy: "localhost,.corp",
				AGENT_BROWSER_PROXY_USERNAME: "alice",
				AGENT_BROWSER_PROXY_PASSWORD: "secret",
			},
			dir.path,
		),
		{
			hasProxyAuth: true,
			flags,
		},
	);
});

await it("redacts proxy credentials only in the authority, even for malformed proxies", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-credentials-"));
	for (const [proxy, expected, hasProxyAuth] of [
		["http://alice:p@ss@proxy.corp:8080?token=secret#frag", "http://proxy.corp:8080", true],
		["http://alice:secret@proxy:abc/", "http://proxy:abc", true],
		["//alice:secret@proxy.corp:8080/path", "//proxy.corp:8080", true],
		[
			"http://proxy.corp:8080/path/@user?email=a@b#@frag",
			"http://proxy.corp:8080/path/@user?email=a@b#@frag",
			false,
		],
		["//proxy.corp:8080?email=a@b", "//proxy.corp:8080?email=a@b", false],
	] as const) {
		assert.deepEqual(
			resolveUpstreamLaunchFlags({ HOME: dir.path, AGENT_BROWSER_PROXY: proxy }, dir.path),
			{
				hasProxyAuth,
				flags: [`--proxy-server=${expected}`],
			},
			proxy,
		);
	}
});

await it("resolves delegated launch state from explicit config and reports unreadable inputs", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-state-"));
	const config = join(dir.path, "explicit.json");
	const resolve = (file: string) =>
		resolveUpstreamLaunchState({ AGENT_BROWSER_CONFIG: file }, dir.path);
	assert.throws(() => resolve(config), /Agent-browser config not found/u);
	writeFileSync(config, "{not json");
	assert.throws(() => resolve(config), /Invalid JSON in agent-browser config/u);
	assert.throws(() => resolve(dir.path), /Failed to read agent-browser config/u);
	writeFileSync(
		config,
		JSON.stringify({
			proxy: "http://u:p@egress.corp:8080?k=v",
			executablePath: "/opt/custom-browser",
			userAgent: "StateUA/1",
			extensions: ["/ext/one"],
		}),
	);
	assert.deepEqual(resolve(config), {
		hasProxyAuth: true,
		requiresAgentBrowser: true,
		executablePath: "/opt/custom-browser",
		flags: ["--proxy-server=http://egress.corp:8080", "--user-agent=StateUA/1"],
	});
});

await it("ignores whitespace-only delegation options", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "piab-upstream-whitespace-"));
	const env = {
		HOME: dir.path,
		AGENT_BROWSER_CA_CERT: "   ",
		AGENT_BROWSER_EXTENSIONS: "\t",
		AGENT_BROWSER_INIT_SCRIPTS: "\n",
		AGENT_BROWSER_ENABLE: "  ",
	};
	assert.equal(upstreamLaunchRequiresAgentBrowser(env, dir.path), false);
	assert.equal(
		upstreamLaunchRequiresAgentBrowser({ ...env, AGENT_BROWSER_CA_CERT: " /ca.pem " }, dir.path),
		true,
	);
});
