import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeStringAtomically } from "./atomic-write.js";
import { browserTiming } from "./browser-timing.js";
import { getSharedProfilesRoot, resolveNativePath } from "./config.js";
import { isHostWatcher } from "./process-identity.js";

const watchFile = (dir: string) => join(dir, ".pi-host-watch.pid");
const label = (dir: string, pid: number) => `pi-agent-browser-watch:${pid}:${dir}`;

// The shell is only a wakeup filter. The CLI re-reads and locks the records before cleanup.
// JSON emitted by writeSessionMarker is compact and owners is always a numeric array.
export const HOST_WATCH_SCRIPT = `
host=$1 profile=$2 session=$3 interval=$4 grace=$5 tabs=$6 needle=$7 node=$8 cli=$9
sleep_pid= reap_pid=
trap 'if [ -n "$reap_pid" ]; then kill "$reap_pid" 2>/dev/null; fi; exit 0' TERM
trap 'if [ -n "$sleep_pid" ]; then kill "$sleep_pid" 2>/dev/null; fi' 0
set -f
has_identity() {
  pid=$1
  created=$2
  if [ -r /proc/self/stat ]; then
    [ -r "/proc/$pid/stat" ] || return 1
    stat=
    IFS= read -r stat < "/proc/$pid/stat" || [ -n "$stat" ] || return 1
    rest=\${stat##*) }
    actual=$(printf '%s\\n' "$rest" | cut -d' ' -f20)
  else
    actual=$(LC_ALL=C TZ=UTC ps -ww -p "$pid" -o lstart= 2>/dev/null) || return 1
    actual=$(printf '%s\\n' "$actual" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  fi
  [ -n "$actual" ] && [ "$actual" = "$created" ]
}
read_current_endpoint() {
  [ -r "$profile/DevToolsActivePort" ] || return 1
  host_port=
  host_browser_id=
  {
    IFS= read -r host_port || [ -n "$host_port" ]
    IFS= read -r host_browser_id || [ -n "$host_browser_id" ]
  } < "$profile/DevToolsActivePort" || return 1
  [ -n "$host_port" ] && [ -n "$host_browser_id" ]
}
has_owner() {
  found=0
  set +f
  endpoint_ok=0
  if read_current_endpoint; then endpoint_ok=1; fi
  for file in "$tabs"/*.json; do
    set -f
    [ -f "$file" ] || continue
    line=
    IFS= read -r line < "$file" || [ -n "$line" ] || continue
    case "$line" in *"$needle"*) ;; *) continue ;; esac
    case "$line" in
      *'"port":'*)
        [ "$endpoint_ok" = 1 ] || continue
        case "$line" in
          *'"port":'"$host_port"','*|*'"port":'"$host_port"'}'*) ;;
          *) continue ;;
        esac
        case "$line" in *'"browserId":"'"$host_browser_id"'"'*) ;; *) continue ;; esac
        ;;
    esac
    found=1
    case "$line" in *'"owners":['*) ;; *) continue ;; esac
    owners=\${line#*'"owners":['}
    owners=\${owners%%]*}
    previous_ifs=$IFS
    IFS=,
    set -- $owners
    IFS=$previous_ifs
    for pid do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      created=
      case "$line" in
        *'"ownerCreationTimes":'*)
          created=$(printf '%s\\n' "$line" | sed -n 's/.*"ownerCreationTimes":{[^}]*"'"$pid"'":"\\([^"]*\\)".*/\\1/p')
          ;;
      esac
      if [ -n "$created" ]; then
        if has_identity "$pid" "$created"; then return 0; fi
      elif kill -0 "$pid" 2>/dev/null; then
        return 0
      fi
    done
  done
  return 1
}
while kill -0 "$host" 2>/dev/null; do
  sleep "$interval" &
  sleep_pid=$!
  wait "$sleep_pid"
  sleep_pid=
  kill -0 "$host" 2>/dev/null || exit 0
  grace=$((grace - 1))
  if has_owner; then
    grace=$5
  elif [ ! -f "$cli" ] || [ ! -f "\${cli%/*}/../dist/cli/config.js" ]; then
    # Only the CLI can verify the host identity, holds and leases under lock.
    [ "$grace" -gt 0 ] || exit 0
  elif [ "$found" = 1 ] || [ "$grace" -le 0 ]; then
    PI_AGENT_BROWSER_WATCH_PID=$$ "$node" "$cli" _reap-host "$profile" "$session" &
    reap_pid=$!
    wait "$reap_pid"
    status=$?
    reap_pid=
    [ "$status" -ne 0 ] || exit 0
    grace=$5
  fi
done
`;

function watchEnv(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const resolved = { ...env };
	for (const key of ["AGENT_BROWSER_CONFIG", "AGENT_BROWSER_SOCKET_DIR", "PI_AGENT_BROWSER_BIN"]) {
		const value = env[key];
		if (
			value === undefined ||
			value === "" ||
			(key === "PI_AGENT_BROWSER_BIN" && !/[/\\]/u.test(value))
		) {
			continue;
		}
		resolved[key] = resolveNativePath(value, cwd);
	}
	return resolved;
}

// The standalone CLI also launches hosts, so Pi's resolveGitPackagePath isn't always
// available. Follow its sibling selector even if our pinned generation is no longer current.
function watchPackageRoot(): string {
	const root = resolve(import.meta.dirname, "../../..");
	const generation = /^\.pi-git-[a-zA-Z0-9]{6}$/u;
	if (!generation.test(basename(root))) {
		return root;
	}
	try {
		const owner = readFileSync(join(`${root}.state`, "owner"), "utf8");
		if (owner !== basename(owner) || owner === "." || owner === "..") {
			return root;
		}
		const live = join(dirname(root), owner);
		const selected = readlinkSync(live);
		if (
			generation.test(selected) &&
			readFileSync(join(dirname(root), `${selected}.state`, "owner"), "utf8") === owner
		) {
			return live;
		}
	} catch {
		// Local checkout, or the installer already retired the selector.
	}
	return root;
}

function watchCli(): string | undefined {
	const root = watchPackageRoot();
	const cli = join(root, "scripts", "config-cli.mjs");
	return existsSync(cli) && existsSync(join(root, "dist", "cli", "config.js")) ? cli : undefined;
}

export function hostWatchShell(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	isExecutable: (path: string) => boolean = canExecute,
): string {
	if (platform !== "android") {
		return "/bin/sh";
	}
	const candidates = ["/system/bin/sh", "/bin/sh"];
	if (env["PREFIX"] !== undefined && env["PREFIX"].length > 0) {
		candidates.unshift(join(env["PREFIX"], "bin", "sh"));
	}
	return candidates.find(isExecutable) ?? "sh";
}

function canExecute(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function startHostWatch(
	options: {
		readonly profileDir: string;
		readonly hostSession?: string;
		readonly enabled?: boolean;
		readonly intervalMs?: number;
		readonly graceMs?: number;
		readonly env: NodeJS.ProcessEnv;
		readonly cwd: string;
	},
	pid: number,
): void {
	const {
		profileDir,
		hostSession,
		env,
		cwd,
		enabled = browserTiming.hostWatchEnabled,
		intervalMs: interval = browserTiming.hostWatchIntervalMs,
		graceMs: grace = browserTiming.hostWatchGraceMs,
	} = options;
	if (hostSession === undefined) {
		return;
	}
	if (
		!["darwin", "linux", "android"].includes(process.platform) ||
		!enabled ||
		env["PI_AGENT_BROWSER_KEEP_HOST"] === "1"
	) {
		return;
	}
	const cli = watchCli();
	if (cli === undefined) {
		return;
	}

	const profiles = getSharedProfilesRoot(env);
	const child = spawn(
		hostWatchShell(process.platform, env),
		[
			"-c",
			HOST_WATCH_SCRIPT,
			label(profileDir, pid),
			String(pid),
			profileDir,
			hostSession,
			String(interval / 1000),
			String(Math.ceil(grace / interval)),
			join(profiles, ".pi-tabs"),
			JSON.stringify(profileDir),
			process.execPath,
			cli,
		],
		{
			detached: true,
			stdio: "ignore",
			cwd: profileDir,
			env: {
				...watchEnv(cwd, env),
				PI_AGENT_BROWSER_PROFILE_ROOT: profiles,
				PI_AGENT_BROWSER_WATCH_HOST_PID: String(pid),
			},
		},
	);
	child.once("error", () => {
		/* An unavailable shell must not prevent browser startup. */
	});
	child.unref();
	if (child.pid !== undefined) {
		try {
			writeStringAtomically(watchFile(profileDir), String(child.pid));
		} catch {
			try {
				child.kill("SIGTERM");
			} catch {
				// The watcher may already have exited. Browser startup can still proceed.
			}
		}
	}
}

export function readWatcherPid(
	profileDir: string,
):
	| { readonly ok: true; readonly value: number | undefined }
	| { readonly ok: false; readonly error: unknown } {
	try {
		const pid = Number(readFileSync(watchFile(profileDir), "utf8"));
		return { ok: true, value: Number.isSafeInteger(pid) && pid > 0 ? pid : undefined };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { ok: true, value: undefined };
		}
		return { ok: false, error };
	}
}

export function watcherPid(profileDir: string): number | undefined {
	const registration = readWatcherPid(profileDir);
	return registration.ok ? registration.value : undefined;
}

export async function stopHostWatch(profileDir: string, hostPid: number): Promise<void> {
	const pid = watcherPid(profileDir);
	// When the watcher's own CLI is stopping the host, let it finish and return normally.
	const childOfWatcher =
		pid === process.ppid && process.env["PI_AGENT_BROWSER_WATCH_PID"] === String(pid);
	if (
		pid !== undefined &&
		!childOfWatcher &&
		(await isHostWatcher(pid, label(profileDir, hostPid)))
	) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			/* Already exited with the host. */
		}
	}
	rmSync(watchFile(profileDir), { force: true });
}
