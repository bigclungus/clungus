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
                max_width: Val::Px(760.0),
                margin: UiRect::vertical(Val::Px(8.0)),
                ..default()
            })
            .with_children(|row| {
                for implement in Implement::ALL {
                    let base = implement.base_color();
                    row.spawn((
                        ImplementButton,
                        implement,
                        Node {
                            width: Val::Px(126.0),
                            height: Val::Px(86.0),
                            flex_direction: FlexDirection::Column,
                            align_items: AlignItems::Center,
                            justify_content: JustifyContent::Center,
                            row_gap: Val::Px(4.0),
                            ..default()
                        },
                        BackgroundColor(base),
                        Interaction::default(),
                    ))
                    .with_children(|b| {
                        b.spawn((
                            Text::new(implement.label()),
                            TextFont { font_size: FontSize::Px(17.0), ..default() },
                            TextColor(Color::srgb(0.08, 0.08, 0.08)),
                        ));
                        b.spawn((
                            Text::new(implement.type_name()),
                            TextFont { font_size: FontSize::Px(15.0), ..default() },
                            TextColor(Color::srgb(0.18, 0.18, 0.18)),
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
                background.0 = implement.pressed_color();
                cast(&mut oracle, &mut count, *implement);
            }
            Interaction::Hovered => background.0 = implement.hover_color(),
            Interaction::None => background.0 = implement.base_color(),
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
