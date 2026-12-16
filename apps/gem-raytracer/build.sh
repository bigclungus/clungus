#!/usr/bin/env bash
# Build the gem raytracer Bevy wasm app and copy the web bundle into the clungus site app.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
OUT=../../infra/apps/clungus-site/gem
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
cargo build --release --target wasm32-unknown-unknown
wasm-bindgen --target web \
  --out-dir "$OUT" \
  --out-name gem \
  "$TARGET_DIR/wasm32-unknown-unknown/release/gem_raytracer.wasm"
rm -f "$OUT/gem.d.ts" "$OUT/gem_bg.wasm.d.ts"
mkdir -p "$OUT/assets/shaders"
cp assets/shaders/gem.wesl "$OUT/assets/shaders/gem.wesl"
cp index.html "$OUT/index.html"
echo "built gem bundle in $OUT"
