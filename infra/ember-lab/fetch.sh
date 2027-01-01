#!/bin/bash
# Stage the pinned board bridge and protocol tests from Ember.
# No floating branch, credentials or dependency installation at boot.
set -euo pipefail
rev=62bbfc21cad9fed70aa89ab0821dd9652e6473f8
dest=${1:?specify a new staging directory}
mkdir -m 0700 -- "$dest"
cd "$dest"
while read -r sha file; do
  curl --proto '=https' -fsS --retry 3 --max-time 60 \
    "https://raw.githubusercontent.com/bigclungus/ember/$rev/lab/$file" -o "$file"
  printf '%s  %s\n' "$sha" "$file" | sha256sum --check -
done <<'PINS'
5bde6bda63ca7771227c60fed79412fda0c0ff578751bc662a53826706a2b7b0 server.py
a4dd1b33835066b51d815f73ffea3890e26a12773b63fc9d44c05a0f574adca4 bridge.py
2dff14f814f9151619702acff0f2a7d843beb587142db11dc86885d769861d94 test_bridge.py
966a1a21b3aa2874211582bdc8363ac71082ee731c410e35563df71a7e83b172 board.py
133aa04ceab080ac1fe6170092e980a618868acedc07362e9b1f9b1baf0380ab provision.py
6ba7f525117382c16d867e7f694faa8b684a41dc555da0dea21044eafc6cb48b test_server.py
PINS
printf '%s\n' "$rev" > revision
