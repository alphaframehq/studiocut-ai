use crate::{
    filtergraph::{self, ExportSettings},
    media::{ffmpeg_path, ffprobe_path},
    Project,
};
use serde::Serialize;
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;
mod segments;

/// On the private export snapshot only. Keep the original clip layout so
/// stem zero, gaps and end time match the picture even for sparse dialogue.
pub fn isolate_stem(project: &mut Project, track_id: Uuid) -> Result<(), String> {
    project.validate()?;
    if !project.tracks.iter().any(|t| {
        t.id == track_id
            && t.kind == "audio"
            && !t.clips.is_empty()
            && filtergraph::enabled(t, &project.tracks)
    }) {
        return Err("Choose an enabled audio track with clips".into());
    }
    for track in &mut project.tracks {
        track.muted = track.id != track_id;
        track.solo = false;
    }
    Ok(())
}

fn stem_clips(project: &Project) -> Result<std::collections::HashSet<Uuid>, String> {
    let mut enabled = project
        .tracks
        .iter()
        .filter(|t| !t.clips.is_empty() && filtergraph::enabled(t, &project.tracks));
    let track = enabled.next().ok_or("The stem has no audio")?;
    if enabled.next().is_some() || track.kind != "audio" || track.clips.len() > segments::LIMIT {
        return Err("Select one audio track with up to 128 clips for WAV delivery".into());
    }
    if track.clips.iter().any(|c| {
        c.effects
            .as_ref()
            .and_then(|e| e.finishing.as_ref())
            .is_some_and(|f| f.auto_duck)
    }) {
        return Err(
            "A solo stem cannot preserve sidechain ducking. Use explicit gain automation first."
                .into(),
        );
    }
    Ok(track.clips.iter().map(|c| c.id).collect())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u32,
    pub id: Uuid,
    pub sequence: u64,
    pub timestamp: u64,
    pub state: String,
    pub progress: f64,
    pub encoder: Option<String>,
    pub disclosure: String,
    pub output: String,
    pub error: Option<String>,
}
impl Snapshot {
    fn active(&self) -> bool {
        ["probing", "rendering", "validating"].contains(&self.state.as_str())
    }
}
struct Job {
    snapshot: Snapshot,
    cancel: Arc<AtomicBool>,
    channel: crate::progress_channel::ProgressChannel,
}
#[derive(Clone, Default)]
pub struct ExportManager {
    job: Arc<Mutex<Option<Job>>>,
    readers: Arc<crate::progress_channel::ReaderLimit>,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Parse the major version from `ffmpeg -version` output, e.g.
/// `ffmpeg version 9.1 ...` -> `Some(9)`. Git master builds report
/// `ffmpeg version N-...`, which carries no release number -> `None`.
fn parse_ffmpeg_major_version(banner: &str) -> Option<u32> {
    let version = banner.split("version ").nth(1)?;
    let digits: String = version.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

/// Whether the FFmpeg binary understands the generic read-from-file
/// option syntax `-/filter_complex <file>`.
/// FFmpeg 9.0 removed `-filter_complex_script` (and `-filter_script`);
/// the `-/` syntax that replaces it was added in FFmpeg 7.1. The
/// bundled sidecars are FFmpeg 9+, but a system FFmpeg can be older,
/// so the flag is picked from the detected major version. A git master
/// build (`N-...`) is newer than any release, and an unparseable banner
/// or a failed probe is treated as current: every bundled build is
/// FFmpeg 9+.
fn ffmpeg_supports_slash_file_option() -> bool {
    let mut command = Command::new(ffmpeg_path());
    command.args(["-hide_banner", "-version"]);
    let cancel = AtomicBool::new(false);
    match bounded_command(command, &cancel, Duration::from_secs(10), 65536) {
        Ok(bytes) => match parse_ffmpeg_major_version(&String::from_utf8_lossy(&bytes)) {
            Some(major) => major >= 7,
            None => true,
        },
        Err(_) => true,
    }
}

/// The two arguments that hand the compiled filtergraph file to FFmpeg,
/// chosen for the FFmpeg version in use. The file contents are identical
/// either way; only the flag differs.
fn filter_complex_file_args() -> [&'static str; 2] {
    if ffmpeg_supports_slash_file_option() {
        ["-/filter_complex", "graph.txt"]
    } else {
        ["-filter_complex_script", "graph.txt"]
    }
}
impl ExportManager {
    pub fn start(
        &self,
        project: Project,
        output: PathBuf,
        settings: ExportSettings,
    ) -> Result<Snapshot, String> {
        self.start_with_media_root(project, output, settings, None)
    }

    /// Start an export, resolving proxy sources against `media_root`
    /// when `settings.use_proxy` is set. Callers that pass `None` get
    /// the original-only behaviour; a proxy request without a media
    /// root is rejected rather than silently exporting originals.
    pub fn start_with_media_root(
        &self,
        project: Project,
        output: PathBuf,
        settings: ExportSettings,
        media_root: Option<PathBuf>,
    ) -> Result<Snapshot, String> {
        self.start_with_scene_sources(project, output, settings, media_root, None)
    }

    /// Consume a private frame lease created by the live scene renderer;
    /// the job owns its temporary files until completion/failure/cancel.
    pub fn start_with_scene_sources(
        &self,
        project: Project,
        output: PathBuf,
        settings: ExportSettings,
        media_root: Option<PathBuf>,
        scenes: Option<crate::scene_frames::SceneMaterialization>,
    ) -> Result<Snapshot, String> {
        project.validate()?;
        settings.validate()?;
        if settings.is_stem() {
            stem_clips(&project)?;
        }
        let expected_scenes = crate::scene_frames::requirements(&project, &settings)?;
        match &scenes {
            Some(lease) if !expected_scenes.is_empty() => lease.verify(&project, &settings)?,
            None if expected_scenes.is_empty() => {}
            _ => return Err("Active 3D scenes require a matching live scene frame lease".into()),
        }
        if settings.use_proxy && media_root.is_none() {
            return Err("Proxy export needs the media cache location".into());
        }
        if !output.is_absolute()
            || output.extension().and_then(|s| s.to_str()) != Some(settings.container.as_str())
        {
            return Err("Use an absolute output path with the selected container extension".into());
        }
        let parent = output.parent().ok_or("Output directory missing")?;
        if !parent.is_dir() || output.exists() || fs::symlink_metadata(&output).is_ok() {
            return Err(
                "Output must be a new file in an existing directory; overwrite is disabled".into(),
            );
        }
        if project.tracks.iter().all(|t| t.clips.is_empty()) {
            return Err("Add clips before exporting".into());
        }
        segments::plan(&project, settings.fps)?;
        let mut guard = self.job.lock().map_err(|e| e.to_string())?;
        if guard.as_ref().is_some_and(|j| j.snapshot.active()) {
            return Err("An export is already running".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let snapshot = Snapshot {
            version: 1,
            id: Uuid::new_v4(),
            sequence: 1,
            timestamp: now(),
            state: "probing".into(),
            progress: 0.0,
            encoder: None,
            disclosure: "Testing encoder availability; CPU fallback will be reported here.".into(),
            output: output.to_string_lossy().into_owned(),
            error: None,
        };
        *guard = Some(Job {
            snapshot: snapshot.clone(),
            cancel: cancel.clone(),
            channel: crate::progress_channel::ProgressChannel::new(snapshot.clone()),
        });
        let manager = self.clone();
        let id = snapshot.id;
        thread::spawn(move || {
            let result = manager.run(
                id,
                &project,
                &output,
                &settings,
                media_root.as_deref(),
                scenes.as_ref(),
                &cancel,
            );
            if let Err(error) = result {
                manager.update(id, |s| {
                    s.state = if cancel.load(Ordering::SeqCst) {
                        "cancelled"
                    } else {
                        "failed"
                    }
                    .into();
                    s.error = Some(error);
                });
            }
        });
        Ok(snapshot)
    }
    pub fn status(&self, id: Option<Uuid>, after: Option<u64>) -> Result<Option<Snapshot>, String> {
        let guard = self.job.lock().map_err(|e| e.to_string())?;
        let Some(job) = guard.as_ref() else {
            return Ok(None);
        };
        if id.is_some_and(|id| id != job.snapshot.id) {
            return Err("Export job is no longer retained".into());
        }
        if after.is_some_and(|n| n > job.snapshot.sequence) {
            return Err("Invalid future export sequence".into());
        }
        Ok(Some(job.snapshot.clone()))
    }
    pub fn progress(
        &self,
        id: Option<Uuid>,
        after: Option<u64>,
    ) -> Result<Option<crate::progress_channel::ProgressBatch>, String> {
        let _permit = self.readers.acquire()?;
        let guard = self.job.lock().map_err(|e| e.to_string())?;
        let Some(job) = guard.as_ref() else {
            return Ok(None);
        };
        let cursor = if id == Some(job.snapshot.id) {
            after
        } else {
            None
        };
        job.channel.replay(cursor).map(Some)
    }
    pub fn cancel(&self, id: Uuid) -> Result<Snapshot, String> {
        let mut guard = self.job.lock().map_err(|e| e.to_string())?;
        let job = guard
            .as_mut()
            .filter(|j| j.snapshot.id == id)
            .ok_or("Export job not found")?;
        if job.snapshot.active() {
            job.cancel.store(true, Ordering::SeqCst);
        }
        Ok(job.snapshot.clone())
    }
    fn update(&self, id: Uuid, change: impl FnOnce(&mut Snapshot)) {
        if let Ok(mut guard) = self.job.lock() {
            if let Some(job) = guard.as_mut().filter(|j| j.snapshot.id == id) {
                let before = job.snapshot.clone();
                change(&mut job.snapshot);
                // Publish only when the visible content changed. The
                // progress reader reports the same out_time_us on every
                // stats tick while FFmpeg is stalled, so publishing every
                // report floods the replay buffer with identical
                // snapshots: on a loaded machine a short export takes
                // tens of seconds, which is hundreds of ticks, and the
                // buffer evicts the history a reconnecting reader needs
                // (its replay then resets instead of replaying the gap).
                // Content-identical snapshots carry no information, so
                // they are dropped here; every state transition and
                // every real progress advance still publishes, and the
                // sequence stays contiguous because it only advances on
                // a publish.
                if job.snapshot.state == before.state
                    && job.snapshot.progress == before.progress
                    && job.snapshot.encoder == before.encoder
                    && job.snapshot.disclosure == before.disclosure
                    && job.snapshot.output == before.output
                    && job.snapshot.error == before.error
                {
                    return;
                }
                job.snapshot.sequence += 1;
                job.snapshot.timestamp = now();
                job.channel.publish(job.snapshot.clone());
            }
        }
    }
    fn run(
        &self,
        id: Uuid,
        project: &Project,
        output: &Path,
        settings: &ExportSettings,
        media_root: Option<&Path>,
        scenes: Option<&crate::scene_frames::SceneMaterialization>,
        cancel: &AtomicBool,
    ) -> Result<(), String> {
        let directory = tempfile::Builder::new()
            .prefix(".studiocut-export-")
            .tempdir_in(output.parent().ok_or("Missing output parent")?)
            .map_err(|e| e.to_string())?;
        let root = directory.path();
        for asset in project.assets.iter().filter(|a| {
            project.tracks.iter().any(|t| {
                t.kind != "caption"
                    && filtergraph::enabled(t, &project.tracks)
                    && t.clips.iter().any(|c| c.asset_id == a.id)
            })
        }) {
            if asset.kind != "scene3d" {
                crate::media::verified_source(asset)?;
            }
        }
        let plan = segments::plan(project, settings.fps)?;
        let ranges = &plan.ranges;
        let duration =
            ranges.last().ok_or("Empty render plan")?.end as f64 / project.settings.fps as f64;
        let segmented = ranges.len() > 1;
        // Probe before spending time/disk on segment intermediates. A master
        // request is a codec contract, never a request for hardware fallback.
        let encoder = if settings.is_stem() {
            "pcm_f32le".to_owned()
        } else if settings.is_master() {
            self.update(id, |s| {
                s.disclosure =
                    "Probing ProRes 422 Standard and 24-bit PCM in MOV at the selected canvas."
                        .into()
            });
            probe_master(root, settings, cancel)?;
            "prores_ks".to_owned()
        } else {
            let candidates: Vec<&str> = if settings.encoder == "auto" {
                vec![
                    "h264_nvenc",
                    "hevc_videotoolbox",
                    "h264_amf",
                    "h264_qsv",
                    "libx264",
                ]
            } else if settings.encoder == "libx264" {
                vec!["libx264"]
            } else {
                vec![settings.encoder.as_str(), "libx264"]
            };
            let mut selected = None;
            for candidate in candidates {
                if cancel.load(Ordering::SeqCst) {
                    return Err("Export cancelled".into());
                }
                let mut command = Command::new(ffmpeg_path());
                command.current_dir(root).args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-nostdin",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=black:s=1920x1080:r=30",
                    "-frames:v",
                    "1",
                    "-an",
                    "-c:v",
                    candidate,
                    "-threads",
                    "2",
                    "-pix_fmt",
                    "yuv420p",
                    "-f",
                    "null",
                    "-",
                ]);
                if bounded_command(command, cancel, Duration::from_secs(15), 32768).is_ok() {
                    selected = Some(candidate.to_string());
                    break;
                }
            }
            selected.ok_or(
                "No working encoder, including libx264. Install a compatible FFmpeg build.",
            )?
        };
        let scene_sources = if let Some(lease) = scenes {
            lease.encode(cancel,|number,total|self.update(id,|s| {
                s.state="rendering".into();
                s.disclosure=format!("Verified lossless 3D alpha chunk {number}/{total} from live engine frames. Scene chunks join without re-encoding.");
            }))?
        } else {
            crate::scene_frames::SceneSources::new()
        };
        let (inputs, proxy_clips, total_clips) = if settings.is_stem() {
            let audio = segments::bed_project(project, &stem_clips(project)?);
            let end = ranges.last().ok_or("Empty stem")?.end;
            let compiled = filtergraph::compile_beds(&audio, settings, None, end)?;
            fs::write(root.join("graph.txt"), &compiled.graph).map_err(|e| e.to_string())?;
            (compiled.inputs, 0, compiled.total_clips)
        } else if segmented {
            self.update(id, |s| {
                s.state = "rendering".into();
                s.disclosure = format!("Rendering {} bounded ranges to lossless temporary picture/PCM. Final video and audio encode runs once.", ranges.len());
            });
            self.render_sections(
                id,
                project,
                settings,
                media_root,
                root,
                &plan,
                duration,
                &scene_sources,
                cancel,
            )?
        } else {
            let compiled = filtergraph::compile_with_scene_sources(
                project,
                settings,
                media_root,
                &scene_sources,
            )?;
            for (name, text) in &compiled.resources {
                fs::write(root.join(name), text).map_err(|e| e.to_string())?;
            }
            fs::write(root.join("graph.txt"), &compiled.graph).map_err(|e| e.to_string())?;
            (compiled.inputs, compiled.proxy_clips, compiled.total_clips)
        };
        let proxy_note = if settings.use_proxy {
            if proxy_clips > 0 {
                format!(
                    " Export is using 540p proxy files for {} of {} clips; the remaining clips use original media. Proxy footage is lower resolution than the originals.",
                    proxy_clips, total_clips
                )
            } else {
                " Proxy export was requested but no ready proxies were found; all clips use original media.".to_string()
            }
        } else {
            String::new()
        };
        self.update(id, |s| {
            s.encoder = Some(encoder.clone());
            s.state = "rendering".into();
            s.disclosure = if settings.is_stem() {
                "Solo track · 48 kHz stereo float WAV · track gain and clip processing before master limiter.".into()
            }else if settings.is_master() {
                "ProRes 422 Standard MOV · 10-bit 4:2:2 codec · stereo 48 kHz 24-bit PCM. The existing 8-bit compositing pipeline remains unchanged; not HDR or a color-managed master.".into()
            } else if encoder == "libx264" && settings.encoder != "libx264" {
                format!("Hardware encoder unavailable. Export is using libx264 CPU fallback.{proxy_note}")
            } else {
                format!("Export encoder: {encoder}.{proxy_note}")
            };
            if !scene_sources.is_empty(){
                s.disclosure.push_str(&format!(" {} live 3D scene source streams materialized with exact frame counts and alpha; original scene assets remain editable.",scene_sources.len()));
            }
            if segmented {
                s.disclosure.push_str(&format!(" Assembling {} bounded lossless ranges with continuous master limiter and one final encode.", ranges.len()));
                if !plan.beds.is_empty() {
                    s.disclosure.push_str(&format!(" {} continuous audio bed clips rendered once.", plan.beds.len()));
                }
            }
        });
        let temporary = root.join(format!("output.{}", settings.container));
        let filter_complex = filter_complex_file_args();
        let mut command = Command::new(ffmpeg_path());
        command
            .current_dir(root)
            .args([
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-n",
                "-filter_complex_threads",
                "1",
            ])
            .args(&inputs)
            .args(filter_complex);
        if settings.is_stem() {
            command.args([
                "-map",
                "[aout]",
                "-vn",
                "-c:a",
                "pcm_f32le",
                "-rf64",
                "auto",
            ]);
        } else {
            command.args([
                "-map",
                "[vout]",
                "-map",
                "[aout]",
                "-c:v",
                &encoder,
                "-threads",
                "2",
                "-pix_fmt",
                settings.output_pixel_format(),
            ]);
            if settings.is_master() {
                command.args(["-profile:v", "2", "-c:a", "pcm_s24le"]);
            } else {
                command.args(["-c:a", "aac", "-b:a", "192k"]);
            }
            if encoder == "libx264" {
                command.args(["-preset", "veryfast", "-crf", "20"]);
            }
            if encoder == "hevc_videotoolbox" {
                command.args(["-tag:v", "hvc1"]);
            }
            command.args(["-r", &settings.fps.to_string(), "-movflags", "+faststart"]);
        }
        command
            .args([
                "-ar",
                "48000",
                "-ac",
                "2",
                "-t",
                &format!("{duration:.8}"),
                "-progress",
                "pipe:1",
                "-stats_period",
                "0.1",
                "-nostats",
            ])
            .arg(&temporary)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        self.run_render_process(
            id,
            command,
            duration,
            if segmented { 0.65 } else { 0.0 },
            if segmented { 0.34 } else { 1.0 },
            cancel,
        )?;
        self.update(id, |s| s.state = "validating".into());
        validate_output(&temporary, settings, duration, cancel)?;
        // Report actual delivered audio, not the selected source clip. This is
        // advisory QC: a missing loudnorm filter or time budget must not lose
        // a successfully verified render. Cancellation still prevents publish.
        let qc = measure_master_audio(&temporary, cancel)
            .unwrap_or_else(|_| " Audio QC unavailable (measurement failed or timed out).".into());
        // sync_all is FlushFileBuffers on Windows, which needs a handle
        // opened with write access; a read-only handle fails there with
        // "Access is denied" (os error 5).
        fs::OpenOptions::new()
            .write(true)
            .open(&temporary)
            .and_then(|f| f.sync_all())
            .map_err(|e| e.to_string())?;
        let mut guard = self.job.lock().map_err(|e| e.to_string())?;
        let job = guard
            .as_mut()
            .filter(|j| j.snapshot.id == id)
            .ok_or("Export job missing")?;
        if cancel.load(Ordering::SeqCst) {
            return Err("Export cancelled; temporary files removed".into());
        }
        fs::hard_link(&temporary, output)
            .map_err(|e| format!("Cannot atomically publish output (never overwrites): {e}"))?;
        drop(directory);
        job.snapshot.state = "completed".into();
        job.snapshot.disclosure.push_str(&qc);
        job.snapshot.progress = 1.0;
        job.snapshot.sequence += 1;
        job.snapshot.timestamp = now();
        job.channel.publish(job.snapshot.clone());
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    fn render_sections(
        &self,
        id: Uuid,
        project: &Project,
        settings: &ExportSettings,
        media_root: Option<&Path>,
        root: &Path,
        plan: &segments::Plan,
        duration: f64,
        scene_sources: &crate::scene_frames::SceneSources,
        cancel: &AtomicBool,
    ) -> Result<(Vec<String>, usize, usize), String> {
        let mut manifest = String::from("ffconcat version 1.0\n");
        let mut proxy_count = 0;
        let mut total_count = 0;
        let fps = project.settings.fps as f64;
        let ranges = &plan.ranges;
        let filter_complex = filter_complex_file_args();
        let bed_progress = if plan.beds.is_empty() { 0.0 } else { 0.1 };
        let range_progress = 0.65 - bed_progress;
        if !plan.beds.is_empty() {
            let beds = segments::bed_project(project, &plan.beds);
            let end = ranges.last().ok_or("Empty range plan")?.end;
            let compiled = filtergraph::compile_beds(&beds, settings, media_root, end)?;
            proxy_count += compiled.proxy_clips;
            total_count += compiled.total_clips;
            fs::write(root.join("graph.txt"), &compiled.graph).map_err(|e| e.to_string())?;
            self.update(id, |s| {
                s.disclosure = format!(
                    "Rendering {} continuous audio bed clips once to lossless PCM.",
                    plan.beds.len()
                )
            });
            let mut command = Command::new(ffmpeg_path());
            command
                .current_dir(root)
                .args([
                    "-hide_banner",
                    "-nostdin",
                    "-loglevel",
                    "error",
                    "-n",
                    "-filter_complex_threads",
                    "1",
                ])
                .args(&compiled.inputs)
                .args(filter_complex)
                .args([
                    "-map",
                    "[aout]",
                    "-c:a",
                    "pcm_f32le",
                    "-ar",
                    "48000",
                    "-ac",
                    "2",
                    "-t",
                    &format!("{duration:.8}"),
                    "-progress",
                    "pipe:1",
                    "-stats_period",
                    "0.1",
                    "-nostats",
                    "beds.nut",
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            self.run_render_process(id, command, duration, 0.0, bed_progress, cancel)?;
            validate_lossless_packets(&root.join("beds.nut"), end, settings.fps, true, cancel)?;
        }
        for (number, range) in ranges.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                return Err("Export cancelled".into());
            }
            let section = segments::section(project, range, &plan.beds);
            let frames = range.end - range.start;
            let compiled = filtergraph::compile_section(
                &section,
                settings,
                media_root,
                frames,
                scene_sources,
            )?;
            proxy_count += compiled.proxy_clips;
            total_count += compiled.total_clips;
            for (name, text) in &compiled.resources {
                fs::write(root.join(name), text).map_err(|e| e.to_string())?;
            }
            fs::write(root.join("graph.txt"), &compiled.graph).map_err(|e| e.to_string())?;
            let name = format!("range-{number:04}.nut");
            self.update(id, |s| s.disclosure = format!("Rendering range {} of {} ({} media entries). Lossless temporary files stay local and require disk space.", number+1, ranges.len(), compiled.total_clips));
            let mut command = Command::new(ffmpeg_path());
            command
                .current_dir(root)
                .args([
                    "-hide_banner",
                    "-nostdin",
                    "-loglevel",
                    "error",
                    "-n",
                    "-filter_complex_threads",
                    "1",
                ])
                .args(&compiled.inputs)
                .args(filter_complex)
                .args([
                    "-map",
                    "[vout]",
                    "-map",
                    "[aout]",
                    "-c:v",
                    "ffv1",
                    "-level",
                    "3",
                    "-g",
                    "1",
                    "-threads",
                    "2",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "pcm_f32le",
                    "-ar",
                    "48000",
                    "-ac",
                    "2",
                    "-t",
                    &format!("{:.8}", compiled.duration),
                    "-r",
                    &settings.fps.to_string(),
                    "-progress",
                    "pipe:1",
                    "-stats_period",
                    "0.1",
                    "-nostats",
                ])
                .arg(&name)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            self.run_render_process(
                id,
                command,
                compiled.duration,
                bed_progress + range_progress * range.start as f64 / fps / duration,
                range_progress * compiled.duration / duration,
                cancel,
            )?;
            validate_lossless_packets(&root.join(&name), frames, settings.fps, false, cancel)?;
            // NUT stores exact PCM sample and CFR picture timestamps. Supply
            // the planned duration rather than trusting rounded probe totals.
            manifest.push_str(&format!("file {name}\nduration {:.8}\n", compiled.duration));
        }
        let expected_count: usize = project
            .tracks
            .iter()
            .filter(|t| t.kind != "caption" && filtergraph::enabled(t, &project.tracks))
            .map(|t| t.clips.len())
            .sum();
        if total_count != expected_count {
            return Err(
                "Long-form render did not compile each enabled media clip exactly once".into(),
            );
        }
        fs::write(root.join("ranges.ffconcat"), manifest).map_err(|e| e.to_string())?;
        // Concatenation demuxes ranges one at a time. Rebuild exact clocks from
        // decoded frame/sample counts and run the shared master limiter once.
        // Do not concatenate independently encoded AAC, which adds priming at
        // every seam.
        let audio_input = if plan.beds.is_empty() {
            "[0:a:0]asetpts=N/SR/TB,".to_owned()
        } else {
            "[0:a:0]asetpts=N/SR/TB[rangeaudio];[1:a:0]asetpts=N/SR/TB[beda];[rangeaudio][beda]amix=inputs=2:normalize=0:duration=longest:dropout_transition=0,".to_owned()
        };
        fs::write(root.join("graph.txt"), format!(
            "[0:v:0]setpts=N/({fps}*TB)[vout];{audio_input}alimiter=limit=0.95:level=0:latency=1,apad,atrim=duration={duration:.8}[aout]"
        )).map_err(|e| e.to_string())?;
        let mut inputs = vec![
            "-f".into(),
            "concat".into(),
            "-safe".into(),
            "1".into(),
            "-i".into(),
            "ranges.ffconcat".into(),
        ];
        if !plan.beds.is_empty() {
            inputs.extend(["-i".into(), "beds.nut".into()]);
        }
        Ok((inputs, proxy_count, total_count))
    }
    #[allow(clippy::too_many_arguments)]
    fn run_render_process(
        &self,
        id: Uuid,
        mut command: Command,
        duration: f64,
        offset: f64,
        weight: f64,
        cancel: &AtomicBool,
    ) -> Result<(), String> {
        let mut child = command
            .spawn()
            .map_err(|e| format!("Cannot launch FFmpeg: {e}"))?;
        let stdout = child.stdout.take().ok_or("Missing progress pipe")?;
        let stderr = child.stderr.take().ok_or("Missing diagnostics pipe")?;
        let manager = self.clone();
        let progress = thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut buffer = Vec::new();
            loop {
                buffer.clear();
                let read = reader.by_ref().take(4097).read_until(b'\n', &mut buffer);
                if !matches!(read,Ok(n) if n>0) || buffer.len() > 4096 {
                    break;
                }
                if let Ok(line) = std::str::from_utf8(&buffer) {
                    if let Some(value) = parse_progress(line, duration) {
                        manager
                            .update(id, |s| s.progress = s.progress.max(offset + value * weight));
                    }
                }
            }
        });
        let errors = thread::spawn(move || bounded_drain(stderr, 65536));
        let started = Instant::now();
        let status = loop {
            if cancel.load(Ordering::SeqCst) || started.elapsed() > Duration::from_secs(86400) {
                let _ = child.kill();
                break child.wait();
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => thread::sleep(Duration::from_millis(25)),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(e);
                }
            }
        };
        let _ = progress.join();
        let diagnostics = errors.join().unwrap_or_default();
        if cancel.load(Ordering::SeqCst) {
            return Err("Export cancelled; temporary files removed".into());
        }
        if !status.map_err(|e| e.to_string())?.success() {
            return Err(format!(
                "FFmpeg export failed: {}",
                String::from_utf8_lossy(&diagnostics)
            ));
        }
        Ok(())
    }
}
/// Encode and probe a real MOV at the requested canvas, with the exact
/// master codec settings. The destination's temp directory must accept the
/// file. No proxy, hardware substitution or H.264 fallback is permitted.
fn probe_master(root: &Path, settings: &ExportSettings, cancel: &AtomicBool) -> Result<(), String> {
    let path = root.join("master-probe.mov");
    let mut cmd = Command::new(ffmpeg_path());
    cmd.current_dir(root)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-n",
            "-f",
            "lavfi",
            "-i",
            &format!(
                "color=c=black:s={}x{}:r={}:d=0.2",
                settings.width(),
                settings.height,
                settings.fps
            ),
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo:d=0.2",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "prores_ks",
            "-profile:v",
            "2",
            "-threads",
            "2",
            "-pix_fmt",
            "yuv422p10le",
            "-c:a",
            "pcm_s24le",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-t",
            "0.2",
        ])
        .arg(&path);
    bounded_command(cmd,cancel,Duration::from_secs(45),32768)
        .and_then(|_|validate_output(&path,settings,0.2,cancel))
        .map_err(|e|format!("ProRes 422 / PCM master probe failed. A compatible FFmpeg build and sufficient destination resources are required; no fallback was used. {e}"))?;
    fs::remove_file(path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Verify the intermediate before assembly. FFV1 contributes one picture per
/// packet and 32-bit stereo PCM contributes precisely eight bytes per sample.
/// Reject a short or long range rather than synthesising missing frames/sound.
fn validate_lossless_packets(
    path: &Path,
    frames: u32,
    fps: u32,
    audio_only: bool,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let mut cmd = Command::new(ffprobe_path());
    cmd.args([
        "-v",
        "error",
        "-show_packets",
        "-show_entries",
        "packet=stream_index,size",
        "-of",
        "csv=p=0",
    ])
    .arg(path);
    // 6h of 48kHz audio packets at ordinary PCM packet size fits this bound.
    // A corrupt or unusually fragmented intermediate fails closed.
    let bytes = bounded_command(cmd, cancel, Duration::from_secs(3600), 32 * 1024 * 1024)?;
    let text = std::str::from_utf8(&bytes).map_err(|e| e.to_string())?;
    let mut picture = 0u64;
    let mut pcm_bytes = 0u64;
    for line in text.lines() {
        let (index, size) = line.split_once(',').ok_or("Malformed range probe packet")?;
        let size: u64 = size.parse().map_err(|_| "Invalid range packet size")?;
        match index {
            "0" if size > 0 && !audio_only => picture += 1,
            index if index == (if audio_only { "0" } else { "1" }) && size > 0 && size % 8 == 0 => {
                pcm_bytes = pcm_bytes.checked_add(size).ok_or("PCM size overflow")?
            }
            _ => return Err("Unexpected range packet".into()),
        }
    }
    let expected_samples = u64::from(frames) * 48_000 / u64::from(fps);
    let expected_picture = if audio_only { 0 } else { u64::from(frames) };
    if picture != expected_picture || pcm_bytes / 8 != expected_samples {
        return Err(format!("Range verification failed: {picture}/{expected_picture} picture frames, {}/{expected_samples} PCM samples",pcm_bytes/8));
    }
    Ok(())
}

fn bounded_drain(mut reader: impl Read, limit: usize) -> Vec<u8> {
    let mut result = Vec::new();
    let mut buffer = [0; 8192];
    while let Ok(n) = reader.read(&mut buffer) {
        if n == 0 {
            break;
        }
        let remaining = limit.saturating_sub(result.len());
        result.extend_from_slice(&buffer[..n.min(remaining)]);
    }
    result
}
pub fn bounded_command(
    command: Command,
    cancel: &AtomicBool,
    timeout: Duration,
    limit: usize,
) -> Result<Vec<u8>, String> {
    bounded_command_capture(command, cancel, timeout, limit, false)
}

fn bounded_command_capture(
    mut command: Command,
    cancel: &AtomicBool,
    timeout: Duration,
    limit: usize,
    capture_stderr: bool,
) -> Result<Vec<u8>, String> {
    // Console sidecars spawned from the GUI app run without a console
    // window and with a null stdin, matching media::run (see main.rs
    // tool_runs): the release app has no console to inherit.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let stdout = child.stdout.take().ok_or("Missing stdout")?;
    let stderr = child.stderr.take().ok_or("Missing stderr")?;
    let out = thread::spawn(move || bounded_drain(stdout, limit + 1));
    let err = thread::spawn(move || {
        bounded_drain(stderr, if capture_stderr { limit + 1 } else { 32768 })
    });
    let start = Instant::now();
    let status = loop {
        if cancel.load(Ordering::SeqCst) || start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            let _ = out.join();
            let _ = err.join();
            return Err("Process cancelled or timed out".into());
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out.join();
                let _ = err.join();
                return Err(e.to_string());
            }
        }
    };
    let bytes = out.join().map_err(|_| "Output reader failed")?;
    let errors = err.join().unwrap_or_default();
    if !status.success() {
        return Err(String::from_utf8_lossy(&errors).into_owned());
    }
    let result = if capture_stderr { errors } else { bytes };
    if result.len() > limit {
        return Err("Process output exceeded limit".into());
    }
    Ok(result)
}
/// Measure integrated loudness and maximum true peak of the encoded master.
fn measure_master_audio(path: &Path, cancel: &AtomicBool) -> Result<String, String> {
    let mut command = Command::new(ffmpeg_path());
    command
        .args(["-hide_banner", "-nostdin", "-nostats", "-v", "info", "-i"])
        .arg(path)
        .args([
            "-map",
            "0:a:0",
            "-vn",
            "-af",
            "loudnorm=print_format=json",
            "-f",
            "null",
            "-",
        ]);
    let bytes = bounded_command_capture(command, cancel, Duration::from_secs(60), 65_536, true)?;
    parse_master_loudness(&String::from_utf8_lossy(&bytes))
}

fn parse_master_loudness(report: &str) -> Result<String, String> {
    let start = report.rfind('{').ok_or("Missing audio QC JSON")?;
    let end = report[start..]
        .find('}')
        .ok_or("Incomplete audio QC JSON")?
        + start;
    let summary: serde_json::Value =
        serde_json::from_str(&report[start..=end]).map_err(|e| e.to_string())?;
    let parse = |key: &str| -> Result<String, String> {
        let value = summary[key].as_str().ok_or("Missing audio QC value")?;
        if value == "-inf" {
            return Ok("−∞".into());
        }
        let value: f64 = value.parse().map_err(|_| "Invalid audio QC value")?;
        if !value.is_finite() {
            return Err("Invalid audio QC value".into());
        }
        Ok(format!("{value:.1}"))
    };
    Ok(format!(" Audio QC (encoded stereo): {} LUFS integrated, {} dBTP true peak. Measurement only, not delivery certification.", parse("input_i")?, parse("input_tp")?))
}

pub fn parse_progress(line: &str, duration: f64) -> Option<f64> {
    let value = line
        .trim()
        .strip_prefix("out_time_us=")?
        .parse::<f64>()
        .ok()?;
    if !value.is_finite() || value < 0.0 || duration <= 0.0 {
        return None;
    }
    Some((value / 1_000_000.0 / duration).clamp(0.0, 0.99))
}
pub fn validate_output(
    path: &Path,
    settings: &ExportSettings,
    duration: f64,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let mut command = Command::new(ffprobe_path());
    command
        .args([
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
        ])
        .arg(path);
    let bytes = bounded_command(command, cancel, Duration::from_secs(30), 262144)?;
    let data: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let streams = data["streams"]
        .as_array()
        .ok_or("FFprobe streams missing")?;
    if settings.is_stem() {
        let expected = (duration * 48000.0).round() as u64;
        if streams.len() != 1
            || data["format"]["format_name"] != "wav"
            || streams[0]["codec_type"] != "audio"
            || streams[0]["codec_name"] != "pcm_f32le"
            || streams[0]["sample_rate"] != "48000"
            || streams[0]["channels"] != 2
            || streams[0]["time_base"] != "1/48000"
            || streams[0]["duration_ts"].as_u64() != Some(expected)
        {
            return Err(format!(
                "WAV stem must contain exactly {expected} stereo float samples at 48 kHz"
            ));
        }
        return Ok(());
    }
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video")
        .ok_or("Export has no video")?;
    let audio = streams
        .iter()
        .find(|s| s["codec_type"] == "audio")
        .ok_or("Export has no audio")?;
    let seconds = data["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .ok_or("Export duration missing")?;
    for (kind, stream) in [("video", video), ("audio", audio)] {
        let stream_duration = stream["duration"]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .ok_or_else(|| format!("Export {kind} stream duration missing"))?;
        if !stream_duration.is_finite() || (stream_duration - duration).abs() > 0.15 {
            return Err(format!(
                "FFprobe validation failed: {kind} stream duration {stream_duration}s differs from expected {duration}s"
            ));
        }
    }
    let frame_rate = video["avg_frame_rate"]
        .as_str()
        .and_then(|s| s.split_once('/'))
        .and_then(|(a, b)| Some(a.parse::<f64>().ok()? / b.parse::<f64>().ok()?))
        .ok_or("Export frame rate missing")?;
    if settings.is_master() {
        // Unlike AAC delivery, PCM has no encoder priming/padding. Check
        // the actual sample clock, and require exact frame count whenever
        // the requested duration is an integer number of output frames.
        let samples = audio["duration_ts"]
            .as_i64()
            .ok_or("Master PCM sample count missing")?;
        let expected_samples = (duration * 48_000.0).round() as i64;
        if audio["time_base"] != "1/48000" || samples.abs_diff(expected_samples) > 1 {
            return Err(format!(
                "Master PCM duration mismatch: {samples}/{expected_samples} samples"
            ));
        }
        let expected_frames = duration * settings.fps as f64;
        let frames = video["nb_frames"]
            .as_str()
            .and_then(|n| n.parse::<u64>().ok())
            .ok_or("Master picture frame count missing")?;
        let tolerance = if (expected_frames - expected_frames.round()).abs() < 1e-6 {
            1e-6
        } else {
            1.0
        };
        if (frames as f64 - expected_frames).abs() > tolerance {
            return Err(format!(
                "Master picture frame count mismatch: {frames}/{expected_frames}"
            ));
        }
    }
    let codec_ok = if settings.is_master() {
        video["codec_name"] == "prores"
            && video["codec_tag_string"] == "apcn"
            && video["pix_fmt"] == settings.output_pixel_format()
            && audio["codec_name"] == "pcm_s24le"
            && audio["bits_per_sample"] == 24
            && audio["channels"] == 2
    } else {
        [Some("h264"), Some("hevc")].contains(&video["codec_name"].as_str())
            && audio["codec_name"] == "aac"
    };
    if video["width"] != settings.width()
        || video["height"] != settings.height
        || !frame_rate.is_finite()
        || (frame_rate - settings.fps as f64).abs() > 0.01
        || !codec_ok
        || audio["sample_rate"] != "48000"
        || !seconds.is_finite()
        || (seconds - duration).abs() > 0.15
    {
        return Err(
            "FFprobe validation failed: resolution, codec/profile/pixel format, audio, FPS or duration mismatch".into(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod qualification_tests {
    use super::*;

    #[test]
    fn master_loudness_parses_input_not_normalized_output() {
        let report = r#"header
        {"input_i":"-18.12","input_tp":"-1.02","output_i":"-24.00","output_tp":"-2.00"}
        trailer"#;
        let result = parse_master_loudness(report).unwrap();
        assert!(result.contains("-18.1 LUFS"));
        assert!(result.contains("-1.0 dBTP"));
        assert!(!result.contains("-24.0"));
        assert!(parse_master_loudness(r#"{"input_i":"NaN","input_tp":"-1.0"}"#).is_err());
        assert!(
            parse_master_loudness(r#"{"input_i":"-inf","input_tp":"-inf"}"#)
                .unwrap()
                .contains("−∞")
        );
    }
    #[test]
    fn ffmpeg_major_version_parses_release_and_master_banners() {
        assert_eq!(
            parse_ffmpeg_major_version("ffmpeg version 9.1 Copyright (c) 2000-2026"),
            Some(9)
        );
        assert_eq!(
            parse_ffmpeg_major_version("ffmpeg version 8.1.2 Copyright (c) 2000-2026"),
            Some(8)
        );
        assert_eq!(
            parse_ffmpeg_major_version("ffmpeg version 6.1.1 Copyright (c) 2000-2023"),
            Some(6)
        );
        assert_eq!(
            parse_ffmpeg_major_version("ffmpeg version 4.4.2-0ubuntu0.22.04.1"),
            Some(4)
        );
        // Git master builds carry no release number; they are newer than
        // any release, so the caller treats them as current.
        assert_eq!(
            parse_ffmpeg_major_version("ffmpeg version N-120123-gabcdef Copyright (c)"),
            None
        );
        assert_eq!(parse_ffmpeg_major_version("not ffmpeg at all"), None);
        assert_eq!(parse_ffmpeg_major_version(""), None);
    }

    #[test]
    fn slash_file_probe_agrees_with_the_local_ffmpeg_version() {
        let mut command = Command::new(ffmpeg_path());
        command.args(["-hide_banner", "-version"]);
        let cancel = AtomicBool::new(false);
        let bytes = bounded_command(command, &cancel, Duration::from_secs(10), 65536).unwrap();
        let major = parse_ffmpeg_major_version(&String::from_utf8_lossy(&bytes));
        assert_eq!(
            ffmpeg_supports_slash_file_option(),
            major.map_or(true, |m| m >= 7)
        );
    }

    #[test]
    fn rejects_truncated_audio_despite_full_container_duration() {
        let root = tempfile::tempdir().unwrap();
        let output = root.path().join("truncated.mp4");
        let mut command = Command::new(ffmpeg_path());
        command
            .args([
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "color=black:s=1920x1080:r=30:d=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=0.5",
                "-c:v",
                "libx264",
                "-threads",
                "2",
                "-preset",
                "veryfast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-ar",
                "48000",
                "-ac",
                "2",
            ])
            .arg(&output);
        let cancel = AtomicBool::new(false);
        bounded_command(command, &cancel, Duration::from_secs(30), 4096).unwrap();
        let error = validate_output(
            &output,
            &ExportSettings {
                container: "mp4".into(),
                height: 1080,
                fps: 30,
                encoder: "libx264".into(),
                ..Default::default()
            },
            2.0,
            &cancel,
        )
        .unwrap_err();
        assert!(error.contains("audio stream duration"), "{error}");
    }
}
