#!/bin/bash
# Stage the pinned board bridge and protocol tests from Ember.
# No floating branch, credentials or dependency installation at boot.
set -euo pipefail
rev=19f064f4e50e83400974f0a2b437e077dd9c91af
dest=${1:?specify a new staging directory}
mkdir -m 0700 -- "$dest"
cd "$dest"
while read -r sha file; do
  curl --proto '=https' -fsS --retry 3 --max-time 60 \
    "https://raw.githubusercontent.com/bigclungus/ember/$rev/lab/$file" -o "$file"
  printf '%s  %s\n' "$sha" "$file" | sha256sum --check -
done <<'PINS'
5bde6bda63ca7771227c60fed79412fda0c0ff578751bc662a53826706a2b7b0 server.py
4971fc4b30cbee6a9c32e694524b18b92df2054646c16e2f283a6abcc7150faa bridge.py
57927b19cbdcc9aa6b7e9f01a9457de1148ff969bd4ed96b580ee1176f17a43f test_bridge.py
966a1a21b3aa2874211582bdc8363ac71082ee731c410e35563df71a7e83b172 board.py
133aa04ceab080ac1fe6170092e980a618868acedc07362e9b1f9b1baf0380ab provision.py
6ba7f525117382c16d867e7f694faa8b684a41dc555da0dea21044eafc6cb48b test_server.py
PINS
printf '%s\n' "$rev" > revision
