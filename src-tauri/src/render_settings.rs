//! Portable editorial decisions, independent of device preferences and credentials.
use crate::{
    ai_gaps::ReframeKeyframe,
    filtergraph::{ExportSettings, FaceTrackKeyframe},
    timeline::Clip,
    Project,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderSettings {
    #[serde(default)]
    pub track_gains: BTreeMap<Uuid, f64>,
    #[serde(default)]
    pub face_tracks: BTreeMap<Uuid, FaceTrack>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FaceTrack {
    pub target: String,
    pub asset_id: Uuid,
    pub source_path: String,
    pub source_modified_ns: String,
    pub source_size_bytes: u64,
    pub source_in: u32,
    pub duration: u32,
    pub speed: f64,
    pub keyframes: Vec<ReframeKeyframe>,
}

impl FaceTrack {
    pub fn matches(&self, project: &Project, clip: &Clip) -> bool {
        clip.asset_id == self.asset_id
            && clip.source_in == self.source_in
            && clip.duration == self.duration
            && clip.speed() == self.speed
            && !crate::media::is_scene_source_path(&self.source_path)
            && project.assets.iter().any(|asset| {
                !asset.is_scene_source()
                    && asset.id == self.asset_id
                    && asset.source_path == self.source_path
                    && asset.modified_ns == self.source_modified_ns
                    && asset.size_bytes == self.source_size_bytes
            })
    }
    fn validate(&self, fps: u32) -> bool {
        ["9:16", "1:1"].contains(&self.target.as_str())
            && self.asset_id.get_version_num() == 4
            && !self.source_path.is_empty()
            && !self.source_path.contains('\0')
            && !crate::media::is_scene_source_path(&self.source_path)
            && self.source_modified_ns.parse::<u128>().is_ok()
            && self.source_size_bytes > 0
            && self.source_size_bytes <= 9_007_199_254_740_991
            && self.duration > 0
            && self.duration <= 21600 * fps
            && self.source_in <= 21600 * fps
            && self.speed.is_finite()
            && (0.25..=4.0).contains(&self.speed)
            && !self.keyframes.is_empty()
            && self.keyframes.len() <= 256
            && self.keyframes.iter().all(|k| {
                k.t_seconds.is_finite()
                    && k.t_seconds >= 0.0
                    && k.t_seconds <= f64::from(self.duration) / f64::from(fps) + 0.001
                    && k.focus_x.is_finite()
                    && (0.0..=1.0).contains(&k.focus_x)
                    && k.focus_y.is_finite()
                    && (0.0..=1.0).contains(&k.focus_y)
            })
            && self
                .keyframes
                .windows(2)
                .all(|w| w[0].t_seconds < w[1].t_seconds)
    }
}

impl RenderSettings {
    pub fn is_empty(&self) -> bool {
        self.track_gains.is_empty() && self.face_tracks.is_empty()
    }
    pub fn validate(&self, fps: u32) -> Result<(), String> {
        if self.track_gains.len() > 32
            || self.face_tracks.len() > 2000
            || self.track_gains.iter().any(|(id, gain)| {
                id.get_version_num() != 4 || !gain.is_finite() || !(-60.0..=12.0).contains(gain)
            })
            || self
                .face_tracks
                .iter()
                .any(|(id, plan)| id.get_version_num() != 4 || !plan.validate(fps))
        {
            return Err("Invalid project mixer or face-tracking decisions".into());
        }
        Ok(())
    }

    /// Loaded and new project records cannot target a procedural source,
    /// even if the supplied fingerprint is disguised as file metadata.
    /// Orphaned file-media decisions remain valid/inert as before.
    pub fn validate_for_project(&self, project: &Project) -> Result<(), String> {
        if self
            .face_tracks
            .values()
            .any(|plan| crate::media::is_scene_source_path(&plan.source_path))
        {
            return Err("Face tracking is unavailable for embedded Scene3D sources.".into());
        }
        self.validate(project.settings.fps)?;
        let scene_ids: std::collections::HashSet<_> = project
            .assets
            .iter()
            .filter(|asset| asset.is_scene_source())
            .map(|asset| asset.id)
            .collect();
        let scene_clip_ids: std::collections::HashSet<_> = project
            .tracks
            .iter()
            .flat_map(|track| &track.clips)
            .filter(|clip| scene_ids.contains(&clip.asset_id))
            .map(|clip| clip.id)
            .collect();
        if self.face_tracks.iter().any(|(clip_id, plan)| {
            scene_ids.contains(&plan.asset_id) || scene_clip_ids.contains(clip_id)
        }) {
            return Err("Face tracking is unavailable for embedded Scene3D sources.".into());
        }
        Ok(())
    }

    /// New decisions must refer to the current unlocked clip/track. Older
    /// entries may be orphaned after an edit; they remain inert and restore
    /// safely on undo only if the original source timing and fingerprint match.
    pub fn validate_change(&self, project: &Project) -> Result<(), String> {
        self.validate_for_project(project)?;
        let previous = &project.render_settings;
        for (id, gain) in &self.track_gains {
            if previous.track_gains.get(id) != Some(gain)
                && !project
                    .tracks
                    .iter()
                    .any(|t| t.id == *id && t.kind == "audio" && !t.locked)
            {
                return Err("Choose an unlocked audio track".into());
            }
        }
        for id in previous.track_gains.keys() {
            if !self.track_gains.contains_key(id)
                && project.tracks.iter().any(|t| t.id == *id && t.locked)
            {
                return Err("Unlock the audio track before resetting gain".into());
            }
        }
        for (id, plan) in &self.face_tracks {
            if previous.face_tracks.get(id) != Some(plan)
                && !project.tracks.iter().any(|t| {
                    t.kind == "video"
                        && !t.locked
                        && t.clips
                            .iter()
                            .any(|c| c.id == *id && plan.speed == 1.0 && plan.matches(project, c))
                })
            {
                return Err("Face tracking requires an unchanged, unlocked picture clip".into());
            }
        }
        for id in previous.face_tracks.keys() {
            if !self.face_tracks.contains_key(id)
                && project
                    .tracks
                    .iter()
                    .any(|t| t.locked && t.clips.iter().any(|c| c.id == *id))
            {
                return Err("Unlock the picture track before resetting face tracking".into());
            }
        }
        Ok(())
    }

    /// Freeze render inputs from the authoritative native project snapshot.
    /// The WebView cannot substitute a different gain or stale reframe map.
    pub fn apply_to_export(&self, project: &Project, settings: &mut ExportSettings) {
        settings.track_gains = project
            .tracks
            .iter()
            .filter(|t| t.kind == "audio")
            .filter_map(|t| {
                self.track_gains
                    .get(&t.id)
                    .map(|gain| (t.id.to_string(), *gain))
            })
            .collect();
        settings.face_tracks.clear();
        let target = match (settings.fill.as_str(), settings.aspect.as_str()) {
            ("cover", "vertical") => "9:16",
            ("cover", "square") => "1:1",
            _ => return,
        };
        for track in project.tracks.iter().filter(|t| t.kind == "video") {
            for clip in &track.clips {
                if let Some(plan) = self
                    .face_tracks
                    .get(&clip.id)
                    .filter(|p| p.target == target && p.matches(project, clip))
                {
                    settings.face_tracks.insert(
                        clip.id.to_string(),
                        plan.keyframes
                            .iter()
                            .map(|k| FaceTrackKeyframe {
                                t_seconds: k.t_seconds,
                                focus_x: k.focus_x,
                                focus_y: k.focus_y,
                            })
                            .collect(),
                    );
                }
            }
        }
    }
}
