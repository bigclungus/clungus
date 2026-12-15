#!/usr/bin/env bash
# First installation only. On a replacement root the guest bootstrap restores the units.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
input=$PWD
data=/var/lib/clungus
private=$data/private/craft
tag=clungcraft-camera:1.21.11
[[ $EUID != 0 && $(id -un) == core ]] || { echo 'Run as the core operator' >&2; exit 1; }
mountpoint -q "$data"
[[ $(uname -m) == x86_64 ]]
sudo test -f "$data/private/relaypool.env"
sudo test -x "$data/relaypool/bin/relaypool"
for path in "$data/camera" "$data/clungcraft" "$data/craft-runtime" "$data/tools/bin/bun" "$private"; do
  if sudo test -e "$path" || sudo test -L "$path"; then
    echo "Existing installation at $path. Use guest.sh craft to restore services." >&2
    exit 1
  fi
done
sha256sum --strict -c SHA256SUMS
inputs=(game.tar bun.tgz eula.txt craft.tar.gz install-craft.sh)
for f in rootfs.squashfs camera.tar.gz gateway.env worker.env chat.env; do
  if [[ $f == camera.tar.gz && -f rootfs.squashfs ]]; then continue; fi
  if [[ -f $f ]]; then inputs+=("$f"); fi
done
for f in "${inputs[@]}"; do
  [[ -f $f && ! -L $f ]] && grep -Fxq -- "$f" <(cut -c 67- SHA256SUMS) ||
    { echo "Missing or unverified transfer file: $f" >&2; exit 1; }
done
grep -qx eula=true eula.txt
export PATH=/opt/clungus/current/bin:/usr/bin:/bin
work=$(sudo mktemp -d "$data/.stage-craft.XXXXXXXX")
sudo chown core:core "$work"
trap 'sudo rm -rf -- "$work"' EXIT
# Keep package managers and their temporary files off the replaceable root.
export HOME=$work/home TMPDIR=$work/tmp
mkdir "$HOME" "$TMPDIR"
cd "$work"
tar -xzf "$input/craft.tar.gz"
tar -xzf "$input/bun.tgz" package/bin/bun
export PATH="$work/package/bin:$PATH"
[[ $(bun --version) == 1.3.5 ]]
mkdir camera
tar -C camera -xf "$input/game.tar"
test -s camera/game/versions/1.21.11/1.21.11.jar
test -s camera/game/versions/1.21.11/1.21.11.json
test -s camera/server.jar
sudo chown -R root:19054 camera
sudo chmod -R u=rwX,g=rX,o= camera
payload=()
if [[ -f $input/rootfs.squashfs ]]; then
  sudo bash provision/guest.sh craft-user
  sudo install -m 0640 -o root -g 19054 clungcraft/camera/watch.py camera/watch.py
  sudo install -m 0640 -o root -g 19054 clungcraft/camera/broadcast.py camera/broadcast.py
  sudo install -m 0640 -o root -g 19054 clungcraft/agents/local/overlay.html camera/overlay.html
  sudo install -m 0600 "$input/rootfs.squashfs" camera/rootfs.squashfs
  sudo systemd-run --quiet --collect --wait --pipe -p User=19054 -p Group=19054 \
    -p "RootImage=$work/camera/rootfs.squashfs" -p MountAPIVFS=yes -p PrivateDevices=yes \
    -p TemporaryFileSystem=/tmp:rw,nosuid,nodev,exec,size=256m,mode=1777 \
    -p WorkingDirectory=/opt/clungcraft -p "BindReadOnlyPaths=$work/camera/game/libraries:/game/libraries" \
    -p Environment=HOME=/tmp/camera -p Environment=XDG_RUNTIME_DIR=/tmp/xdg-camera \
    -p Environment=CLUNGCRAFT_LIBRARIES=/game/libraries -p Environment=LIBGL_ALWAYS_SOFTWARE=1 \
    -p Environment=LP_NUM_THREADS=1 -p Environment=JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64 \
    /bin/bash camera/linux/start.sh bash camera/capture/smoke.sh
else
if [[ -f $input/camera.tar.gz ]]; then
  sudo docker load -i "$input/camera.tar.gz"
  cp "$input/camera.tar.gz" provision/
else
  (cd clungcraft && sudo env DOCKER_BUILDKIT=1 docker build -f camera/linux/Dockerfile -t "$tag" .)
  sudo docker save "$tag" | gzip -1 > provision/camera.tar.gz
fi
# The guest engine may identify an amd64 image by its config or manifest digest.
# Pin the tag as loaded on the target, regardless of the builder's image store.
[[ $(sudo docker image inspect -f '{{.Os}}/{{.Architecture}}' "$tag") == linux/amd64 ]]
sudo docker image inspect -f '{{.Id}}' "$tag" > provision/camera.id
payload+=(provision/camera.id provision/camera.tar.gz)
sudo docker run --rm --init --network none --pull=never --read-only \
  --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,exec,size=512m,mode=1777 --shm-size=192m \
  --mount type=bind,src="$work/camera/game/libraries",dst=/game/libraries,readonly \
  "$tag" bash camera/capture/smoke.sh
fi
(
  cd clungcraft
  bun install --frozen-lockfile --ignore-scripts
  bun -e "import 'mineflayer'; import 'mineflayer-pathfinder'; import 'minecraft-protocol'"
)
(
  cd craft-runtime
  CI=true pnpm --config.node-linker=hoisted install --frozen-lockfile --prod --ignore-scripts --child-concurrency=1
  node dist/packages/runtime/src/clungcraft.js --help
  node --input-type=module -e "import {Runtime} from '@temporalio/worker'; await Runtime.instance().shutdown()"
)
# No package scripts or checkout code run as root. Only the operator bootstrap installs units.
sudo install -d -m 0700 -o 19054 -g 19054 camera/state camera/state/server
sudo install -m 0600 -o 19054 -g 19054 "$input/eula.txt" camera/state/server/eula.txt
sudo chown -R root:clungus clungcraft craft-runtime
sudo chmod -R u=rwX,g=rX,o= clungcraft craft-runtime
sudo install -d -m 0755 "$data/tools/bin"
sudo install -m 0755 package/bin/bun "$data/tools/bin/bun"
sudo install -d -m 0700 "$private"
for f in "${payload[@]}" provision/{clungus-camera.service,clungus-craft-worker.service,clungus-craft-overlay.service,guest.sh}; do
  sudo install -m 0600 "$f" "$private/"
done
for f in gateway.env worker.env chat.env; do
  if [[ -f $input/$f ]]; then sudo install -m 0600 "$input/$f" "$private/"; fi
done
if [[ ${CLUNGCRAFT_ZRAM:-0} == 1 ]]; then sudo install -m 0600 /dev/null "$private/compact-swap"; fi
for d in camera clungcraft craft-runtime; do sudo mv -T "$d" "$data/$d"; done
sudo install -m 0600 /dev/null "$private/enabled"
sudo bash "$private/guest.sh" craft
