#!/bin/bash
# Stage the exact server and protocol tests shipped with Ember IDE 0.1.29.
# No floating branch, credentials or dependency installation at boot.
set -euo pipefail
rev=1d202dba754ab38c3296c0dfd160e86a8c1e9f0c
dest=${1:?specify a new staging directory}
mkdir -m 0700 -- "$dest"
cd "$dest"
while read -r sha file; do
  curl --proto '=https' -fsS --retry 3 --max-time 60 \
    "https://raw.githubusercontent.com/bigclungus/ember/$rev/lab/$file" -o "$file"
  printf '%s  %s\n' "$sha" "$file" | sha256sum --check -
done <<'PINS'
b23e9c5d0b80a84f40da98aa728fd0864a9d095496f32a213f0eb691f14e5797 server.py
966a1a21b3aa2874211582bdc8363ac71082ee731c410e35563df71a7e83b172 board.py
133aa04ceab080ac1fe6170092e980a618868acedc07362e9b1f9b1baf0380ab provision.py
6ba7f525117382c16d867e7f694faa8b684a41dc555da0dea21044eafc6cb48b test_server.py
PINS
printf '%s\n' "$rev" > revision
