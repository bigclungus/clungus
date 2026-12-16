# type shamans

A small Bevy 0.20 app compiled to wasm and hosted at `https://apps.clung.us/clungus/shaman/`. Six divination implements (pebble, knotted cord, forked stick, shell, clod of dirt, ember) live in a palette and are dragged onto the canvas. Each checks a type (`i32`, `String`, `Option<T>`, `Result<T, E>`, `&str`, `u8`) and prints a Grug-voice divination. The pebble throws and bounces, the cord shakes and dangles, the stick tumbles, the shell spins with a WESL nacre shader, the clod crumbles into crumbs, and the ember glows, smokes and flickers. A crackling fire sits on the right and a burbling stream runs along the bottom, both drawn with WESL shaders; firelight flickers across the canvas. Space casts at a random implement.

The theme is a playful, abstract type-shaman toy inspired by Grug's type shamans and made on unceded Lisjan Ohlone land. It does not reproduce or represent Ohlone ceremony, regalia, or language.

## Layout

- `src/lib.rs` — the Bevy app (`#[wasm_bindgen(start)]`), palette/canvas layout, tool physics and pointer handling.
- `src/materials.rs` — `UiMaterial` types for the WESL shaders.
- `src/shaders/*.wesl` — WESL sources (common helpers, fire, firelight, water, nacre shell, ember); embedded and compiled at runtime by Bevy 0.20's WESL shader support.
- `build.sh` — builds the wasm target and runs `wasm-bindgen` into `infra/apps/clungus-site/shaman/`.
- Generated site artifacts committed in `infra/apps/clungus-site/shaman/`: `index.html`, `shaman.js`, `shaman_bg.wasm`.
- `infra/apps/clungus-site/server.mjs` serves `/shaman/` static assets alongside the homepage.

## Build notes

Built on the Clungus host with:

- Rust 1.100.1 (`wasm32-unknown-unknown` target).
- `wasm-bindgen-cli` 0.2.130 (prebuilt musl binary), matching the lockfile's `wasm-bindgen` crate.
- No system C toolchain is installed on the host; `zig 0.15.2` (`zig cc` through `~/.local/bin/zigcc`) links host proc-macros and build scripts.
- Bevy features are trimmed to `bevy_winit`, `bevy_ui`, `bevy_ui_render`, `bevy_log`, `webgl2`, `web`, `default_font`, which embeds FiraMono-subset for UI text. `bevy_ui_render` is required in Bevy 0.20 for any UI or `MaterialNode` rendering; without it the canvas clears but stays blank.
- Binaryen `wasm-opt -O1 --strip-debug` reduced the 86 MB wasm-bindgen artifact to about 30.2 MB. The name custom section was stripped.

Deploy the site with:

```bash
clungus-app publish clungus infra/apps/clungus-site
```
