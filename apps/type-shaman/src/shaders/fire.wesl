import bevy_ui_render::ui_vertex_output::UiVertexOutput;
import bevy_render::view::View;
import bevy_render::globals::Globals;
import type_shaman::shaders::common::{fbm, hash11, energy_flicker, edge_fade};

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(1) @binding(0) var<uniform> material: FireMaterial;

struct FireMaterial {
    tint: vec4<f32>,
    params: vec4<f32>,
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let t: f32 = globals.time;
    let p: vec2<f32> = in.uv * in.size;
    let x: f32 = (in.uv.x - 0.5) * 2.0;
    let h: f32 = 1.0 - in.uv.y;
    let flick: f32 = energy_flicker(t);

    var rgb: vec3<f32> = vec3<f32>(0.0);
    var alpha: f32 = 0.0;

    // soft halo around the base of the fire
    let glow_d: f32 = length(vec2<f32>((in.uv.x - 0.5) * in.size.x, (in.uv.y - 0.80) * in.size.y));
    let glow_a: f32 = exp(-glow_d / (in.size.x * 0.42)) * 0.45 * flick;
    rgb = vec3<f32>(1.0, 0.36, 0.08);
    alpha = clamp(glow_a, 0.0, 0.6);

    // glowing coal bed
    let coal_d: f32 = length(vec2<f32>(x * 1.05, (h - 0.17) * 3.2));
    let coal_mask: f32 = 1.0 - smoothstep(0.55, 0.98, coal_d);
    let crack: f32 = fbm(vec2<f32>(x * 4.2, h * 6.0 - t * 0.35));
    let coal_glow: f32 = clamp(smoothstep(0.40, 0.80, crack) * coal_mask * (0.75 + 0.35 * flick), 0.0, 1.0);
    let coal_rgb: vec3<f32> = mix(vec3<f32>(0.07, 0.035, 0.025), vec3<f32>(1.0, 0.34, 0.05), coal_glow);
    rgb = mix(rgb, coal_rgb, coal_mask);
    alpha = max(alpha, coal_mask);

    // flame tongues
    let warp: f32 = sin(h * 9.0 - t * 3.0 + x * 2.0) * 0.14 + sin(t * 1.7 + x * 5.0) * 0.06;
    let n1: f32 = fbm(vec2<f32>(x * 2.4 + warp, h * 3.4 - t * 1.9));
    let n2: f32 = fbm(vec2<f32>(x * 5.5 - warp, h * 6.2 - t * 2.7));
    let height_mask: f32 = smoothstep(0.0, 0.22, h) * (1.0 - smoothstep(0.52, 1.0, h));
    let width: f32 = (0.64 + 0.28 * sin(h * 3.0 + t * 0.7)) * (1.0 - h * 0.74);
    let cx: f32 = abs(x + warp * 0.30) / max(width, 0.06);
    let body: f32 = 1.0 - smoothstep(0.35, 1.0, cx + (0.55 - n1) * 0.9);
    let flame: f32 = clamp(body * (0.55 + n2 * 0.95) * height_mask * 1.65, 0.0, 1.0);
    let heat: f32 = clamp(flame * (1.25 + 0.35 * n2), 0.0, 1.6);
    let flame_a: f32 = smoothstep(0.04, 0.38, flame);
    var flame_rgb: vec3<f32> = mix(vec3<f32>(0.55, 0.06, 0.015), vec3<f32>(1.0, 0.36, 0.05), smoothstep(0.15, 0.55, heat));
    flame_rgb = mix(flame_rgb, vec3<f32>(1.0, 0.86, 0.42), smoothstep(0.60, 1.10, heat));
    rgb = mix(rgb, flame_rgb, flame_a);
    alpha = max(alpha, flame_a);

    // rising sparks
    for (var i: i32 = 0; i < 7; i = i + 1) {
        let seed: f32 = f32(i) * 7.31 + 1.7;
        let phase: f32 = fract(t * (0.32 + 0.10 * hash11(seed)) + hash11(seed + 1.3));
        let sx: f32 = 0.5 + (hash11(seed + 2.7) - 0.5) * 0.85 + sin(t * 2.0 + seed) * 0.06 * phase;
        let sy: f32 = 0.92 - phase * 0.95;
        let sp: vec2<f32> = vec2<f32>((sx - in.uv.x) * in.size.x, (sy - in.uv.y) * in.size.y);
        let r: f32 = 1.4 + 1.8 * hash11(seed + 4.1);
        let dot_a: f32 = (1.0 - smoothstep(0.0, r * 2.2, length(sp))) * (1.0 - phase) * (0.55 + 0.45 * sin(t * 21.0 + seed));
        if dot_a > 0.02 {
            let dot_rgb: vec3<f32> = mix(vec3<f32>(1.0, 0.42, 0.10), vec3<f32>(1.0, 0.88, 0.55), hash11(seed + 5.3));
            rgb = mix(rgb, dot_rgb, clamp(dot_a, 0.0, 1.0));
            alpha = max(alpha, clamp(dot_a * 1.3, 0.0, 1.0));
        }
    }

    // coal bed over halo, tint from material; feather to zero at quad edges so no rectangle shows
    let ef: f32 = edge_fade(in.uv);
    rgb = rgb * mix(vec3<f32>(1.0, 1.0, 1.0), material.tint.rgb, 0.25) * ef;
    return vec4<f32>(rgb, clamp(alpha * ef, 0.0, 1.0));
}
