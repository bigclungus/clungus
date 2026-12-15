#!/usr/bin/env bash
# Build a read-only amd64 filesystem. Game assets and credentials never enter the build.
set -euo pipefail
umask 077
out=${1:?Usage: build-craft-root.sh /absolute/private/path}
[[ $out == /* ]]
mkdir -p "$out"
chmod 0700 "$out"
build=$(mktemp -d "$out/.rootfs.XXXXXXXX")
trap 'rm -rf -- "$build"' EXIT
cd "${CLUNGCRAFT_DIR:-$HOME/dev/clungcraft}"
docker buildx build --platform linux/amd64 --load -f camera/linux/Dockerfile -t clungcraft-camera:1.21.11 .
cid=$(docker create --platform linux/amd64 clungcraft-camera:1.21.11)
trap 'docker rm "$cid" >/dev/null; rm -rf -- "$build"' EXIT
# Squash the exported filesystem with native build tools, even on Apple Silicon.
docker export "$cid" | docker run --rm -i --mount "type=bind,src=$build,dst=/output" \
  debian:trixie-slim bash -ec '
    apt-get update -qq </dev/null
    apt-get install --no-install-recommends -y -qq squashfs-tools </dev/null
    mkdir /image
    tar -C /image -xf -
    test -x /image/usr/bin/bash
    test -f /image/opt/clungcraft/camera/watch.py
    mkdir -p /image/{proc,sys,dev,run,tmp,state}
    mksquashfs /image /output/rootfs.squashfs.new -comp zstd -Xcompression-level 8 -processors 3 -noappend -no-progress -all-root
    unsquashfs -s /output/rootfs.squashfs.new
    chmod 0600 /output/rootfs.squashfs.new
    chown --reference=/output /output/rootfs.squashfs.new
  '
mv "$build/rootfs.squashfs.new" "$out/rootfs.squashfs"
