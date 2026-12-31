//! A bounded, portable procedural picture source; no file paths or decoder calls.
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

pub const MAX_FRAMES: u32 = 300;
pub const MAX_OBJECTS: usize = 16;
pub const MAX_KEYS: usize = 64;
pub type Vec3 = [f64; 3];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum MeshKind {
    Box,
    Sphere,
    Cone,
    Torus,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SceneTransform {
    pub position: Vec3,
    pub rotation: Vec3,
    pub scale: Vec3,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransformKeyframe {
    pub frame: u32,
    pub position: Vec3,
    pub rotation: Vec3,
    pub scale: Vec3,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneObject {
    pub id: Uuid,
    pub name: String,
    pub mesh: MeshKind,
    pub color: String,
    pub position: Vec3,
    pub rotation: Vec3,
    pub scale: Vec3,
    pub keyframes: Vec<TransformKeyframe>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneCamera {
    pub position: Vec3,
    pub target: Vec3,
    pub fov: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneLight {
    pub position: Vec3,
    pub color: String,
    pub intensity: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scene3D {
    pub version: u32,
    pub duration_frames: u32,
    pub objects: Vec<SceneObject>,
    pub camera: SceneCamera,
    pub light: SceneLight,
    /// Explicit null is transparent. A missing background is invalid.
    #[serde(deserialize_with = "required_background")]
    #[schemars(with = "SceneBackgroundSchema")]
    pub background: Option<String>,
}

/// Schema-only representation: the field is required and either a color
/// string or literal null. Native rendering continues to use Option<String>.
#[derive(schemars::JsonSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum SceneBackgroundSchema {
    Color(String),
    Transparent(()),
}

fn required_background<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}
fn finite(v: f64, min: f64, max: f64) -> bool {
    v.is_finite() && (min..=max).contains(&v)
}
fn vec(v: Vec3, min: f64, max: f64) -> bool {
    v.into_iter().all(|n| finite(n, min, max))
}
fn color(v: &str) -> bool {
    v.len() == 7 && v.starts_with('#') && v.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}
pub fn valid_uuid(id: Uuid) -> bool {
    id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122
}

pub fn trim_scene_name(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Scene asset identities are shared with the editor graph, not a parallel ID namespace.
pub fn scene_id_conflicts(project: &crate::Project, id: Uuid) -> bool {
    project.id == id
        || project.markers.iter().any(|m| m.id == id)
        || project
            .tracks
            .iter()
            .any(|t| t.id == id || t.clips.iter().any(|c| c.id == id || c.link_id == Some(id)))
}

pub fn valid_name(v: &str, max: usize) -> bool {
    !trim_scene_name(v).is_empty()
        && v.encode_utf16().count() <= max
        && !v.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}
fn transform(position: Vec3, rotation: Vec3, scale: Vec3) -> bool {
    vec(position, -100.0, 100.0) && vec(rotation, -3600.0, 3600.0) && vec(scale, 0.01, 100.0)
}
impl Scene3D {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1
            || !(1..=MAX_FRAMES).contains(&self.duration_frames)
            || self.objects.len() > MAX_OBJECTS
            || self.background.as_deref().is_some_and(|v| !color(v))
        {
            return Err("Invalid Scene3D version, duration, object count or background.".into());
        }
        let camera = &self.camera;
        let delta = (0..3)
            .map(|i| (camera.position[i] - camera.target[i]).powi(2))
            .sum::<f64>()
            .sqrt();
        if !vec(camera.position, -100.0, 100.0)
            || !vec(camera.target, -100.0, 100.0)
            || !finite(camera.fov, 10.0, 120.0)
            || delta < 0.001
        {
            return Err("Invalid Scene3D camera. Choose a different position and target, and 10–120° field of view.".into());
        }
        let light = &self.light;
        if !vec(light.position, -100.0, 100.0)
            || !color(&light.color)
            || !finite(light.intensity, 0.0, 10.0)
        {
            return Err("Invalid Scene3D light.".into());
        }
        let mut ids = HashSet::new();
        for object in &self.objects {
            if !valid_uuid(object.id)
                || !ids.insert(object.id)
                || !valid_name(&object.name, 80)
                || !color(&object.color)
                || !transform(object.position, object.rotation, object.scale)
                || object.keyframes.len() > MAX_KEYS
            {
                return Err("Invalid Scene3D object or transform.".into());
            }
            let mut previous = None;
            for key in &object.keyframes {
                if key.frame >= self.duration_frames
                    || previous.is_some_and(|frame| key.frame <= frame)
                    || !transform(key.position, key.rotation, key.scale)
                {
                    return Err("Invalid or unordered Scene3D transform keyframe.".into());
                }
                previous = Some(key.frame);
            }
        }
        Ok(())
    }
}
impl SceneObject {
    /// Y-up, degrees XYZ Euler, source-frame interpolation. Frame zero has
    /// the base transform unless an explicit zero key replaces it.
    pub fn transform_at(&self, source_frame: f64) -> SceneTransform {
        let frame = if source_frame.is_finite() {
            source_frame.max(0.0)
        } else {
            0.0
        };
        let mut before = SceneTransform {
            position: self.position,
            rotation: self.rotation,
            scale: self.scale,
        };
        let mut start = 0.0;
        for key in &self.keyframes {
            let next = SceneTransform {
                position: key.position,
                rotation: key.rotation,
                scale: key.scale,
            };
            let end = f64::from(key.frame);
            if end <= frame {
                before = next;
                start = end;
                continue;
            }
            let w = (frame - start) / (end - start);
            let lerp = |a: Vec3, b: Vec3| std::array::from_fn(|i| a[i] + (b[i] - a[i]) * w);
            return SceneTransform {
                position: lerp(before.position, next.position),
                rotation: lerp(before.rotation, next.rotation),
                scale: lerp(before.scale, next.scale),
            };
        }
        before
    }
}

/// Deterministic scene insertion shared by native workspace and approved EDL.
/// No revision change here; caller validates the completed project transaction.
pub fn create_scene_asset(
    project: &crate::Project,
    asset_id: Uuid,
    name: &str,
    scene: Scene3D,
    created_at: u64,
) -> Result<crate::Project, String> {
    scene.validate()?;
    let name = trim_scene_name(name);
    if !valid_uuid(asset_id)
        || project.assets.iter().any(|a| a.id == asset_id)
        || scene_id_conflicts(project, asset_id)
        || !valid_name(name, 120)
    {
        return Err("Scene asset needs a unique UUID and name of 1–120 characters.".into());
    }
    let mut next = project.clone();
    next.schema_version = 7;
    next.assets.push(crate::media::Asset {
        id: asset_id,
        source_path: format!("scene3d:{asset_id}"),
        name: name.to_string(),
        size_bytes: 1,
        modified_ns: "0".into(),
        kind: "scene3d".into(),
        duration: Some(f64::from(scene.duration_frames) / f64::from(project.settings.fps)),
        width: Some(project.settings.width),
        height: Some(project.settings.height),
        fps: Some(f64::from(project.settings.fps)),
        video_stream: Some(0),
        audio_stream: None,
        video_codec: None,
        audio_codec: None,
        sample_rate: None,
        channels: None,
        created_at,
        bin: String::new(),
        scene3d: Some(scene),
    });
    next.assets.last().unwrap().validate()?;
    Ok(next)
}

/// Shared definition edit. Never silently shortens or mutates locked references.
pub fn update_scene_asset(
    project: &crate::Project,
    asset_id: Uuid,
    scene: Scene3D,
) -> Result<crate::Project, String> {
    scene.validate()?;
    let mut next = project.clone();
    let asset = next
        .assets
        .iter_mut()
        .find(|a| a.id == asset_id && a.kind == "scene3d")
        .ok_or("Scene3D asset not found")?;
    if asset.scene3d.as_ref() != Some(&scene)
        && project
            .tracks
            .iter()
            .any(|t| t.locked && t.clips.iter().any(|c| c.asset_id == asset_id))
    {
        return Err("Unlock all tracks using this Scene3D asset before editing it.".into());
    }
    asset.duration = Some(f64::from(scene.duration_frames) / f64::from(project.settings.fps));
    asset.scene3d = Some(scene);
    asset.validate()?;
    next.schema_version = 7;
    Ok(next)
}
