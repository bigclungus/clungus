//! WESL UI materials for the type-shaman canvas: fire, firelight, stream, nacre, ember.

use bevy::asset::embedded_asset;
use bevy::prelude::*;
use bevy::render::render_resource::AsBindGroup;
use bevy::shader::{load_shader_library, ShaderRef};

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct WaterMaterial {
    #[uniform(0)]
    pub tint: LinearRgba,
    #[uniform(0)]
    pub params: Vec4,
}

impl UiMaterial for WaterMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://type_shaman/shaders/water.wesl".into()
    }
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct FireMaterial {
    #[uniform(0)]
    pub tint: LinearRgba,
    #[uniform(0)]
    pub params: Vec4,
}

impl UiMaterial for FireMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://type_shaman/shaders/fire.wesl".into()
    }
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct ShellMaterial {
    #[uniform(0)]
    pub tint: LinearRgba,
    #[uniform(0)]
    pub params: Vec4,
}

impl UiMaterial for ShellMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://type_shaman/shaders/shell.wesl".into()
    }
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct EmberMaterial {
    #[uniform(0)]
    pub tint: LinearRgba,
    #[uniform(0)]
    pub params: Vec4,
}

impl UiMaterial for EmberMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://type_shaman/shaders/ember.wesl".into()
    }
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct MirrorMaterial {
    #[uniform(0)]
    pub tint: LinearRgba,
    #[uniform(0)]
    pub params: Vec4,
}

impl UiMaterial for MirrorMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://type_shaman/shaders/mirror.wesl".into()
    }
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct LightMaterial {
    #[uniform(0)]
    pub tint: LinearRgba,
    #[uniform(0)]
    pub params: Vec4,
}

impl UiMaterial for LightMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://type_shaman/shaders/light.wesl".into()
    }
}

pub struct ShamanMaterialPlugin;

impl Plugin for ShamanMaterialPlugin {
    fn build(&self, app: &mut App) {
        // Shared WESL library, resolved by imported module path `type_shaman::shaders::common`.
        load_shader_library!(app, "shaders/common.wesl");
        embedded_asset!(app, "shaders/water.wesl");
        embedded_asset!(app, "shaders/fire.wesl");
        embedded_asset!(app, "shaders/shell.wesl");
        embedded_asset!(app, "shaders/ember.wesl");
        embedded_asset!(app, "shaders/light.wesl");
        embedded_asset!(app, "shaders/mirror.wesl");

        app.add_plugins((
            UiMaterialPlugin::<WaterMaterial>::default(),
            UiMaterialPlugin::<FireMaterial>::default(),
            UiMaterialPlugin::<ShellMaterial>::default(),
            UiMaterialPlugin::<EmberMaterial>::default(),
            UiMaterialPlugin::<LightMaterial>::default(),
            UiMaterialPlugin::<MirrorMaterial>::default(),
        ));
    }
}
