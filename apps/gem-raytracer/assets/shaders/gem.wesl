// Internal raytracing for a faceted gem, drawn as one fullscreen material quad.
// Every pixel samples a spectrum of wavelengths across the gem's supporting
// planes: entry refraction with Fresnel weighting, total internal reflection on
// the inside, Fresnel-split exits, wavelength-dependent index of refraction,
// Beer-Lambert absorption along the internal path length, and studio lighting
// weighted through CIE color matching functions.
import bevy_sprite_render::mesh2d::vertex_output::VertexOutput;
@if(SRGB_OUTPUT)
import bevy_render::color_operations::linear_to_srgb;

struct GemUniform {
    quat: vec4<f32>,
    view: vec4<f32>,
    resolution: vec4<f32>,
    optics: vec4<f32>,
    light: vec4<f32>,
    light_color: vec4<f32>,
    planes: array<vec4<f32>, 128>,
};

@group(2) @binding(0) var<uniform> material: GemUniform;

const MAX_BOUNCES: i32 = 5;
const CAMERA_Z: f32 = 3.65;
const TAN_HALF_FOV: f32 = 0.40;

struct Hit {
    hit: bool,
    t: f32,
    plane: u32,
};

struct ExitHit {
    ok: bool,
    t: f32,
    plane: u32,
};

fn rotate(q: vec4<f32>, v: vec3<f32>) -> vec3<f32> {
    let u = q.xyz;
    let s = q.w;
    return 2.0 * dot(u, v) * u + (s * s - dot(u, u)) * v + 2.0 * s * cross(u, v);
}

fn rotate_inv(q: vec4<f32>, v: vec3<f32>) -> vec3<f32> {
    return rotate(vec4<f32>(-q.xyz, q.w), v);
}

fn reflect_dir(d: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
    return d - 2.0 * dot(d, n) * n;
}

// n_against must point against the incident direction d (dot(n_against, d) < 0).
fn refract_dir(d: vec3<f32>, n_against: vec3<f32>, eta: f32) -> vec3<f32> {
    let cosi = -dot(n_against, d);
    let k = 1.0 - eta * eta * (1.0 - cosi * cosi);
    if (k < 0.0) {
        return reflect_dir(d, n_against);
    }
    return normalize(eta * d + (eta * cosi - sqrt(k)) * n_against);
}

// Unpolarized Fresnel reflectance for a dielectric interface.
fn fresnel(cos_incident: f32, n1: f32, n2: f32) -> f32 {
    let cos_i = clamp(cos_incident, 0.0, 1.0);
    let sin_t = (n1 / n2) * sqrt(max(0.0, 1.0 - cos_i * cos_i));
    if (sin_t >= 1.0) {
        return 1.0;
    }
    let cos_t = sqrt(max(0.0, 1.0 - sin_t * sin_t));
    let rs = (n1 * cos_i - n2 * cos_t) / (n1 * cos_i + n2 * cos_t + 1e-7);
    let rp = (n2 * cos_i - n1 * cos_t) / (n2 * cos_i + n1 * cos_t + 1e-7);
    return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn plane_count() -> u32 {
    return u32(material.view.z + 0.5);
}

// Clip the ray against all half-spaces n.p <= d. For a convex solid the entry
// plane is the one with the greatest lower bound on t; no gem mesh is needed.
fn intersect_entry(o: vec3<f32>, d: vec3<f32>) -> Hit {
    var t_enter = -1e9;
    var t_exit = 1e9;
    var enter_idx = 0u;
    var miss = false;
    let count = plane_count();
    for (var i = 0u; i < count; i = i + 1u) {
        let pl = material.planes[i];
        let n = pl.xyz;
        let denom = dot(n, d);
        let dist = pl.w - dot(n, o);
        if (abs(denom) < 1e-6) {
            if (dist < 0.0) {
                miss = true;
                break;
            }
        } else if (denom > 0.0) {
            t_exit = min(t_exit, dist / denom);
        } else {
            let t = dist / denom;
            if (t > t_enter) {
                t_enter = t;
                enter_idx = i;
            }
        }
    }
    return Hit(!miss && t_enter < t_exit && t_exit > 0.0, t_enter, enter_idx);
}

// From a point inside the convex solid, the exit facet is the smallest
// positive t over planes whose outward normal points along the ray.
fn intersect_exit(o: vec3<f32>, d: vec3<f32>) -> ExitHit {
    var best_t = 1e9;
    var best_i = 0u;
    let count = plane_count();
    for (var i = 0u; i < count; i = i + 1u) {
        let pl = material.planes[i];
        let denom = dot(pl.xyz, d);
        if (denom > 1e-5) {
            let tt = (pl.w - dot(pl.xyz, o)) / denom;
            if (tt > 1e-4 && tt < best_t) {
                best_t = tt;
                best_i = i;
            }
        }
    }
    return ExitHit(best_t < 1e8, best_t, best_i);
}

fn soft_panel(
    d: vec3<f32>,
    center: vec3<f32>,
    up_hint: vec3<f32>,
    half_w: f32,
    half_h: f32,
    color: vec3<f32>,
    intensity: f32,
) -> vec3<f32> {
    let w = normalize(center);
    let u = normalize(cross(up_hint, w));
    let v = cross(w, u);
    let denom = dot(d, w);
    if (denom <= 0.02) {
        return vec3<f32>(0.0);
    }
    let q = d / denom;
    let x = dot(q, u) / half_w;
    let y = dot(q, v) / half_h;
    let mx = 1.0 - smoothstep(0.82, 1.0, abs(x));
    let my = 1.0 - smoothstep(0.82, 1.0, abs(y));
    return color * (intensity * mx * my);
}

// A studio environment: dim walls, soft ceiling glow, one colorable movable key
// softbox and a few fixed neutral lights. These are what refracted and
// reflected rays see.
fn environment(raw_dir: vec3<f32>) -> vec3<f32> {
    let d = normalize(raw_dir);
    let y = d.y;
    var c = mix(
        vec3<f32>(0.018, 0.022, 0.032),
        vec3<f32>(0.105, 0.125, 0.175),
        smoothstep(-0.90, 0.90, y),
    );
    c += vec3<f32>(0.10, 0.105, 0.13) * exp(-abs(y) * 5.5);
    c *= mix(1.0, 0.25, smoothstep(-0.10, -0.82, y));

    // Movable key softbox whose position and linear RGB color come from the UI.
    let key_dir = normalize(material.light.xyz);
    let up_hint = select(
        vec3<f32>(0.0, 1.0, 0.0),
        vec3<f32>(0.0, 0.0, 1.0),
        abs(key_dir.y) > 0.95,
    );
    c += soft_panel(
        d,
        key_dir,
        up_hint,
        0.58,
        0.42,
        material.light_color.rgb,
        6.5,
    );
    // Cool vertical strip on the right.
    c += soft_panel(
        d,
        vec3<f32>(0.86, 0.28, 0.30),
        vec3<f32>(0.0, 1.0, 0.0),
        0.10,
        0.72,
        vec3<f32>(0.82, 0.90, 1.0),
        9.0,
    );
    // Warm rim light from behind.
    c += soft_panel(
        d,
        vec3<f32>(0.08, 0.52, -0.85),
        vec3<f32>(0.0, 1.0, 0.0),
        0.62,
        0.16,
        vec3<f32>(1.0, 0.82, 0.66),
        5.0,
    );
    // Broad front fill.
    c += soft_panel(
        d,
        vec3<f32>(0.22, -0.12, 0.97),
        vec3<f32>(0.0, 1.0, 0.0),
        0.36,
        0.28,
        vec3<f32>(0.80, 0.86, 0.95),
        1.8,
    );
    // Small crisp lights for sharp internal glints.
    c += soft_panel(
        d,
        vec3<f32>(-0.28, 0.38, 0.88),
        vec3<f32>(0.0, 1.0, 0.0),
        0.035,
        0.035,
        vec3<f32>(1.35, 1.30, 1.20),
        22.0,
    );
    c += soft_panel(
        d,
        vec3<f32>(0.58, -0.42, 0.70),
        vec3<f32>(0.0, 1.0, 0.0),
        0.025,
        0.025,
        vec3<f32>(1.20, 1.30, 1.40),
        18.0,
    );
    return c;
}

// Cauchy-ish dispersion around the slider's green index. t runs 0 (650 nm,
// red) to 1 (450 nm, blue), anchored so t = 0.5 is the slider's exact index.
fn dispersion_ior(base_ior: f32, t: f32) -> f32 {
    let spread = max(0.0, base_ior - 1.0) * 0.028;
    var shift = mix(-0.40, 0.0, t * 2.0);
    if (t > 0.5) {
        shift = mix(0.0, 0.70, (t - 0.5) * 2.0);
    }
    return max(1.0001, base_ior + spread * shift);
}

// Beer-Lambert absorption per wavelength, interpolated between the picked
// color's red (650 nm), green (550 nm) and blue (450 nm) coefficients.
fn absorption_at(t: f32) -> f32 {
    let a = material.optics;
    if (t <= 0.5) {
        return mix(a.x, a.y, t * 2.0);
    }
    return mix(a.y, a.z, (t - 0.5) * 2.0);
}

// Approximate CIE 1931 color matching functions (Wyman, Sloan & Shirley 2013)
// converted to linear sRGB, used to weight each traced wavelength.
fn cie_lobe(x: f32, mu: f32, s1: f32, s2: f32) -> f32 {
    let sigma = select(s2, s1, x < mu);
    let z = (x - mu) / sigma;
    return exp(-0.5 * z * z);
}

fn spectral_rgb(wavelength: f32) -> vec3<f32> {
    let cx = 1.056 * cie_lobe(wavelength, 599.8, 37.9, 31.0)
        + 0.362 * cie_lobe(wavelength, 442.0, 16.0, 26.7)
        - 0.065 * cie_lobe(wavelength, 501.1, 20.4, 26.2);
    let cy = 0.821 * cie_lobe(wavelength, 568.8, 46.9, 40.5)
        + 0.286 * cie_lobe(wavelength, 530.9, 16.3, 31.1);
    let cz = 1.217 * cie_lobe(wavelength, 437.0, 11.8, 36.0)
        + 0.681 * cie_lobe(wavelength, 459.0, 26.0, 13.8);
    let rgb = vec3<f32>(
        3.2406 * cx - 1.5372 * cy - 0.4986 * cz,
        -0.9689 * cx + 1.8758 * cy + 0.0415 * cz,
        0.0557 * cx - 0.2040 * cy + 1.0570 * cz,
    );
    return max(rgb, vec3<f32>(0.0));
}

// Trace one wavelength through the gem. Fresnel splitting is deterministic: at
// each non-TIR boundary the transmitted ray samples the studio environment and
// the reflected ray continues inside; each interior segment attenuates by
// exp(-alpha * length).
fn trace_wavelength(
    q: vec4<f32>,
    o_local: vec3<f32>,
    d_local: vec3<f32>,
    dir_world: vec3<f32>,
    entry: Hit,
    ior_c: f32,
    alpha: f32,
) -> vec3<f32> {
    if (!entry.hit) {
        return environment(dir_world);
    }

    let entry_n = material.planes[entry.plane].xyz;
    let cos_entry = max(0.0, -dot(entry_n, d_local));
    let f_entry = fresnel(cos_entry, 1.0, ior_c);
    let reflected_world = rotate(q, reflect_dir(d_local, entry_n));
    var accum = f_entry * environment(reflected_world);

    if (1.0 - f_entry < 1e-4) {
        return accum;
    }

    let d_in = refract_dir(d_local, entry_n, 1.0 / ior_c);
    let entry_point = o_local + entry.t * d_local;
    var p = entry_point + d_in * 0.0012;
    var dir_in = d_in;
    var weight = 1.0 - f_entry;

    for (var bounce = 0; bounce < MAX_BOUNCES; bounce = bounce + 1) {
        let exit_hit = intersect_exit(p, dir_in);
        if (!exit_hit.ok) {
            break;
        }
        let n = material.planes[exit_hit.plane].xyz;
        let hit_point = p + dir_in * exit_hit.t;
        weight = weight * exp(-alpha * exit_hit.t);

        let cos_out = clamp(dot(dir_in, n), 0.0, 1.0);
        let sin2 = (1.0 - cos_out * cos_out) * ior_c * ior_c;
        if (sin2 >= 1.0) {
            // Total internal reflection.
            dir_in = reflect_dir(dir_in, n);
            p = hit_point - n * 0.0009;
            continue;
        }

        let f_out = fresnel(cos_out, ior_c, 1.0);
        let out_dir = refract_dir(dir_in, -n, ior_c);
        let out_world = rotate(q, out_dir);
        accum += weight * (1.0 - f_out) * environment(out_world);

        weight = weight * f_out;
        dir_in = reflect_dir(dir_in, n);
        p = hit_point - n * 0.0009;
        if (weight < 0.001) {
            break;
        }
    }

    // Any light still bouncing at the bounce cap: contribute a dim environment
    // sample rather than dropping it to black.
    if (weight >= 0.001) {
        accum += weight * 0.22 * environment(rotate(q, dir_in));
    }
    return accum;
}

fn hash12(p: vec2<f32>) -> f32 {
    var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
    p3 += dot(p3, vec3<f32>(p3.y, p3.z, p3.x) + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

fn aces(x: vec3<f32>) -> vec3<f32> {
    let a = 2.51;
    let b = 0.03;
    let c = 2.43;
    let d = 0.59;
    let e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}

@fragment
fn fragment(input: VertexOutput) -> @location(0) vec4<f32> {
    let res = max(material.resolution.xy, vec2<f32>(1.0, 1.0));
    let aspect = max(material.view.x, 0.05);
    let ior = material.view.y;

    // Fragment coordinates: y grows downward in WGSL, flip so +y is up.
    var ndc = (input.position.xy / res) * 2.0 - 1.0;
    ndc.y = -ndc.y;

    let origin_world = vec3<f32>(0.0, -0.06, CAMERA_Z);
    let dir_world = normalize(vec3<f32>(ndc.x * aspect * TAN_HALF_FOV, ndc.y * TAN_HALF_FOV, -1.0));

    // Neutral floating-studio backdrop with a soft contact shadow under the gem.
    let screen = vec2<f32>(ndc.x * aspect, ndc.y);
    let radial = length(vec2<f32>(screen.x * 0.62, screen.y));
    let halo = exp(-radial * radial * 1.6);
    var color = mix(
        vec3<f32>(0.010, 0.012, 0.018),
        vec3<f32>(0.095, 0.108, 0.140),
        halo,
    );
    color += vec3<f32>(0.030, 0.026, 0.022) * smoothstep(-0.7, 0.8, screen.y) * halo;
    let shadow = exp(-screen.x * screen.x * 3.2 - (screen.y + 0.60) * (screen.y + 0.60) * 22.0);
    color *= 1.0 - 0.30 * shadow;
    color *= 1.0 - 0.28 * smoothstep(0.75, 1.55, length(screen));

    let q = normalize(material.quat);
    let o_local = rotate_inv(q, origin_world);
    let d_local = rotate_inv(q, dir_world);
    let entry = intersect_entry(o_local, d_local);
    if (entry.hit) {
        // Quality setting = number of wavelengths traced per pixel across
        // 650..450 nm, weighted by CIE color matching and normalized so a flat
        // spectrum stays white.
        let samples = u32(clamp(material.light.w + 0.5, 3.0, 16.0));
        let last = f32(samples - 1u);
        var acc = vec3<f32>(0.0);
        var wsum = vec3<f32>(0.0);
        for (var s = 0u; s < samples; s = s + 1u) {
            let t = f32(s) / last;
            let wavelength = mix(650.0, 450.0, t);
            let ior_c = dispersion_ior(ior, t);
            let alpha_c = absorption_at(t);
            let weight = spectral_rgb(wavelength);
            let radiance = trace_wavelength(
                q,
                o_local,
                d_local,
                dir_world,
                entry,
                ior_c,
                alpha_c,
            );
            acc += weight * radiance;
            wsum += weight;
        }
        color = acc / max(wsum, vec3<f32>(1e-4));
    }

    color *= material.view.w;
    color = aces(color);
    let dither = (hash12(input.position.xy) - 0.5) / 255.0;
    color = clamp(color + vec3<f32>(dither), vec3<f32>(0.0), vec3<f32>(1.0));
@if(SRGB_OUTPUT)
    color = linear_to_srgb(color);
    return vec4<f32>(color, 1.0);
}
