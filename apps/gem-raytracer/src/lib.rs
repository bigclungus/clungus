//! Gem raytracer: a Bevy + WebGL2 wasm app that traces refraction, Fresnel
//! reflection, total internal reflection, chromatic dispersion and
//! Beer-Lambert body absorption through a faceted gem, one fragment-shader
//! fullscreen quad at a time.

use bevy::camera::ScalingMode;
use bevy::input::mouse::MouseButton;
use bevy::prelude::*;
use bevy::reflect::TypePath;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::ShaderRef;
use bevy::sprite_render::{Material2d, Material2dPlugin};
use bevy::window::{PrimaryWindow, WindowPlugin, WindowResolution};
use std::sync::atomic::{AtomicU32, Ordering};
use wasm_bindgen::prelude::*;

mod shape_data;

const MAX_PLANES: usize = 128;
const DEFAULT_IOR: f32 = 2.42;
const MIN_IOR: f32 = 1.0;
const MAX_IOR: f32 = 3.0;
/// Number of shapes in the dropdown: 4 gem cuts, 5 platonic solids, a geodesic
/// sphere, and convex-hull approximations of the Utah teapot and Stanford bunny.
const SHAPE_COUNT: u32 = 12;
/// Bit pattern of 1.0 f32. The color atomics start at 1.0 (white / no
/// absorption) because 0.0f32 also has bit pattern 0 and is a real, meaningful
/// color channel, not an "unset" sentinel.
const ONE_BITS: u32 = 0x3f80_0000;
/// Internal path length (gem-local units) through which the picked linear RGB
/// color is the transmitted body color. Used to convert picked color to a
/// per-channel absorption coefficient: alpha = -ln(color) / REFERENCE_PATH.
const REFERENCE_PATH: f32 = 2.2;
/// Default movable key light: azimuth/elevation (degrees) matching the old
/// upper-left key softbox, and default spectral sample count.
const DEFAULT_LIGHT_AZ: f32 = 307.0;
const DEFAULT_LIGHT_EL: f32 = 46.0;
const MIN_SAMPLES: u32 = 3;
const MAX_SAMPLES: u32 = 16;
const DEFAULT_SAMPLES: u32 = 5;

/// Written by the HTML slider through wasm-bindgen; read by the Bevy update system.
static IOR_BITS: AtomicU32 = AtomicU32::new(0);
/// Shape geometry index, 0 = round brilliant.
static CUT_INDEX: AtomicU32 = AtomicU32::new(0);
/// Linear RGB body color at REFERENCE_PATH; initialized to 1.0 (white).
static COLOR_BITS: [AtomicU32; 3] = [
    AtomicU32::new(ONE_BITS),
    AtomicU32::new(ONE_BITS),
    AtomicU32::new(ONE_BITS),
];
/// Linear RGB key light color; initialized to 1.0 (white).
static LIGHT_COLOR_BITS: [AtomicU32; 3] = [
    AtomicU32::new(ONE_BITS),
    AtomicU32::new(ONE_BITS),
    AtomicU32::new(ONE_BITS),
];
/// Key light azimuth and elevation in degrees (0 bits is a valid angle, so
/// these are initialized to the defaults rather than used as sentinels).
static LIGHT_AZ_BITS: AtomicU32 = AtomicU32::new(DEFAULT_LIGHT_AZ.to_bits());
static LIGHT_EL_BITS: AtomicU32 = AtomicU32::new(DEFAULT_LIGHT_EL.to_bits());
/// Number of wavelengths traced per pixel.
static SAMPLE_COUNT: AtomicU32 = AtomicU32::new(DEFAULT_SAMPLES);

#[wasm_bindgen]
pub fn set_ior(value: f32) {
    IOR_BITS.store(value.clamp(MIN_IOR, MAX_IOR).to_bits(), Ordering::Relaxed);
}

#[wasm_bindgen]
pub fn set_cut(index: u32) {
    CUT_INDEX.store(index.min(SHAPE_COUNT - 1), Ordering::Relaxed);
}

/// Linear RGB transmittance of the gem body over REFERENCE_PATH. The page
/// converts the sRGB color input to linear before calling this.
#[wasm_bindgen]
pub fn set_color(r: f32, g: f32, b: f32) {
    COLOR_BITS[0].store(r.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    COLOR_BITS[1].store(g.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    COLOR_BITS[2].store(b.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
}

/// Linear RGB color of the movable key light.
#[wasm_bindgen]
pub fn set_light(r: f32, g: f32, b: f32) {
    LIGHT_COLOR_BITS[0].store(r.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    LIGHT_COLOR_BITS[1].store(g.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    LIGHT_COLOR_BITS[2].store(b.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
}

/// Position of the movable key light around the gem, in degrees: azimuth
/// around the vertical axis (0 = front, 90 = right) and elevation above the
/// equator.
#[wasm_bindgen]
pub fn set_light_angle(azimuth_deg: f32, elevation_deg: f32) {
    LIGHT_AZ_BITS.store(azimuth_deg.rem_euclid(360.0).to_bits(), Ordering::Relaxed);
    LIGHT_EL_BITS.store(elevation_deg.clamp(-80.0, 80.0).to_bits(), Ordering::Relaxed);
}

/// Number of wavelengths traced per pixel (spectral dispersion resolution).
#[wasm_bindgen]
pub fn set_quality(samples: u32) {
    SAMPLE_COUNT.store(samples.clamp(MIN_SAMPLES, MAX_SAMPLES), Ordering::Relaxed);
}

pub fn ior_value() -> f32 {
    let bits = IOR_BITS.load(Ordering::Relaxed);
    if bits == 0 {
        DEFAULT_IOR
    } else {
        f32::from_bits(bits).clamp(MIN_IOR, MAX_IOR)
    }
}

fn cut_value() -> usize {
    CUT_INDEX.load(Ordering::Relaxed).min(SHAPE_COUNT - 1) as usize
}

fn light_color_value() -> Vec3 {
    let load = |slot: &AtomicU32| f32::from_bits(slot.load(Ordering::Relaxed)).clamp(0.0, 1.0);
    Vec3::new(
        load(&LIGHT_COLOR_BITS[0]),
        load(&LIGHT_COLOR_BITS[1]),
        load(&LIGHT_COLOR_BITS[2]),
    )
}

/// Unit direction from the gem toward the movable key light, in world space.
fn light_direction() -> Vec3 {
    let az = f32::from_bits(LIGHT_AZ_BITS.load(Ordering::Relaxed)).to_radians();
    let el = f32::from_bits(LIGHT_EL_BITS.load(Ordering::Relaxed)).to_radians();
    Vec3::new(el.cos() * az.sin(), el.sin(), el.cos() * az.cos())
}

fn sample_count() -> u32 {
    SAMPLE_COUNT
        .load(Ordering::Relaxed)
        .clamp(MIN_SAMPLES, MAX_SAMPLES)
}

fn color_value() -> Vec3 {
    let load = |slot: &AtomicU32| f32::from_bits(slot.load(Ordering::Relaxed)).clamp(0.0, 1.0);
    Vec3::new(load(&COLOR_BITS[0]), load(&COLOR_BITS[1]), load(&COLOR_BITS[2]))
}

/// Beer-Lambert: transmittance T = exp(-alpha * L). The picked color is the
/// linear RGB transmittance through REFERENCE_PATH, so solve each channel for
/// alpha. Longer internal paths then attenuate that channel more strongly,
/// which is what gives deep-cut rays a richer body color.
fn absorption_from_color(color: Vec3) -> Vec3 {
    let alpha = |t: f32| -t.max(1e-4).ln() / REFERENCE_PATH;
    Vec3::new(alpha(color.x), alpha(color.y), alpha(color.z))
}

#[derive(ShaderType, Clone, Copy, Debug)]
struct GemUniform {
    /// Local-to-world rotation quaternion (x, y, z, w).
    quat: Vec4,
    /// x: aspect, y: index of refraction, z: plane count, w: exposure.
    view: Vec4,
    /// x: physical canvas width, y: physical canvas height.
    resolution: Vec4,
    /// xyz: per-channel Beer-Lambert absorption coefficient (linear RGB).
    optics: Vec4,
    /// xyz: unit direction toward the movable key light, w: wavelength samples.
    light: Vec4,
    /// rgb: linear RGB color of the movable key light.
    light_color: Vec4,
    /// xyz: outward-facing plane normal in gem space, w: plane offset.
    planes: [Vec4; MAX_PLANES],
}

#[derive(Asset, TypePath, AsBindGroup, Clone)]
struct GemMaterial {
    #[uniform(0)]
    params: GemUniform,
}

impl Material2d for GemMaterial {
    fn fragment_shader() -> ShaderRef {
        "shaders/gem.wesl".into()
    }
}

#[derive(Resource)]
struct GemState {
    quat: Quat,
    ior: f32,
    cut: usize,
    absorption: Vec3,
    light_dir: Vec3,
    light_color: Vec3,
    samples: u32,
    aspect: f32,
    drag_anchor: Option<Vec2>,
    material: Handle<GemMaterial>,
    /// Supporting planes of every cut geometry, built once at startup.
    cut_planes: Vec<Vec<Vec4>>,
    planes: Vec<Vec4>,
}

fn current_ior() -> f32 {
    ior_value()
}

fn push_ring(points: &mut Vec<Vec3>, count: usize, offset_deg: f32, rx: f32, rz: f32, y: f32) {
    for i in 0..count {
        let angle = (offset_deg + i as f32 * 360.0 / count as f32).to_radians();
        points.push(Vec3::new(angle.cos() * rx, y, angle.sin() * rz));
    }
}

fn push_rect_ring(points: &mut Vec<Vec3>, a: f32, b: f32, c: f32, y: f32) {
    points.push(Vec3::new(a - c, y, b));
    points.push(Vec3::new(a, y, b - c));
    points.push(Vec3::new(a, y, -(b - c)));
    points.push(Vec3::new(a - c, y, -b));
    points.push(Vec3::new(-(a - c), y, -b));
    points.push(Vec3::new(-a, y, -(b - c)));
    points.push(Vec3::new(-a, y, b - c));
    points.push(Vec3::new(-(a - c), y, b));
}

/// Convex vertex sets whose supporting planes become the facet table in the
/// ray tracer. Shapes 0..=3 are gem cuts, each a closed convex faceted solid
/// in gem-local space.
fn gem_vertices(cut: usize) -> Vec<Vec3> {
    let mut points = Vec::new();
    match cut {
        // Round brilliant: octagonal table, staggered star ring, thin girdle,
        // lower-girdle ring and point culet.
        0 => {
            push_ring(&mut points, 8, 0.0, 0.53, 0.53, 0.54);
            push_ring(&mut points, 8, 22.5, 0.86, 0.86, 0.34);
            push_ring(&mut points, 8, 22.5, 1.0, 1.0, 0.22);
            push_ring(&mut points, 8, 22.5, 1.0, 1.0, 0.18);
            push_ring(&mut points, 8, 0.0, 0.52, 0.52, -0.38);
            points.push(Vec3::new(0.0, -0.72, 0.0));
        }
        // Emerald / step cut: elongated cut-corner rectangle with stepped
        // crown and pavilion facets and a point culet.
        1 => {
            push_rect_ring(&mut points, 0.62, 0.44, 0.13, 0.56);
            push_rect_ring(&mut points, 0.80, 0.58, 0.17, 0.44);
            push_rect_ring(&mut points, 0.97, 0.73, 0.20, 0.31);
            push_rect_ring(&mut points, 1.12, 0.86, 0.22, 0.22);
            push_rect_ring(&mut points, 1.12, 0.86, 0.22, 0.16);
            push_rect_ring(&mut points, 0.90, 0.68, 0.18, -0.10);
            push_rect_ring(&mut points, 0.62, 0.46, 0.13, -0.32);
            points.push(Vec3::new(0.0, -0.72, 0.0));
        }
        // Princess: square outline with clipped corners and stacked chevron
        // rings on crown and pavilion.
        2 => {
            push_rect_ring(&mut points, 0.56, 0.56, 0.08, 0.56);
            push_rect_ring(&mut points, 0.82, 0.82, 0.10, 0.36);
            push_rect_ring(&mut points, 1.0, 1.0, 0.10, 0.22);
            push_rect_ring(&mut points, 1.0, 1.0, 0.10, 0.17);
            push_rect_ring(&mut points, 0.64, 0.64, 0.085, -0.22);
            push_rect_ring(&mut points, 0.30, 0.30, 0.05, -0.50);
            points.push(Vec3::new(0.0, -0.74, 0.0));
        }
        // Oval: elliptical brilliant with staggered star ring and point culet.
        _ => {
            push_ring(&mut points, 12, 0.0, 0.54, 0.40, 0.54);
            push_ring(&mut points, 12, 15.0, 0.84, 0.62, 0.32);
            push_ring(&mut points, 12, 15.0, 1.04, 0.78, 0.22);
            push_ring(&mut points, 12, 15.0, 1.04, 0.78, 0.17);
            push_ring(&mut points, 12, 0.0, 0.55, 0.40, -0.34);
            points.push(Vec3::new(0.0, -0.72, 0.0));
        }
    }
    points
}

/// Common framing radius for the non-cut shapes. The gem cuts reach about 1.0
/// from the origin in their widest ring, so every added shape is scaled to
/// roughly the same on-screen size.
const SHAPE_RADIUS: f32 = 1.05;

/// Vertices of the five platonic solids (shapes 4..=8), centered at the origin
/// with circumradius SHAPE_RADIUS. Exact coordinates in the standard
/// constructions, scaled so all vertices sit on the same sphere.
fn platonic_vertices(shape: usize) -> Vec<Vec3> {
    let r = SHAPE_RADIUS;
    let phi = (1.0 + 5.0_f32.sqrt()) / 2.0;
    match shape {
        // Tetrahedron: alternate corners of a cube.
        4 => {
            let k = r / 3.0_f32.sqrt();
            vec![
                Vec3::new(k, k, k),
                Vec3::new(k, -k, -k),
                Vec3::new(-k, k, -k),
                Vec3::new(-k, -k, k),
            ]
        }
        // Cube.
        5 => {
            let k = r / 3.0_f32.sqrt();
            let mut v = Vec::new();
            for &x in &[-k, k] {
                for &y in &[-k, k] {
                    for &z in &[-k, k] {
                        v.push(Vec3::new(x, y, z));
                    }
                }
            }
            v
        }
        // Octahedron: six axis vertices.
        6 => vec![
            Vec3::new(r, 0.0, 0.0),
            Vec3::new(-r, 0.0, 0.0),
            Vec3::new(0.0, r, 0.0),
            Vec3::new(0.0, -r, 0.0),
            Vec3::new(0.0, 0.0, r),
            Vec3::new(0.0, 0.0, -r),
        ],
        // Dodecahedron: the 8 cube corners plus 3 golden-ratio rectangles.
        7 => {
            let inv = 1.0 / phi;
            let k = r / 3.0_f32.sqrt();
            let mut v = Vec::new();
            for &x in &[-1.0f32, 1.0] {
                for &y in &[-1.0f32, 1.0] {
                    for &z in &[-1.0f32, 1.0] {
                        v.push(Vec3::new(x, y, z) * k);
                    }
                }
            }
            for &a in &[-1.0f32, 1.0] {
                for &b in &[-1.0f32, 1.0] {
                    v.push(Vec3::new(0.0, a * inv, b * phi) * k);
                    v.push(Vec3::new(a * inv, b * phi, 0.0) * k);
                    v.push(Vec3::new(a * phi, 0.0, b * inv) * k);
                }
            }
            v
        }
        // Icosahedron: three orthogonal golden-ratio rectangles.
        8 => {
            let k = r / (1.0 + phi * phi).sqrt();
            let mut v = Vec::new();
            for &a in &[-1.0f32, 1.0] {
                for &b in &[-1.0f32, 1.0] {
                    v.push(Vec3::new(0.0, a, b * phi) * k);
                    v.push(Vec3::new(a, b * phi, 0.0) * k);
                    v.push(Vec3::new(a * phi, 0.0, b) * k);
                }
            }
            v
        }
        _ => Vec::new(),
    }
}

/// Geodesic sphere vertex set: an icosahedron subdivided once (each edge
/// split at its midpoint, all vertices pushed onto the sphere), giving 42
/// vertices whose convex hull has 80 triangular facets. Feeding this to
/// build_gem_planes gives an 80-plane polyhedron that reads as a smooth orb
/// and stays inside MAX_PLANES.
fn sphere_vertices(radius: f32) -> Vec<Vec3> {
    let phi = (1.0 + 5.0_f32.sqrt()) / 2.0;
    let k = radius / (1.0 + phi * phi).sqrt();
    let mut base = Vec::new();
    for &a in &[-1.0f32, 1.0] {
        for &b in &[-1.0f32, 1.0] {
            base.push(Vec3::new(0.0, a, b * phi) * k);
            base.push(Vec3::new(a, b * phi, 0.0) * k);
            base.push(Vec3::new(a * phi, 0.0, b) * k);
        }
    }
    // An icosahedron with circumradius r has edge length 2r/sqrt(1+phi^2).
    let edge2 = (2.0 * k).powi(2);
    let mut pts = base.clone();
    for i in 0..base.len() {
        for j in (i + 1)..base.len() {
            if (base[i] - base[j]).length_squared() < edge2 * 1.15 {
                pts.push((base[i] + base[j]).normalize() * radius);
            }
        }
    }
    pts
}

/// Renormalize the generated mesh plane tables: the generator writes rounded
/// normals and offsets, so restore unit normals and scale the offset by the
/// same factor to keep the exact same half-space.
fn normalize_plane_table(table: &[[f32; 4]]) -> Vec<Vec4> {
    table
        .iter()
        .filter_map(|p| {
            let n = Vec3::new(p[0], p[1], p[2]);
            let len = n.length();
            if len > 1e-6 {
                Some(Vec4::new(n.x / len, n.y / len, n.z / len, p[3] / len))
            } else {
                None
            }
        })
        .collect()
}

/// Brute-force supporting-plane extraction for each small convex vertex set.
/// Runs once at startup; the facet count stays far below MAX_PLANES.
fn build_gem_planes(pts: &[Vec3]) -> Vec<Vec4> {
    let eps = 1e-4;
    let mut seen = std::collections::HashSet::new();
    let mut planes = Vec::new();
    for i in 0..pts.len() {
        for j in (i + 1)..pts.len() {
            for k in (j + 1)..pts.len() {
                let a = pts[i];
                let b = pts[j];
                let c = pts[k];
                let mut n = (b - a).cross(c - a);
                let len = n.length();
                if len < 1e-7 {
                    continue;
                }
                n /= len;
                let mut d = n.dot(a);
                let mut pos = false;
                let mut neg = false;
                for p in pts {
                    let v = n.dot(*p) - d;
                    if v > eps {
                        pos = true;
                    } else if v < -eps {
                        neg = true;
                    }
                    if pos && neg {
                        break;
                    }
                }
                if pos && neg {
                    continue;
                }
                if !pos && !neg {
                    // All vertices coplanar: degenerate, not a facet.
                    continue;
                }
                if pos && !neg {
                    n = -n;
                    d = -d;
                }
                let key = (
                    (n.x * 2000.0).round() as i32,
                    (n.y * 2000.0).round() as i32,
                    (n.z * 2000.0).round() as i32,
                    (d * 2000.0).round() as i32,
                );
                if seen.insert(key) {
                    planes.push(Vec4::new(n.x, n.y, n.z, d));
                }
            }
        }
    }
    planes.sort_by(|a, b| {
        a.x.total_cmp(&b.x)
            .then(a.y.total_cmp(&b.y))
            .then(a.z.total_cmp(&b.z))
            .then(a.w.total_cmp(&b.w))
    });
    planes
}

fn build_all_cut_planes() -> Vec<Vec<Vec4>> {
    (0..SHAPE_COUNT as usize)
        .map(|shape| match shape {
            0..=3 => build_gem_planes(&gem_vertices(shape)),
            4..=8 => build_gem_planes(&platonic_vertices(shape)),
            9 => build_gem_planes(&sphere_vertices(SHAPE_RADIUS)),
            10 => normalize_plane_table(shape_data::TEAPOT_PLANES),
            11 => normalize_plane_table(shape_data::BUNNY_PLANES),
            _ => Vec::new(),
        })
        .collect()
}

fn pack_material(
    quat: Quat,
    aspect: f32,
    ior: f32,
    absorption: Vec3,
    light_dir: Vec3,
    light_color: Vec3,
    samples: u32,
    planes: &[Vec4],
    exposure: f32,
    width: f32,
    height: f32,
) -> GemUniform {
    let mut arr = [Vec4::ZERO; MAX_PLANES];
    for (i, p) in planes.iter().take(MAX_PLANES).enumerate() {
        arr[i] = *p;
    }
    let count = planes.len().min(MAX_PLANES) as f32;
    let light = light_dir.normalize_or_zero();
    GemUniform {
        quat: Vec4::new(quat.x, quat.y, quat.z, quat.w),
        view: Vec4::new(aspect, ior, count, exposure),
        resolution: Vec4::new(width.max(1.0), height.max(1.0), 0.0, 0.0),
        optics: Vec4::new(absorption.x, absorption.y, absorption.z, 0.0),
        light: Vec4::new(light.x, light.y, light.z, samples as f32),
        light_color: Vec4::new(light_color.x, light_color.y, light_color.z, 0.0),
        planes: arr,
    }
}

fn setup(
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<GemMaterial>>,
) {
    let cut_planes = build_all_cut_planes();
    for (i, planes) in cut_planes.iter().enumerate() {
        info!("gem-raytracer: shape {} -> {} supporting facet planes", i, planes.len());
    }
    let cut = cut_value();
    let planes = cut_planes[cut].clone();
    let absorption = absorption_from_color(color_value());
    let light_dir = light_direction();
    let light_color = light_color_value();
    let samples = sample_count();
    let initial_quat =
        Quat::from_rotation_y(0.62) * Quat::from_rotation_x(0.56) * Quat::from_rotation_z(-0.08);
    let ior = current_ior();
    let width = 960.0;
    let height = 540.0;
    let aspect = width / height;
    let material = materials.add(GemMaterial {
        params: pack_material(
            initial_quat,
            aspect,
            ior,
            absorption,
            light_dir,
            light_color,
            samples,
            &planes,
            1.0,
            width,
            height,
        ),
    });

    commands.spawn((
        Camera2d,
        Projection::from(OrthographicProjection {
            scaling_mode: ScalingMode::FixedVertical {
                viewport_height: 2.0,
            },
            ..OrthographicProjection::default_2d()
        }),
    ));

    // The fragment shader ignores this mesh's screen size and computes the
    // picture from fragment coordinates, so a generous quad is enough.
    commands.spawn((
        Mesh2d(meshes.add(Rectangle::new(4.0, 4.0))),
        MeshMaterial2d(material.clone()),
        Transform::default(),
    ));

    commands.insert_resource(GemState {
        quat: initial_quat,
        ior,
        cut,
        absorption,
        light_dir,
        light_color,
        samples,
        aspect,
        drag_anchor: None,
        material,
        cut_planes,
        planes,
    });
}

fn update_gem(
    windows: Query<&Window, With<PrimaryWindow>>,
    mouse: Res<ButtonInput<MouseButton>>,
    mut state: ResMut<GemState>,
    mut materials: ResMut<Assets<GemMaterial>>,
) {
    let Ok(window) = windows.single() else {
        return;
    };
    let mut dirty = false;
    let target_ior = current_ior();
    if (target_ior - state.ior).abs() > 1e-5 {
        state.ior = target_ior;
        dirty = true;
    }
    let target_cut = cut_value();
    if target_cut != state.cut {
        state.cut = target_cut;
        state.planes = state.cut_planes[target_cut].clone();
        dirty = true;
    }
    let target_absorption = absorption_from_color(color_value());
    if (target_absorption - state.absorption).length_squared() > 1e-10 {
        state.absorption = target_absorption;
        dirty = true;
    }
    let target_light = light_direction();
    if (target_light - state.light_dir).length_squared() > 1e-8 {
        state.light_dir = target_light;
        dirty = true;
    }
    let target_light_color = light_color_value();
    if (target_light_color - state.light_color).length_squared() > 1e-8 {
        state.light_color = target_light_color;
        dirty = true;
    }
    let target_samples = sample_count();
    if target_samples != state.samples {
        state.samples = target_samples;
        dirty = true;
    }
    let physical_width = window.resolution.physical_width().max(1) as f32;
    let physical_height = window.resolution.physical_height().max(1) as f32;
    let aspect = physical_width / physical_height;
    if (aspect - state.aspect).abs() > 1e-4 {
        state.aspect = aspect;
        dirty = true;
    }

    if let Some(cursor) = window.cursor_position() {
        if mouse.pressed(MouseButton::Left) {
            if let Some(last) = state.drag_anchor {
                let delta = cursor - last;
                if delta.length_squared() > 0.0 {
                    // Orbit around camera-aligned axes: horizontal drag turns
                    // the gem about world Y, vertical drag about world X.
                    let yaw = Quat::from_rotation_y(delta.x * 0.0085);
                    let pitch = Quat::from_rotation_x(delta.y * 0.0085);
                    state.quat = (yaw * pitch * state.quat).normalize();
                    dirty = true;
                }
            }
            state.drag_anchor = Some(cursor);
        } else {
            state.drag_anchor = None;
        }
    } else {
        state.drag_anchor = None;
    }

    if dirty {
        if let Some(mut material) = materials.get_mut(&state.material) {
            let exposure = material.params.view.w;
            material.params = pack_material(
                state.quat,
                state.aspect,
                state.ior,
                state.absorption,
                state.light_dir,
                state.light_color,
                state.samples,
                &state.planes,
                exposure,
                physical_width,
                physical_height,
            );
        }
    }
}

#[wasm_bindgen(start)]
pub fn start() {
    App::new()
        .insert_resource(ClearColor(Color::srgb(0.02, 0.02, 0.026)))
        .add_plugins(DefaultPlugins.set(WindowPlugin {
            primary_window: Some(Window {
                title: "gem raytracer".into(),
                canvas: Some("#gem-canvas".into()),
                fit_canvas_to_parent: false,
                resolution: WindowResolution::new(960, 540),
                ..default()
            }),
            ..default()
        }))
        .add_plugins(Material2dPlugin::<GemMaterial>::default())
        .add_systems(Startup, setup)
        .add_systems(Update, update_gem)
        .run();
}
