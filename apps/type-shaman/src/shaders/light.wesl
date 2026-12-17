import bevy_ui_render::ui_vertex_output::UiVertexOutput;
import bevy_render::view::View;
import bevy_render::globals::Globals;
import type_shaman::shaders::common::{energy_flicker, edge_fade};

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(1) @binding(0) var<uniform> material: LightMaterial;

struct LightMaterial {
    tint: vec4<f32>,
    params: vec4<f32>,
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let t: f32 = globals.time;
    let aspect: f32 = in.size.x / max(in.size.y, 1.0);
    let center: vec2<f32> = vec2<f32>(material.params.x, material.params.y);
    let d: f32 = length((in.uv - center) * vec2<f32>(aspect, 1.0));
    let flick: f32 = energy_flicker(t) + 0.04 * sin(t * 26.0) * sin(t * 3.0);
    let radius: f32 = material.params.z;
    let falloff: f32 = exp(-d * radius);
    let core: f32 = exp(-d * radius * 2.4);
    let ef: f32 = edge_fade(in.uv);
    let a: f32 = clamp((falloff * 0.36 + core * 0.14) * flick, 0.0, 0.8) * ef;
    let col: vec3<f32> = mix(vec3<f32>(0.92, 0.30, 0.07), vec3<f32>(1.0, 0.62, 0.22), core);
    return vec4<f32>(col * material.tint.rgb * ef, a);
}
