pub mod agents;
pub mod ai_gaps;
pub mod analysis;
pub mod api_connections;
pub mod credentials;
pub mod crew_flow;
pub mod director;
pub mod edl;
pub mod face;
pub mod filtergraph;
pub mod finishing;
pub mod license;
pub mod mcp;
pub mod media;
pub mod progress_channel;
pub mod project_file;
pub mod proxy;
pub mod render;
pub mod render_settings;
pub mod scene3d;
pub mod scene_frames;
pub mod scopes;
pub mod thumbnail;
pub mod timeline;
pub mod transcription;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const MAX_PROJECT_BYTES: u64 = 4_194_304;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub audio_sample_rate: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Marker {
    pub id: Uuid,
    pub frame: u32,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Project {
    pub schema_version: u32,
    pub id: Uuid,
    pub name: String,
    pub revision: u64,
    pub created_at: u64,
    pub settings: Settings,
    pub assets: Vec<media::Asset>,
    pub tracks: Vec<timeline::Track>,
    /// Timeline markers. Optional so v1–v6 files load with an empty list.
    #[serde(default)]
    pub markers: Vec<Marker>,
    #[serde(
        default,
        skip_serializing_if = "render_settings::RenderSettings::is_empty"
    )]
    pub render_settings: render_settings::RenderSettings,
}

impl Project {
    pub fn validate(&self) -> Result<(), String> {
        if ![1, 2, 3, 4, 5, 6, 7].contains(&self.schema_version)
            || self.revision > 9_007_199_254_740_991
            || (self.schema_version == 1 && (self.revision != 0 || !self.assets.is_empty()))
        {
            return Err("Unsupported project version or revision".into());
        }
        if self.id.get_version_num() != 4 || self.created_at > 9_007_199_254_740_991 {
            return Err("Invalid project identity or creation date".into());
        }
        if self.name.trim().is_empty() || self.name.encode_utf16().count() > 120 {
            return Err("Project name must be 1–120 characters".into());
        }
        let s = &self.settings;
        if !(16..=8192).contains(&s.width)
            || !(16..=8192).contains(&s.height)
            || ![24, 25, 30, 50, 60].contains(&s.fps)
            || s.audio_sample_rate != 48000
        {
            return Err("Unsupported project settings".into());
        }
        timeline::validate(self)?;
        let mut ids = std::collections::HashSet::new();
        for asset in &self.assets {
            asset.validate()?;
            if let Some(scene) = &asset.scene3d {
                if scene3d::scene_id_conflicts(self, asset.id) {
                    return Err(
                        "Scene3D asset ID collides with an existing project identity.".into(),
                    );
                }
                if self.schema_version < 7
                    || asset.width != Some(s.width)
                    || asset.height != Some(s.height)
                    || asset.fps != Some(f64::from(s.fps))
                    || asset.duration.is_none_or(|d| {
                        (d - f64::from(scene.duration_frames) / f64::from(s.fps)).abs() > 1e-9
                    })
                {
                    return Err(
                        "Scene3D metadata must match the v7 project canvas and frame rate".into(),
                    );
                }
            }
            if !ids.insert(asset.id) {
                return Err("Duplicate project asset".into());
            }
        }
        if self.markers.len() > 200 {
            return Err("Maximum 200 timeline markers".into());
        }
        let mut marker_ids = std::collections::HashSet::new();
        let max_frame = 21600 * 60;
        for marker in &self.markers {
            if marker.id.get_version_num() != 4
                || !marker_ids.insert(marker.id)
                || marker.frame > max_frame
                || marker.label.trim().is_empty()
                || marker.label.encode_utf16().count() > 80
            {
                return Err("Invalid timeline marker".into());
            }
        }
        self.render_settings.validate_for_project(self)?;
        Ok(())
    }
}

pub fn create_project(name: String, width: u32, height: u32, fps: u32) -> Result<Project, String> {
    let project = Project {
        schema_version: 1,
        id: Uuid::new_v4(),
        name: name.trim().to_owned(),
        revision: 0,
        created_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64,
        settings: Settings {
            width,
            height,
            fps,
            audio_sample_rate: 48000,
        },
        assets: vec![],
        tracks: vec![],
        markers: vec![],
        render_settings: Default::default(),
    };
    project.validate()?;
    Ok(project)
}

pub fn load_project(path: &Path) -> Result<Project, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(MAX_PROJECT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_PROJECT_BYTES {
        return Err("Project file exceeds 4 MiB".into());
    }
    let project: Project =
        serde_json::from_slice(&bytes).map_err(|e| format!("Invalid project: {e}"))?;
    project.validate()?;
    Ok(project)
}

/// Legacy sibling recovery naming (not used for new native saves): `My Cut.studiocut` ->
/// `My Cut.autosave.studiocut`. Same extension, so it stays a valid
/// project file that `load_project` can read back.
pub fn autosave_path(path: &Path) -> PathBuf {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("project");
    path.with_file_name(format!("{stem}.autosave.studiocut"))
}

pub fn save_project(project: &Project, path: &Path) -> Result<(), String> {
    project.validate()?;
    if path.extension().and_then(|s| s.to_str()) != Some("studiocut") {
        return Err("Use the .studiocut extension. Media files cannot be overwritten.".into());
    }
    if path
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err("Refusing to overwrite a symbolic link".into());
    }
    if path.exists() {
        load_project(path)
            .map_err(|_| "Refusing to overwrite a file that is not a valid StudioCut project")?;
    }
    let bytes = serde_json::to_vec_pretty(project).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_PROJECT_BYTES {
        return Err("Project file exceeds 4 MiB".into());
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temporary.write_all(&bytes).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    // Close the temporary file before the move: on Windows an open handle
    // blocks the replace (`MoveFileEx` fails with "Access is denied"), while
    // Unix renames open files without complaint.
    temporary
        .into_temp_path()
        .persist(path)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Set the timeline markers, bumping the revision. Pure logic extracted
/// from the `set_markers` Tauri command; the command only owns the
/// workspace lock.
pub fn set_markers(project: &Project, markers: Vec<Marker>) -> Result<Project, String> {
    let mut next = project.clone();
    next.markers = markers;
    next.revision = next.revision.checked_add(1).ok_or("Revision overflow")?;
    next.validate()?;
    Ok(next)
}

/// Rename one media asset. Pure logic extracted from the `rename_asset`
/// Tauri command; the command only owns the workspace lock.
pub fn rename_asset(project: &Project, asset_id: Uuid, name: String) -> Result<Project, String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.encode_utf16().count() > 120 || name.contains('\0') {
        return Err("Asset name must be 1–120 characters".into());
    }
    let mut next = project.clone();
    let asset = next
        .assets
        .iter_mut()
        .find(|a| a.id == asset_id)
        .ok_or("Media not found")?;
    asset.name = name;
    next.revision = next.revision.checked_add(1).ok_or("Revision overflow")?;
    next.validate()?;
    Ok(next)
}

/// Remove one media asset, refusing while any clip still references it.
/// Pure logic extracted from the `remove_asset` Tauri command.
pub fn remove_asset(project: &Project, asset_id: Uuid) -> Result<Project, String> {
    if project
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .any(|c| c.asset_id == asset_id)
    {
        return Err("Remove the clips that use this media first".into());
    }
    let mut next = project.clone();
    let before = next.assets.len();
    next.assets.retain(|a| a.id != asset_id);
    if next.assets.len() == before {
        return Err("Media not found".into());
    }
    next.revision = next.revision.checked_add(1).ok_or("Revision overflow")?;
    next.validate()?;
    Ok(next)
}

/// Swap an asset for a freshly probed one, keeping the original id (clips
/// reference it) and import time. Pure logic extracted from the
/// `relink_asset` Tauri command; the command owns the `import_media` call.
pub fn relink_asset(
    project: &Project,
    asset_id: Uuid,
    probed: media::Asset,
) -> Result<Project, String> {
    let mut next = project.clone();
    let asset = next
        .assets
        .iter_mut()
        .find(|a| a.id == asset_id)
        .ok_or("Media not found")?;
    if asset.kind == "scene3d" || probed.kind == "scene3d" {
        return Err(
            "Scene3D is an embedded procedural source; edit its scene, not a file relink.".into(),
        );
    }
    // Keep the original id (clips reference it) and import time; take
    // everything else from the fresh probe.
    let old_id = asset.id;
    let old_created = asset.created_at;
    *asset = probed;
    asset.id = old_id;
    asset.created_at = old_created;
    next.revision = next.revision.checked_add(1).ok_or("Revision overflow")?;
    next.validate()?;
    Ok(next)
}

/// Ids of assets whose source file no longer verifies (moved, renamed,
/// or changed on disk). Pure logic extracted from the `media_missing`
/// Tauri command.
pub fn missing_assets(project: &Project) -> Vec<Uuid> {
    let mut missing = vec![];
    for asset in &project.assets {
        if asset.kind != "scene3d" && media::verified_source(asset).is_err() {
            missing.push(asset.id);
        }
    }
    missing
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn autosave_path_is_a_valid_sibling_project_name() {
        let path = autosave_path(Path::new("/tmp/My Cut.studiocut"));
        assert_eq!(path, Path::new("/tmp/My Cut.autosave.studiocut"));
        assert_eq!(path.extension().and_then(|s| s.to_str()), Some("studiocut"));
    }
}
