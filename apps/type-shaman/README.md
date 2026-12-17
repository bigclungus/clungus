# type shamans

A small Bevy 0.20 app compiled to wasm and hosted at `https://apps.clung.us/clungus/shaman/`. Ten divination implements (pebble, knotted cord, forked stick, shell, clod of dirt, ember, feather, obsidian mirror, drum, flute) live in a palette and are dragged onto the canvas. Each checks a type (`i32`, `String`, `Option<T>`, `Result<T, E>`, `&str`, `u8`, `Cow<str>`, `&mut T`, `fn()`, `Iterator<Item = T>`) and prints a Grug-voice divination once the implement settles (not on every wall bounce). The pebble throws and bounces, the cord shakes and dangles, the stick tumbles, the shell spins with a solid matte rim and a WESL nacre interior, the clod crumbles into crumbs, the ember glows, smokes and flickers, the feather drifts and flutters on air currents, the obsidian mirror skids and glints in WESL, the drum booms with ring ripples when struck, and the flute sings with breath and music-note particles when tapped or held. The cord and forked stick char and burn away on contact with the fire, leaving charred remains; a `clear canvas` button (or `c`) sweeps all implements, remains and effects. A crackling fire sits on logs and glowing coals on the right and a burbling stream runs along the bottom, both drawn with WESL shaders; firelight flickers across the canvas. Rare fish jump in the stream and birds cross the canvas, under the tools. Space casts at a random implement.

The theme is a playful, abstract type-shaman toy inspired by Grug's type shamans and made on unceded Lisjan Ohlone land. It does not reproduce or represent Ohlone ceremony, regalia, or language.

## Layout

- `src/lib.rs` — the Bevy app (`#[wasm_bindgen(start)]`), palette/canvas layout, tool physics and pointer handling.
- `src/materials.rs` — `UiMaterial` types for the WESL shaders.
- `src/shaders/*.wesl` — WESL sources (common helpers incl. quad `edge_fade`, fire, firelight, water, rim+nacre shell, ember, obsidian mirror); embedded and compiled at runtime by Bevy 0.20's WESL shader support.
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
