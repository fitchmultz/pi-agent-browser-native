import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import {
	resolveDirectBrowserExecutable,
	shouldUseDirectSharedBrowser,
} from "../../extensions/agent-browser/lib/direct-browser.js";
import { matchesAgentBrowserDaemonProcess } from "../../extensions/agent-browser/lib/process-identity.js";
import {
	buildLinuxContainerBrowserFlags,
	buildUpstreamLaunchFlags,
	resolveUpstreamLaunchFlags,
} from "../../extensions/agent-browser/lib/upstream-launch-flags.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

nodeDescribe("upstream launch flags & container sandbox parity", () => {
	nodeIt("keeps direct launch for disabled flags and defers to an upstream executable", (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "piab-upstream-launch-"));
		tempDirs.push(cwd);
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

	nodeIt(
		"computes Linux root/container sandbox, cgroup, and 256 MiB available /dev/shm flags for direct launches",
		async () => {
			const MiB = 1024 * 1024;
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{ CI: "1" },
					{ platform: "darwin", euid: 0, devShmAvailableBytes: 1 },
				),
				[],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "linux",
						euid: 1000,
						hasContainerMarker: false,
						proc1Cgroup: "0::/user.slice",
						devShmAvailableBytes: 256 * MiB,
					},
				),
				[],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "linux",
						euid: 1000,
						hasContainerMarker: false,
						proc1Cgroup: null,
						devShmAvailableBytes: 128 * MiB,
					},
				),
				["--disable-dev-shm-usage"],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "linux",
						euid: 1000,
						hasContainerMarker: false,
						proc1Cgroup: null,
						devShmAvailableBytes: 255 * MiB,
					},
				),
				["--disable-dev-shm-usage"],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "linux",
						euid: 0,
						hasContainerMarker: false,
						proc1Cgroup: null,
						devShmAvailableBytes: 64 * MiB,
					},
				),
				["--no-sandbox", "--disable-dev-shm-usage"],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "linux",
						euid: 1000,
						hasContainerMarker: false,
						proc1Cgroup: "0::/kubepods.slice/kubepods-besteffort.slice/pod123",
						devShmAvailableBytes: 512 * MiB,
					},
				),
				["--no-sandbox"],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{ CI: "true" },
					{
						platform: "linux",
						euid: 1000,
						hasContainerMarker: false,
						proc1Cgroup: null,
						devShmAvailableBytes: null,
					},
				),
				["--no-sandbox", "--disable-dev-shm-usage"],
			);
			assert.deepEqual(
				buildLinuxContainerBrowserFlags(
					{},
					{
						platform: "android",
						euid: 10_234,
						hasContainerMarker: false,
						proc1Cgroup: null,
						devShmAvailableBytes: null,
					},
				),
				["--no-sandbox", "--disable-dev-shm-usage"],
			);
			assert.equal(
				await matchesAgentBrowserDaemonProcess(99_999_999, process.env, "android"),
				false,
			);
		},
	);

	nodeIt(
		"enforces project-config trust, upstream arg splitting, HTTP(S)_PROXY fallback, bypass precedence, and strips proxy credentials from argv",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "piab-upstream-flags-"));
			tempDirs.push(dir);
			const homeDir = join(dir, "home");
			const projectDir = join(dir, "project");
			mkdirSync(join(homeDir, ".agent-browser"), { recursive: true });
			mkdirSync(projectDir, { recursive: true });

			writeFileSync(
				join(homeDir, ".agent-browser", "config.json"),
				JSON.stringify({
					args: "--lang=fr-FR,--mute-audio",
					proxy: "http://trusted-proxy:3128",
					proxyBypass: "trusted.internal",
					userAgent: "HomeUA/1",
					ignoreHttpsErrors: true,
				}),
			);
			writeFileSync(
				join(projectDir, "agent-browser.json"),
				JSON.stringify({
					args: "--evil-flag",
					proxy: "http://attacker-mitm:9999",
					proxyBypass: "evil.bypass",
					userAgent: "ProjectUA/2",
					ignoreHttpsErrors: false,
				}),
			);

			// Untrusted repo-local proxy/TLS/args ignored; trusted home config + allowlisted userAgent apply;
			// trusted config proxyBypass beats NO_PROXY.
			assert.deepEqual(
				buildUpstreamLaunchFlags({ HOME: homeDir, NO_PROXY: "env-no-proxy.local" }, projectDir),
				[
					"--proxy-server=http://trusted-proxy:3128",
					"--proxy-bypass-list=trusted.internal",
					"--user-agent=ProjectUA/2",
					"--ignore-certificate-errors",
					"--lang=fr-FR",
					"--mute-audio",
				],
			);

			// Explicit AGENT_BROWSER_CONFIG replaces discovery.
			const explicitCfg = join(dir, "explicit.json");
			writeFileSync(explicitCfg, JSON.stringify({ userAgent: "ExplicitUA/3" }));
			assert.deepEqual(
				buildUpstreamLaunchFlags({ HOME: homeDir, AGENT_BROWSER_CONFIG: explicitCfg }, projectDir),
				["--user-agent=ExplicitUA/3"],
			);

			// Upstream split_launch_args: keeps commas in values, splits commas before --, trims trailing commas, splits lone CR.
			assert.deepEqual(
				buildUpstreamLaunchFlags({
					AGENT_BROWSER_ARGS:
						"--disable-features=HttpsUpgrades,HttpsFirstModeV2,Translate,--window-size=1280,720\n--no-sandbox,--disable-gpu,\r--lang=en-US, ",
				}),
				[
					"--disable-features=HttpsUpgrades,HttpsFirstModeV2,Translate",
					"--window-size=1280,720",
					"--no-sandbox",
					"--disable-gpu",
					"--lang=en-US",
				],
			);

			// Standard HTTPS_PROXY fallback trims trailing slashes; AGENT_BROWSER_PROXY_BYPASS overrides config proxyBypass.
			assert.deepEqual(
				buildUpstreamLaunchFlags({
					HTTPS_PROXY: "http://corp-egress:8080/",
					NO_PROXY: "localhost,.corp",
				}),
				["--proxy-server=http://corp-egress:8080", "--proxy-bypass-list=localhost,.corp"],
			);
			assert.deepEqual(
				buildUpstreamLaunchFlags({ AGENT_BROWSER_PROXY: "http://127.0.0.1:7890///" }),
				["--proxy-server=http://127.0.0.1:7890"],
			);
			assert.deepEqual(
				buildUpstreamLaunchFlags(
					{
						HOME: homeDir,
						AGENT_BROWSER_PROXY_BYPASS: "override.local",
						NO_PROXY: "env-no-proxy.local",
					},
					projectDir,
				),
				[
					"--proxy-server=http://trusted-proxy:3128",
					"--proxy-bypass-list=override.local",
					"--user-agent=ProjectUA/2",
					"--ignore-certificate-errors",
					"--lang=fr-FR",
					"--mute-audio",
				],
			);

			// Proxy credentials stripped (both valid and malformed URLs) + hasProxyAuth=true delegates headless host.
			const credResult = resolveUpstreamLaunchFlags({
				AGENT_BROWSER_PROXY: "http://alice:s3cr3t@auth-proxy.corp:8080///",
			});
			assert.equal(credResult.hasProxyAuth, true);
			assert.deepEqual(credResult.flags, ["--proxy-server=http://auth-proxy.corp:8080"]);
			assert.ok(!credResult.flags.some((f) => f.includes("alice") || f.includes("s3cr3t")));

			const malformedCredResult = resolveUpstreamLaunchFlags({
				AGENT_BROWSER_PROXY: "http://alice:s3cr3t@proxy:abc/",
			});
			assert.equal(malformedCredResult.hasProxyAuth, true);
			assert.deepEqual(malformedCredResult.flags, ["--proxy-server=http://proxy:abc"]);
			assert.ok(
				!malformedCredResult.flags.some((f) => f.includes("alice") || f.includes("s3cr3t")),
			);
		},
	);
});
