import bevy_ui_render::ui_vertex_output::UiVertexOutput;
import bevy_render::view::View;
import bevy_render::globals::Globals;
import type_shaman::shaders::common::{fbm, vnoise};

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(1) @binding(0) var<uniform> material: WaterMaterial;

struct WaterMaterial {
    tint: vec4<f32>,
    params: vec4<f32>,
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let t: f32 = globals.time;
    let p: vec2<f32> = in.uv * in.size;
    let base: vec3<f32> = material.tint.rgb;

    // flowing body of the stream
    let n1: f32 = fbm(vec2<f32>(p.x * 0.030 - t * 0.85, p.y * 0.055 + t * 0.30));
    let n2: f32 = fbm(vec2<f32>(p.x * 0.085 + t * 0.55, p.y * 0.14 - t * 0.70));
    let ripple: f32 = sin(p.x * 0.075 + t * 2.1 + n1 * 7.0 + sin(p.y * 0.21 - t * 1.7) * 1.5);
    let caustic: f32 = smoothstep(0.42, 0.92, n1 * 0.7 + n2 * 0.5 + 0.16 * ripple);

    var col: vec3<f32> = base * (0.55 + 0.5 * n2);
    col = mix(col, vec3<f32>(0.62, 0.88, 0.90), caustic * 0.5);
    let streak: f32 = smoothstep(0.80, 1.0, n2) * smoothstep(0.28, 0.62, n1);
    col = col + vec3<f32>(0.34, 0.48, 0.44) * streak * 0.8;

    // shoreline froth along the top edge of the strip
    let foam_band: f32 = 1.0 - smoothstep(0.0, 0.17, in.uv.y);
    let foam_n: f32 = fbm(vec2<f32>(p.x * 0.075 + t * 0.55, in.uv.y * 5.0));
    let foam: f32 = smoothstep(0.42, 0.84, foam_n + foam_band * 0.48) * foam_band;
    col = mix(col, vec3<f32>(0.84, 0.92, 0.88), clamp(foam * 1.45, 0.0, 1.0));

    // burbling bubbles drifting with the current
    let bub: f32 = vnoise(vec2<f32>(p.x * 0.09 - t * 1.1, p.y * 0.17 + sin(p.x * 0.05 + t * 1.3) * 0.5));
    let bubble: f32 = smoothstep(0.76, 0.88, bub) * (1.0 - foam_band * 0.55);
    col = mix(col, vec3<f32>(0.92, 0.98, 0.96), bubble * 0.85);

    // gentle darkening toward the bottom bank
    col = col * (0.80 + 0.20 * (1.0 - in.uv.y));
    return vec4<f32>(col, 0.97);
}
