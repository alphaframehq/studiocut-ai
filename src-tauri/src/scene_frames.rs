//! Revision-bound private handoff for frames rendered by the live scene
//! engine. The renderer uploads one PNG at a time, in asset/source order.
//! Temporary files are never durable assets or user-visible imports.
use crate::{
    filtergraph::{self, ExportSettings},
    media::{ffmpeg_path, ffprobe_path},
    render::bounded_command,
    Project,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tempfile::TempDir;
use uuid::Uuid;

pub const MAX_SCENE_ASSETS: usize = 4;
pub const MAX_SCENE_FRAMES: u32 = 300;
pub const MAX_FRAME_PIXELS: u64 = 1920 * 1080;
const MAX_FRAME_BYTES: usize = 9 * 1024 * 1024;
const MAX_STAGED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ENCODED_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneAssetPlan {
    pub asset_id: Uuid,
    pub frame_count: u32,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFramePlan {
    pub token: Uuid,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub assets: Vec<SceneAssetPlan>,
}
fn active_assets(project: &Project) -> Vec<SceneAssetPlan> {
    project
        .assets
        .iter()
        .filter(|a| {
            a.kind == "scene3d"
                && project.tracks.iter().any(|t| {
                    t.kind == "video"
                        && filtergraph::enabled(t, &project.tracks)
                        && t.clips.iter().any(|c| c.asset_id == a.id)
                })
        })
        .filter_map(|a| {
            a.scene3d.as_ref().map(|s| SceneAssetPlan {
                asset_id: a.id,
                frame_count: s.duration_frames,
            })
        })
        .collect()
}
pub(crate) fn requirements(
    project: &Project,
    settings: &ExportSettings,
) -> Result<Vec<SceneAssetPlan>, String> {
    let assets = active_assets(project);
    if assets.is_empty() {
        return Ok(assets);
    }
    if settings.width() != project.settings.width
        || settings.height != project.settings.height
        || settings.fps != project.settings.fps
        || settings.fill != "fit"
        || settings.use_proxy
    {
        return Err("3D scenes currently require the exact project canvas and frame rate, Fit, and original media (proxy export off).".into());
    }
    if assets.len() > MAX_SCENE_ASSETS
        || assets.iter().any(|a| a.frame_count == 0)
        || assets.iter().map(|a| a.frame_count).sum::<u32>() > MAX_SCENE_FRAMES
        || u64::from(project.settings.width) * u64::from(project.settings.height) > MAX_FRAME_PIXELS
    {
        return Err("3D render budget exceeded: up to 4 scene assets, 300 total source frames and 2,073,600 pixels per frame.".into());
    }
    for track in project
        .tracks
        .iter()
        .filter(|t| t.kind == "video" && filtergraph::enabled(t, &project.tracks))
    {
        for clip in &track.clips {
            if assets.iter().any(|a| a.asset_id == clip.asset_id) && clip.speed() != 1.0 {
                return Err("3D scene clips currently require 1× playback speed; animate the source scene directly.".into());
            }
        }
    }
    Ok(assets)
}
#[derive(Default)]
pub struct SceneFrames {
    job: Mutex<Option<Staged>>,
}
struct Staged {
    project: Project,
    settings: Vec<u8>,
    plan: SceneFramePlan,
    directory: TempDir,
    asset_index: usize,
    next_frame: u32,
    bytes: u64,
    created: Instant,
}
pub struct SceneMaterialization {
    staged: Staged,
}
pub(crate) type SceneSources = BTreeMap<Uuid, PathBuf>;

impl SceneFrames {
    pub fn begin(
        &self,
        project: &Project,
        settings: &ExportSettings,
        root: &Path,
    ) -> Result<SceneFramePlan, String> {
        project.validate()?;
        settings.validate()?;
        let assets = requirements(project, settings)?;
        if assets.is_empty() {
            return Err("No enabled 3D scene clips need staging".into());
        }
        let mut job = self
            .job
            .lock()
            .map_err(|_| "Scene frame state unavailable")?;
        if job
            .as_ref()
            .is_some_and(|j| j.created.elapsed() < Duration::from_secs(1800))
        {
            return Err("A 3D frame session is already active; cancel it before retrying.".into());
        }
        *job = None;
        fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let directory = tempfile::Builder::new()
            .prefix("scene-render-")
            .tempdir_in(root)
            .map_err(|e| e.to_string())?;
        for asset in &assets {
            fs::create_dir(directory.path().join(asset.asset_id.to_string()))
                .map_err(|e| e.to_string())?;
        }
        let plan = SceneFramePlan {
            token: Uuid::new_v4(),
            width: project.settings.width,
            height: project.settings.height,
            fps: project.settings.fps,
            assets,
        };
        *job = Some(Staged {
            project: project.clone(),
            settings: serde_json::to_vec(settings).map_err(|e| e.to_string())?,
            plan: plan.clone(),
            directory,
            asset_index: 0,
            next_frame: 0,
            bytes: 0,
            created: Instant::now(),
        });
        Ok(plan)
    }
    pub fn push_frame(
        &self,
        project: &Project,
        token: Uuid,
        asset_id: Uuid,
        frame: u32,
        png_base64: &str,
    ) -> Result<(), String> {
        let mut slot = self
            .job
            .lock()
            .map_err(|_| "Scene frame state unavailable")?;
        if !slot.as_ref().is_some_and(|s| s.plan.token == token) {
            return Err("Unknown or consumed scene frame session".into());
        }
        let result = slot
            .as_mut()
            .unwrap()
            .push(project, asset_id, frame, png_base64);
        // Any failure to the current session invalidates its partial data;
        // a stale token cannot sabotage another active session.
        if result.is_err() {
            *slot = None;
        }
        result
    }
    pub fn take(
        &self,
        project: &Project,
        token: Uuid,
        settings: &ExportSettings,
    ) -> Result<SceneMaterialization, String> {
        let mut slot = self
            .job
            .lock()
            .map_err(|_| "Scene frame state unavailable")?;
        if !slot.as_ref().is_some_and(|s| s.plan.token == token) {
            return Err("Unknown or consumed scene frame session".into());
        }
        let staged = slot.take().unwrap();
        staged.check(project)?;
        if staged.settings != serde_json::to_vec(settings).map_err(|e| e.to_string())? {
            return Err("Export settings changed; regenerate scene frames".into());
        }
        if staged.asset_index != staged.plan.assets.len() {
            return Err("Scene frame batch is incomplete".into());
        }
        Ok(SceneMaterialization { staged })
    }
    pub fn cancel(&self, token: Uuid) -> Result<(), String> {
        let mut slot = self
            .job
            .lock()
            .map_err(|_| "Scene frame state unavailable")?;
        if !slot.as_ref().is_some_and(|s| s.plan.token == token) {
            return Err("Unknown or consumed scene frame session".into());
        }
        *slot = None;
        Ok(())
    }
}
impl Staged {
    fn check(&self, project: &Project) -> Result<(), String> {
        if self.created.elapsed() >= Duration::from_secs(1800) || self.project != *project {
            return Err("Scene frame session expired or project changed; regenerate frames".into());
        }
        Ok(())
    }
    fn push(
        &mut self,
        project: &Project,
        asset_id: Uuid,
        frame: u32,
        png_base64: &str,
    ) -> Result<(), String> {
        self.check(project)?;
        let asset = self
            .plan
            .assets
            .get(self.asset_index)
            .ok_or("Scene frame batch already complete")?;
        if asset.asset_id != asset_id || self.next_frame != frame {
            return Err("Scene frame submission out of order or replayed".into());
        }
        if png_base64.len() > MAX_FRAME_BYTES.div_ceil(3) * 4 {
            return Err("Scene PNG frame exceeds size limit".into());
        }
        let png = STANDARD
            .decode(png_base64)
            .map_err(|_| "Invalid scene PNG base64")?;
        if png.len() > MAX_FRAME_BYTES || self.bytes + png.len() as u64 > MAX_STAGED_BYTES {
            return Err("Scene PNG staging budget exceeded".into());
        }
        let opaque = project
            .assets
            .iter()
            .find(|a| a.id == asset_id)
            .and_then(|a| a.scene3d.as_ref())
            .is_some_and(|s| s.background.is_some());
        validate_png(&png, self.plan.width, self.plan.height, opaque)?;
        let path = self
            .directory
            .path()
            .join(asset_id.to_string())
            .join(format!("{frame:06}.png"));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        file.write_all(&png).map_err(|e| e.to_string())?;
        self.bytes += png.len() as u64;
        self.next_frame += 1;
        if self.next_frame == asset.frame_count {
            self.asset_index += 1;
            self.next_frame = 0;
        }
        Ok(())
    }
}
/// No arbitrary filenames, multi-frame PNG, unexpected bit depth, oversized
/// dimensions or missing/trailing chunks. FFmpeg validates compressed data
/// during lossless materialization; its exact output frame count is probed.
fn validate_png(png: &[u8], width: u32, height: u32, opaque: bool) -> Result<(), String> {
    if png.len() < 45 || &png[..8] != b"\x89PNG\r\n\x1a\n" || &png[8..16] != b"\0\0\0\x0dIHDR" {
        return Err("Scene frame must be a PNG".into());
    }
    let be = |s: &[u8]| u32::from_be_bytes(s.try_into().unwrap());
    if be(&png[16..20]) != width
        || be(&png[20..24]) != height
        || png[24] != 8
        || !(png[25] == 6 || (opaque && png[25] == 2))
        || png[26..29] != [0, 0, 0]
    {
        return Err("Scene PNG must match canvas dimensions and use non-interlaced RGBA8 (RGB8 only for opaque scenes)".into());
    }
    let mut at = 8usize;
    let mut idat = false;
    while at + 12 <= png.len() {
        let len = be(&png[at..at + 4]) as usize;
        let next = at
            .checked_add(12)
            .and_then(|n| n.checked_add(len))
            .ok_or("PNG chunk overflow")?;
        if next > png.len() {
            break;
        }
        let kind = &png[at + 4..at + 8];
        if kind == b"acTL"
            || kind == b"fcTL"
            || kind == b"fdAT"
            || kind == b"tRNS"
            || (kind == b"IHDR" && at != 8)
        {
            return Err("Animated or repeated PNG chunks are not supported".into());
        }
        if kind == b"IDAT" {
            idat = true;
        }
        if kind == b"IEND" && len == 0 && idat && next == png.len() {
            return Ok(());
        }
        at = next;
    }
    Err("Malformed or incomplete scene PNG chunks".into())
}
impl SceneMaterialization {
    pub(crate) fn verify(
        &self,
        project: &Project,
        settings: &ExportSettings,
    ) -> Result<(), String> {
        self.staged.check(project)?;
        if self.staged.settings != serde_json::to_vec(settings).map_err(|e| e.to_string())?
            || self.staged.plan.assets != requirements(project, settings)?
        {
            return Err("Scene render lease does not match current project or settings".into());
        }
        Ok(())
    }
    pub(crate) fn encode(
        &self,
        cancel: &AtomicBool,
        mut on_asset: impl FnMut(usize, usize),
    ) -> Result<SceneSources, String> {
        let mut sources = BTreeMap::new();
        let mut bytes = 0u64;
        for (i, asset) in self.staged.plan.assets.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                return Err("3D rendering cancelled".into());
            }
            on_asset(i + 1, self.staged.plan.assets.len());
            let dir = self
                .staged
                .directory
                .path()
                .join(asset.asset_id.to_string());
            let output = dir.join("frames.nut");
            let remaining = MAX_ENCODED_BYTES.saturating_sub(bytes);
            if remaining < 1024 * 1024 {
                return Err("3D lossless cache budget exceeded".into());
            }
            let mut cmd = Command::new(ffmpeg_path());
            cmd.current_dir(&dir)
                .args([
                    "-v",
                    "error",
                    "-nostdin",
                    "-n",
                    "-xerror",
                    "-framerate",
                    &self.staged.plan.fps.to_string(),
                    "-start_number",
                    "0",
                    "-i",
                    "%06d.png",
                    "-map",
                    "0:v:0",
                    "-frames:v",
                    &asset.frame_count.to_string(),
                    "-an",
                    "-c:v",
                    "ffv1",
                    "-level",
                    "3",
                    "-g",
                    "1",
                    "-threads",
                    "2",
                    "-pix_fmt",
                    "bgra",
                    "-fs",
                    &remaining.to_string(),
                ])
                .arg(&output);
            bounded_command(cmd, cancel, Duration::from_secs(600), 32768)?;
            bytes = bytes
                .checked_add(fs::metadata(&output).map_err(|e| e.to_string())?.len())
                .ok_or("3D cache size overflow")?;
            if bytes > MAX_ENCODED_BYTES {
                return Err("3D lossless cache budget exceeded".into());
            }
            let mut probe = Command::new(ffprobe_path());
            probe
                .args([
                    "-v",
                    "error",
                    "-count_packets",
                    "-show_streams",
                    "-of",
                    "json",
                ])
                .arg(&output);
            let value: serde_json::Value = serde_json::from_slice(&bounded_command(
                probe,
                cancel,
                Duration::from_secs(60),
                262144,
            )?)
            .map_err(|e| e.to_string())?;
            let streams = value["streams"]
                .as_array()
                .ok_or("3D scene probe missing streams")?;
            if streams.len() != 1 {
                return Err("3D scene cache must contain exactly one picture stream".into());
            }
            let stream = &streams[0];
            if stream["codec_name"] != "ffv1"
                || stream["pix_fmt"] != "bgra"
                || stream["width"] != self.staged.plan.width
                || stream["height"] != self.staged.plan.height
                || stream["r_frame_rate"] != format!("{}/1", self.staged.plan.fps)
                || stream["nb_read_packets"]
                    .as_str()
                    .and_then(|n| n.parse::<u32>().ok())
                    != Some(asset.frame_count)
            {
                return Err("3D scene cache failed exact alpha, dimensions, frame rate or frame count validation".into());
            }
            // Retain only the verified lossless stream. The temp directory
            // remains owned by the materialization through final export.
            for frame in 0..asset.frame_count {
                fs::remove_file(dir.join(format!("{frame:06}.png"))).map_err(|e| e.to_string())?;
            }
            sources.insert(asset.asset_id, output);
        }
        Ok(sources)
    }
}
