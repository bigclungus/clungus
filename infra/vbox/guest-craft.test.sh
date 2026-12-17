#!/usr/bin/env bash
# Root-free test of the Flatcar installer. No Docker, systemd or network.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/guest.sh"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
data=$work/disk
craft_root=$data/private/craft
units=$work/systemd
release=$work/current
mkdir -p "$craft_root" "$units" "$release/bin"
mkdir -p "$data"/{tools/bin,relaypool/bin,clungcraft/agents/local,craft-runtime/node_modules}
mkdir -p "$data/craft-runtime/dist/packages"/{runtime,workflows}/src
mkdir -p "$data/camera"/{game/assets,game/libraries,game/versions/1.21.11,state/server}
touch "$release/bin/node" "$data/tools/bin/bun" "$data/relaypool/bin/relaypool"
chmod 755 "$release/bin/node" "$data/tools/bin/bun" "$data/relaypool/bin/relaypool"
touch "$units"/clungus-{temporal,relaypool}.service "$craft_root/enabled"
touch "$data/clungcraft/agents/local/temporal.ts"
echo jar >"$data/camera/server.jar"
client=$data/camera/game/versions/1.21.11/1.21.11
echo jar >"$client.jar"
echo '{}' >"$client.json"
echo eula=true >"$data/camera/state/server/eula.txt"
touch "$data/craft-runtime/dist/packages"/{runtime/src/clungcraft,workflows/src/clungcraft-workflow}.js
printf 'RELAYPOOL_API_KEY=fake-test-key\n' >"$data/private/relaypool.env"
printf 'sha256:%064d\n' 1 >"$craft_root/camera.id"
cp "$craft_root/camera.id" "$craft_root/camera.tar.gz"
cp "$here"/clungus-craft-*.service "$craft_root"
echo '[Unit]' >"$craft_root/clungus-camera.service"

# Simulate a root-owned work disk while preserving real mode and symlink tests.
mountpoint() { [[ $* == "-q $data" && ! -e $work/unmounted ]]; }
stat() {
  [[ $1 == -c && ( $2 == '%u:%a' || $2 == '%u:%g:%a' ) ]] || die "Unexpected stat invocation"
  local mode owner=0
  mode=$(command stat -c '%a' "$3" 2>/dev/null || command stat -f '%Lp' "$3")
  if [[ $3 == "${untrusted:-}" ]]; then owner=123; fi
  if [[ $2 == '%u:%g:%a' ]]; then
    if [[ $3 == "$data/camera/watch.py" ]]; then owner+=":19054"; else owner+=":${mock_group:-0}"; fi
  fi
  echo "$owner:$mode"
}
docker() {
  echo "$*" >>"$work/docker"
  case $* in
    "image inspect --format {{.Id}} clungcraft-camera:1.21.11") cat "$work/tag" ;;
    "image load --input $craft_root/camera.tar.gz") cp "$4" "$work/tag"; echo load >>"$work/loads" ;;
    *) die "Unexpected Docker invocation" ;;
  esac
}
systemctl() { echo "$*" >>"$work/systemctl"; }
reject() {
  if ( prepare_craft; configure_craft ) >"$work/error" 2>&1; then
    die "Accepted invalid input: $1"
  fi
  grep -Fq "$1" "$work/error" || { cat "$work/error"; die "Expected failure containing $1"; }
}

# Fresh root with only the Node executable. A second pass reuses the image.
prepare_craft
configure_craft
cmp "$work/tag" "$craft_root/camera.id"
for unit in "${craft_units[@]}"; do cmp "$craft_root/$unit" "$units/$unit"; done
grep -Fxq "enable ${craft_units[*]}" "$work/systemctl"
dropin=$units/clungus-gateway.service.d/clungcraft.conf
[[ ! -f $dropin ]]
gateway=$craft_root/gateway.env
worker=$craft_root/worker.env
url=CLUNGCRAFT_WATCH_URL=http://127.0.0.1:8766
channels=CLUNGCRAFT_WATCH_CHANNEL_IDS=123456789012345678,987654321098765432
echo CLUNGCRAFT_CHAT_CHANNEL_IDS=123456789012345,123456789012345678 >"$craft_root/chat.env"
printf '%s\n' "$url" "$channels" >"$gateway"
printf '%s\n' CLUNGCRAFT_RELAY_POOL=mbp CLUNGCRAFT_MODEL=Qwen4-35B-A3B CLUNGCRAFT_RELAY_URL=http://127.0.0.1:12345/v1 >"$worker"
prepare_craft
configure_craft
grep -Fxq "EnvironmentFile=-$gateway" "$dropin"
grep -Fxq "EnvironmentFile=-$craft_root/chat.env" "$units/clungus-worker.service.d/clungcraft.conf"
echo CLUNGCRAFT_CHAT_CHANNEL_IDS=* >"$craft_root/chat.env"
reject 'Invalid setting'
echo "$channels" >"$craft_root/chat.env"
reject 'Unexpected setting'
rm "$craft_root/chat.env"
[[ $(cat "$work/loads") == load ]]
if grep -q 'relaypool.env' "$units/clungus-craft-overlay.service" "$dropin"; then die "Unexpected RelayPool credential"; fi
grep -Fxq 'EnvironmentFile=/var/lib/clungus/private/relaypool.env' "$units/clungus-craft-worker.service"

printf '%s\n' "$url" >"$gateway"; reject 'explicit channel list'
printf '%s\n' "$url" "$url" "$channels" >"$gateway"; reject 'duplicate'
printf '%s\n' "$url" 'CLUNGCRAFT_WATCH_CHANNEL_IDS=*' >"$gateway"; reject 'Invalid setting'
printf '%s\n' "$channels" 'CLUNGCRAFT_WATCH_URL=http://example.org:8766' >"$gateway"; reject 'Invalid setting'
printf '%s\n' "$url" "$channels" NODE_OPTIONS=--inspect >"$gateway"; reject 'Unexpected setting'
printf '%s\n%s\0\n' "$url" "$channels" >"$gateway"; reject 'Binary data'
rm "$gateway"
prepare_craft
configure_craft
[[ ! -f $dropin ]]
[[ ! -f $units/clungus-worker.service.d/clungcraft.conf ]]
echo eula=false >"$data/camera/state/server/eula.txt"; reject 'Missing camera inputs'
echo eula=true >"$data/camera/state/server/eula.txt"
rm "$client.jar"; reject 'Missing camera inputs'
echo jar >"$client.jar"
rm "$client.json"; reject 'Missing camera inputs'
echo '{}' >"$client.json"
printf '%s\n' CLUNGCRAFT_RELAY_POOL=auto CLUNGCRAFT_MODEL=Qwen4-35B-A3B >"$worker"
prepare_craft
grep -Fq 'CLUNGCRAFT_RELAY_POOL=auto ' "$units/clungus-craft-worker.service"
for setting in CLUNGCRAFT_RELAY_URL=http://127.0.0.1:65536/v1 CLUNGCRAFT_RELAY_URL=https://example.org/v1 \
    CLUNGCRAFT_RELAY_POOL=auto:other CLUNGCRAFT_MODEL=auto CLUNGCRAFT_MODEL=pool:other:model; do
  echo "$setting" >"$worker"; reject 'Invalid setting'
done
echo DISCORD_TOKEN=unexpected >"$worker"; reject 'Unexpected setting'
rm "$worker"
ln -s "$data/private/relaypool.env" "$worker"; reject 'unsafe Clungcraft file'
rm "$worker"
untrusted=$craft_root/clungus-camera.service reject 'root-owned'
chmod 666 "$craft_root/enabled"; reject 'restricted permissions'
chmod 600 "$craft_root/enabled"
touch "$work/unmounted"; reject 'working disk'
rm "$work/unmounted"
printf 'sha256:%064d\n' 2 >"$craft_root/camera.id"; reject 'Camera image ID mismatch'

# The VDI filesystem takes priority over stale image archives. Neither
# variant should call Docker, even on malformed inputs or a missing archive.
rm "$work/docker"
camera_unit=$craft_root/clungus-camera.service
rootfs=$data/camera/rootfs
image=$data/camera/rootfs.squashfs
mkdir -p "$rootfs"/{usr/bin,opt/clungcraft/camera}
chmod 755 "$rootfs"
ln -s usr/bin "$rootfs/bin"
touch "$rootfs/usr/bin/bash" "$rootfs/opt/clungcraft/camera/watch.py"
chmod 755 "$rootfs/usr/bin/bash"
reject 'Expected RootDirectory'
printf '[Service]\nRootDirectory=%s\n' "$rootfs" >"$camera_unit"
prepare_craft
configure_craft
cmp "$camera_unit" "$units/clungus-camera.service"
rm "$craft_root/camera.id" "$craft_root/camera.tar.gz"
prepare_craft
untrusted=$rootfs reject 'Unsafe camera rootfs'
untrusted=$data/camera reject 'Unsafe camera directory'
chmod 775 "$rootfs"; reject 'Unsafe camera rootfs'
chmod 755 "$rootfs"
chmod 644 "$rootfs/usr/bin/bash"; reject 'Incomplete camera rootfs'
chmod 755 "$rootfs/usr/bin/bash"
rm "$rootfs/opt/clungcraft/camera/watch.py"; reject 'Incomplete camera rootfs'
touch "$rootfs/opt/clungcraft/camera/watch.py"
echo 'RootDirectory=/elsewhere' >>"$camera_unit"; reject 'Expected RootDirectory'

# A root-owned SquashFS image wins over the extracted directory.
printf hsqs >"$image"; reject 'Expected RootImage'
sed "s|^RootImage=/var/lib/clungus/camera/rootfs.squashfs$|RootImage=$image|" \
  "$here/clungus-camera-image.service" >"$camera_unit"
grep -Fq -- '--compact' "$camera_unit"
grep -Fxq 'BindPaths=/var/lib/clungus/camera/state:/state' "$camera_unit"
grep -Fxq 'BindReadOnlyPaths=-/var/lib/clungus/camera/overlay.html:/opt/clungcraft/agents/local/overlay.html' "$camera_unit"
prepare_craft
mv "$rootfs" "$work/extracted"
prepare_craft
configure_craft
cmp "$camera_unit" "$units/clungus-camera.service"
console=$units/clungus-camera.service.d/console.conf
chat=$craft_root/chat.env
chat_dropin=$units/clungus-worker.service.d/clungcraft.conf
rooms=CLUNGCRAFT_CHAT_CHANNEL_IDS=123456789012345678,987654321098765432
enabled=CLUNGCRAFT_CONSOLE_ENABLED=true
for invalid in "$enabled" CLUNGCRAFT_CONSOLE_OWNER=123456789012345678 CLUNGCRAFT_CONSOLE_GUILD=987654321098765432 CLUNGCRAFT_CONSOLE_CHANNEL_IDS=123456789012345678; do
  printf '%s\n' "$url" "$channels" "$invalid" >"$gateway"; reject 'Unexpected setting'
done
rm "$gateway"
echo "$enabled" >"$worker"; reject 'Unexpected setting'
rm "$worker"
echo "$enabled" >"$chat"; reject 'requires explicit chat channels'
printf '%s\n' "$rooms" CLUNGCRAFT_CONSOLE_ENABLED=false >"$chat"; reject 'Invalid setting'
printf '%s\n' "$rooms" "$enabled" "$enabled" >"$chat"; reject 'duplicate'
printf '%s\n' "$rooms" "$enabled" >"$chat"; reject 'updated camera'
echo CLUNGCRAFT_CONSOLE_SOCKET >"$data/camera/watch.py"
chmod 640 "$data/camera/watch.py"
prepare_craft
configure_craft
grep -Fxq "EnvironmentFile=-$chat" "$chat_dropin"
grep -Fxq "EnvironmentFile=-$chat" "$dropin"
if grep -q 'gateway.env' "$dropin"; then die "Console depends on watch configuration"; fi
grep -Fxq 'SupplementaryGroups=clungcraft-console' "$dropin"
grep -Fxq 'SupplementaryGroups=clungcraft-console' "$console"
grep -Fxq 'RuntimeDirectory=clungcraft-console' "$console"
grep -Fxq 'Environment=CLUNGCRAFT_CONSOLE_GID=19055' "$console"
grep -Fxq 'Environment=CLUNGCRAFT_CONSOLE_SOCKET=/run/clungcraft-console/server.sock' "$console"
printf '%s\n' "$url" "$channels" >"$gateway"
prepare_craft
configure_craft
grep -Fxq "EnvironmentFile=-$gateway" "$dropin"
grep -Fxq "EnvironmentFile=-$chat" "$dropin"
if grep -q 'clungcraft-console' "$chat_dropin" "$units/clungus-craft-worker.service"; then die "Console group granted to a worker"; fi
[[ $(grep -Fxc 'SupplementaryGroups=clungcraft-console' "$dropin") == 1 ]]
untrusted=$data/camera/watch.py reject 'updated camera'
echo "$rooms" >"$chat"
prepare_craft
configure_craft
[[ ! -e $console ]] && ! grep -Eq 'SupplementaryGroups|chat\.env' "$dropin" || die "Console still enabled"
grep -Fxq "EnvironmentFile=-$gateway" "$dropin"
grep -Fxq "EnvironmentFile=-$chat" "$chat_dropin"
rm "$gateway" "$chat"
mock_group=123 reject 'root:root camera image'
untrusted=$image reject 'root:root camera image'
chmod 644 "$image"; reject 'mode 0600'
chmod 600 "$image"
echo nope >"$image"; reject 'SquashFS header'
mv "$image" "$work/unsafe"; ln -s "$work/unsafe" "$image"; reject 'root:root camera image'
rm "$image"; reject 'Missing camera filesystem'
ln -s "$work/extracted" "$rootfs"; reject 'Unsafe camera rootfs'
[[ ! -e $work/docker ]]
rm "$craft_root/enabled"; reject 'unsafe Clungcraft file'
echo 'Clungcraft guest tests passed'
