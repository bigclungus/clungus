import bevy_ui_render::ui_vertex_output::UiVertexOutput;
import bevy_render::view::View;
import bevy_render::globals::Globals;
import type_shaman::shaders::common::edge_fade;

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(1) @binding(0) var<uniform> material: ShellMaterial;

struct ShellMaterial {
    tint: vec4<f32>,
    params: vec4<f32>,
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let t: f32 = globals.time;
    let p: vec2<f32> = (in.uv - vec2<f32>(0.5, 0.56)) * in.size;

    // scalloped dome with a flat hinge at the bottom
    let q: vec2<f32> = p / vec2<f32>(in.size.x * 0.47, in.size.y * 0.43);
    let dome: f32 = length(vec2<f32>(q.x, q.y + 0.12)) - 1.0;
    let bottom: f32 = (p.y - in.size.y * 0.30) / (in.size.y * 0.4);
    let d: f32 = max(dome, bottom);
    let body: f32 = 1.0 - smoothstep(-0.035, 0.0, d);
    if body < 0.001 {
        return vec4<f32>(0.0, 0.0, 0.0, 0.0);
    }

    // growth ridges radiating from the hinge
    let rel: vec2<f32> = vec2<f32>(p.x, p.y - in.size.y * 0.30);
    let ang: f32 = atan2(rel.x, -rel.y);
    let ridge: f32 = 0.5 + 0.5 * cos(ang * 26.0 + 0.8 * sin(length(rel) * 0.25));

    // solid outer shell, like the plain palette shell: matte tan rim with ridges and a dark lip
    let shell_base: vec3<f32> = vec3<f32>(0.76, 0.68, 0.55);
    var rim_col: vec3<f32> = shell_base * (0.82 + 0.22 * ridge);
    let hinge: f32 = 1.0 - smoothstep(0.0, in.size.y * 0.075, abs(p.y - in.size.y * 0.30));
    rim_col = mix(rim_col, vec3<f32>(0.48, 0.38, 0.28), hinge * 0.55);
    let lip: f32 = smoothstep(-0.11, -0.01, d);
    rim_col = rim_col * mix(1.0, 0.66, lip);

    // thin-film nacre only on the interior, inset from the rim
    let inner: f32 = 1.0 - smoothstep(-0.24, -0.14, d);
    let phase: f32 = length(rel) * 0.075 + sin(ang * 3.0 + t * 0.6) * 0.45 + q.y * 0.2 + t * 0.20 * (0.25 + material.params.x);
    let irid: vec3<f32> = 0.5 + 0.5 * cos(6.28318 * (phase + vec3<f32>(0.0, 0.33, 0.67)));
    let pearl: vec3<f32> = vec3<f32>(0.86, 0.82, 0.73) * (0.76 + 0.24 * ridge);
    var nacre: vec3<f32> = mix(pearl, irid * vec3<f32>(0.95, 0.90, 1.0), 0.48 + 0.18 * material.params.y);
    nacre = mix(nacre, nacre * material.tint.rgb * 1.6, 0.16);
    let spec: f32 = pow(clamp(0.5 + 0.5 * sin(phase * 5.0 - t * 1.4 + ang * 2.0), 0.0, 1.0), 6.0);
    nacre = nacre + vec3<f32>(1.0, 0.97, 0.88) * spec * 0.42;
    nacre = nacre * (0.90 + 0.10 * ridge);

    let col: vec3<f32> = mix(rim_col, nacre, inner);
    let a: f32 = body * edge_fade(in.uv);
    return vec4<f32>(col * edge_fade(in.uv), a);
}
