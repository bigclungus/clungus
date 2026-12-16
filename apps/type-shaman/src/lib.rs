//! Type shamans: a small Bevy wasm oracle of implements for divination and type checking.
//! Playful and abstract, made on unceded Lisjan Ohlone land. Not Ohlone ceremony or language.

mod materials;

use bevy::ecs::hierarchy::ChildOf;
use bevy::prelude::*;
use bevy::ui::Overflow;
use bevy::window::PrimaryWindow;
use materials::*;
use wasm_bindgen::prelude::*;

const STREAM_H: f32 = 58.0;
const PALETTE_W: f32 = 250.0;
const PANEL: Color = Color::srgb(0.082, 0.075, 0.068);
const CANVAS_BG: Color = Color::srgb(0.066, 0.055, 0.047);
const CORD_N: usize = 9;
const CORD_SEG: f32 = 13.0;

#[derive(Component, Clone, Copy, PartialEq, Eq, Debug)]
enum Implement {
    Pebble,
    Cord,
    Stick,
    Shell,
    Clod,
    Ember,
}

impl Implement {
    const ALL: [Implement; 6] = [
        Implement::Pebble,
        Implement::Cord,
        Implement::Stick,
        Implement::Shell,
        Implement::Clod,
        Implement::Ember,
    ];

    fn label(self) -> &'static str {
        match self {
            Implement::Pebble => "pebble",
            Implement::Cord => "knotted cord",
            Implement::Stick => "forked stick",
            Implement::Shell => "shell",
            Implement::Clod => "clod of dirt",
            Implement::Ember => "ember",
        }
    }

    fn type_name(self) -> &'static str {
        match self {
            Implement::Pebble => "i32",
            Implement::Cord => "String",
            Implement::Stick => "Option<T>",
            Implement::Shell => "Result<T, E>",
            Implement::Clod => "&str",
            Implement::Ember => "u8",
        }
    }

    fn base_color(self) -> Color {
        match self {
            Implement::Pebble => Color::srgb(0.55, 0.60, 0.66),
            Implement::Cord => Color::srgb(0.72, 0.62, 0.48),
            Implement::Stick => Color::srgb(0.58, 0.47, 0.38),
            Implement::Shell => Color::srgb(0.76, 0.68, 0.55),
            Implement::Clod => Color::srgb(0.56, 0.45, 0.34),
            Implement::Ember => Color::srgb(0.82, 0.48, 0.30),
        }
    }

    fn card_color(self, pressed: bool, hovered: bool) -> Color {
        let c = self.base_color().to_srgba();
        let k = if pressed { 0.52 } else if hovered { 0.36 } else { 0.22 };
        Color::srgb(c.red * k + 0.045, c.green * k + 0.045, c.blue * k + 0.045)
    }

    fn text_color(self) -> Color {
        lighten(self.base_color(), 0.24)
    }

    fn reading(self, roll: u32) -> String {
        let (check, lines) = match self {
            Implement::Pebble => (
                "type check: i32. ok. pebble not String. grug not try parse pebble.",
                [
                    "pebble is i32. pebble fit in 32 bits. grug world bigger than 32 bits. grug not worry. grug not count past 12.",
                    "i32 signed. can be negative. grug debt negative. grug not sign for debt. luck is 12.",
                    "small pebble. cheap to copy. grug copy pebble many time. no one notice.",
                ],
            ),
            Implement::Cord => (
                "type check: String. ok. cord also act like &str when shaman squint. deref.",
                [
                    "cord is String. owned. grug forget how own thing work. grug rent hut. cord own itself.",
                    "String grow. String heap. shaman allocate. sometimes shaman forget free. shaman also String.",
                    "String not Copy. if grug give cord, grug not have cord. grug sad but type safe.",
                ],
            ),
            Implement::Stick => (
                "type check: Option<T>. ok. shaman cannot know T yet. need monomorphize. grug wait.",
                [
                    "stick point one way. Option is Some or None. shaman look at stick. shaman say maybe. shaman always say maybe.",
                    "Option<T> carry value or carry nothing. grug carry nothing mostly. grug still check before unwrap.",
                    "shaman write unwrap. if None, program panic. grug say: do not unwrap stick in public.",
                ],
            ),
            Implement::Shell => (
                "type check: Result<T, E>. ok. shaman not unwrap yet. shaman inspect and keep error.",
                [
                    "shell hold Result. inside shell: ok or err. shaman check both. shaman trust neither.",
                    "Result<T, E> is not exception. error is value. grug put error in pocket, inspect later.",
                    "shaman ask ?. if Err, shaman return early. good. grug also leave early when bear.",
                ],
            ),
            Implement::Clod => (
                "type check: &str. ok. lifetime still alive. grug check. grug promise.",
                [
                    "clod is &str. borrowed. grug not own dirt. grug just point at dirt. lifetime check pass.",
                    "&str live somewhere else. promise say it still there. shaman keep promise. shaman keep lifetime a.",
                    "borrowed thing not live forever. if grug hold clod too long, compiler yell. compiler right.",
                ],
            ),
            Implement::Ember => (
                "type check: u8. ok. bounds check: 255. grug not add ember.",
                [
                    "ember is u8. small. hot. u8 go up to 255. ember go out before 256. lucky.",
                    "u8 byte. shaman add two u8 in debug. overflow panic. release wrap. shaman not debug in release.",
                    "ember flicker. u8 flicker. shaman type check say: valid. grug still not put hand in ember.",
                ],
            ),
        };
        let line = lines[(roll as usize) % lines.len()];
        format!("grug pick up {}. {}\n{}\nroll: {}. luck is 12.", self.label(), check, line, roll % 12 + 1)
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = shamanCue)]
    fn shaman_cue(kind: &str);
}

fn cue(kind: &str) {
    shaman_cue(kind);
}

#[derive(Component)]
struct PaletteCard {
    kind: Implement,
}

#[derive(Component)]
struct CanvasArea;

#[derive(Component)]
struct ToolsLayer;

#[derive(Component)]
struct FxLayer;

#[derive(Component)]
struct OverlayLayer;

#[derive(Component)]
struct OracleText;

#[derive(Component)]
struct GhostRoot;

#[derive(Component)]
struct RopeSeg {
    cord: Entity,
    index: usize,
    bar: bool,
    half: f32,
}

#[derive(Component)]
struct Tool {
    id: u64,
    kind: Implement,
    state: ToolState,
    held: bool,
    cast_cd: f32,
    seed: f32,
}

#[derive(Clone)]
enum ToolState {
    Pebble {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        spin: f32,
        grounded: bool,
        dust_cd: f32,
    },
    Cord {
        anchor: Vec2,
        pts: [Vec2; CORD_N],
        prev: [Vec2; CORD_N],
        grabbed: Option<usize>,
        sway: f32,
    },
    Stick {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        grounded: bool,
    },
    Shell {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        grounded: bool,
        sparkle_cd: f32,
    },
    Clod {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        bounces: u32,
    },
    Ember {
        pos: Vec2,
        vel: Vec2,
        phase: f32,
        spark_cd: f32,
    },
}

impl ToolState {
    fn body_pos(&self) -> Vec2 {
        match self {
            ToolState::Pebble { pos, .. }
            | ToolState::Stick { pos, .. }
            | ToolState::Shell { pos, .. }
            | ToolState::Clod { pos, .. }
            | ToolState::Ember { pos, .. } => *pos,
            ToolState::Cord { anchor, .. } => *anchor,
        }
    }
}

#[derive(Component)]
struct Particle {
    pos: Vec2,
    vel: Vec2,
    life: f32,
    max_life: f32,
    size: f32,
    color: Color,
    gravity: f32,
    drag: f32,
    angle: f32,
    spin: f32,
}

#[derive(Component)]
struct Crumb {
    pos: Vec2,
    vel: Vec2,
    angle: f32,
    ang_vel: f32,
    life: f32,
    max_life: f32,
    size: f32,
    color: Color,
}

#[derive(Resource, Default)]
struct CastCount(u32);

#[derive(Resource, Default)]
struct IdGen(u64);

#[derive(Resource)]
struct ShamanAssets {
    water: Handle<WaterMaterial>,
    fire: Handle<FireMaterial>,
    light: Handle<LightMaterial>,
    shell: Handle<ShellMaterial>,
    ember: Handle<EmberMaterial>,
}

#[derive(Resource)]
struct SceneNodes {
    canvas: Entity,
    tools_layer: Entity,
    fx_layer: Entity,
    overlay: Entity,
}

#[derive(Resource, Default)]
struct CanvasMetrics {
    ready: bool,
    origin_log: Vec2,
    size_log: Vec2,
    scale: f32,
    floor_y: f32,
}

#[derive(Resource, Default)]
struct PointerState {
    pos_log: Vec2,
    vel_log: Vec2,
    down: bool,
    just_down: bool,
    just_up: bool,
    down_time: f32,
}

#[derive(Resource)]
enum ActiveDrag {
    None,
    Palette {
        kind: Implement,
        ghost: Entity,
        start_pos: Vec2,
        moved: f32,
    },
    Tool {
        entity: Entity,
        kind: Implement,
        offset: Vec2,
        start_pos: Vec2,
        moved: f32,
        grab: Option<usize>,
    },
}

impl Default for ActiveDrag {
    fn default() -> Self {
        ActiveDrag::None
    }
}

fn lighten(color: Color, by: f32) -> Color {
    let c = color.to_srgba();
    Color::srgb((c.red + by).min(1.0), (c.green + by).min(1.0), (c.blue + by).min(1.0))
}

fn darken(color: Color, by: f32) -> Color {
    let c = color.to_srgba();
    Color::srgb((c.red - by).max(0.0), (c.green - by).max(0.0), (c.blue - by).max(0.0))
}

fn piece(
    parent: &mut ChildSpawnerCommands,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    color: Color,
    radius: Val,
    rotation: f32,
) {
    parent.spawn((
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(x),
            top: Val::Px(y),
            width: Val::Px(w),
            height: Val::Px(h),
            border_radius: BorderRadius::all(radius),
            ..default()
        },
        BackgroundColor(color),
        UiTransform { rotation: Rot2::degrees(rotation), ..default() },
    ));
}

fn oval(
    parent: &mut ChildSpawnerCommands,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    color: Color,
    rotation: f32,
) {
    parent.spawn((
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(x),
            top: Val::Px(y),
            width: Val::Px(w),
            height: Val::Px(h),
            border_radius: BorderRadius::MAX_ELLIPTICAL,
            ..default()
        },
        BackgroundColor(color),
        UiTransform { rotation: Rot2::degrees(rotation), ..default() },
    ));
}

fn capsule(
    parent: &mut ChildSpawnerCommands,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    color: Color,
    rotation: f32,
) {
    piece(parent, x, y, w, h, color, Val::Px(h.min(w) * 0.5), rotation);
}

fn dome(
    parent: &mut ChildSpawnerCommands,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    color: Color,
    top: f32,
    bottom: f32,
) {
    parent.spawn((
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(x),
            top: Val::Px(y),
            width: Val::Px(w),
            height: Val::Px(h),
            border_radius: BorderRadius::new(Val::Px(top), Val::Px(top), Val::Px(bottom), Val::Px(bottom)),
            ..default()
        },
        BackgroundColor(color),
    ));
}

fn spawn_implement_visual(parent: &mut ChildSpawnerCommands, implement: Implement) {
    let base = implement.base_color();
    parent
        .spawn(Node {
            width: Val::Px(126.0),
            height: Val::Px(68.0),
            flex_shrink: 0.0,
            ..default()
        })
        .with_children(|stage| match implement {
            Implement::Pebble => {
                oval(stage, 31.0, 17.0, 64.0, 42.0, darken(base, 0.18), -9.0);
                oval(stage, 29.0, 12.0, 66.0, 44.0, base, -8.0);
                oval(stage, 42.0, 20.0, 24.0, 12.0, lighten(base, 0.16), -14.0);
                oval(stage, 75.0, 39.0, 8.0, 6.0, darken(base, 0.30), 22.0);
                oval(stage, 56.0, 44.0, 6.0, 4.0, darken(base, 0.24), 10.0);
            }
            Implement::Cord => {
                capsule(stage, 18.0, 17.0, 68.0, 9.0, darken(base, 0.08), -22.0);
                capsule(stage, 34.0, 31.0, 68.0, 9.0, base, 26.0);
                capsule(stage, 24.0, 47.0, 62.0, 8.0, darken(base, 0.12), -16.0);
                oval(stage, 39.0, 22.0, 19.0, 19.0, lighten(base, 0.14), 0.0);
                oval(stage, 82.0, 33.0, 18.0, 18.0, lighten(base, 0.08), 0.0);
                oval(stage, 22.0, 46.0, 10.0, 10.0, base, 0.0);
                oval(stage, 93.0, 44.0, 9.0, 9.0, darken(base, 0.05), 0.0);
            }
            Implement::Stick => {
                capsule(stage, 56.0, 28.0, 13.0, 38.0, base, 4.0);
                capsule(stage, 39.0, 8.0, 11.0, 42.0, darken(base, 0.04), -33.0);
                capsule(stage, 68.0, 6.0, 11.0, 42.0, base, 32.0);
                capsule(stage, 34.0, 26.0, 7.0, 22.0, darken(base, 0.12), -62.0);
                oval(stage, 55.0, 36.0, 15.0, 15.0, lighten(base, 0.08), 0.0);
                oval(stage, 30.0, 13.0, 8.0, 8.0, lighten(base, 0.05), 0.0);
                oval(stage, 80.0, 11.0, 9.0, 9.0, lighten(base, 0.04), 0.0);
            }
            Implement::Shell => {
                dome(stage, 30.0, 11.0, 66.0, 43.0, base, 33.0, 9.0);
                capsule(stage, 47.0, 16.0, 4.0, 34.0, lighten(base, 0.14), -24.0);
                capsule(stage, 61.0, 12.0, 4.0, 38.0, lighten(base, 0.20), 0.0);
                capsule(stage, 75.0, 16.0, 4.0, 34.0, lighten(base, 0.14), 24.0);
                capsule(stage, 45.0, 48.0, 36.0, 12.0, darken(base, 0.20), 0.0);
                oval(stage, 46.0, 47.0, 10.0, 8.0, darken(base, 0.12), 0.0);
                oval(stage, 70.0, 47.0, 10.0, 8.0, darken(base, 0.12), 0.0);
            }
            Implement::Clod => {
                piece(stage, 44.0, 40.0, 36.0, 22.0, darken(base, 0.14), Val::Px(10.0), -4.0);
                piece(stage, 31.0, 22.0, 60.0, 34.0, base, Val::Px(15.0), -5.0);
                oval(stage, 24.0, 12.0, 36.0, 28.0, lighten(base, 0.07), 10.0);
                oval(stage, 64.0, 22.0, 38.0, 32.0, darken(base, 0.07), -8.0);
                oval(stage, 94.0, 48.0, 10.0, 9.0, darken(base, 0.04), 0.0);
                oval(stage, 46.0, 24.0, 9.0, 6.0, lighten(base, 0.15), 14.0);
                oval(stage, 72.0, 40.0, 6.0, 5.0, darken(base, 0.22), -10.0);
            }
            Implement::Ember => {
                oval(stage, 26.0, 10.0, 72.0, 48.0, Color::srgb(0.42, 0.13, 0.07), -4.0);
                oval(stage, 38.0, 16.0, 48.0, 36.0, darken(base, 0.10), -6.0);
                oval(stage, 46.0, 22.0, 32.0, 26.0, base, 0.0);
                oval(stage, 54.0, 27.0, 16.0, 16.0, Color::srgb(0.97, 0.80, 0.40), 0.0);
                oval(stage, 59.0, 31.0, 7.0, 7.0, Color::srgb(1.0, 0.96, 0.78), 0.0);
                oval(stage, 22.0, 8.0, 8.0, 8.0, lighten(base, 0.10), 0.0);
                oval(stage, 94.0, 12.0, 7.0, 7.0, lighten(base, 0.06), 0.0);
                oval(stage, 88.0, 44.0, 6.0, 6.0, lighten(base, 0.10), 0.0);
                oval(stage, 33.0, 46.0, 5.0, 5.0, darken(base, 0.12), 0.0);
            }
        });
}

#[wasm_bindgen(start)]
pub fn start() {
    App::new()
        .insert_resource(ClearColor(Color::srgb(0.043, 0.039, 0.035)))
        .insert_resource(CastCount::default())
        .insert_resource(IdGen(1))
        .insert_resource(CanvasMetrics::default())
        .insert_resource(PointerState::default())
        .insert_resource(ActiveDrag::default())
        .add_plugins(
            DefaultPlugins
                .set(WindowPlugin {
                    primary_window: Some(Window {
                        title: "type shamans".into(),
                        canvas: Some("#shaman-canvas".into()),
                        fit_canvas_to_parent: true,
                        ..default()
                    }),
                    ..default()
                })
                .set(AssetPlugin {
                    meta_check: bevy::asset::AssetMetaCheck::Never,
                    ..default()
                }),
        )
        .add_plugins(ShamanMaterialPlugin)
        .add_systems(Startup, (setup, init_scene_nodes).chain())
        .add_systems(
            Update,
            (
                update_metrics,
                update_pointer,
                (
                    handle_pointer,
                    simulate_tools,
                    simulate_particles,
                    sync_tool_roots,
                    update_rope_segments,
                    update_ghost,
                    cast_on_space,
                )
                    .chain(),
            )
                .chain(),
        )
        .run();
}

fn setup(
    mut commands: Commands,
    mut water_mats: ResMut<Assets<WaterMaterial>>,
    mut fire_mats: ResMut<Assets<FireMaterial>>,
    mut light_mats: ResMut<Assets<LightMaterial>>,
    mut shell_mats: ResMut<Assets<ShellMaterial>>,
    mut ember_mats: ResMut<Assets<EmberMaterial>>,
) {
    commands.spawn(Camera2d);

    let water = water_mats.add(WaterMaterial {
        tint: LinearRgba::new(0.055, 0.19, 0.26, 1.0),
        params: Vec4::new(1.0, 0.0, 0.0, 0.0),
    });
    let fire = fire_mats.add(FireMaterial {
        tint: LinearRgba::new(1.0, 0.78, 0.50, 1.0),
        params: Vec4::new(1.0, 0.0, 0.0, 0.0),
    });
    let light = light_mats.add(LightMaterial {
        tint: LinearRgba::new(1.0, 0.86, 0.68, 1.0),
        // x, y: centre of the cast light in canvas uv; z: falloff
        params: Vec4::new(0.85, 0.80, 3.1, 0.0),
    });
    let shell = shell_mats.add(ShellMaterial {
        tint: LinearRgba::new(0.86, 0.82, 0.72, 1.0),
        params: Vec4::new(1.0, 0.7, 0.0, 0.0),
    });
    let ember = ember_mats.add(EmberMaterial {
        tint: LinearRgba::new(1.0, 0.86, 0.68, 1.0),
        params: Vec4::new(0.0, 0.0, 0.0, 0.0),
    });
    commands.insert_resource(ShamanAssets {
        water: water.clone(),
        fire: fire.clone(),
        light: light.clone(),
        shell: shell.clone(),
        ember: ember.clone(),
    });


    commands
        .spawn(Node {
            width: Val::Percent(100.0),
            height: Val::Percent(100.0),
            flex_direction: FlexDirection::Row,
            align_items: AlignItems::Stretch,
            column_gap: Val::Px(10.0),
            padding: UiRect::all(Val::Px(10.0)),
            ..default()
        })
        .with_children(|root| {
            // ---- palette ----
            root.spawn((
                Node {
                    width: Val::Px(PALETTE_W),
                    height: Val::Percent(100.0),
                    flex_direction: FlexDirection::Column,
                    align_items: AlignItems::Stretch,
                    row_gap: Val::Px(7.0),
                    padding: UiRect::all(Val::Px(9.0)),
                    border_radius: BorderRadius::all(Val::Px(12.0)),
                    flex_shrink: 0.0,
                    ..default()
                },
                BackgroundColor(PANEL),
            ))
            .with_children(|palette| {
                palette.spawn((
                    Text::new("type shamans"),
                    TextFont { font_size: FontSize::Px(24.0), ..default() },
                    TextColor(Color::srgb(0.94, 0.91, 0.84)),
                ));
                palette.spawn((
                    Text::new("drag a tool out onto the canvas to use it. they do things. throw them, shake them, spin them."),
                    TextFont { font_size: FontSize::Px(11.0), ..default() },
                    TextColor(Color::srgb(0.58, 0.54, 0.48)),
                ));
                palette
                    .spawn(Node {
                        display: Display::Flex,
                        flex_direction: FlexDirection::Row,
                        flex_wrap: FlexWrap::Wrap,
                        column_gap: Val::Px(6.0),
                        row_gap: Val::Px(6.0),
                        ..default()
                    })
                    .with_children(|grid| {
                        for implement in Implement::ALL {
                            grid.spawn((
                                PaletteCard { kind: implement },
                                Node {
                                    width: Val::Px(108.0),
                                    height: Val::Px(116.0),
                                    flex_direction: FlexDirection::Column,
                                    align_items: AlignItems::Center,
                                    justify_content: JustifyContent::Center,
                                    row_gap: Val::Px(1.0),
                                    padding: UiRect::all(Val::Px(4.0)),
                                    border_radius: BorderRadius::all(Val::Px(8.0)),
                                    ..default()
                                },
                                BackgroundColor(implement.card_color(false, false)),
                                Outline::new(Val::Px(1.0), Val::Px(0.0), darken(implement.base_color(), 0.08)),
                            ))
                            .with_children(|card| {
                                card.spawn((
                                    Node {
                                        width: Val::Px(126.0),
                                        height: Val::Px(68.0),
                                        flex_shrink: 0.0,
                                        ..default()
                                    },
                                    UiTransform { scale: Vec2::splat(0.62), ..default() },
                                ))
                                .with_children(|v| spawn_implement_visual(v, implement));
                                card.spawn((
                                    Text::new(implement.label()),
                                    TextFont { font_size: FontSize::Px(12.0), ..default() },
                                    TextColor(Color::srgb(0.93, 0.91, 0.86)),
                                ));
                                card.spawn((
                                    Text::new(implement.type_name()),
                                    TextFont { font_size: FontSize::Px(10.0), ..default() },
                                    TextColor(implement.text_color()),
                                ));
                            });
                        }
                    });
                palette.spawn((
                    Text::new("space: cast a random implement.\nmade up toy, not Ohlone ceremony. grug and shaman live on unceded Lisjan Ohlone land."),
                    TextFont { font_size: FontSize::Px(9.5), ..default() },
                    TextColor(Color::srgb(0.47, 0.44, 0.40)),
                ));
            });

            // ---- canvas + oracle ----
            root.spawn(Node {
                flex_grow: 1.0,
                flex_basis: Val::Px(0.0),
                height: Val::Percent(100.0),
                flex_direction: FlexDirection::Column,
                row_gap: Val::Px(8.0),
                min_width: Val::Px(0.0),
                ..default()
            })
            .with_children(|main| {
                main.spawn((
                    CanvasArea,
                    Node {
                        flex_grow: 1.0,
                        flex_basis: Val::Px(0.0),
                        width: Val::Percent(100.0),
                        min_height: Val::Px(220.0),
                        border_radius: BorderRadius::all(Val::Px(12.0)),
                        overflow: Overflow::clip(),
                        ..default()
                    },
                    BackgroundColor(CANVAS_BG),
                    Outline::new(Val::Px(1.0), Val::Px(0.0), Color::srgb(0.16, 0.13, 0.10)),
                ))
                .with_children(|canvas| {
                    // earth bank
                    canvas.spawn((
                        Node {
                            position_type: PositionType::Absolute,
                            left: Val::Px(0.0),
                            top: Val::Px(0.0),
                            width: Val::Percent(100.0),
                            height: Val::Percent(100.0),
                            ..default()
                        },
                        BackgroundColor(Color::srgb(0.086, 0.070, 0.056)),
                        ZIndex(0),
                    ));
                    canvas.spawn((
                        Node {
                            position_type: PositionType::Absolute,
                            left: Val::Px(0.0),
                            bottom: Val::Px(STREAM_H),
                            width: Val::Percent(100.0),
                            height: Val::Px(46.0),
                            ..default()
                        },
                        BackgroundColor(Color::srgb(0.105, 0.082, 0.062)),
                        ZIndex(1),
                    ));
                    // stream along the bottom
                    canvas.spawn((
                        MaterialNode(water.clone()),
                        Node {
                            position_type: PositionType::Absolute,
                            left: Val::Px(0.0),
                            bottom: Val::Px(0.0),
                            width: Val::Percent(100.0),
                            height: Val::Px(STREAM_H),
                            ..default()
                        },
                        ZIndex(2),
                    ));
                    // warm flickering firelight cast over the canvas
                    canvas.spawn((
                        MaterialNode(light.clone()),
                        Node {
                            position_type: PositionType::Absolute,
                            left: Val::Px(0.0),
                            top: Val::Px(0.0),
                            width: Val::Percent(100.0),
                            height: Val::Percent(100.0),
                            ..default()
                        },
                        ZIndex(3),
                    ));
                    // tools
                    canvas
                        .spawn((
                            ToolsLayer,
                            Node {
                                position_type: PositionType::Absolute,
                                left: Val::Px(0.0),
                                top: Val::Px(0.0),
                                width: Val::Percent(100.0),
                                height: Val::Percent(100.0),
                                ..default()
                            },
                            ZIndex(5),
                        ))
                        .with_children(|_| {});
                    // fire on the right side
                    canvas.spawn((
                        MaterialNode(fire.clone()),
                        Node {
                            position_type: PositionType::Absolute,
                            right: Val::Px(30.0),
                            bottom: Val::Px(STREAM_H - 6.0),
                            width: Val::Px(140.0),
                            height: Val::Px(164.0),
                            ..default()
                        },
                        ZIndex(6),
                    ));
                    // sparks, dust, crumbs
                    canvas
                        .spawn((
                            FxLayer,
                            Node {
                                position_type: PositionType::Absolute,
                                left: Val::Px(0.0),
                                top: Val::Px(0.0),
                                width: Val::Percent(100.0),
                                height: Val::Percent(100.0),
                                ..default()
                            },
                            ZIndex(8),
                        ))
                        .with_children(|_| {});
                });

                main.spawn((
                    Node {
                        width: Val::Percent(100.0),
                        min_height: Val::Px(104.0),
                        padding: UiRect::axes(Val::Px(12.0), Val::Px(9.0)),
                        flex_direction: FlexDirection::Column,
                        justify_content: JustifyContent::Center,
                        border_radius: BorderRadius::all(Val::Px(10.0)),
                        flex_shrink: 0.0,
                        ..default()
                    },
                    BackgroundColor(PANEL),
                ))
                .with_children(|panel| {
                    panel.spawn((
                        OracleText,
                        Text::new("drag a tool from the palette onto the canvas.\npebble throws and bounces. cord shakes and dangles. stick tumbles. shell spins. clod crumbles. ember smokes and sparks."),
                        TextFont { font_size: FontSize::Px(14.0), ..default() },
                        TextColor(Color::srgb(0.56, 0.82, 0.56)),
                        Node { max_width: Val::Percent(100.0), ..default() },
                    ));
                });
            });
        });

    // Overlay for the drag ghost (window-space); it must sit above everything.
    commands.spawn((
        OverlayLayer,
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(0.0),
            top: Val::Px(0.0),
            width: Val::Percent(100.0),
            height: Val::Percent(100.0),
            ..default()
        },
        ZIndex(1000),
    ));
}

fn update_metrics(
    canvas: Query<(&ComputedNode, &UiGlobalTransform), With<CanvasArea>>,
    window: Query<&Window, With<PrimaryWindow>>,
    mut metrics: ResMut<CanvasMetrics>,
) {
    let Ok((node, tf)) = canvas.single() else {
        return;
    };
    let Ok(win) = window.single() else {
        return;
    };
    let scale = win.scale_factor();
    let size_phys = node.size();
    if size_phys.x <= 0.0 || size_phys.y <= 0.0 {
        return;
    }
    let size_log = size_phys / scale;
    let center_log = tf.affine().translation / scale;
    metrics.origin_log = center_log - size_log * 0.5;
    metrics.size_log = size_log;
    metrics.scale = scale;
    metrics.floor_y = size_log.y - STREAM_H;
    metrics.ready = true;
}

fn update_pointer(
    window: Query<&Window, With<PrimaryWindow>>,
    mouse: Res<ButtonInput<MouseButton>>,
    time: Res<Time>,
    mut ptr: ResMut<PointerState>,
) {
    let Ok(win) = window.single() else {
        return;
    };
    let dt = time.delta_secs().max(0.0001);
    let pos = win.cursor_position().unwrap_or(ptr.pos_log);
    let delta = pos - ptr.pos_log;
    ptr.pos_log = pos;
    ptr.vel_log = ptr.vel_log.lerp(delta / dt, 0.45).clamp_length_max(2400.0);
    ptr.just_down = mouse.just_pressed(MouseButton::Left);
    ptr.just_up = mouse.just_released(MouseButton::Left);
    ptr.down = mouse.pressed(MouseButton::Left);
    if ptr.just_down {
        ptr.down_time = 0.0;
    } else if ptr.down {
        ptr.down_time += dt;
    }
}

fn init_scene_nodes(
    mut commands: Commands,
    canvas: Query<Entity, With<CanvasArea>>,
    tools: Query<Entity, With<ToolsLayer>>,
    fx: Query<Entity, With<FxLayer>>,
    overlay: Query<Entity, With<OverlayLayer>>,
) {
    let (Ok(canvas), Ok(tools_layer), Ok(fx_layer), Ok(overlay)) =
        (canvas.single(), tools.single(), fx.single(), overlay.single())
    else {
        return;
    };
    commands.insert_resource(SceneNodes {
        canvas,
        tools_layer,
        fx_layer,
        overlay,
    });
}


enum Hit {
    No,
    Body,
    Cord(usize),
}

fn dist_to_segment(p: Vec2, a: Vec2, b: Vec2) -> f32 {
    let ab = b - a;
    let denom = ab.length_squared().max(0.0001);
    let t = ((p - a).dot(ab) / denom).clamp(0.0, 1.0);
    (p - (a + ab * t)).length()
}

fn tool_hit(tool: &Tool, p: Vec2, _metrics: &CanvasMetrics) -> Hit {
    match &tool.state {
        ToolState::Cord { pts, .. } => {
            let mut best_i = 0usize;
            let mut best_d = f32::INFINITY;
            for i in 0..CORD_N - 1 {
                let d = dist_to_segment(p, pts[i], pts[i + 1]);
                if d < best_d {
                    best_d = d;
                    best_i = if (p - pts[i]).length() <= (p - pts[i + 1]).length() { i } else { i + 1 };
                }
            }
            if best_d < 15.0 {
                Hit::Cord(best_i)
            } else {
                Hit::No
            }
        }
        ToolState::Pebble { pos, .. } => {
            if p.distance(*pos) < 30.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Stick { pos, .. } => {
            if p.distance(*pos) < 42.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Shell { pos, .. } => {
            if p.distance(*pos) < 32.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Clod { pos, .. } => {
            if p.distance(*pos) < 32.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Ember { pos, .. } => {
            if p.distance(*pos) < 36.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
    }
}

fn clamp_drop(kind: Implement, p: Vec2, m: &CanvasMetrics) -> Vec2 {
    let left = 14.0;
    let right = (m.size_log.x - 14.0).max(left + 40.0);
    let top = 10.0;
    let floor = m.floor_y;
    match kind {
        Implement::Cord => Vec2::new(p.x.clamp(left + 8.0, right - 8.0), p.y.clamp(top + 8.0, floor - 34.0)),
        Implement::Ember => Vec2::new(p.x.clamp(left + 26.0, right - 26.0), p.y.clamp(top + 46.0, floor - 24.0)),
        Implement::Clod => Vec2::new(p.x.clamp(left + 30.0, right - 30.0), p.y.clamp(top + 22.0, floor - 44.0)),
        _ => Vec2::new(p.x.clamp(left + 34.0, right - 34.0), p.y.clamp(top + 26.0, floor - 38.0)),
    }
}

fn clamp_held(kind: Implement, p: Vec2, m: &CanvasMetrics) -> Vec2 {
    let left = 14.0;
    let right = (m.size_log.x - 14.0).max(left + 40.0);
    let top = 10.0;
    let floor = m.floor_y;
    match kind {
        Implement::Cord => Vec2::new(p.x.clamp(left + 6.0, right - 6.0), p.y.clamp(top + 6.0, floor - 6.0)),
        Implement::Ember => Vec2::new(p.x.clamp(left + 26.0, right - 26.0), p.y.clamp(top + 44.0, floor - 24.0)),
        _ => Vec2::new(p.x.clamp(left + 34.0, right - 34.0), p.y.clamp(top + 26.0, floor - 24.0)),
    }
}

fn set_tool_pos(state: &mut ToolState, p: Vec2) {
    match state {
        ToolState::Pebble { pos, .. }
        | ToolState::Stick { pos, .. }
        | ToolState::Shell { pos, .. }
        | ToolState::Clod { pos, .. }
        | ToolState::Ember { pos, .. } => *pos = p,
        ToolState::Cord { anchor, .. } => *anchor = p,
    }
}

fn set_tool_vel(state: &mut ToolState, v: Vec2) {
    match state {
        ToolState::Pebble { vel, spin, grounded, .. } => {
            *vel = v;
            *grounded = false;
            *spin = v.x * 0.025;
        }
        ToolState::Stick { vel, ang_vel, grounded, .. } => {
            *vel = v;
            *grounded = false;
            *ang_vel = v.x * 0.022;
        }
        ToolState::Shell { vel, ang_vel, grounded, .. } => {
            *vel = v;
            *grounded = false;
            *ang_vel = v.x * 0.03;
        }
        ToolState::Clod { vel, ang_vel, .. } => {
            *vel = v;
            *ang_vel = v.x * 0.02;
        }
        ToolState::Ember { vel, .. } => {
            *vel = v * 0.7;
        }
        ToolState::Cord { .. } => {}
    }
}

fn spawn_ghost(commands: &mut Commands, nodes: &SceneNodes, kind: Implement) -> Entity {
    let ghost = commands
        .spawn((
            GhostRoot,
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(-200.0),
                top: Val::Px(-200.0),
                width: Val::Px(126.0),
                height: Val::Px(68.0),
                ..default()
            },
            ZIndex(1001),
        ))
        .insert(ChildOf(nodes.overlay))
        .id();
    commands.entity(ghost).with_children(|p| {
        p.spawn((
            Node {
                width: Val::Px(126.0),
                height: Val::Px(68.0),
                ..default()
            },
            UiTransform { scale: Vec2::splat(0.85), ..default() },
        ))
        .with_children(|v| spawn_implement_visual(v, kind));
    });
    ghost
}

fn spawn_tool(
    commands: &mut Commands,
    nodes: &SceneNodes,
    assets: &ShamanAssets,
    id_gen: &mut IdGen,
    kind: Implement,
    pos: Vec2,
    vel: Vec2,
    _metrics: &CanvasMetrics,
) -> Entity {
    id_gen.0 += 1;
    let id = id_gen.0;
    let seed = (id as f32 * 0.6180339).fract();
    let state = match kind {
        Implement::Pebble => ToolState::Pebble {
            pos,
            vel,
            angle: 0.0,
            spin: vel.x * 0.025,
            grounded: false,
            dust_cd: 0.0,
        },
        Implement::Cord => {
            let mut pts = [pos; CORD_N];
            for (i, p) in pts.iter_mut().enumerate() {
                *p = pos + Vec2::new((i as f32 * 0.35).sin() * 2.0, i as f32 * CORD_SEG);
            }
            ToolState::Cord {
                anchor: pos,
                pts,
                prev: pts,
                grabbed: None,
                sway: 0.0,
            }
        }
        Implement::Stick => ToolState::Stick {
            pos,
            vel,
            angle: 0.0,
            ang_vel: vel.x * 0.02,
            grounded: false,
        },
        Implement::Shell => ToolState::Shell {
            pos,
            vel,
            angle: 0.0,
            ang_vel: vel.x * 0.03,
            grounded: false,
            sparkle_cd: 0.0,
        },
        Implement::Clod => ToolState::Clod {
            pos,
            vel,
            angle: 0.0,
            ang_vel: vel.x * 0.02,
            bounces: 0,
        },
        Implement::Ember => ToolState::Ember {
            pos,
            vel: vel * 0.7,
            phase: seed * 6.283,
            spark_cd: 0.0,
        },
    };
    let root_node = match kind {
        Implement::Cord => Node {
            position_type: PositionType::Absolute,
            left: Val::Px(0.0),
            top: Val::Px(0.0),
            width: Val::Px(0.0),
            height: Val::Px(0.0),
            ..default()
        },
        Implement::Ember => Node {
            position_type: PositionType::Absolute,
            left: Val::Px(pos.x - 52.0),
            top: Val::Px(pos.y - 112.0),
            width: Val::Px(104.0),
            height: Val::Px(140.0),
            ..default()
        },
        _ => Node {
            position_type: PositionType::Absolute,
            left: Val::Px(pos.x - 63.0),
            top: Val::Px(pos.y - 34.0),
            width: Val::Px(126.0),
            height: Val::Px(68.0),
            ..default()
        },
    };
    let entity = commands
        .spawn((
            Tool {
                id,
                kind,
                state,
                held: false,
                cast_cd: 0.0,
                seed,
            },
            root_node,
            UiTransform::default(),
        ))
        .insert(ChildOf(nodes.tools_layer))
        .id();

    match kind {
        Implement::Cord => {
            let rope_base = Implement::Cord.base_color();
            for i in 0..CORD_N - 1 {
                commands.spawn((
                    RopeSeg { cord: entity, index: i, bar: true, half: CORD_SEG * 0.5 },
                    Node {
                        position_type: PositionType::Absolute,
                        left: Val::Px(0.0),
                        top: Val::Px(0.0),
                        width: Val::Px(CORD_SEG),
                        height: Val::Px(6.0),
                        border_radius: BorderRadius::all(Val::Px(3.0)),
                        ..default()
                    },
                    BackgroundColor(if i % 2 == 0 { darken(rope_base, 0.10) } else { darken(rope_base, 0.03) }),
                    UiTransform::default(),
                    ChildOf(entity),
                ));
            }
            for i in 0..CORD_N {
                let is_knot = i == 2 || i == 5 || i == 8;
                let r = if is_knot { 8.5 } else { 4.5 };
                commands.spawn((
                    RopeSeg { cord: entity, index: i, bar: false, half: r },
                    Node {
                        position_type: PositionType::Absolute,
                        left: Val::Px(0.0),
                        top: Val::Px(0.0),
                        width: Val::Px(r * 2.0),
                        height: Val::Px(r * 2.0),
                        border_radius: BorderRadius::MAX_ELLIPTICAL,
                        ..default()
                    },
                    BackgroundColor(if is_knot { lighten(rope_base, 0.12) } else { rope_base }),
                    ChildOf(entity),
                ));
            }
        }
        Implement::Shell => {
            commands.entity(entity).with_children(|p| {
                p.spawn((
                    Node {
                        position_type: PositionType::Absolute,
                        left: Val::Px(22.0),
                        top: Val::Px(7.0),
                        width: Val::Px(82.0),
                        height: Val::Px(54.0),
                        ..default()
                    },
                    MaterialNode(assets.shell.clone()),
                ));
            });
        }
        Implement::Ember => {
            commands.entity(entity).with_children(|p| {
                p.spawn((
                    Node {
                        position_type: PositionType::Absolute,
                        left: Val::Px(0.0),
                        top: Val::Px(0.0),
                        width: Val::Px(104.0),
                        height: Val::Px(140.0),
                        ..default()
                    },
                    MaterialNode(assets.ember.clone()),
                ));
            });
        }
        _ => {
            commands.entity(entity).with_children(|p| spawn_implement_visual(p, kind));
        }
    }
    entity
}

fn cast_reading(
    oracle: &mut Query<(&mut Text, &mut TextColor), With<OracleText>>,
    count: &mut CastCount,
    implement: Implement,
) {
    let roll = count.0.wrapping_mul(7).wrapping_add(3);
    count.0 = count.0.wrapping_add(1);
    if let Ok((mut text, mut color)) = oracle.single_mut() {
        text.0 = implement.reading(roll);
        color.0 = if roll % 5 == 0 {
            Color::srgb(0.85, 0.72, 0.45)
        } else {
            Color::srgb(0.56, 0.82, 0.56)
        };
    }
}

fn spawn_particle(
    commands: &mut Commands,
    fx: Entity,
    pos: Vec2,
    vel: Vec2,
    life: f32,
    size: f32,
    color: Color,
    gravity: f32,
    drag: f32,
) {
    commands.spawn((
        Particle {
            pos,
            vel,
            life,
            max_life: life,
            size,
            color,
            gravity,
            drag,
            angle: 0.0,
            spin: 0.0,
        },
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(pos.x - size * 0.5),
            top: Val::Px(pos.y - size * 0.5),
            width: Val::Px(size),
            height: Val::Px(size),
            border_radius: BorderRadius::MAX_ELLIPTICAL,
            ..default()
        },
        BackgroundColor(color),
        ChildOf(fx),
    ));
}

fn spawn_dust(commands: &mut Commands, fx: Entity, pos: Vec2, seed: f32) {
    let base = Color::srgb(0.48, 0.42, 0.34);
    for i in 0..5 {
        let a = i as f32 * 1.3 + seed;
        let v = Vec2::new(a.cos() * (70.0 + i as f32 * 22.0), -40.0 - a.sin().abs() * 60.0);
        let col = if i % 2 == 0 { base } else { darken(base, 0.08) };
        spawn_particle(commands, fx, pos + Vec2::new(a.cos() * 14.0, 10.0), v, 0.45 + i as f32 * 0.05, 6.0 + (i % 3) as f32 * 2.0, col, 180.0, 1.6);
    }
}

fn spawn_sparks(commands: &mut Commands, fx: Entity, pos: Vec2, seed: f32, count: usize, warm: bool) {
    for i in 0..count {
        let a = i as f32 * 2.399 + seed;
        let v = Vec2::new(a.cos() * (90.0 + (i as f32 % 4.0) * 55.0), -150.0 - (i as f32 % 5.0) * 55.0 + a.sin() * 40.0);
        let col = if warm {
            if i % 3 == 0 { Color::srgb(1.0, 0.88, 0.55) } else { Color::srgb(1.0, 0.48, 0.16) }
        } else {
            match i % 4 {
                0 => Color::srgb(0.96, 0.68, 0.82),
                1 => Color::srgb(0.62, 0.88, 0.90),
                2 => Color::srgb(0.98, 0.88, 0.58),
                _ => Color::srgb(0.84, 0.72, 0.98),
            }
        };
        spawn_particle(commands, fx, pos + Vec2::new(a.cos() * 8.0, (a.sin() * 6.0).min(4.0)), v, 0.65 + (i % 4) as f32 * 0.18, 3.5 + (i % 3) as f32 * 1.6, col, if warm { -70.0 } else { 120.0 }, if warm { 1.2 } else { 0.7 });
    }
}

fn spawn_crumbs(commands: &mut Commands, fx: Entity, pos: Vec2, vel: Vec2, seed: f32) {
    let base = Implement::Clod.base_color();
    for i in 0..8 {
        let a = (i as f32 / 8.0) * 6.28318 + seed * 6.0;
        let speed = 90.0 + ((i * 37) % 11) as f32 * 16.0;
        let v = Vec2::new(vel.x * 0.45 + a.cos() * speed, vel.y * 0.35 - 170.0 - a.sin().abs() * speed * 0.55).clamp_length_max(620.0);
        let size = 7.0 + ((i * 53) % 9) as f32;
        let col = match i % 3 {
            0 => base,
            1 => darken(base, 0.07),
            _ => lighten(base, 0.05),
        };
        let life = 3.4 + (i % 4) as f32 * 0.8;
        commands.spawn((
            Crumb {
                pos: pos + Vec2::new(a.cos() * 9.0, (a.sin() * 6.0).min(2.0)),
                vel: v,
                angle: 0.0,
                ang_vel: (i as f32 - 3.5) * 2.4,
                life,
                max_life: life,
                size,
                color: col,
            },
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(pos.x - size * 0.5),
                top: Val::Px(pos.y - size * 0.5),
                width: Val::Px(size),
                height: Val::Px(size),
                border_radius: BorderRadius::all(Val::Px(2.5)),
                ..default()
            },
            UiTransform::default(),
            BackgroundColor(col),
            ChildOf(fx),
        ));
    }
}

fn poke_tool(
    tool: &mut Tool,
    _metrics: &CanvasMetrics,
    oracle: &mut Query<(&mut Text, &mut TextColor), With<OracleText>>,
    count: &mut CastCount,
    commands: &mut Commands,
    nodes: &SceneNodes,
) {
    let kind = tool.kind;
    let dir = if tool.seed.fract() > 0.5 { 1.0f32 } else { -1.0f32 };
    match &mut tool.state {
        ToolState::Pebble { vel, spin, grounded, dust_cd, .. } => {
            *vel = Vec2::new(dir * 430.0, -700.0);
            *spin = dir * 16.0;
            *grounded = false;
            *dust_cd = 0.0;
        }
        ToolState::Stick { vel, ang_vel, grounded, .. } => {
            *vel = Vec2::new(dir * 190.0, -560.0);
            *ang_vel = dir * 15.0;
            *grounded = false;
        }
        ToolState::Shell { vel, ang_vel, grounded, sparkle_cd, .. } => {
            *vel = Vec2::new(dir * 130.0, -330.0);
            *ang_vel = dir * 19.0;
            *grounded = false;
            *sparkle_cd = 0.0;
        }
        ToolState::Clod { vel, ang_vel, .. } => {
            *vel = Vec2::new(dir * 100.0, -240.0);
            *ang_vel = dir * 7.0;
        }
        ToolState::Ember { vel, spark_cd, .. } => {
            *vel = Vec2::new(dir * 160.0, -310.0);
            *spark_cd = 0.0;
        }
        ToolState::Cord { pts, prev, .. } => {
            for i in 1..CORD_N {
                let w = i as f32 / (CORD_N - 1) as f32;
                prev[i] -= Vec2::new(dir * 24.0 * w, -5.5 * w);
            }
            let _ = pts;
        }
    }
    let p = tool.state.body_pos();
    let fx = nodes.fx_layer;
    match kind {
        Implement::Pebble | Implement::Stick | Implement::Clod => spawn_dust(commands, fx, p, tool.seed * 7.0),
        Implement::Shell => spawn_sparks(commands, fx, p, tool.seed * 5.0, 8, false),
        Implement::Ember => spawn_sparks(commands, fx, p, tool.seed * 6.0, 11, true),
        Implement::Cord => {}
    }
    tool.seed += 1.37;
    if kind != Implement::Clod {
        cast_reading(oracle, count, kind);
        cue("cast");
    }
}

fn handle_pointer(
    mut commands: Commands,
    ptr: Res<PointerState>,
    metrics: Res<CanvasMetrics>,
    mut drag: ResMut<ActiveDrag>,
    cards: Query<(&PaletteCard, &ComputedNode, &UiGlobalTransform)>,
    mut tools: Query<(Entity, &mut Tool)>,
    mut id_gen: ResMut<IdGen>,
    assets: Res<ShamanAssets>,
    nodes: Res<SceneNodes>,
    mut oracle: Query<(&mut Text, &mut TextColor), With<OracleText>>,
    mut count: ResMut<CastCount>,
) {
    if !metrics.ready {
        return;
    }
    let canvas_pos = ptr.pos_log - metrics.origin_log;
    let in_canvas = canvas_pos.x >= 0.0
        && canvas_pos.y >= 0.0
        && canvas_pos.x <= metrics.size_log.x
        && canvas_pos.y <= metrics.size_log.y;

    if ptr.just_down {
        let p_phys = ptr.pos_log * metrics.scale;
        let mut hit_card = None;
        for (card, node, tf) in &cards {
            if node.contains_point(*tf, p_phys) {
                hit_card = Some(card.kind);
                break;
            }
        }
        if let Some(kind) = hit_card {
            let ghost = spawn_ghost(&mut commands, &nodes, kind);
            *drag = ActiveDrag::Palette {
                kind,
                ghost,
                start_pos: ptr.pos_log,
                moved: 0.0,
            };
        } else if in_canvas {
            let mut best: Option<(u64, Entity, Implement, Option<usize>, Vec2)> = None;
            for (entity, tool) in tools.iter_mut() {
                if tool.held {
                    continue;
                }
                match tool_hit(&tool, canvas_pos, &metrics) {
                    Hit::No => {}
                    Hit::Body => {
                        let pos = tool.state.body_pos();
                        if best.as_ref().is_none_or(|b| tool.id > b.0) {
                            best = Some((tool.id, entity, tool.kind, None, pos));
                        }
                    }
                    Hit::Cord(i) => {
                        let pos = tool.state.body_pos();
                        if best.as_ref().is_none_or(|b| tool.id > b.0) {
                            best = Some((tool.id, entity, tool.kind, Some(i), pos));
                        }
                    }
                }
            }
            if let Some((_, entity, kind, grab, pos)) = best {
                let offset = if kind == Implement::Cord { Vec2::ZERO } else { pos - canvas_pos };
                if let Ok((_, mut tool)) = tools.get_mut(entity) {
                    tool.held = true;
                    if let ToolState::Cord { grabbed, .. } = &mut tool.state {
                        *grabbed = grab;
                    }
                }
                *drag = ActiveDrag::Tool {
                    entity,
                    kind,
                    offset,
                    start_pos: ptr.pos_log,
                    moved: 0.0,
                    grab,
                };
            }
        }
    }

    match &mut *drag {
        ActiveDrag::None => {}
        ActiveDrag::Palette { kind, ghost, start_pos, moved } => {
            let d = ptr.pos_log.distance(*start_pos);
            if d > *moved {
                *moved = d;
            }
            if ptr.just_up {
                let dropped = *kind;
                let ghost_e = *ghost;
                commands.entity(ghost_e).despawn();
                *drag = ActiveDrag::None;
                if in_canvas {
                    let p = clamp_drop(dropped, canvas_pos, &metrics);
                    let vel = ptr.vel_log * 0.35;
                    spawn_tool(&mut commands, &nodes, &assets, &mut id_gen, dropped, p, vel, &metrics);
                    cast_reading(&mut oracle, &mut count, dropped);
                    cue("cast");
                }
            }
        }
        ActiveDrag::Tool { entity, kind, offset, start_pos, moved, grab } => {
            let Ok((_, mut tool)) = tools.get_mut(*entity) else {
                *drag = ActiveDrag::None;
                return;
            };
            let k = *kind;
            let g = *grab;
            if ptr.down {
                if k == Implement::Cord {
                    if let ToolState::Cord { anchor, pts, grabbed, .. } = &mut tool.state {
                        let idx = g.unwrap_or(0).min(CORD_N - 1);
                        let tp = clamp_held(Implement::Cord, canvas_pos, &metrics);
                        pts[idx] = tp;
                        if idx == 0 {
                            *anchor = tp;
                        }
                        *grabbed = Some(idx);
                    }
                } else {
                    let target = clamp_held(k, canvas_pos + *offset, &metrics);
                    set_tool_pos(&mut tool.state, target);
                }
                let d = ptr.pos_log.distance(*start_pos);
                if d > *moved {
                    *moved = d;
                }
            }
            if ptr.just_up {
                let moved_v = *moved;
                tool.held = false;
                if k == Implement::Cord {
                    let release = ptr.vel_log;
                    if let ToolState::Cord { anchor, pts, prev, grabbed, sway } = &mut tool.state {
                        *grabbed = None;
                        let sdt = 1.0 / 180.0;
                        for i in 1..CORD_N {
                            let w = 0.30 + 0.70 * (i as f32 / (CORD_N - 1) as f32);
                            prev[i] = pts[i] - release * (sdt * 0.9 * w);
                        }
                        *anchor = pts[0];
                        if moved_v > 4.0 {
                            *sway = 0.4 + (release.x.abs() * 0.001).min(1.2);
                        }
                    }
                    if moved_v <= 6.0 {
                        poke_tool(&mut tool, &metrics, &mut oracle, &mut count, &mut commands, &nodes);
                    } else {
                        cast_reading(&mut oracle, &mut count, k);
                        cue("cast");
                    }
                } else if moved_v <= 6.0 {
                    poke_tool(&mut tool, &metrics, &mut oracle, &mut count, &mut commands, &nodes);
                } else {
                    let v = ptr.vel_log.clamp_length_max(1550.0) * 0.92;
                    set_tool_vel(&mut tool.state, v);
                    if k == Implement::Ember {
                        let p = tool.state.body_pos();
                        spawn_sparks(&mut commands, nodes.fx_layer, p, tool.seed * 4.0, 10, true);
                    }
                    if moved_v > 8.0 {
                        cast_reading(&mut oracle, &mut count, k);
                        cue("cast");
                    }
                }
                *drag = ActiveDrag::None;
            }
        }
    }
}

fn simulate_tools(
    mut commands: Commands,
    time: Res<Time>,
    metrics: Res<CanvasMetrics>,
    nodes: Res<SceneNodes>,
    mut tools: Query<(Entity, &mut Tool)>,
    mut oracle: Query<(&mut Text, &mut TextColor), With<OracleText>>,
    mut count: ResMut<CastCount>,
) {
    if !metrics.ready {
        return;
    }
    let dt = time.delta_secs().clamp(0.0005, 0.033);
    let left = 10.0;
    let right = (metrics.size_log.x - 10.0).max(left + 30.0);
    let top = 6.0;
    let floor = metrics.floor_y;
    let _r = metrics.size_log.x;

    for (entity, mut tool) in &mut tools {
        let kind = tool.kind;
        if tool.held && kind != Implement::Cord {
            continue;
        }
        let mut cast_cd = tool.cast_cd;
        cast_cd = (cast_cd - dt).max(0.0);
        let seed = tool.seed;
        let held_before = tool.held;
        let mut despawn_tool = false;
        let mut did_cast = false;

        match &mut tool.state {
            ToolState::Pebble { pos, vel, angle, spin, grounded, dust_cd } => {
                *dust_cd = (*dust_cd - dt).max(0.0);
                let sub = 2;
                let sdt = dt / sub as f32;
                for _ in 0..sub {
                    vel.y += 1550.0 * sdt;
                    pos.x += vel.x * sdt;
                    pos.y += vel.y * sdt;
                    *angle += *spin * sdt;
                    let x_min = left + 20.0;
                    let x_max = right - 20.0;
                    if pos.x < x_min {
                        pos.x = x_min;
                        if vel.x < 0.0 {
                            let imp = -vel.x;
                            vel.x = imp * 0.72;
                            if imp > 120.0 {
                                did_cast = true;
                                if *dust_cd <= 0.0 {
                                    spawn_dust(&mut commands, nodes.fx_layer, *pos, seed);
                                    *dust_cd = 0.1;
                                }
                            }
                        }
                    }
                    if pos.x > x_max {
                        pos.x = x_max;
                        if vel.x > 0.0 {
                            let imp = vel.x;
                            vel.x = -imp * 0.72;
                            if imp > 120.0 {
                                did_cast = true;
                                if *dust_cd <= 0.0 {
                                    spawn_dust(&mut commands, nodes.fx_layer, *pos, seed);
                                    *dust_cd = 0.1;
                                }
                            }
                        }
                    }
                    if pos.y < top + 24.0 {
                        pos.y = top + 24.0;
                        if vel.y < 0.0 {
                            vel.y = -vel.y * 0.72;
                        }
                    }
                    let gy = floor - 22.0;
                    if pos.y > gy {
                        pos.y = gy;
                        if vel.y > 0.0 {
                            let imp = vel.y;
                            if imp > 115.0 {
                                vel.y = -imp * 0.72;
                                *spin = vel.x * 0.022;
                                *grounded = false;
                                if imp > 150.0 {
                                    did_cast = true;
                                }
                                if *dust_cd <= 0.0 {
                                    spawn_dust(&mut commands, nodes.fx_layer, *pos, seed);
                                    *dust_cd = 0.09;
                                }
                            } else {
                                vel.y = 0.0;
                                *grounded = true;
                            }
                        }
                    } else if pos.y < gy - 2.0 {
                        *grounded = false;
                    }
                    if *grounded {
                        vel.x *= (1.0 - 2.2 * sdt).max(0.0);
                        *spin *= (1.0 - 3.0 * sdt).max(0.0);
                        if vel.x.abs() < 6.0 {
                            vel.x = 0.0;
                        }
                        if spin.abs() < 0.05 {
                            *spin = 0.0;
                        }
                    }
                }
            }
            ToolState::Cord { anchor, pts, prev, grabbed, sway } => {
                let grabbed_idx = if held_before { *grabbed } else { None };
                let sub = 3;
                let sdt = dt / sub as f32;
                for _ in 0..sub {
                    for i in 1..CORD_N {
                        if Some(i) == grabbed_idx {
                            continue;
                        }
                        let cur = pts[i];
                        let v = (cur - prev[i]) * 0.994;
                        prev[i] = cur;
                        pts[i] = cur + v + Vec2::new(0.0, 1250.0 * sdt * sdt);
                    }
                    pts[0] = *anchor;
                    for _ in 0..6 {
                        pts[0] = *anchor;
                        for i in 0..CORD_N - 1 {
                            let a = pts[i];
                            let b = pts[i + 1];
                            let d = b - a;
                            let len = d.length().max(0.0001);
                            let corr = d * ((len - CORD_SEG) / len);
                            let fa = i == 0 || Some(i) == grabbed_idx;
                            let fb = Some(i + 1) == grabbed_idx;
                            if fa && !fb {
                                pts[i + 1] = b - corr;
                            } else if fb && !fa {
                                pts[i] = a + corr;
                            } else if !fa && !fb {
                                pts[i] = a + corr * 0.5;
                                pts[i + 1] = b - corr * 0.5;
                            }
                        }
                        for i in 1..CORD_N {
                            if Some(i) == grabbed_idx {
                                continue;
                            }
                            let mut p = pts[i];
                            p.x = p.x.clamp(left + 6.0, right - 6.0);
                            p.y = p.y.clamp(top + 4.0, floor - 5.0);
                            pts[i] = p;
                        }
                        pts[0] = *anchor;
                    }
                }
                *sway = (*sway - dt).max(0.0);
                if !held_before {
                    for i in 1..CORD_N {
                        if (pts[i] - prev[i]).length() < 0.02 {
                            prev[i] = pts[i];
                        }
                    }
                }
            }
            ToolState::Stick { pos, vel, angle, ang_vel, grounded } => {
                let sub = 2;
                let sdt = dt / sub as f32;
                for _ in 0..sub {
                    vel.y += 1450.0 * sdt;
                    pos.x += vel.x * sdt;
                    pos.y += vel.y * sdt;
                    *angle += *ang_vel * sdt;
                    let x_min = left + 30.0;
                    let x_max = right - 30.0;
                    if pos.x < x_min {
                        pos.x = x_min;
                        if vel.x < 0.0 {
                            let imp = -vel.x;
                            vel.x = imp * 0.45;
                            *ang_vel = -*ang_vel * 0.6;
                            if imp > 130.0 {
                                did_cast = true;
                            }
                        }
                    }
                    if pos.x > x_max {
                        pos.x = x_max;
                        if vel.x > 0.0 {
                            let imp = vel.x;
                            vel.x = -imp * 0.45;
                            *ang_vel = -*ang_vel * 0.6;
                            if imp > 130.0 {
                                did_cast = true;
                            }
                        }
                    }
                    if pos.y < top + 26.0 {
                        pos.y = top + 26.0;
                        if vel.y < 0.0 {
                            vel.y = -vel.y * 0.45;
                        }
                    }
                    let gy = floor - 24.0;
                    if pos.y > gy {
                        pos.y = gy;
                        if vel.y > 0.0 {
                            let imp = vel.y;
                            if imp > 95.0 {
                                vel.y = -imp * 0.42;
                                *grounded = false;
                                *ang_vel *= 0.78;
                                vel.x *= 0.86;
                                spawn_dust(&mut commands, nodes.fx_layer, *pos, seed);
                                if imp > 130.0 {
                                    did_cast = true;
                                }
                            } else {
                                vel.y = 0.0;
                                *grounded = true;
                            }
                        }
                    } else if pos.y < gy - 2.0 {
                        *grounded = false;
                    }
                    if *grounded {
                        vel.x *= (1.0 - 3.0 * sdt).max(0.0);
                        *ang_vel *= (1.0 - 4.0 * sdt).max(0.0);
                        if vel.x.abs() < 5.0 {
                            vel.x = 0.0;
                        }
                        if ang_vel.abs() < 0.15 {
                            *ang_vel = 0.0;
                        }
                    }
                }
            }
            ToolState::Shell { pos, vel, angle, ang_vel, grounded, sparkle_cd } => {
                *sparkle_cd = (*sparkle_cd - dt).max(0.0);
                let sub = 2;
                let sdt = dt / sub as f32;
                for _ in 0..sub {
                    vel.y += 1400.0 * sdt;
                    pos.x += vel.x * sdt;
                    pos.y += vel.y * sdt;
                    *angle += *ang_vel * sdt;
                    let x_min = left + 28.0;
                    let x_max = right - 28.0;
                    if pos.x < x_min {
                        pos.x = x_min;
                        if vel.x < 0.0 {
                            let imp = -vel.x;
                            vel.x = imp * 0.55;
                            *ang_vel = -*ang_vel * 0.6;
                            if imp > 130.0 {
                                did_cast = true;
                            }
                        }
                    }
                    if pos.x > x_max {
                        pos.x = x_max;
                        if vel.x > 0.0 {
                            let imp = vel.x;
                            vel.x = -imp * 0.55;
                            *ang_vel = -*ang_vel * 0.6;
                            if imp > 130.0 {
                                did_cast = true;
                            }
                        }
                    }
                    if pos.y < top + 26.0 {
                        pos.y = top + 26.0;
                        if vel.y < 0.0 {
                            vel.y = -vel.y * 0.5;
                        }
                    }
                    let gy = floor - 24.0;
                    if pos.y > gy {
                        pos.y = gy;
                        if vel.y > 0.0 {
                            let imp = vel.y;
                            if imp > 85.0 {
                                vel.y = -imp * 0.46;
                                *grounded = false;
                                vel.x *= 0.9;
                                if imp > 120.0 {
                                    did_cast = true;
                                }
                            } else {
                                vel.y = 0.0;
                                *grounded = true;
                            }
                        }
                    } else if pos.y < gy - 2.0 {
                        *grounded = false;
                    }
                    if *grounded {
                        vel.x *= (1.0 - 1.7 * sdt).max(0.0);
                        *ang_vel *= (1.0 - 1.1 * sdt).max(0.0);
                        if ang_vel.abs() < 2.0 {
                            *ang_vel = vel.x / 22.0;
                        }
                        if vel.x.abs() < 5.0 {
                            vel.x = 0.0;
                        }
                        if ang_vel.abs() < 0.1 {
                            *ang_vel = 0.0;
                        }
                    }
                }
                if ang_vel.abs() > 5.0 && *sparkle_cd <= 0.0 {
                    let a = (time.elapsed_secs() * 7.0 + seed * 9.0) % 6.28318;
                    spawn_particle(&mut commands, nodes.fx_layer, *pos + Vec2::new(a.cos() * 22.0, a.sin() * 16.0), Vec2::new(a.cos() * 30.0, -20.0), 0.55, 4.5, Color::srgb(0.95, 0.84, 0.96), 60.0, 0.8);
                    *sparkle_cd = 0.05;
                }
            }
            ToolState::Clod { pos, vel, angle, ang_vel, bounces } => {
                let sdt = dt;
                vel.y += 1400.0 * sdt;
                pos.x += vel.x * sdt;
                pos.y += vel.y * sdt;
                *angle += *ang_vel * sdt;
                let x_min = left + 28.0;
                let x_max = right - 28.0;
                if (pos.x < x_min && vel.x < 0.0) || (pos.x > x_max && vel.x > 0.0) {
                    pos.x = pos.x.clamp(x_min, x_max);
                    despawn_tool = true;
                }
                let gy = floor - 23.0;
                if pos.y > gy && vel.y > 0.0 {
                    pos.y = gy;
                    *bounces += 1;
                    despawn_tool = true;
                }
                if pos.y < top + 26.0 && vel.y < 0.0 {
                    pos.y = top + 26.0;
                    vel.y = -vel.y * 0.3;
                }
            }
            ToolState::Ember { pos, vel, phase, spark_cd } => {
                let sdt = dt;
                vel.y += 300.0 * sdt;
                let damp = (1.0 - 0.9 * sdt).max(0.0);
                vel.x *= damp;
                if vel.y > 0.0 {
                    vel.y *= (1.0 - 0.5 * sdt).max(0.0);
                }
                pos.x += vel.x * sdt;
                pos.y += vel.y * sdt;
                *phase += dt * 2.5;
                let x_min = left + 26.0;
                let x_max = right - 26.0;
                if pos.x < x_min {
                    pos.x = x_min;
                    if vel.x < 0.0 {
                        vel.x = -vel.x * 0.45;
                    }
                }
                if pos.x > x_max {
                    pos.x = x_max;
                    if vel.x > 0.0 {
                        vel.x = -vel.x * 0.45;
                    }
                }
                if pos.y < top + 46.0 {
                    pos.y = top + 46.0;
                    if vel.y < 0.0 {
                        vel.y = -vel.y * 0.45;
                    }
                }
                let gy = floor - 24.0;
                if pos.y > gy {
                    pos.y = gy;
                    if vel.y > 0.0 {
                        let imp = vel.y;
                        vel.y = if imp > 60.0 { -imp * 0.35 } else { 0.0 };
                        vel.x *= 0.93;
                        if imp > 180.0 {
                            did_cast = true;
                        }
                        if imp > 50.0 {
                            spawn_sparks(&mut commands, nodes.fx_layer, *pos, seed, 4, true);
                        }
                    }
                }
                *spark_cd = (*spark_cd - dt).max(0.0);
                if *spark_cd <= 0.0 {
                    let a = (time.elapsed_secs() * 3.1 + seed * 8.0) % 6.28318;
                    spawn_particle(
                        &mut commands,
                        nodes.fx_layer,
                        *pos + Vec2::new(a.cos() * 14.0, -8.0),
                        Vec2::new(a.cos() * 22.0, -55.0 - a.sin().abs() * 35.0),
                        0.7 + (a.cos().abs() * 0.4),
                        3.8,
                        if seed.fract() > 0.5 { Color::srgb(1.0, 0.62, 0.22) } else { Color::srgb(1.0, 0.84, 0.48) },
                        -50.0,
                        1.0,
                    );
                    *spark_cd = 0.09 + seed.fract() * 0.06;
                }
            }
        }

        if despawn_tool {
            if kind == Implement::Clod {
                let p = tool.state.body_pos();
                let (v, s) = if let ToolState::Clod { vel, .. } = &tool.state { (*vel, seed) } else { (Vec2::ZERO, seed) };
                spawn_crumbs(&mut commands, nodes.fx_layer, p, v, s);
                did_cast = true;
                cue("crumble");
            }
            commands.entity(entity).despawn();
        }
        if did_cast && cast_cd <= 0.0 && kind != Implement::Clod {
            cast_reading(&mut oracle, &mut count, kind);
            cast_cd = 0.18;
            cue("cast");
        }
        if did_cast && kind == Implement::Clod {
            cast_reading(&mut oracle, &mut count, kind);
        }
        tool.cast_cd = cast_cd;
    }
}

fn simulate_particles(
    mut commands: Commands,
    time: Res<Time>,
    metrics: Res<CanvasMetrics>,
    mut particles: Query<(Entity, &mut Particle, &mut Node, &mut BackgroundColor), Without<Crumb>>,
    mut crumbs: Query<(Entity, &mut Crumb, &mut Node, &mut UiTransform, &mut BackgroundColor), Without<Particle>>,
) {
    if !metrics.ready {
        return;
    }
    let dt = time.delta_secs().clamp(0.0005, 0.033);
    let floor = metrics.floor_y;
    let left = 8.0;
    let right = (metrics.size_log.x - 8.0).max(left + 16.0);

    for (entity, mut p, mut node, mut bg) in &mut particles {
        p.life -= dt;
        if p.life <= 0.0 {
            commands.entity(entity).despawn();
            continue;
        }
        let gravity = p.gravity;
        let drag = p.drag;
        p.vel.y += gravity * dt;
        p.vel *= (1.0 - drag * dt).max(0.0);
        let pv = p.vel;
        p.pos += pv * dt;
        if p.pos.y > floor - 2.0 {
            p.pos.y = floor - 2.0;
            p.vel.y *= -0.35;
            p.vel.x *= 0.8;
        }
        if p.pos.x < left {
            p.pos.x = left;
            p.vel.x *= -0.5;
        }
        if p.pos.x > right {
            p.pos.x = right;
            p.vel.x *= -0.5;
        }
        let k = (p.life / p.max_life).clamp(0.0, 1.0);
        let sz = p.size * (0.35 + 0.65 * k);
        node.left = Val::Px(p.pos.x - sz * 0.5);
        node.top = Val::Px(p.pos.y - sz * 0.5);
        node.width = Val::Px(sz);
        node.height = Val::Px(sz);
        let c = p.color.to_srgba();
        bg.0 = Color::srgba(c.red, c.green, c.blue, c.alpha * k.min(1.0));
    }

    for (entity, mut c, mut node, mut tf, mut bg) in &mut crumbs {
        c.life -= dt;
        if c.life <= 0.0 {
            commands.entity(entity).despawn();
            continue;
        }
        c.vel.y += 1500.0 * dt;
        let cv = c.vel;
        c.pos += cv * dt;
        c.angle += c.ang_vel * dt;
        let r = c.size * 0.45;
        if c.pos.x < left + r {
            c.pos.x = left + r;
            if c.vel.x < 0.0 {
                c.vel.x = -c.vel.x * 0.38;
            }
        }
        if c.pos.x > right - r {
            c.pos.x = right - r;
            if c.vel.x > 0.0 {
                c.vel.x = -c.vel.x * 0.38;
            }
        }
        if c.pos.y > floor - r {
            c.pos.y = floor - r;
            if c.vel.y > 0.0 {
                c.vel.y = -c.vel.y * 0.32;
                c.vel.x *= 0.78;
                c.ang_vel *= 0.6;
                if c.vel.y.abs() < 25.0 {
                    c.vel.y = 0.0;
                    c.vel.x *= 0.88;
                    c.ang_vel *= 0.7;
                }
            }
        }
        let fade = (c.life / 1.1).clamp(0.0, 1.0);
        node.left = Val::Px(c.pos.x - c.size * 0.5);
        node.top = Val::Px(c.pos.y - c.size * 0.5);
        tf.rotation = Rot2::radians(c.angle);
        let cc = c.color.to_srgba();
        bg.0 = Color::srgba(cc.red, cc.green, cc.blue, cc.alpha * fade);
    }
}

fn sync_tool_roots(mut tools: Query<(&Tool, &mut Node, &mut UiTransform)>) {
    for (tool, mut node, mut tf) in &mut tools {
        match &tool.state {
            ToolState::Cord { .. } => {}
            ToolState::Pebble { pos, angle, .. }
            | ToolState::Stick { pos, angle, .. }
            | ToolState::Shell { pos, angle, .. }
            | ToolState::Clod { pos, angle, .. } => {
                node.left = Val::Px(pos.x - 63.0);
                node.top = Val::Px(pos.y - 34.0);
                tf.rotation = Rot2::radians(*angle);
            }
            ToolState::Ember { pos, phase, .. } => {
                let bob = phase.sin() * 2.0;
                node.left = Val::Px(pos.x - 52.0);
                node.top = Val::Px(pos.y - 112.0 + bob);
                tf.rotation = Rot2::IDENTITY;
            }
        }
    }
}

fn update_rope_segments(
    tools: Query<&Tool>,
    mut segs: Query<(&RopeSeg, &mut Node, Option<&mut UiTransform>)>,
) {
    for (seg, mut node, tf) in &mut segs {
        let Ok(tool) = tools.get(seg.cord) else {
            continue;
        };
        let ToolState::Cord { pts, .. } = &tool.state else {
            continue;
        };
        if seg.bar {
            let a = pts[seg.index.min(CORD_N - 1)];
            let b = pts[(seg.index + 1).min(CORD_N - 1)];
            let mid = (a + b) * 0.5;
            let d = b - a;
            node.left = Val::Px(mid.x - seg.half);
            node.top = Val::Px(mid.y - 3.0);
            if let Some(mut tf) = tf {
                tf.rotation = Rot2::radians(d.y.atan2(d.x));
            }
        } else {
            let p = pts[seg.index.min(CORD_N - 1)];
            node.left = Val::Px(p.x - seg.half);
            node.top = Val::Px(p.y - seg.half);
        }
    }
}

fn update_ghost(
    ptr: Res<PointerState>,
    drag: Res<ActiveDrag>,
    mut ghosts: Query<&mut Node, With<GhostRoot>>,
    mut outlines: Query<&mut Outline, With<CanvasArea>>,
) {
    let palette_drag = matches!(*drag, ActiveDrag::Palette { .. });
    for mut node in &mut ghosts {
        if let ActiveDrag::Palette { .. } = *drag {
            node.left = Val::Px(ptr.pos_log.x - 63.0);
            node.top = Val::Px(ptr.pos_log.y - 34.0);
        }
    }
    if let Ok(mut outline) = outlines.single_mut() {
        let (width, color) = if palette_drag {
            (Val::Px(2.0), Color::srgb(0.86, 0.52, 0.24))
        } else {
            (Val::Px(1.0), Color::srgb(0.16, 0.13, 0.10))
        };
        if outline.width != width || outline.color != color {
            outline.width = width;
            outline.color = color;
        }
    }
}

fn cast_on_space(
    keyboard: Res<ButtonInput<KeyCode>>,
    metrics: Res<CanvasMetrics>,
    nodes: Res<SceneNodes>,
    assets: Res<ShamanAssets>,
    mut id_gen: ResMut<IdGen>,
    mut commands: Commands,
    mut oracle: Query<(&mut Text, &mut TextColor), With<OracleText>>,
    mut count: ResMut<CastCount>,
) {
    if !keyboard.just_pressed(KeyCode::Space) || !metrics.ready {
        return;
    }
    let pick = ((count.0 as usize).wrapping_mul(5).wrapping_add(1)) % Implement::ALL.len();
    let kind = Implement::ALL[pick];
    let pos = clamp_drop(
        kind,
        Vec2::new(metrics.size_log.x * 0.40, metrics.size_log.y * 0.36),
        &metrics,
    );
    let sway = ((count.0 % 3) as f32 - 1.0) * 260.0;
    let vel = Vec2::new(sway, if kind == Implement::Cord { 0.0 } else { -140.0 });
    spawn_tool(&mut commands, &nodes, &assets, &mut id_gen, kind, pos, vel, &metrics);
    cast_reading(&mut oracle, &mut count, kind);
    cue("cast");
}
