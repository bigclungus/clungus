fn hash11(p: f32) -> f32 {
    var x: f32 = fract(p * 0.1031);
    x = x * (x + 33.33);
    x = x * (x + x);
    return fract(x);
}

fn hash21(p: vec2<f32>) -> f32 {
    var p3: vec3<f32> = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
    p3 = p3 + vec3<f32>(dot(p3, vec3<f32>(p3.y, p3.z, p3.x)) + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

fn vnoise(p: vec2<f32>) -> f32 {
    let i: vec2<f32> = floor(p);
    let f: vec2<f32> = fract(p);
    let u: vec2<f32> = f * f * (vec2<f32>(3.0, 3.0) - 2.0 * f);
    let a: f32 = hash21(i);
    let b: f32 = hash21(i + vec2<f32>(1.0, 0.0));
    let c: f32 = hash21(i + vec2<f32>(0.0, 1.0));
    let d: f32 = hash21(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm(p: vec2<f32>) -> f32 {
    var q: vec2<f32> = p;
    var amp: f32 = 0.5;
    var sum: f32 = 0.0;
    for (var i: i32 = 0; i < 4; i = i + 1) {
        sum = sum + amp * vnoise(q);
        q = q * 2.03 + vec2<f32>(17.3, 9.1);
        amp = amp * 0.5;
    }
    return sum;
}

// Feathers a full-quad UI material to zero alpha (and zero rgb) inside its UV edges so the
// axis-aligned quad silhouette never shows up as a faint rectangle around halos or smoke.
fn edge_fade(uv: vec2<f32>) -> f32 {
    let mx: f32 = 0.14;
    let my: f32 = 0.14;
    let fx: f32 = smoothstep(0.0, mx, uv.x) * smoothstep(0.0, mx, 1.0 - uv.x);
    let fy: f32 = smoothstep(0.0, my, uv.y) * smoothstep(0.0, my, 1.0 - uv.y);
    return fx * fy;
}

fn energy_flicker(t: f32) -> f32 {
    return 0.86 + 0.09 * sin(t * 7.3) + 0.06 * sin(t * 11.9 + 0.8) + 0.04 * sin(t * 18.1 + 2.1);
}
