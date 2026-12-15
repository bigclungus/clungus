#!/usr/bin/env bash
# Build the type-shaman Bevy wasm app and copy the web bundle into the clungus site app.
# Needs: rustup with target wasm32-unknown-unknown, wasm-bindgen-cli matching the lockfile
# wasm-bindgen version, and a working host linker for proc-macros/build scripts (this host has
# no C toolchain, so .cargo/config.toml points the host linker at `zigcc`, a wrapper around
# `zig cc`, installed under ~/.local/bin).
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cargo build --release --target wasm32-unknown-unknown
wasm-bindgen --target web \
  --out-dir ../../infra/apps/clungus-site/shaman \
  --out-name shaman \
  target/wasm32-unknown-unknown/release/type_shaman.wasm
rm -f ../../infra/apps/clungus-site/shaman/shaman.d.ts ../../infra/apps/clungus-site/shaman/shaman_bg.wasm.d.ts
# Optional size pass when binaryen's wasm-opt is available; strip the name section first.
echo "built shaman bundle in ../../infra/apps/clungus-site/shaman"
