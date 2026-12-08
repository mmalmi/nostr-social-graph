#!/usr/bin/env bash
# Hash-verified Linux x86_64 tools for the npm publishing workflow.
set -euo pipefail

mode="${1:?expected verify or publish}"
[[ "$mode" == verify || "$mode" == publish ]]
[[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]]

root="${RUNNER_TEMP:?}/nsg-ts-tools"
mkdir -p "$root/bin" "$root/downloads"

fetch() {
  local name="$1" digest="$2" url="$3"
  curl --fail --location --retry 2 --connect-timeout 10 --max-time 240 \
    --output "$root/downloads/$name" "$url"
  echo "$digest  $root/downloads/$name" | sha256sum --check --strict
  echo "$digest  $name" >> "$root/archive-sha256.txt"
}

fetch node.tar.xz 48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75 \
  https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-x64.tar.xz
tar -xJf "$root/downloads/node.tar.xz" -C "$root"

fetch npm.tgz 5dbb86c71d07a1957f2e90734092dd6a58bdcd9ebc2d8d41ca1c6e6a21d364e1 \
  https://registry.npmjs.org/npm/-/npm-12.0.2.tgz
mkdir -p "$root/npm"
tar -xzf "$root/downloads/npm.tgz" -C "$root/npm"
ln -sf "$root/npm/package/bin/npm-cli.js" "$root/bin/npm"

export PATH="$root/bin:$root/node-v24.22.2-linux-x64/bin:$PATH"
printf '%s\n' "$root/node-v24.22.2-linux-x64/bin" "$root/bin" >> "$GITHUB_PATH"
test "$(node --version)" = v24.22.2
test "$(npm --version)" = 12.0.2
{ node --version; npm --version; } > "$root/tool-versions.txt"

[[ "$mode" == verify ]] || exit 0

fetch pnpm.tgz afa99b0b4b3d11c1dad2b472f9318ae2c78673829749ded527f89f09071479a7 \
  https://registry.npmjs.org/pnpm/-/pnpm-10.28.2.tgz
mkdir -p "$root/pnpm"
tar -xzf "$root/downloads/pnpm.tgz" -C "$root/pnpm"
ln -sf "$root/pnpm/package/bin/pnpm.cjs" "$root/bin/pnpm"
test "$(pnpm --version)" = 10.28.2
pnpm --version >> "$root/tool-versions.txt"
