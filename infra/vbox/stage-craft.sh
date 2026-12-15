#!/usr/bin/env bash
# Build a private operator transfer from two checked-out revisions. Never include a profile.
set -euo pipefail
umask 077
export COPYFILE_DISABLE=1
cd "$(dirname "$0")/../.."
bot=${CLUNGCRAFT_DIR:-$HOME/dev/clungcraft}
out=${1:?Usage: stage-craft.sh /absolute/private/path [verified-linux-game-dir]}
[[ $out == /* ]] || { echo 'Use an absolute staging directory' >&2; exit 1; }
mkdir -p "$out"
chmod 0700 "$out"
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
if [[ -n ${2:-} ]]; then
  game=$2
else
  game=$temp/verified
  python3 -B "$bot/camera/linux/prepare.py" "$game" --fetch-libraries
fi
test -d "$game/game/assets"
test -d "$game/game/libraries"
test -s "$game/game/versions/1.21.11/1.21.11.jar"
test -s "$game/game/versions/1.21.11/1.21.11.json"
test -s "$game/server.jar"
grep -qx eula=true "$bot/data/eula.txt" || { echo 'Supply your accepted server EULA' >&2; exit 1; }
cp "$bot/data/eula.txt" "$out/eula.txt"
tar --no-xattrs -C "$game" -cf "$out/game.tar" game server.jar

# Use the x86-64 baseline build in case VirtualBox masks AVX2.
digest='FeCQyBU62DMuB0nn01vPnf3McXrKOsrK9p7sHaBFYycw0mmoU8kCq/WkBkGMnLuvQljJSyen8QBTx+fXdNupWg=='
if [[ ! -f $out/bun.tgz ]]; then
  curl --proto '=https' --retry 3 -fsS https://registry.npmjs.org/@oven/bun-linux-x64-baseline/-/bun-linux-x64-baseline-1.3.5.tgz -o "$temp/bun.tgz"
  cp "$temp/bun.tgz" "$out/bun.tgz"
fi
[[ $(openssl dgst -sha512 -binary "$out/bun.tgz" | openssl base64 -A) == "$digest" ]] ||
  { echo 'Bun archive digest mismatch' >&2; exit 1; }

# TypeScript and static assets are platform-independent. Install Linux dependencies on the guest.
mkdir "$temp"/{clungcraft,craft-runtime,provision}
git -C "$bot" archive HEAD src agents/local camera package.json bun.lock | tar -xf - -C "$temp/clungcraft"
git -C "$bot" rev-parse HEAD > "$temp/clungcraft/REVISION"
mkdir -p "$temp/clungcraft/node_modules/hls.js/dist"
cp "$bot/node_modules/hls.js/LICENSE" "$temp/clungcraft/node_modules/hls.js/"
cp "$bot/node_modules/hls.js/dist/hls.light.min.js" "$temp/clungcraft/node_modules/hls.js/dist/"
git archive HEAD packages apps/job-studio scripts/build-job-studio.mjs package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json | tar -xf - -C "$temp/craft-runtime"
git rev-parse HEAD > "$temp/craft-runtime/REVISION"
(
  cd "$temp/craft-runtime"
  ln -s "$OLDPWD/node_modules" node_modules
  node node_modules/typescript/bin/tsc -p tsconfig.json
  node scripts/build-job-studio.mjs
  unlink node_modules
  test -f dist/packages/runtime/src/clungcraft.js
  test -f dist/packages/runtime/src/job-studio-web/watch.js
)
cp infra/vbox/{guest.sh,clungus-craft-worker.service,clungus-craft-overlay.service} "$temp/provision/"
if [[ -f $out/rootfs.squashfs ]]; then
  cp infra/vbox/clungus-camera-image.service "$temp/provision/clungus-camera.service"
else
  cp "$temp/clungcraft/camera/linux/clungus-camera.service" "$temp/provision/"
fi
tar --no-xattrs -C "$temp" -czf "$out/craft.tar.gz" provision clungcraft craft-runtime/{dist,package.json,pnpm-lock.yaml,pnpm-workspace.yaml,REVISION}
cp infra/vbox/install-craft.sh "$out/"
(
  cd "$out"
  payload=(game.tar bun.tgz eula.txt craft.tar.gz install-craft.sh)
  if [[ -f rootfs.squashfs ]]; then payload+=(rootfs.squashfs)
  elif [[ -f camera.tar.gz ]]; then payload+=(camera.tar.gz); fi
  for f in gateway.env worker.env chat.env; do
    if [[ -f $f ]]; then payload+=("$f"); fi
  done
  chmod 0600 "${payload[@]}"
  shasum -a 256 "${payload[@]}" > SHA256SUMS.new
  mv SHA256SUMS.new SHA256SUMS
)
printf 'Private transfer at %s\n' "$out"
