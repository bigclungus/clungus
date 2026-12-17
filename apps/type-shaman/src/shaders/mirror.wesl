import bevy_ui_render::ui_vertex_output::UiVertexOutput;
import bevy_render::view::View;
import bevy_render::globals::Globals;
import type_shaman::shaders::common::edge_fade;

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(1) @binding(0) var<uniform> material: MirrorMaterial;

struct MirrorMaterial {
    tint: vec4<f32>,
    params: vec4<f32>,
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let t: f32 = globals.time;
    let c: vec2<f32> = (in.uv - vec2<f32>(0.5, 0.5)) * in.size;
    let r: f32 = min(in.size.x, in.size.y) * 0.44;
    let d: f32 = length(c);
    let body: f32 = 1.0 - smoothstep(r - 1.6, r, d);
    if body < 0.001 {
        return vec4<f32>(0.0, 0.0, 0.0, 0.0);
    }

    // polished obsidian disc
    let seed: f32 = material.params.x;
    var col: vec3<f32> = vec3<f32>(0.055, 0.065, 0.095);

    // broad sweeping glassy glare
    let band: f32 = sin(c.x * 0.085 + c.y * 0.06 + t * (0.85 + 0.35 * seed));
    let glare: f32 = pow(max(0.0, 0.5 + 0.5 * band), 9.0);
    let glint: vec3<f32> = 0.5 + 0.5 * cos(6.28318 * (vec3<f32>(0.0, 0.33, 0.67) + 0.40 * sin(c.y * 0.075 + t * 0.55 + seed * 4.0)));
    col = col + glint * glare * 0.40;

    // narrow travelling highlight
    let streak: f32 = pow(max(0.0, sin((c.x - c.y * 0.35) * 0.13 + t * 0.65 + seed * 5.0)), 18.0);
    col = col + vec3<f32>(0.82, 0.88, 1.0) * streak * 0.34;

    // faint warm shimmer reflected from the fire on the right
    let warm: f32 = smoothstep(0.08, 0.44, in.uv.x) * (0.40 + 0.18 * sin(t * 1.9 + seed));
    col = col + vec3<f32>(0.55, 0.23, 0.07) * warm * 0.26;

    // dark polished rim and a bevel catch
    let bevel: f32 = smoothstep(r - 7.0, r - 3.4, d) * (1.0 - smoothstep(r - 3.4, r - 1.8, d));
    col = col + vec3<f32>(0.46, 0.44, 0.40) * bevel * 0.45;
    let rim: f32 = smoothstep(r - 2.2, r - 0.6, d);
    col = mix(col, vec3<f32>(0.13, 0.12, 0.12), rim * 0.85);

    col = mix(col, col * material.tint.rgb, 0.22);
    let ef: f32 = edge_fade(in.uv);
    return vec4<f32>(col * ef, body * ef);
}
