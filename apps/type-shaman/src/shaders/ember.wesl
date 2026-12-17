import bevy_ui_render::ui_vertex_output::UiVertexOutput;
import bevy_render::view::View;
import bevy_render::globals::Globals;
import type_shaman::shaders::common::{fbm, hash11, energy_flicker, edge_fade};

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(1) @binding(0) var<uniform> material: EmberMaterial;

struct EmberMaterial {
    tint: vec4<f32>,
    params: vec4<f32>,
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let t: f32 = globals.time;
    let p: vec2<f32> = in.uv * in.size;
    let flick: f32 = energy_flicker(t);
    let heat_boost: f32 = 1.0 + material.params.x * 0.35;
    let center: vec2<f32> = vec2<f32>(in.size.x * 0.5, in.size.y * 0.80);
    let r: f32 = in.size.x * 0.245;
    let rel: vec2<f32> = p - center;

    var rgb: vec3<f32> = vec3<f32>(0.0);
    var alpha: f32 = 0.0;

    // warm halo around the ember
    let d: f32 = length(rel);
    let halo: f32 = exp(-d / (r * 1.9)) * (0.34 + 0.16 * flick) * heat_boost;
    rgb = vec3<f32>(1.0, 0.38, 0.09);
    alpha = clamp(halo, 0.0, 0.6);

    // smoke plume rising above the ember
    if (p.y < center.y) {
        let age: f32 = clamp((center.y - p.y) / (center.y - 3.0), 0.0, 1.0);
        let sway: f32 = sin(t * 0.9 + age * 5.0) * 0.11 * age + sin(t * 1.7 + age * 9.0) * 0.035 + sin(t * 0.23 + age * 3.0) * 0.09 * age;
        let sx: f32 = (p.x - center.x) / in.size.x + sway;
        let column: f32 = exp(-(sx * sx) / (0.012 + age * 0.085));
        let smoke_n: f32 = fbm(vec2<f32>(p.x * 0.055 + sway * 4.0 + t * 0.12, p.y * 0.035 - t * 0.55));
        let wisp: f32 = smoothstep(0.30, 0.84, smoke_n * 0.80 + column * 0.62) * column;
        let fade: f32 = smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.52, 1.0, age));
        let smoke_a: f32 = clamp(wisp * fade * 0.85 * (0.8 + 0.2 * heat_boost), 0.0, 1.0);
        let warm: vec3<f32> = vec3<f32>(0.78, 0.52, 0.38);
        let cool: vec3<f32> = vec3<f32>(0.52, 0.56, 0.64);
        let smoke_rgb: vec3<f32> = mix(warm, cool, smoothstep(0.0, 0.45, age)) * (0.62 + 0.45 * smoke_n);
        rgb = mix(rgb, smoke_rgb, smoke_a * (1.0 - alpha * 0.3));
        alpha = max(alpha, smoke_a);
    }

    // the ember itself: dark crust, glowing cracks, hot core
    let orb: f32 = 1.0 - smoothstep(r * 0.82, r * 1.04, d);
    if (orb > 0.001) {
        let cell: f32 = fbm(vec2<f32>(p.x * 0.16 + t * 0.35, p.y * 0.16 - t * 0.25));
        let crust: f32 = fbm(vec2<f32>(p.x * 0.30 - t * 0.2, p.y * 0.30 + t * 0.15));
        let core: f32 = 1.0 - smoothstep(0.0, r * 0.68, d);
        let hot: f32 = clamp((cell * 0.9 + core * 0.85) * flick * heat_boost, 0.0, 1.6);
        var orb_rgb: vec3<f32> = mix(vec3<f32>(0.16, 0.07, 0.05), vec3<f32>(0.95, 0.25, 0.04), smoothstep(0.20, 0.65, crust * (0.6 + flick)));
        orb_rgb = mix(orb_rgb, vec3<f32>(1.0, 0.72, 0.22), smoothstep(0.55, 1.05, hot));
        orb_rgb = mix(orb_rgb, vec3<f32>(1.0, 0.96, 0.78), smoothstep(0.95, 1.45, hot));
        rgb = mix(rgb, orb_rgb, orb);
        alpha = max(alpha, orb);
    }

    // a few sparks drifting up from the ember
    for (var i: i32 = 0; i < 3; i = i + 1) {
        let seed: f32 = f32(i) * 5.13 + 3.1;
        let phase: f32 = fract(t * (0.28 + 0.12 * hash11(seed)) + hash11(seed + 1.3));
        let sx: f32 = 0.5 + (hash11(seed + 2.7) - 0.5) * 0.55 + sin(t * 2.0 + seed) * 0.07 * phase;
        let sy: f32 = 0.80 - phase * 0.72;
        let sp: vec2<f32> = vec2<f32>((sx - in.uv.x) * in.size.x, (sy - in.uv.y) * in.size.y);
        let dot_a: f32 = (1.0 - smoothstep(0.0, 2.6, length(sp))) * (1.0 - phase) * (0.55 + 0.45 * sin(t * 19.0 + seed));
        if dot_a > 0.02 {
            rgb = mix(rgb, vec3<f32>(1.0, 0.80, 0.38), clamp(dot_a, 0.0, 1.0));
            alpha = max(alpha, clamp(dot_a * 1.25, 0.0, 1.0));
        }
    }

    let ef: f32 = edge_fade(in.uv);
    rgb = rgb * mix(vec3<f32>(1.0, 1.0, 1.0), material.tint.rgb, 0.18) * ef;
    return vec4<f32>(rgb, clamp(alpha * ef, 0.0, 1.0));
}
