//! Type shamans: a small Bevy wasm oracle of implements for divination and type checking.
//! Playful and abstract, made on unceded Lisjan Ohlone land. Not Ohlone ceremony or language.

mod materials;

use std::cell::RefCell;
use std::collections::VecDeque;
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
    Feather,
    Mirror,
    Drum,
    Flute,
}

impl Implement {
    const ALL: [Implement; 10] = [
        Implement::Pebble,
        Implement::Cord,
        Implement::Stick,
        Implement::Shell,
        Implement::Clod,
        Implement::Ember,
        Implement::Feather,
        Implement::Mirror,
        Implement::Drum,
        Implement::Flute,
    ];

    fn label(self) -> &'static str {
        match self {
            Implement::Pebble => "pebble",
            Implement::Cord => "knotted cord",
            Implement::Stick => "forked stick",
            Implement::Shell => "shell",
            Implement::Clod => "clod of dirt",
            Implement::Ember => "ember",
            Implement::Feather => "feather",
            Implement::Mirror => "obsidian mirror",
            Implement::Drum => "drum",
            Implement::Flute => "flute",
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
            Implement::Feather => "Cow<str>",
            Implement::Mirror => "&mut T",
            Implement::Drum => "fn()",
            Implement::Flute => "Iterator<Item = T>",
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
            Implement::Feather => Color::srgb(0.86, 0.84, 0.78),
            Implement::Mirror => Color::srgb(0.30, 0.34, 0.44),
            Implement::Drum => Color::srgb(0.64, 0.36, 0.25),
            Implement::Flute => Color::srgb(0.72, 0.58, 0.38),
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
            Implement::Feather => (
                "type check: Cow<str>. ok. feather borrow or own? shaman not know until run. feather clone cheap.",
                [
                    "Cow<str> is clone-on-write. feather float. if shaman change feather, feather grow new quill. else just borrow wing.",
                    "feather is borrowed word or owned word. grug not care. grug blow feather. feather land when wind tired.",
                    "Cow<str> deref to str. shaman read feather like cord. grug chase feather across canvas. good exercise.",
                ],
            ),
            Implement::Mirror => (
                "type check: &mut T. ok. exclusive borrow. shaman promise not look away.",
                [
                    "mirror is &mut T. only one shaman hold mirror. grug look in mirror, see self. grug see one mutable grug.",
                    "&mut T cannot alias. if two shaman hold mirror same time, compiler come. compiler bring second mirror? no.",
                    "obsidian mirror slide far. shaman scry borrow. grug see future: borrow checker. future say: reborrow.",
                ],
            ),
            Implement::Drum => (
                "type check: fn(). ok. drum callable. zero arguments, no return. shaman beat drum, drum not beat back.",
                [
                    "drum is fn(). fn pointer. shaman call drum. grug call drum many time. drum always return (). unit is silence.",
                    "fn() not closure. wait, closure also fn. shaman not fuss. grug hit skin. skin say: boom. type check ok.",
                    "drum skin is FnMut? shaman say: stop. drum is fn(). tap drum, oracle listen. grug already drumming.",
                ],
            ),
            Implement::Flute => (
                "type check: Iterator<Item = T>. ok. flute yield one note at a time. shaman call next().",
                [
                    "flute is Iterator. blow, yield Note. blow again, yield next Note. when breath gone, return None. grug encore until None.",
                    "Iterator lazy. flute not play song until shaman blow. grug like lazy flute. grug also lazy.",
                    "Iterator<Item = T> can adapter. shaman map note, filter note, take 3 note. grug take 12 note. luck is 12.",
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

#[derive(Clone, Copy)]
enum ExternalCmd {
    Cast(Option<usize>),
    Clear,
}

thread_local! {
    static EXTERNAL_CMDS: RefCell<VecDeque<ExternalCmd>> = RefCell::new(VecDeque::new());
}

fn push_external(cmd: ExternalCmd) {
    EXTERNAL_CMDS.with(|queue| queue.borrow_mut().push_back(cmd));
}

/// Cast a specific implement from the page's Web Awesome tool palette.
#[wasm_bindgen(js_name = shamanCast)]
pub fn shaman_cast(index: u32) {
    push_external(ExternalCmd::Cast(Some(index as usize)));
}

/// Cast the round-robin random implement, like pressing space.
#[wasm_bindgen(js_name = shamanCastRandom)]
pub fn shaman_cast_random() {
    push_external(ExternalCmd::Cast(None));
}

/// Sweep the canvas clean, like pressing c or the in-canvas clear button.
#[wasm_bindgen(js_name = shamanClear)]
pub fn shaman_clear() {
    push_external(ExternalCmd::Clear);
}

#[derive(Resource, Default)]
struct ExternalState {
    clear: bool,
    casts: VecDeque<Option<usize>>,
}

fn drain_external(mut external: ResMut<ExternalState>) {
    EXTERNAL_CMDS.with(|queue| {
        let mut queue = queue.borrow_mut();
        while let Some(cmd) = queue.pop_front() {
            match cmd {
                ExternalCmd::Cast(kind) => external.casts.push_back(kind),
                ExternalCmd::Clear => external.clear = true,
            }
        }
    });
}

#[derive(Component)]
struct PaletteCard {
    kind: Implement,
}

#[derive(Component)]
struct ClearButton;

#[derive(Component)]
struct Remains;

#[derive(Component)]
struct Ripple {
    pos: Vec2,
    age: f32,
    life: f32,
    r0: f32,
    r1: f32,
    color: Color,
}

#[derive(Component)]
struct NoteParticle {
    pos: Vec2,
    vel: Vec2,
    life: f32,
    max_life: f32,
    glyph: &'static str,
    color: Color,
}

#[derive(Component)]
struct Fish {
    pos: Vec2,
    vx: f32,
    vy: f32,
    t: f32,
    swim: f32,
    jumped: bool,
    seed: f32,
}

#[derive(Component)]
struct Bird {
    pos: Vec2,
    vx: f32,
    t: f32,
    base_y: f32,
    seed: f32,
}

#[derive(Resource)]
struct CritterClock {
    fish_t: f32,
    bird_t: f32,
    next_fish: f32,
    next_bird: f32,
    rng: u32,
}

impl Default for CritterClock {
    fn default() -> Self {
        Self {
            fish_t: 0.0,
            bird_t: 0.0,
            next_fish: 2.4,
            next_bird: 5.0,
            rng: 0x9e3779b9,
        }
    }
}

#[derive(Component)]
struct CanvasArea;

#[derive(Component)]
struct ToolsLayer;

#[derive(Component)]
struct CritterLayer;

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
    /// A reading is owed once this implement settles (not on every wall bounce).
    pending: bool,
    settle_t: f32,
    burning: bool,
    burn_t: f32,
    burn_tick: f32,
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
        frame_prev: [Vec2; CORD_N],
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
    Feather {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        grounded: bool,
        drift: f32,
    },
    Mirror {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        grounded: bool,
        glint_cd: f32,
    },
    Drum {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        grounded: bool,
        pulse: f32,
        hit_cd: f32,
    },
    Flute {
        pos: Vec2,
        vel: Vec2,
        angle: f32,
        ang_vel: f32,
        grounded: bool,
        note_cd: f32,
        note_i: u32,
    },
}

impl ToolState {
    fn body_pos(&self) -> Vec2 {
        match self {
            ToolState::Pebble { pos, .. }
            | ToolState::Stick { pos, .. }
            | ToolState::Shell { pos, .. }
            | ToolState::Clod { pos, .. }
            | ToolState::Ember { pos, .. }
            | ToolState::Feather { pos, .. }
            | ToolState::Mirror { pos, .. }
            | ToolState::Drum { pos, .. }
            | ToolState::Flute { pos, .. } => *pos,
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
    mirror: Handle<MirrorMaterial>,
}

#[derive(Resource)]
struct SceneNodes {
    canvas: Entity,
    tools_layer: Entity,
    critter_layer: Entity,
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
            Implement::Feather => {
                capsule(stage, 46.0, 42.0, 60.0, 4.0, darken(base, 0.28), -28.0);
                oval(stage, 26.0, 8.0, 48.0, 22.0, base, -32.0);
                oval(stage, 44.0, 12.0, 44.0, 18.0, lighten(base, 0.06), -28.0);
                oval(stage, 32.0, 28.0, 44.0, 16.0, darken(base, 0.05), -30.0);
                capsule(stage, 62.0, 36.0, 32.0, 3.0, darken(base, 0.18), -30.0);
                capsule(stage, 70.0, 44.0, 26.0, 3.0, darken(base, 0.10), -32.0);
                oval(stage, 34.0, 12.0, 10.0, 8.0, Color::srgb(0.78, 0.62, 0.52), -30.0);
                oval(stage, 50.0, 20.0, 9.0, 7.0, Color::srgb(0.86, 0.72, 0.56), -30.0);
            }
            Implement::Mirror => {
                oval(stage, 30.0, 8.0, 66.0, 50.0, darken(base, 0.14), -3.0);
                oval(stage, 32.0, 7.0, 64.0, 48.0, base, -2.0);
                oval(stage, 37.0, 11.0, 54.0, 40.0, darken(base, 0.12), -2.0);
                capsule(stage, 43.0, 19.0, 42.0, 6.0, Color::srgb(0.62, 0.72, 0.86), -22.0);
                capsule(stage, 52.0, 24.0, 32.0, 4.0, Color::srgb(0.82, 0.88, 0.96), -22.0);
                oval(stage, 70.0, 34.0, 14.0, 7.0, Color::srgb(0.90, 0.64, 0.38), -8.0);
                oval(stage, 39.0, 36.0, 8.0, 5.0, Color::srgb(0.5, 0.62, 0.78), 10.0);
                oval(stage, 86.0, 44.0, 8.0, 8.0, lighten(base, 0.16), 0.0);
            }
            Implement::Drum => {
                piece(stage, 40.0, 24.0, 46.0, 34.0, darken(base, 0.26), Val::Px(8.0), 0.0);
                piece(stage, 38.0, 22.0, 50.0, 34.0, darken(base, 0.12), Val::Px(9.0), 0.0);
                oval(stage, 36.0, 15.0, 54.0, 19.0, darken(base, 0.30), 0.0);
                oval(stage, 38.0, 14.0, 50.0, 17.0, base, 0.0);
                oval(stage, 41.0, 16.0, 44.0, 13.0, lighten(base, 0.28), 0.0);
                capsule(stage, 42.0, 24.0, 6.0, 28.0, Color::srgb(0.84, 0.74, 0.52), 12.0);
                capsule(stage, 84.0, 24.0, 6.0, 28.0, Color::srgb(0.84, 0.74, 0.52), -12.0);
                capsule(stage, 46.0, 48.0, 5.0, 26.0, Color::srgb(0.84, 0.74, 0.52), -68.0);
                capsule(stage, 84.0, 48.0, 5.0, 26.0, Color::srgb(0.84, 0.74, 0.52), 68.0);
                oval(stage, 46.0, 52.0, 32.0, 8.0, darken(base, 0.34), 0.0);
            }
            Implement::Flute => {
                capsule(stage, 17.0, 28.0, 90.0, 13.0, darken(base, 0.22), -8.0);
                capsule(stage, 19.0, 26.0, 88.0, 12.0, base, -8.0);
                capsule(stage, 22.0, 27.0, 7.0, 13.0, Color::srgb(0.48, 0.34, 0.22), -8.0);
                capsule(stage, 48.0, 23.0, 4.0, 13.0, Color::srgb(0.88, 0.78, 0.56), -8.0);
                capsule(stage, 78.0, 19.0, 4.0, 13.0, Color::srgb(0.88, 0.78, 0.56), -8.0);
                oval(stage, 40.0, 33.0, 7.0, 5.0, darken(base, 0.36), -8.0);
                oval(stage, 55.0, 31.0, 7.0, 5.0, darken(base, 0.36), -8.0);
                oval(stage, 70.0, 29.0, 7.0, 5.0, darken(base, 0.36), -8.0);
                oval(stage, 86.0, 25.0, 9.0, 9.0, darken(base, 0.14), 0.0);
                oval(stage, 96.0, 21.0, 9.0, 9.0, darken(base, 0.10), 0.0);
            }
        });
}

#[wasm_bindgen(start)]
pub fn start() {
    App::new()
        .insert_resource(ClearColor(Color::srgb(0.043, 0.039, 0.035)))
        .insert_resource(CastCount::default())
        .insert_resource(ExternalState::default())
        .insert_resource(IdGen(1))
        .insert_resource(CanvasMetrics::default())
        .insert_resource(PointerState::default())
        .insert_resource(ActiveDrag::default())
        .insert_resource(CritterClock::default())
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
                drain_external,
                (
                    handle_pointer,
                    spawn_critters,
                    simulate_tools,
                    simulate_critters,
                    simulate_particles,
                    simulate_ripples,
                    simulate_notes,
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
    mut mirror_mats: ResMut<Assets<MirrorMaterial>>,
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
    let mirror = mirror_mats.add(MirrorMaterial {
        tint: LinearRgba::new(0.82, 0.86, 1.0, 1.0),
        params: Vec4::new(0.37, 0.0, 0.0, 0.0),
    });
    commands.insert_resource(ShamanAssets {
        water: water.clone(),
        fire: fire.clone(),
        light: light.clone(),
        shell: shell.clone(),
        ember: ember.clone(),
        mirror: mirror.clone(),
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
                    row_gap: Val::Px(5.0),
                    padding: UiRect::all(Val::Px(8.0)),
                    border_radius: BorderRadius::all(Val::Px(12.0)),
                    flex_shrink: 0.0,
                    overflow: Overflow::scroll_y(),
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
                    Text::new("drag a tool out onto the canvas. throw, shake, strike, blow. cord and stick burn in the fire. clear sweeps the canvas."),
                    TextFont { font_size: FontSize::Px(10.0), ..default() },
                    Node { flex_shrink: 0.0, ..default() },
                    TextColor(Color::srgb(0.58, 0.54, 0.48)),
                ));
                palette
                    .spawn((
                        ClearButton,
                        Node {
                            width: Val::Percent(100.0),
                            height: Val::Px(24.0),
                            flex_shrink: 0.0,
                            align_items: AlignItems::Center,
                            justify_content: JustifyContent::Center,
                            border_radius: BorderRadius::all(Val::Px(6.0)),
                            ..default()
                        },
                        BackgroundColor(Color::srgb(0.17, 0.145, 0.115)),
                        Outline::new(Val::Px(1.0), Val::Px(0.0), Color::srgb(0.46, 0.38, 0.28)),
                    ))
                    .with_children(|b| {
                        b.spawn((
                            Text::new("clear canvas"),
                            TextFont { font_size: FontSize::Px(11.0), ..default() },
                            TextColor(Color::srgb(0.91, 0.84, 0.70)),
                        ));
                    });
                palette
                    .spawn(Node {
                        display: Display::Flex,
                        flex_direction: FlexDirection::Row,
                        flex_wrap: FlexWrap::Wrap,
                        column_gap: Val::Px(5.0),
                        row_gap: Val::Px(5.0),
                        ..default()
                    })
                    .with_children(|grid| {
                        for implement in Implement::ALL {
                            grid.spawn((
                                PaletteCard { kind: implement },
                                Node {
                                    width: Val::Px(108.0),
                                    height: Val::Px(80.0),
                                    flex_direction: FlexDirection::Column,
                                    align_items: AlignItems::Center,
                                    justify_content: JustifyContent::Center,
                                    row_gap: Val::Px(0.0),
                                    padding: UiRect::all(Val::Px(3.0)),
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
                                    UiTransform { scale: Vec2::splat(0.44), ..default() },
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
                    Text::new("space: cast a random implement. c: clear canvas.\nmade up toy, not Ohlone ceremony. grug and shaman live on unceded Lisjan Ohlone land."),
                    TextFont { font_size: FontSize::Px(8.5), ..default() },
                    Node { flex_shrink: 0.0, ..default() },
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
                    // logs and coals under the fire so it sits on fuel instead of floating
                    canvas
                        .spawn((
                            Node {
                                position_type: PositionType::Absolute,
                                right: Val::Px(30.0),
                                bottom: Val::Px(STREAM_H - 6.0),
                                width: Val::Px(140.0),
                                height: Val::Px(164.0),
                                ..default()
                            },
                            ZIndex(5),
                        ))
                        .with_children(|base| {
                            // charred stone ring
                            oval(base, 12.0, 145.0, 22.0, 13.0, Color::srgb(0.17, 0.15, 0.13), 0.0);
                            oval(base, 104.0, 146.0, 24.0, 13.0, Color::srgb(0.20, 0.17, 0.14), 0.0);
                            oval(base, 30.0, 153.0, 22.0, 11.0, Color::srgb(0.14, 0.12, 0.11), 0.0);
                            oval(base, 84.0, 154.0, 20.0, 10.0, Color::srgb(0.16, 0.13, 0.12), 0.0);
                            // crossed logs
                            capsule(base, 22.0, 140.0, 92.0, 14.0, Color::srgb(0.27, 0.17, 0.10), 8.0);
                            capsule(base, 26.0, 136.0, 90.0, 13.0, Color::srgb(0.35, 0.23, 0.13), -12.0);
                            capsule(base, 36.0, 145.0, 70.0, 11.0, Color::srgb(0.22, 0.14, 0.085), -3.0);
                            oval(base, 24.0, 133.0, 12.0, 12.0, Color::srgb(0.50, 0.36, 0.20), 0.0);
                            oval(base, 102.0, 126.0, 12.0, 12.0, Color::srgb(0.46, 0.32, 0.18), 0.0);
                            oval(base, 32.0, 145.0, 10.0, 10.0, Color::srgb(0.40, 0.27, 0.15), 0.0);
                            // glowing coals between the logs
                            oval(base, 50.0, 147.0, 15.0, 9.0, Color::srgb(0.78, 0.24, 0.05), 8.0);
                            oval(base, 66.0, 142.0, 17.0, 10.0, Color::srgb(0.92, 0.36, 0.08), -6.0);
                            oval(base, 82.0, 148.0, 13.0, 8.0, Color::srgb(0.66, 0.19, 0.04), 10.0);
                            oval(base, 60.0, 150.0, 10.0, 6.0, Color::srgb(1.0, 0.62, 0.20), 0.0);
                        });
                    // rare fish and birds visit the canvas (under tools, never blocking drags)
                    canvas
                        .spawn((
                            CritterLayer,
                            Node {
                                position_type: PositionType::Absolute,
                                left: Val::Px(0.0),
                                top: Val::Px(0.0),
                                width: Val::Percent(100.0),
                                height: Val::Percent(100.0),
                                ..default()
                            },
                            ZIndex(4),
                        ))
                        .with_children(|_| {});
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
                        Text::new("drag a tool from the palette onto the canvas. the reading arrives once it settles.\npebble bounces, cord dangles, stick tumbles, shell spins, clod crumbles, ember smokes. feather drifts, mirror skids, drum booms, flute sings. cord and stick burn in the fire."),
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
    critters: Query<Entity, With<CritterLayer>>,
    fx: Query<Entity, With<FxLayer>>,
    overlay: Query<Entity, With<OverlayLayer>>,
) {
    let (Ok(canvas), Ok(tools_layer), Ok(critter_layer), Ok(fx_layer), Ok(overlay)) =
        (canvas.single(), tools.single(), critters.single(), fx.single(), overlay.single())
    else {
        return;
    };
    commands.insert_resource(SceneNodes {
        canvas,
        tools_layer,
        critter_layer,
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
        ToolState::Feather { pos, .. } => {
            if p.distance(*pos) < 28.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Mirror { pos, .. } => {
            if p.distance(*pos) < 34.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Drum { pos, .. } => {
            if p.distance(*pos) < 36.0 {
                Hit::Body
            } else {
                Hit::No
            }
        }
        ToolState::Flute { pos, .. } => {
            if p.distance(*pos) < 42.0 {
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
        | ToolState::Ember { pos, .. }
        | ToolState::Feather { pos, .. }
        | ToolState::Mirror { pos, .. }
        | ToolState::Drum { pos, .. }
        | ToolState::Flute { pos, .. } => *pos = p,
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
        ToolState::Feather { vel, ang_vel, grounded, .. } => {
            *vel = v * 0.72;
            *grounded = false;
            *ang_vel = v.x * 0.012;
        }
        ToolState::Mirror { vel, ang_vel, grounded, .. } => {
            *vel = v * 0.90;
            *grounded = false;
            *ang_vel = v.x * 0.012;
        }
        ToolState::Drum { vel, ang_vel, grounded, pulse, .. } => {
            *vel = v * 0.86;
            *grounded = false;
            *ang_vel = v.x * 0.012;
            *pulse = 0.0;
        }
        ToolState::Flute { vel, ang_vel, grounded, .. } => {
            *vel = v * 0.82;
            *grounded = false;
            *ang_vel = v.x * 0.03;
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
                frame_prev: pts,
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
        Implement::Feather => ToolState::Feather {
            pos,
            vel: vel * 0.72,
            angle: seed * 1.7,
            ang_vel: (seed - 0.5) * 3.0,
            grounded: false,
            drift: seed * 6.283,
        },
        Implement::Mirror => ToolState::Mirror {
            pos,
            vel: vel * 0.90,
            angle: 0.0,
            ang_vel: vel.x * 0.012,
            grounded: false,
            glint_cd: 0.0,
        },
        Implement::Drum => ToolState::Drum {
            pos,
            vel: vel * 0.86,
            angle: 0.0,
            ang_vel: vel.x * 0.012,
            grounded: false,
            pulse: 0.0,
            hit_cd: 0.0,
        },
        Implement::Flute => ToolState::Flute {
            pos,
            vel: vel * 0.82,
            angle: 0.0,
            ang_vel: vel.x * 0.03,
            grounded: false,
            note_cd: 0.0,
            note_i: 0,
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
                pending: true,
                settle_t: 0.0,
                burning: false,
                burn_t: 0.0,
                burn_tick: 0.0,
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
        Implement::Mirror => {
            commands.entity(entity).with_children(|p| {
                p.spawn((
                    Node {
                        position_type: PositionType::Absolute,
                        left: Val::Px(29.0),
                        top: Val::Px(0.0),
                        width: Val::Px(68.0),
                        height: Val::Px(68.0),
                        ..default()
                    },
                    MaterialNode(assets.mirror.clone()),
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

fn burned_reading(oracle: &mut Query<(&mut Text, &mut TextColor), With<OracleText>>, count: &mut CastCount, implement: Implement) {
    let roll = count.0.wrapping_mul(7).wrapping_add(3);
    count.0 = count.0.wrapping_add(1);
    let (label, line) = match implement {
        Implement::Cord => (
            "knotted cord",
            "cord is String. fire borrow cord as &mut? no. fire take cord by value. String drop here. memory freed, spirit freed. grug blow on ash.\nburned. nothing to unwrap.",
        ),
        _ => (
            "forked stick",
            "stick is Option<T>. fire turn Option into None. shaman look at ash: None. grug not unwrap. grug not panic. grug respect ash.\nburned. option closed.",
        ),
    };
    if let Ok((mut text, mut color)) = oracle.single_mut() {
        text.0 = format!("grug pick up {}. fire contact. {}\nroll: {}. luck is 12.", label, line, roll % 12 + 1);
        color.0 = Color::srgb(0.90, 0.56, 0.34);
    }
}

fn set_oracle_message(
    oracle: &mut Query<(&mut Text, &mut TextColor), With<OracleText>>,
    msg: &str,
    col: Color,
) {
    if let Ok((mut text, mut tcolor)) = oracle.single_mut() {
        text.0 = msg.to_string();
        tcolor.0 = col;
    }
}

fn fire_zone(m: &CanvasMetrics) -> (f32, f32, f32, f32) {
    // interaction rect of the fire on the right, a little wider than the flame tongue
    let x1 = m.size_log.x - 32.0;
    let x0 = x1 - 136.0;
    let y1 = m.floor_y + 2.0;
    let y0 = m.floor_y - 148.0;
    (x0, x1, y0, y1)
}

fn point_in_fire(p: Vec2, m: &CanvasMetrics, pad: f32) -> bool {
    let (x0, x1, y0, y1) = fire_zone(m);
    p.x >= x0 - pad && p.x <= x1 + pad && p.y >= y0 - pad && p.y <= y1 + pad
}

fn spawn_ripple(commands: &mut Commands, fx: Entity, pos: Vec2, r0: f32, r1: f32, life: f32, color: Color, delay: f32) {
    let _ = delay;
    commands.spawn((
        Ripple { pos, age: -delay, life, r0, r1, color },
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(pos.x - r0),
            top: Val::Px(pos.y - r0),
            width: Val::Px(r0 * 2.0),
            height: Val::Px(r0 * 2.0),
            border_radius: BorderRadius::MAX_ELLIPTICAL,
            ..default()
        },
        BackgroundColor(Color::srgba(0.0, 0.0, 0.0, 0.0)),
        Outline::new(Val::Px(2.0), Val::Px(0.0), color),
        ChildOf(fx),
    ));
}

fn spawn_note(commands: &mut Commands, fx: Entity, pos: Vec2, seed: f32, idx: u32) {
    let glyphs = ["♪", "♫", "♩", "♬", "♪"];
    let glyph = glyphs[(idx as usize) % glyphs.len()];
    let glyph2 = glyphs[((idx as usize) + 2) % glyphs.len()];
    let col = [
        Color::srgb(0.92, 0.86, 0.62),
        Color::srgb(0.74, 0.88, 0.90),
        Color::srgb(0.90, 0.76, 0.86),
    ][(idx as usize) % 3];
    for i in 0..2 {
        let g = if i == 0 { glyph } else { glyph2 };
        let a = seed * 5.0 + i as f32 * 1.9;
        commands.spawn((
            NoteParticle {
                pos: pos + Vec2::new((i as f32 - 0.5) * 18.0, -10.0),
                vel: Vec2::new(a.cos() * 28.0 + (i as f32 - 0.5) * 22.0, -72.0 - i as f32 * 26.0),
                life: 1.25 + i as f32 * 0.25,
                max_life: 1.25 + i as f32 * 0.25,
                glyph: g,
                color: col,
            },
            Text::new(g),
            TextFont { font_size: FontSize::Px(18.0 + i as f32 * 4.0), ..default() },
            TextColor(col),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(pos.x),
                top: Val::Px(pos.y),
                ..default()
            },
            ChildOf(fx),
        ));
    }
}

fn spawn_breath(commands: &mut Commands, fx: Entity, pos: Vec2, seed: f32) {
    for i in 0..7 {
        let a = seed * 4.0 + i as f32 * 0.9;
        let v = Vec2::new((i as f32 - 3.0) * 14.0 + a.cos() * 18.0, -42.0 - (i as f32 % 3.0) * 16.0);
        let col = if i % 2 == 0 { Color::srgb(0.82, 0.88, 0.86) } else { Color::srgb(0.70, 0.80, 0.84) };
        spawn_particle(commands, fx, pos + Vec2::new((i as f32 - 3.0) * 4.0, 0.0), v, 0.75 + (i as f32 % 3.0) * 0.14, 5.5 + (i as f32 % 3.0) * 2.0, col, -24.0, 2.2);
    }
}

fn drum_strike(
    tool: &mut Tool,
    commands: &mut Commands,
    nodes: &SceneNodes,
    metrics: &CanvasMetrics,
) {
    if let ToolState::Drum { pulse, .. } = &mut tool.state {
        *pulse = 1.0;
    }
    let pos = tool.state.body_pos();
    let fx = nodes.fx_layer;
    spawn_ripple(commands, fx, pos + Vec2::new(0.0, 4.0), 20.0, 72.0, 0.55, Color::srgb(0.95, 0.80, 0.54), 0.0);
    spawn_ripple(commands, fx, pos + Vec2::new(0.0, 4.0), 16.0, 54.0, 0.48, Color::srgb(0.82, 0.58, 0.34), 0.06);
    let _ = metrics;
    cue("drum");
}

fn flute_blow(
    tool: &mut Tool,
    commands: &mut Commands,
    nodes: &SceneNodes,
) {
    let pos = tool.state.body_pos();
    let angle = match &tool.state {
        ToolState::Flute { angle, .. } => *angle,
        _ => 0.0,
    };
    let mouth = pos + Vec2::new(angle.cos() * 34.0 - angle.sin() * 2.0, angle.sin() * 34.0);
    let idx;
    if let ToolState::Flute { note_i, .. } = &mut tool.state {
        idx = *note_i;
        *note_i = *note_i + 1;
    } else {
        idx = 0;
    }
    let fx = nodes.fx_layer;
    spawn_breath(commands, fx, mouth, tool.seed + idx as f32 * 0.7);
    spawn_note(commands, fx, mouth, tool.seed + idx as f32, idx);
    cue(&format!("flute:{}", idx % 5));
}

fn char_visual(entity: Entity, children: &Query<&Children>, bgs: &mut Query<&mut BackgroundColor>) -> bool {
    let Ok(ch) = children.get(entity) else {
        return false;
    };
    let mut any = false;
    for c in ch.iter() {
        if let Ok(mut bg) = bgs.get_mut(c) {
            let col = bg.0.to_srgba();
            bg.0 = Color::srgb(col.red * 0.25 + 0.025, col.green * 0.22 + 0.02, col.blue * 0.19 + 0.015);
            any = true;
        }
    }
    any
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
    _oracle: &mut Query<(&mut Text, &mut TextColor), With<OracleText>>,
    _count: &mut CastCount,
    commands: &mut Commands,
    nodes: &SceneNodes,
) {
    let kind = tool.kind;
    let dir = if tool.seed.fract() > 0.5 { 1.0f32 } else { -1.0f32 };
    if kind == Implement::Drum {
        drum_strike(tool, commands, nodes, _metrics);
        tool.seed += 1.37;
        return;
    }
    if kind == Implement::Flute {
        flute_blow(tool, commands, nodes);
        tool.seed += 1.37;
        return;
    }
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
        ToolState::Feather { vel, ang_vel, grounded, .. } => {
            *vel = Vec2::new(dir * 150.0, -235.0);
            *ang_vel = dir * 7.0;
            *grounded = false;
        }
        ToolState::Mirror { vel, ang_vel, grounded, glint_cd, .. } => {
            *vel = Vec2::new(dir * 640.0, -55.0);
            *ang_vel = dir * 5.0;
            *grounded = false;
            *glint_cd = 0.0;
        }
        ToolState::Drum { .. } | ToolState::Flute { .. } => {}
    }
    let p = tool.state.body_pos();
    let fx = nodes.fx_layer;
    match kind {
        Implement::Pebble | Implement::Stick | Implement::Clod => spawn_dust(commands, fx, p, tool.seed * 7.0),
        Implement::Shell => spawn_sparks(commands, fx, p, tool.seed * 5.0, 8, false),
        Implement::Ember => spawn_sparks(commands, fx, p, tool.seed * 6.0, 11, true),
        Implement::Feather => spawn_dust(commands, fx, p, tool.seed * 3.0),
        Implement::Mirror => {
            let c = Color::srgb(0.72, 0.82, 0.96);
            for i in 0..5 {
                let a = i as f32 * 1.3 + tool.seed * 4.0;
                spawn_particle(commands, fx, p + Vec2::new(a.cos() * 20.0, a.sin() * 12.0), Vec2::new(a.cos() * 120.0, -a.sin().abs() * 70.0), 0.45, 4.0, c, 120.0, 1.4);
            }
        }
        Implement::Cord | Implement::Drum | Implement::Flute => {}
    }
    tool.seed += 1.37;
}

fn handle_pointer(
    mut commands: Commands,
    ptr: Res<PointerState>,
    metrics: Res<CanvasMetrics>,
    mut drag: ResMut<ActiveDrag>,
    cards: Query<(&PaletteCard, &ComputedNode, &UiGlobalTransform)>,
    clear_btns: Query<(&ComputedNode, &UiGlobalTransform), (With<ClearButton>, Without<PaletteCard>)>,
    remains_ents: Query<Entity, With<Remains>>,
    fx_ents: Query<Entity, Or<(With<Particle>, With<Crumb>, With<Ripple>, With<NoteParticle>)>>,
    keyboard: Res<ButtonInput<KeyCode>>,
    mut tools: Query<(Entity, &mut Tool)>,
    mut id_gen: ResMut<IdGen>,
    assets: Res<ShamanAssets>,
    nodes: Res<SceneNodes>,
    mut oracle: Query<(&mut Text, &mut TextColor), With<OracleText>>,
    mut count: ResMut<CastCount>,
    mut external: ResMut<ExternalState>,
) {
    if !metrics.ready {
        return;
    }
    let external_clear = std::mem::take(&mut external.clear);
    let canvas_pos = ptr.pos_log - metrics.origin_log;
    let in_canvas = canvas_pos.x >= 0.0
        && canvas_pos.y >= 0.0
        && canvas_pos.x <= metrics.size_log.x
        && canvas_pos.y <= metrics.size_log.y;

    let p_phys_now = ptr.pos_log * metrics.scale;
    let mut clear_hit = false;
    for (node, tf) in &clear_btns {
        if node.contains_point(*tf, p_phys_now) {
            clear_hit = true;
        }
    }
    if keyboard.just_pressed(KeyCode::KeyC) || external_clear || (ptr.just_down && clear_hit) {
        for (e, _tool) in &mut tools {
            commands.entity(e).despawn();
        }
        for e in &remains_ents {
            commands.entity(e).despawn();
        }
        for e in &fx_ents {
            commands.entity(e).despawn();
        }
        if let ActiveDrag::Palette { ghost, .. } = &*drag {
            commands.entity(*ghost).despawn();
        }
        *drag = ActiveDrag::None;
        set_oracle_message(&mut oracle, "canvas swept clean. grug take broom. type shamans rest.\nspace or drag a tool to cast again.", Color::srgb(0.56, 0.82, 0.56));
        cue("sweep");
        return;
    }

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
                if tool.held || tool.burning {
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
                    if let ToolState::Flute { note_cd, .. } = &mut tool.state {
                        *note_cd = 0.22;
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
                    cue("drop");
                }
            }
        }
        ActiveDrag::Tool { entity, kind, offset, start_pos, moved, grab } => {
            let Ok((_, mut tool)) = tools.get_mut(*entity) else {
                *drag = ActiveDrag::None;
                return;
            };
            if tool.burning {
                if ptr.just_up {
                    *drag = ActiveDrag::None;
                }
                return;
            }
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
                    if let ToolState::Cord { anchor, pts, prev, grabbed, sway, .. } = &mut tool.state {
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
                    }
                    tool.pending = true;
                    tool.settle_t = 0.0;
                } else if moved_v <= 6.0 {
                    if k == Implement::Drum {
                        drum_strike(&mut tool, &mut commands, &nodes, &metrics);
                    } else if k == Implement::Flute {
                        flute_blow(&mut tool, &mut commands, &nodes);
                    } else {
                        poke_tool(&mut tool, &metrics, &mut oracle, &mut count, &mut commands, &nodes);
                    }
                    tool.pending = true;
                    tool.settle_t = 0.0;
                } else {
                    let v = ptr.vel_log.clamp_length_max(1550.0) * 0.92;
                    set_tool_vel(&mut tool.state, v);
                    if k == Implement::Ember {
                        let p = tool.state.body_pos();
                        spawn_sparks(&mut commands, nodes.fx_layer, p, tool.seed * 4.0, 10, true);
                    }
                    if k == Implement::Mirror {
                        let p = tool.state.body_pos();
                        spawn_sparks(&mut commands, nodes.fx_layer, p, tool.seed * 3.0, 5, false);
                        cue("slide");
                    }
                    if k == Implement::Feather {
                        cue("flutter");
                    }
                    tool.pending = true;
                    tool.settle_t = 0.0;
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
    children_q: Query<&Children>,
    mut bgs: Query<&mut BackgroundColor>,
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
        if tool.held && kind != Implement::Cord && kind != Implement::Flute {
            continue;
        }
        let seed = tool.seed;
        let held_before = tool.held;
        let mut despawn_tool = false;
        let mut did_cast = false;

        // burning cord / stick: emit fire and smoke, char, then leave remains
        if tool.burning {
            tool.burn_t -= dt;
            tool.burn_tick -= dt;
            let burn_point = match &tool.state {
                ToolState::Cord { pts, .. } => {
                    let idx = ((time.elapsed_secs() * 6.0 + seed * 5.0) as usize) % CORD_N;
                    pts[idx]
                }
                _ => tool.state.body_pos(),
            };
            if tool.burn_tick <= 0.0 {
                let a = time.elapsed_secs() * 8.3 + seed * 9.0;
                spawn_particle(&mut commands, nodes.fx_layer, burn_point + Vec2::new(a.cos() * 8.0, a.sin() * 5.0 - 4.0), Vec2::new(a.cos() * 26.0, -95.0 - a.sin().abs() * 55.0), 0.42, 6.0 + seed * 4.0, Color::srgb(1.0, 0.62, 0.20), -130.0, 1.1);
                if a.sin().abs() > 0.42 {
                    spawn_particle(&mut commands, nodes.fx_layer, burn_point + Vec2::new(a.cos() * 10.0, -8.0), Vec2::new(a.cos() * 18.0, -52.0), 1.0, 9.0, Color::srgb(0.36, 0.33, 0.31), -35.0, 1.6);
                }
                if a.cos().abs() > 0.55 {
                    spawn_sparks(&mut commands, nodes.fx_layer, burn_point, seed + a, 2, true);
                }
                tool.burn_tick = 0.055 + seed.fract() * 0.03;
            }
            if tool.burn_t <= 0.0 {
                let p = tool.state.body_pos();
                let angle = match &tool.state {
                    ToolState::Stick { angle, .. } => *angle,
                    _ => 0.0,
                };
                spawn_remains(&mut commands, &nodes, kind, p, angle, &metrics);
                commands.entity(entity).despawn();
                burned_reading(&mut oracle, &mut count, kind);
                cue("burn_out");
                continue;
            }
            continue;
        }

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
            ToolState::Cord { anchor, pts, prev, grabbed, sway, .. } => {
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
            ToolState::Feather { pos, vel, angle, ang_vel, grounded, drift } => {
                let sub = 2;
                let sdt = dt / sub as f32;
                for _ in 0..sub {
                    let t = time.elapsed_secs();
                    vel.y += 115.0 * sdt;
                    vel.y *= (1.0 - 2.3 * sdt).max(0.0);
                    let wind = (t * 1.35 + *drift).sin() * 44.0 + (t * 0.47 + *drift * 2.0).sin() * 24.0;
                    vel.x += (wind - vel.x) * (0.9 * sdt).min(1.0);
                    let flutter = (t * 5.1 + *drift + pos.y * 0.045).sin() * 36.0;
                    vel.x += flutter * sdt;
                    vel.y += (t * 4.3 + *drift).sin() * 44.0 * sdt;
                    pos.x += vel.x * sdt;
                    pos.y += vel.y * sdt;
                    *angle += (*ang_vel + flutter * 0.02) * sdt;
                    let x_min = left + 18.0;
                    let x_max = right - 18.0;
                    if pos.x < x_min {
                        pos.x = x_min;
                        vel.x = vel.x.abs() * 0.35;
                    }
                    if pos.x > x_max {
                        pos.x = x_max;
                        vel.x = -vel.x.abs() * 0.35;
                    }
                    if pos.y < top + 18.0 {
                        pos.y = top + 18.0;
                        vel.y = vel.y.abs() * 0.35;
                    }
                    let gy = floor - 14.0;
                    if pos.y > gy {
                        pos.y = gy;
                        if vel.y > 22.0 {
                            vel.y = -vel.y * 0.18;
                        } else {
                            vel.y = 0.0;
                        }
                        vel.x *= (1.0 - 2.8 * sdt).max(0.0);
                        *ang_vel *= (1.0 - 4.0 * sdt).max(0.0);
                        *grounded = true;
                    } else if pos.y < gy - 2.0 {
                        *grounded = false;
                    }
                }
                if *grounded {
                    *angle -= *angle * (2.4 * dt).min(1.0);
                    if ang_vel.abs() < 0.15 {
                        *ang_vel = 0.0;
                    }
                    if vel.x.abs() < 7.0 {
                        vel.x = 0.0;
                    }
                }
            }
            ToolState::Mirror { pos, vel, angle, ang_vel, grounded, glint_cd } => {
                *glint_cd = (*glint_cd - dt).max(0.0);
                let sdt = dt;
                vel.y += 1500.0 * sdt;
                pos.x += vel.x * sdt;
                pos.y += vel.y * sdt;
                *angle += *ang_vel * sdt;
                let x_min = left + 30.0;
                let x_max = right - 30.0;
                if pos.x < x_min {
                    pos.x = x_min;
                    if vel.x < 0.0 {
                        let imp = -vel.x;
                        vel.x = imp * 0.28;
                        *ang_vel = -*ang_vel * 0.5;
                        if imp > 120.0 {
                            spawn_dust(&mut commands, nodes.fx_layer, *pos, seed);
                        }
                    }
                }
                if pos.x > x_max {
                    pos.x = x_max;
                    if vel.x > 0.0 {
                        let imp = vel.x;
                        vel.x = -imp * 0.28;
                        *ang_vel = -*ang_vel * 0.5;
                        if imp > 120.0 {
                            spawn_dust(&mut commands, nodes.fx_layer, *pos, seed);
                        }
                    }
                }
                if pos.y < top + 26.0 {
                    pos.y = top + 26.0;
                    if vel.y < 0.0 {
                        vel.y = -vel.y * 0.2;
                    }
                }
                let gy = floor - 26.0;
                if pos.y > gy {
                    pos.y = gy;
                    if vel.y > 0.0 {
                        let imp = vel.y;
                        if imp > 55.0 {
                            vel.y = -imp * 0.16;
                            *grounded = false;
                        } else {
                            vel.y = 0.0;
                            *grounded = true;
                        }
                    }
                } else if pos.y < gy - 2.0 {
                    *grounded = false;
                }
                if *grounded {
                    // heavy stone: low friction, long skid, almost no bounce
                    if vel.x.abs() > 0.5 {
                        let decel = 172.0 * sdt;
                        if vel.x.abs() <= decel {
                            vel.x = 0.0;
                        } else {
                            vel.x -= vel.x.signum() * decel;
                        }
                    }
                    *ang_vel *= (1.0 - 2.0 * sdt).max(0.0);
                    if vel.x.abs() < 6.0 {
                        *ang_vel *= (1.0 - 6.0 * sdt).max(0.0);
                        if ang_vel.abs() < 0.12 {
                            *ang_vel = 0.0;
                        }
                    }
                    if vel.x.abs() > 85.0 && *glint_cd <= 0.0 {
                        let col = if seed.fract() > 0.5 { Color::srgb(0.78, 0.86, 1.0) } else { Color::srgb(0.96, 0.82, 0.58) };
                        spawn_particle(&mut commands, nodes.fx_layer, *pos + Vec2::new(-vel.x.signum() * 20.0, 16.0), Vec2::new(-vel.x * 0.08, -26.0), 0.42, 4.5, col, 30.0, 1.1);
                        *glint_cd = 0.045;
                    }
                }
            }
            ToolState::Drum { pos, vel, angle, ang_vel, grounded, pulse, hit_cd } => {
                *pulse = (*pulse - dt * 4.0).max(0.0);
                *hit_cd = (*hit_cd - dt).max(0.0);
                let sdt = dt;
                vel.y += 1500.0 * sdt;
                pos.x += vel.x * sdt;
                pos.y += vel.y * sdt;
                *angle += *ang_vel * sdt;
                let x_min = left + 31.0;
                let x_max = right - 31.0;
                if pos.x < x_min {
                    pos.x = x_min;
                    if vel.x < 0.0 {
                        vel.x = -vel.x * 0.24;
                        *ang_vel = -*ang_vel * 0.5;
                    }
                }
                if pos.x > x_max {
                    pos.x = x_max;
                    if vel.x > 0.0 {
                        vel.x = -vel.x * 0.24;
                        *ang_vel = -*ang_vel * 0.5;
                    }
                }
                if pos.y < top + 27.0 {
                    pos.y = top + 27.0;
                    if vel.y < 0.0 {
                        vel.y = -vel.y * 0.22;
                    }
                }
                let gy = floor - 25.0;
                if pos.y > gy {
                    pos.y = gy;
                    if vel.y > 0.0 {
                        let imp = vel.y;
                        if imp > 70.0 {
                            vel.y = -imp * 0.22;
                            vel.x *= 0.86;
                            *grounded = false;
                            if imp > 165.0 && *hit_cd <= 0.0 {
                                *pulse = 1.0;
                                *hit_cd = 0.16;
                                spawn_ripple(&mut commands, nodes.fx_layer, *pos + Vec2::new(0.0, 6.0), 18.0, 66.0, 0.5, Color::srgb(0.95, 0.80, 0.54), 0.0);
                                cue("drum");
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
                    vel.x *= (1.0 - 4.2 * sdt).max(0.0);
                    *ang_vel *= (1.0 - 5.0 * sdt).max(0.0);
                    if vel.x.abs() < 5.0 {
                        vel.x = 0.0;
                    }
                    if ang_vel.abs() < 0.15 {
                        *ang_vel = 0.0;
                    }
                }
            }
            ToolState::Flute { pos, vel, angle, ang_vel, grounded, note_cd, note_i } => {
                *note_cd = (*note_cd - dt).max(0.0);
                if held_before {
                    *grounded = false;
                    *ang_vel = 0.0;
                    if *note_cd <= 0.0 {
                        let a = time.elapsed_secs() * 6.0 + seed * 4.0;
                        let mouth = *pos + Vec2::new(angle.cos() * 34.0 - angle.sin() * 2.0, angle.sin() * 34.0);
                        let idx = *note_i;
                        *note_i = idx + 1;
                        spawn_breath(&mut commands, nodes.fx_layer, mouth, seed + idx as f32 * 0.7);
                        spawn_note(&mut commands, nodes.fx_layer, mouth, seed + idx as f32, idx);
                        cue(&format!("flute:{}", idx % 5));
                        *note_cd = 0.34 + (a.sin().abs() * 0.04);
                    }
                } else {
                    let sdt = dt;
                    vel.y += 1350.0 * sdt;
                    pos.x += vel.x * sdt;
                    pos.y += vel.y * sdt;
                    *angle += *ang_vel * sdt;
                    let x_min = left + 36.0;
                    let x_max = right - 36.0;
                    if pos.x < x_min {
                        pos.x = x_min;
                        if vel.x < 0.0 {
                            vel.x = -vel.x * 0.35;
                            *ang_vel = -*ang_vel * 0.5;
                        }
                    }
                    if pos.x > x_max {
                        pos.x = x_max;
                        if vel.x > 0.0 {
                            vel.x = -vel.x * 0.35;
                            *ang_vel = -*ang_vel * 0.5;
                        }
                    }
                    if pos.y < top + 27.0 {
                        pos.y = top + 27.0;
                        if vel.y < 0.0 {
                            vel.y = -vel.y * 0.32;
                        }
                    }
                    let gy = floor - 24.0;
                    if pos.y > gy {
                        pos.y = gy;
                        if vel.y > 0.0 {
                            let imp = vel.y;
                            if imp > 65.0 {
                                vel.y = -imp * 0.34;
                                *grounded = false;
                            } else {
                                vel.y = 0.0;
                                *grounded = true;
                            }
                        }
                    } else if pos.y < gy - 2.0 {
                        *grounded = false;
                    }
                    if *grounded {
                        vel.x *= (1.0 - 3.4 * sdt).max(0.0);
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
        }

        // cord and stick ignite on contact with the fire
        if !tool.burning && (kind == Implement::Stick || kind == Implement::Cord) {
            let in_fire = match &tool.state {
                ToolState::Cord { pts, .. } => pts.iter().any(|p| point_in_fire(*p, &metrics, 6.0)),
                _ => point_in_fire(tool.state.body_pos(), &metrics, 12.0),
            };
            if in_fire {
                tool.burning = true;
                tool.burn_t = if kind == Implement::Cord { 1.5 } else { 1.15 };
                tool.burn_tick = 0.0;
                tool.held = false;
                tool.pending = false;
                tool.settle_t = 0.0;
                char_visual(entity, &children_q, &mut bgs);
                let p = tool.state.body_pos();
                spawn_sparks(&mut commands, nodes.fx_layer, p, seed * 7.0, 12, true);
                for i in 0..4 {
                    let a = seed * 5.0 + i as f32 * 1.4;
                    spawn_particle(&mut commands, nodes.fx_layer, p + Vec2::new(a.cos() * 10.0, -8.0), Vec2::new(a.cos() * 24.0, -70.0 - a.sin().abs() * 40.0), 1.15, 10.0, Color::srgb(0.34, 0.31, 0.29), -35.0, 1.4);
                }
                cue("burn");
            }
        }

        if despawn_tool {
            if kind == Implement::Clod {
                let p = tool.state.body_pos();
                let (v, s) = if let ToolState::Clod { vel, .. } = &tool.state { (*vel, seed) } else { (Vec2::ZERO, seed) };
                spawn_crumbs(&mut commands, nodes.fx_layer, p, v, s);
                cast_reading(&mut oracle, &mut count, kind);
                cue("crumble");
                let _ = did_cast;
            }
            commands.entity(entity).despawn();
        }

        // the oracle waits until the implement has actually settled instead of flickering on bounces
        if tool.pending && !tool.burning && !tool.held && kind != Implement::Clod {
            let (speed, at_rest) = measure_motion(&mut tool.state, dt);
            let (thresh, needs_rest) = match kind {
                Implement::Cord => (58.0, false),
                Implement::Ember => (15.0, false),
                Implement::Feather => (18.0, true),
                Implement::Mirror => (22.0, true),
                _ => (34.0, true),
            };
            if speed < thresh && (!needs_rest || at_rest) {
                tool.settle_t += dt;
            } else {
                tool.settle_t = 0.0;
            }
            if tool.settle_t >= 0.30 {
                cast_reading(&mut oracle, &mut count, kind);
                cue("cast");
                tool.pending = false;
                tool.settle_t = 0.0;
            }
        } else if !tool.pending && kind == Implement::Cord {
            let _ = measure_motion(&mut tool.state, dt);
        }
    }
}

fn measure_motion(state: &mut ToolState, dt: f32) -> (f32, bool) {
    match state {
        ToolState::Pebble { vel, spin, grounded, .. } => (vel.length() + spin.abs() * 8.0, *grounded),
        ToolState::Cord { pts, frame_prev, .. } => {
            let mut max_d = 0.0f32;
            for i in 0..CORD_N {
                let d = pts[i].distance(frame_prev[i]);
                if d > max_d {
                    max_d = d;
                }
                frame_prev[i] = pts[i];
            }
            (max_d / dt.max(0.001), false)
        }
        ToolState::Stick { vel, ang_vel, grounded, .. } => (vel.length() + ang_vel.abs() * 12.0, *grounded),
        ToolState::Shell { vel, ang_vel, grounded, .. } => (vel.length() + ang_vel.abs() * 12.0, *grounded),
        ToolState::Clod { vel, ang_vel, .. } => (vel.length() + ang_vel.abs() * 12.0, false),
        ToolState::Ember { vel, .. } => (vel.length(), true),
        ToolState::Feather { vel, ang_vel, grounded, .. } => (vel.length() + ang_vel.abs() * 10.0, *grounded),
        ToolState::Mirror { vel, ang_vel, grounded, .. } => (vel.length() + ang_vel.abs() * 8.0, *grounded),
        ToolState::Drum { vel, ang_vel, grounded, .. } => (vel.length() + ang_vel.abs() * 8.0, *grounded),
        ToolState::Flute { vel, ang_vel, grounded, .. } => (vel.length() + ang_vel.abs() * 8.0, *grounded),
    }
}

fn spawn_remains(
    commands: &mut Commands,
    nodes: &SceneNodes,
    kind: Implement,
    pos: Vec2,
    angle: f32,
    metrics: &CanvasMetrics,
) {
    let y = pos.y.clamp(60.0, (metrics.floor_y - 14.0).max(70.0));
    let (w, h) = if kind == Implement::Cord { (104.0, 42.0) } else { (126.0, 68.0) };
    let root = commands
        .spawn((
            Remains,
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(pos.x - w * 0.5),
                top: Val::Px(y - h * 0.5),
                width: Val::Px(w),
                height: Val::Px(h),
                ..default()
            },
            UiTransform { rotation: Rot2::radians(angle * 0.6), ..default() },
        ))
        .insert(ChildOf(nodes.tools_layer))
        .id();
    let char_dark = Color::srgb(0.105, 0.085, 0.070);
    let char_mid = Color::srgb(0.17, 0.135, 0.105);
    let char_glow = Color::srgb(0.40, 0.16, 0.06);
    commands.entity(root).with_children(|p| {
        if kind == Implement::Cord {
            capsule(p, 8.0, 16.0, 62.0, 8.0, char_mid, -12.0);
            capsule(p, 32.0, 22.0, 56.0, 8.0, char_dark, 8.0);
            oval(p, 22.0, 13.0, 15.0, 14.0, char_dark, 0.0);
            oval(p, 68.0, 22.0, 16.0, 15.0, char_mid, 0.0);
            oval(p, 48.0, 27.0, 9.0, 8.0, char_glow, 0.0);
            oval(p, 16.0, 28.0, 12.0, 10.0, char_dark, 0.0);
            oval(p, 80.0, 30.0, 10.0, 8.0, char_dark, 0.0);
        } else {
            capsule(p, 54.0, 30.0, 13.0, 40.0, char_dark, 12.0);
            capsule(p, 40.0, 16.0, 11.0, 40.0, char_mid, -26.0);
            capsule(p, 66.0, 16.0, 11.0, 40.0, char_dark, 30.0);
            oval(p, 48.0, 34.0, 22.0, 12.0, char_mid, 8.0);
            oval(p, 52.0, 28.0, 8.0, 7.0, char_glow, 0.0);
            oval(p, 78.0, 44.0, 12.0, 9.0, char_dark, 0.0);
        }
    });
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
            | ToolState::Clod { pos, angle, .. }
            | ToolState::Feather { pos, angle, .. }
            | ToolState::Mirror { pos, angle, .. }
            | ToolState::Flute { pos, angle, .. } => {
                node.left = Val::Px(pos.x - 63.0);
                node.top = Val::Px(pos.y - 34.0);
                tf.rotation = Rot2::radians(*angle);
                tf.scale = Vec2::ONE;
            }
            ToolState::Drum { pos, angle, pulse, .. } => {
                node.left = Val::Px(pos.x - 63.0);
                node.top = Val::Px(pos.y - 34.0);
                tf.rotation = Rot2::radians(*angle);
                tf.scale = Vec2::new(1.0 + pulse * 0.10, 1.0 - pulse * 0.16);
            }
            ToolState::Ember { pos, phase, .. } => {
                let bob = phase.sin() * 2.0;
                node.left = Val::Px(pos.x - 52.0);
                node.top = Val::Px(pos.y - 112.0 + bob);
                tf.rotation = Rot2::IDENTITY;
                tf.scale = Vec2::ONE;
            }
        }
    }
}

fn simulate_ripples(
    mut commands: Commands,
    time: Res<Time>,
    mut ripples: Query<(Entity, &mut Ripple, &mut Node, &mut Outline)>,
) {
    let dt = time.delta_secs().clamp(0.0005, 0.06);
    for (e, mut r, mut node, mut outline) in &mut ripples {
        r.age += dt;
        if r.age < 0.0 {
            node.width = Val::Px(r.r0 * 2.0);
            node.height = Val::Px(r.r0 * 2.0);
            continue;
        }
        if r.age >= r.life {
            commands.entity(e).despawn();
            continue;
        }
        let k = (r.age / r.life).clamp(0.0, 1.0);
        let rad = r.r0 + (r.r1 - r.r0) * (1.0 - (1.0 - k) * (1.0 - k));
        node.left = Val::Px(r.pos.x - rad);
        node.top = Val::Px(r.pos.y - rad);
        node.width = Val::Px(rad * 2.0);
        node.height = Val::Px(rad * 2.0);
        let c = r.color.to_srgba();
        outline.color = Color::srgba(c.red, c.green, c.blue, (1.0 - k) * 0.85);
        outline.width = Val::Px((2.4 * (1.0 - k * 0.65)).max(0.4));
    }
}

fn simulate_notes(
    mut commands: Commands,
    time: Res<Time>,
    mut notes: Query<(Entity, &mut NoteParticle, &mut Node, &mut TextColor)>,
) {
    let dt = time.delta_secs().clamp(0.0005, 0.06);
    for (e, mut n, mut node, mut color) in &mut notes {
        n.life -= dt;
        if n.life <= 0.0 {
            commands.entity(e).despawn();
            continue;
        }
        n.vel *= (1.0 - 0.8 * dt).max(0.0);
        n.vel.y -= 12.0 * dt;
        let disp = n.vel * dt;
        n.pos += disp;
        node.left = Val::Px(n.pos.x);
        node.top = Val::Px(n.pos.y);
        let k = (n.life / n.max_life).clamp(0.0, 1.0);
        node.width = Val::Px(24.0);
        node.height = Val::Px(24.0);
        let c = n.color.to_srgba();
        color.0 = Color::srgba(c.red, c.green, c.blue, k.min(1.0));
    }
}

fn spawn_critters(
    mut commands: Commands,
    time: Res<Time>,
    metrics: Res<CanvasMetrics>,
    nodes: Res<SceneNodes>,
    mut clock: ResMut<CritterClock>,
) {
    if !metrics.ready {
        return;
    }
    let dt = time.delta_secs().clamp(0.0005, 0.1);
    clock.fish_t += dt;
    clock.bird_t += dt;
    let next_rand = |clock: &mut CritterClock| -> f32 {
        clock.rng = clock.rng.wrapping_mul(1664525).wrapping_add(1013904223);
        ((clock.rng >> 8) & 0xffffff) as f32 / 16777216.0
    };
    let w = metrics.size_log.x;
    let h = metrics.size_log.y;
    let floor = metrics.floor_y;

    if clock.fish_t >= clock.next_fish {
        clock.fish_t = 0.0;
        let r1 = next_rand(&mut clock);
        let r2 = next_rand(&mut clock);
        clock.next_fish = 10.0 + r1 * 9.0;
        let dir = if r2 > 0.5 { 1.0f32 } else { -1.0f32 };
        let x = if dir > 0.0 { 70.0 + r1 * 120.0 } else { w - 70.0 - r1 * 120.0 };
        let y = h - 22.0;
        let vx = dir * (70.0 + r2 * 40.0);
        let seed = r1 * 6.283;
        let swim = 0.55 + r2 * 0.45;
        commands
            .spawn((
                Fish { pos: Vec2::new(x, y), vx, vy: 0.0, t: 0.0, swim, jumped: false, seed },
                Node {
                    position_type: PositionType::Absolute,
                    left: Val::Px(x - 24.0),
                    top: Val::Px(y - 11.0),
                    width: Val::Px(48.0),
                    height: Val::Px(22.0),
                    ..default()
                },
                UiTransform::default(),
            ))
            .insert(ChildOf(nodes.critter_layer))
            .with_children(|p| {
                let body = Color::srgb(0.56, 0.70, 0.74);
                let shine = Color::srgb(0.82, 0.90, 0.90);
                capsule(p, 11.0, 8.0, 15.0, 10.0, shade_color(body, 0.55), -18.0);
                oval(p, 6.0, 4.0, 32.0, 14.0, body, dir * 0.0 + 0.0);
                oval(p, 10.0, 5.0, 22.0, 6.0, shine, 0.0);
                oval(p, 18.0, 3.0, 10.0, 7.0, shade_color(body, 0.75), 16.0);
                oval(p, 30.0, 7.0, 4.0, 4.0, Color::srgb(0.08, 0.10, 0.12), 0.0);
            });
    }
    if clock.bird_t >= clock.next_bird {
        clock.bird_t = 0.0;
        let r1 = next_rand(&mut clock);
        let r2 = next_rand(&mut clock);
        clock.next_bird = 16.0 + r1 * 14.0;
        let dir = if r2 > 0.5 { 1.0f32 } else { -1.0f32 };
        let span = (floor - 200.0).max(60.0);
        let base_y = 54.0 + r1 * span;
        let x = if dir > 0.0 { -46.0 } else { w + 46.0 };
        let vx = dir * (92.0 + r2 * 42.0);
        let seed = r1 * 6.283;
        commands
            .spawn((
                Bird { pos: Vec2::new(x, base_y), vx, t: 0.0, base_y, seed },
                Node {
                    position_type: PositionType::Absolute,
                    left: Val::Px(x - 21.0),
                    top: Val::Px(base_y - 12.0),
                    width: Val::Px(48.0),
                    height: Val::Px(24.0),
                    ..default()
                },
                UiTransform::default(),
            ))
            .insert(ChildOf(nodes.critter_layer))
            .with_children(|p| {
                let dark = Color::srgb(0.20, 0.21, 0.25);
                let breast = Color::srgb(0.80, 0.46, 0.20);
                oval(p, 0.0, 8.0, 20.0, 9.0, dark, 12.0);
                capsule(p, 8.0, 11.0, 20.0, 6.0, shade_color(dark, 0.78), 22.0);
                capsule(p, 22.0, 11.0, 18.0, 6.0, shade_color(dark, 0.92), -18.0);
                oval(p, 14.0, 5.0, 26.0, 14.0, dark, 0.0);
                oval(p, 20.0, 10.0, 14.0, 8.0, breast, 0.0);
                oval(p, 33.0, 3.0, 12.0, 12.0, dark, 0.0);
                oval(p, 39.0, 7.0, 5.0, 3.0, Color::srgb(0.90, 0.72, 0.32), 0.0);
                oval(p, 40.0, 6.0, 3.0, 3.0, Color::srgb(0.06, 0.06, 0.07), 0.0);
            });
    }
}

fn shade_color(c: Color, k: f32) -> Color {
    let s = c.to_srgba();
    Color::srgb(s.red * k, s.green * k, s.blue * k)
}

fn simulate_critters(
    mut commands: Commands,
    time: Res<Time>,
    metrics: Res<CanvasMetrics>,
    nodes: Res<SceneNodes>,
    mut fish: Query<(Entity, &mut Fish, &mut Node, &mut UiTransform)>,
    mut birds: Query<(Entity, &mut Bird, &mut Node, &mut UiTransform), Without<Fish>>,
) {
    if !metrics.ready {
        return;
    }
    let dt = time.delta_secs().clamp(0.0005, 0.07);
    let h = metrics.size_log.y;
    let w = metrics.size_log.x;
    let stream_mid = h - 22.0;
    let surface = metrics.floor_y;

    for (e, mut f, mut node, mut tf) in &mut fish {
        f.t += dt;
        if !f.jumped && f.t >= f.swim {
            f.jumped = true;
            f.vy = -(255.0 + f.seed.fract() * 85.0);
        }
        if f.jumped {
            f.vy += 640.0 * dt;
            f.pos.x += f.vx * dt;
            f.pos.y += f.vy * dt;
            node.left = Val::Px(f.pos.x - 24.0);
            node.top = Val::Px(f.pos.y - 11.0);
            tf.rotation = Rot2::radians(f.vy.atan2(f.vx) * 0.55);
            if f.pos.y >= stream_mid && f.vy > 0.0 {
                let splash = Color::srgb(0.72, 0.84, 0.86);
                for i in 0..6 {
                    let a = i as f32 * 1.05 + f.seed;
                    spawn_particle(&mut commands, nodes.fx_layer, Vec2::new(f.pos.x + a.cos() * 8.0, surface + 2.0), Vec2::new(a.cos() * (55.0 + i as f32 * 9.0), -95.0 - a.sin().abs() * 70.0), 0.42, 4.5, splash, 360.0, 1.2);
                }
                cue("splash");
                commands.entity(e).despawn();
            }
        } else {
            f.pos.x += f.vx * dt;
            if f.pos.x < 48.0 {
                f.pos.x = 48.0;
                f.vx = f.vx.abs();
            }
            if f.pos.x > w - 48.0 {
                f.pos.x = w - 48.0;
                f.vx = -f.vx.abs();
            }
            f.pos.y = stream_mid + (f.t * 7.0 + f.seed).sin() * 2.0;
            node.left = Val::Px(f.pos.x - 24.0);
            node.top = Val::Px(f.pos.y - 11.0);
            let wag = (f.t * 9.0 + f.seed).sin() * 0.16;
            tf.rotation = Rot2::radians(if f.vx < 0.0 { 3.14159 + wag } else { wag });
        }
    }

    for (e, mut b, mut node, mut tf) in &mut birds {
        b.t += dt;
        b.pos.x += b.vx * dt;
        let y = b.base_y + (b.t * 1.4 + b.seed).sin() * 20.0;
        node.left = Val::Px(b.pos.x - 21.0);
        node.top = Val::Px(y - 12.0);
        tf.rotation = Rot2::radians((b.t * 1.4 + b.seed).sin() * 0.14);
        tf.scale = Vec2::new(1.0, 1.0 + (b.t * 13.0 + b.seed).sin() * 0.16);
        if (b.vx > 0.0 && b.pos.x > w + 70.0) || (b.vx < 0.0 && b.pos.x < -70.0) {
            commands.entity(e).despawn();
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
    mut external: ResMut<ExternalState>,
) {
    if !metrics.ready {
        return;
    }
    let mut requests: Vec<Option<Implement>> = Vec::new();
    if keyboard.just_pressed(KeyCode::Space) {
        requests.push(None);
    }
    while let Some(kind) = external.casts.pop_front() {
        requests.push(kind.and_then(|index| Implement::ALL.get(index).copied()));
    }
    for requested in requests {
        let kind = match requested {
            Some(kind) => kind,
            None => {
                let pick = ((count.0 as usize).wrapping_mul(5).wrapping_add(1)) % Implement::ALL.len();
                Implement::ALL[pick]
            }
        };
        let pos = clamp_drop(
            kind,
            Vec2::new(metrics.size_log.x * 0.40, metrics.size_log.y * 0.36),
            &metrics,
        );
        let sway = ((count.0 % 3) as f32 - 1.0) * 260.0;
        let vel = Vec2::new(sway, if kind == Implement::Cord { 0.0 } else { -140.0 });
        spawn_tool(&mut commands, &nodes, &assets, &mut id_gen, kind, pos, vel, &metrics);
        cue("drop");
    }
    let _ = (&mut oracle, &mut count);
}
