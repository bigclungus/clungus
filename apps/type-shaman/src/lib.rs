//! Type shamans: a small Bevy wasm oracle of implements for divination and type checking.
//! Playful and abstract, made on unceded Lisjan Ohlone land. Not Ohlone ceremony or language.

use bevy::prelude::*;
use wasm_bindgen::prelude::*;

const BG: Color = Color::srgb(0.067, 0.067, 0.067);
const PANEL: Color = Color::srgb(0.086, 0.086, 0.086);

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

    fn hover_color(self) -> Color {
        let c = self.base_color();
        Color::srgb((c.to_srgba().red + 0.14).min(1.0), (c.to_srgba().green + 0.14).min(1.0), (c.to_srgba().blue + 0.14).min(1.0))
    }

    fn pressed_color(self) -> Color {
        let c = self.base_color();
        Color::srgb((c.to_srgba().red * 0.75).max(0.0), (c.to_srgba().green * 0.75).max(0.0), (c.to_srgba().blue * 0.75).max(0.0))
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

#[derive(Component)]
struct OracleText;

#[derive(Component)]
struct ImplementButton;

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

#[derive(Resource, Default)]
struct CastCount(u32);

#[wasm_bindgen(start)]
pub fn start() {
    App::new()
        .insert_resource(ClearColor(BG))
        .insert_resource(CastCount::default())
        .add_plugins(DefaultPlugins.set(WindowPlugin {
            primary_window: Some(Window {
                title: "type shamans".into(),
                canvas: Some("#shaman-canvas".into()),
                fit_canvas_to_parent: true,
                ..default()
            }),
            ..default()
        }))
        .add_systems(Startup, setup)
        .add_systems(Update, (button_visuals, cast_on_space))
        .run();
}

fn setup(mut commands: Commands) {
    commands.spawn(Camera2d);

    commands
        .spawn(Node {
            width: Val::Percent(100.0),
            height: Val::Percent(100.0),
            flex_direction: FlexDirection::Column,
            align_items: AlignItems::Center,
            justify_content: JustifyContent::Center,
            row_gap: Val::Px(12.0),
            padding: UiRect::all(Val::Px(18.0)),
            ..default()
        })
        .with_children(|root| {
            root.spawn((
                Text::new("type shamans"),
                TextFont { font_size: FontSize::Px(38.0), ..default() },
                TextColor(Color::srgb(0.95, 0.95, 0.95)),
            ));
            root.spawn((
                Text::new("grug keep implements. click one. shaman check type, oracle maybe right."),
                TextFont { font_size: FontSize::Px(16.0), ..default() },
                TextColor(Color::srgb(0.62, 0.62, 0.62)),
            ));

            root.spawn(Node {
                display: Display::Flex,
                flex_direction: FlexDirection::Row,
                flex_wrap: FlexWrap::Wrap,
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                column_gap: Val::Px(10.0),
                row_gap: Val::Px(10.0),
                max_width: Val::Px(500.0),
                margin: UiRect::vertical(Val::Px(8.0)),
                ..default()
            })
            .with_children(|row| {
                for implement in Implement::ALL {
                    row.spawn((
                        ImplementButton,
                        implement,
                        Node {
                            width: Val::Px(148.0),
                            height: Val::Px(134.0),
                            flex_direction: FlexDirection::Column,
                            align_items: AlignItems::Center,
                            justify_content: JustifyContent::Center,
                            row_gap: Val::Px(2.0),
                            padding: UiRect::all(Val::Px(6.0)),
                            border_radius: BorderRadius::all(Val::Px(8.0)),
                            ..default()
                        },
                        BackgroundColor(implement.card_color(false, false)),
                        Outline::new(Val::Px(1.0), Val::Px(0.0), darken(implement.base_color(), 0.08)),
                        Interaction::default(),
                    ))
                    .with_children(|b| {
                        spawn_implement_visual(b, implement);
                        b.spawn((
                            Text::new(implement.label()),
                            TextFont { font_size: FontSize::Px(16.0), ..default() },
                            TextColor(Color::srgb(0.93, 0.91, 0.86)),
                        ));
                        b.spawn((
                            Text::new(implement.type_name()),
                            TextFont { font_size: FontSize::Px(13.0), ..default() },
                            TextColor(implement.text_color()),
                        ));
                    });
                }
            });

            root.spawn((
                Node {
                    width: Val::Px(700.0),
                    max_width: Val::Percent(96.0),
                    min_height: Val::Px(150.0),
                    padding: UiRect::all(Val::Px(16.0)),
                    align_items: AlignItems::Center,
                    justify_content: JustifyContent::Center,
                    ..default()
                },
                BackgroundColor(PANEL),
            ))
            .with_children(|panel| {
                panel.spawn((
                    OracleText,
                    Text::new("touch implement. shaman look. shaman speak.\n\nspace: cast at random implement."),
                    TextFont { font_size: FontSize::Px(18.0), ..default() },
                    TextColor(Color::srgb(0.56, 0.82, 0.56)),
                    Node { max_width: Val::Percent(100.0), ..default() },
                ));
            });

            root.spawn((
                Text::new("made up toy, not Ohlone ceremony. grug and shaman live on unceded Lisjan Ohlone land."),
                TextFont { font_size: FontSize::Px(13.0), ..default() },
                TextColor(Color::srgb(0.5, 0.5, 0.5)),
            ));
        });
}

fn cast(oracle: &mut Query<(&mut Text, &mut TextColor), With<OracleText>>, count: &mut CastCount, implement: Implement) {
    let roll = count.0.wrapping_mul(7).wrapping_add(3);
    count.0 = count.0.wrapping_add(1);
    if let Ok((mut text, mut color)) = oracle.single_mut() {
        text.0 = implement.reading(roll);
        // A failing-looking roll still type checks; the oracle only ever changes its mind about
        // the divination, never about the type.
        color.0 = if roll % 5 == 0 {
            Color::srgb(0.85, 0.72, 0.45)
        } else {
            Color::srgb(0.56, 0.82, 0.56)
        };
    }
}

fn button_visuals(
    mut buttons: Query<(&Interaction, &Implement, &mut BackgroundColor), (Changed<Interaction>, With<ImplementButton>)>,
    mut oracle: Query<(&mut Text, &mut TextColor), With<OracleText>>,
    mut count: ResMut<CastCount>,
) {
    for (interaction, implement, mut background) in &mut buttons {
        match *interaction {
            Interaction::Pressed => {
                background.0 = implement.card_color(true, false);
                cast(&mut oracle, &mut count, *implement);
            }
            Interaction::Hovered => background.0 = implement.card_color(false, true),
            Interaction::None => background.0 = implement.card_color(false, false),
        }
    }
}

fn cast_on_space(
    keyboard: Res<ButtonInput<KeyCode>>,
    mut oracle: Query<(&mut Text, &mut TextColor), With<OracleText>>,
    mut count: ResMut<CastCount>,
) {
    if keyboard.just_pressed(KeyCode::Space) {
        let pick = (count.0 as usize).wrapping_mul(5).wrapping_add(1) % Implement::ALL.len();
        cast(&mut oracle, &mut count, Implement::ALL[pick]);
    }
}
