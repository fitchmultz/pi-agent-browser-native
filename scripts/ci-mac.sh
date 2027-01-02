#!/bin/bash
set -euo pipefail
export LC_ALL=C

suite_re='^macos-smoke\.((0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))\.([0-9a-f]{64})$'
if [[ $# != 1 || ! "${1:-}" =~ $suite_re ]]; then
  printf 'Usage: %s macos-smoke.<official Pi version>.<installer SHA-256>\n' "$0" >&2
  exit 1
fi
official_version=${BASH_REMATCH[1]}
installer_sha256=${BASH_REMATCH[5]}

if [[ -n "${HTTP_PROXY:-}${HTTPS_PROXY:-}${http_proxy:-}${https_proxy:-}" ]]; then
  export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"
fi

# Use the workflow's resolver pin so automation updates also cover the smoke suite.
resolver=$(grep -Eo 'fitchmultz/\.github/\.github/workflows/resolve-hosts\.yml@[a-f0-9]{40}' \
  .github/workflows/pi-compatibility.yml)
automation_ref=${resolver#*@}

tmp=$(mktemp -d)
cleanup() {
  chmod -R u+rwX -- "$tmp" 2>/dev/null || true
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

automation="$tmp/automation"
git init --quiet "$automation"
GIT_TERMINAL_PROMPT=0 git -C "$automation" fetch --quiet --depth=1 --no-tags \
  https://github.com/fitchmultz/.github.git "$automation_ref"
git -C "$automation" checkout --quiet --detach FETCH_HEAD

package_manager=$(node -p 'require("./package.json").packageManager')
if [[ "npm@$(npm --version)" != "$package_manager" ]]; then
  npm install --global --ignore-scripts --no-audit --no-fund "$package_manager"
fi

installer_cache="$tmp/official-installer.json"
node scripts/ci-mac-installer-cache.mjs --automation "$automation" \
  --official-version "$official_version" --output "$installer_cache" \
  --expected-sha256 "$installer_sha256"

# Smoke mode also runs the macOS profile lock and shared browser reaping tests.
PI_OFFICIAL_INSTALLER_CACHE="$installer_cache" PI_OFFICIAL_INSTALLER_SHA256="$installer_sha256" \
  node scripts/ci-host-compat.mjs official smoke "$automation" "$official_version"
git diff --exit-code
