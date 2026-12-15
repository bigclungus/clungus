# type shamans

A small Bevy 0.16 app compiled to wasm and hosted at `https://apps.clung.us/clungus/shaman/`. Six clickable implements (pebble, knotted cord, forked stick, shell, clod of dirt, ember) each check a type (`i32`, `String`, `Option<T>`, `Result<T, E>`, `&str`, `u8`) and print a Grug-voice divination. Space casts at a random implement.

The theme is a playful, abstract type-shaman toy inspired by Grug's type shamans and made on unceded Lisjan Ohlone land. It does not reproduce or represent Ohlone ceremony, regalia, or language.

## Layout

- `src/lib.rs` — the Bevy app (`#[wasm_bindgen(start)]`).
- `build.sh` — builds the wasm target and runs `wasm-bindgen` into `infra/apps/clungus-site/shaman/`.
- Generated site artifacts committed in `infra/apps/clungus-site/shaman/`: `index.html`, `shaman.js`, `shaman_bg.wasm`.
- `infra/apps/clungus-site/server.mjs` serves `/shaman/` static assets alongside the homepage.

## Build notes

Built on the Clungus host with:

- Rust 1.100.1 (`wasm32-unknown-unknown` target).
- `wasm-bindgen-cli` 0.2.130 (prebuilt musl binary), matching the lockfile's `wasm-bindgen` crate.
- No system C toolchain is installed on the host; `zig 0.15.2` (`zig cc` through `~/.local/bin/zigcc`) links host proc-macros and build scripts.
- Bevy features are trimmed to `bevy_winit`, `bevy_ui`, `bevy_log`, `webgl2`, `web`, `default_font`, which embeds FiraMono-subset for UI text.
- Binaryen `wasm-opt -O1 --strip-debug` reduced the 48 MB cargo artifact to about 19.4 MB. The name custom section was stripped (about 29 MB of symbols).

Deploy the site with:

```bash
clungus-app publish clungus infra/apps/clungus-site
```
