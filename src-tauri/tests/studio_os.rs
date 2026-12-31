//! Native backend journey: generated footage -> import -> linked picture and audio
//! -> reviewed EDL finishing -> portable mixer -> atomic save/reopen -> render/QC.
//! Uses the same Rust functions called by Tauri commands; not a native GUI or
//! model-provider test. Media is a synthetic blue frame and test tone.
use std::{
    fs,
    path::Path,
    process::{Command, Output},
    thread,
    time::{Duration, Instant},
};
use studiocut_ai::{
    create_project,
    edl::{self, Edl, Operation},
    filtergraph::ExportSettings,
    finishing::TransformKey,
    load_project,
    media::{ffmpeg_path, ffprobe_path, import_media},
    project_file::ProjectFile,
    render::{ExportManager, Snapshot},
    timeline::{Clip, History, Track},
};
use uuid::Uuid;

fn successful(output: Output) -> Vec<u8> {
    assert!(
        output.status.success(),
        "FFmpeg/probe error: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

fn test_media(source: &Path) {
    successful(
        Command::new(ffmpeg_path())
            .args([
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:size=160x90:rate=30:duration=3",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=3",
                "-c:v",
                "libx264",
                "-threads",
                "1",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(source)
            .output()
            .unwrap(),
    );
}

fn wait(manager: &ExportManager, id: Uuid) -> Snapshot {
    let since = Instant::now();
    loop {
        let snapshot = manager.status(Some(id), None).unwrap().unwrap();
        if ["completed", "failed", "cancelled"].contains(&snapshot.state.as_str()) {
            return snapshot;
        }
        assert!(
            since.elapsed() < Duration::from_secs(120),
            "render timed out: {snapshot:?}"
        );
        thread::sleep(Duration::from_millis(40));
    }
}

fn rgb_frame(path: &Path) -> Vec<u8> {
    successful(
        Command::new(ffmpeg_path())
            .args(["-v", "error", "-nostdin", "-threads", "1", "-i"])
            .arg(path)
            .args([
                "-map",
                "0:v:0",
                "-vf",
                "scale=16:16:flags=neighbor",
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "pipe:1",
            ])
            .output()
            .unwrap(),
    )
}

fn audio_pcm(path: &Path) -> Vec<f32> {
    let bytes = successful(
        Command::new(ffmpeg_path())
            .args(["-v", "error", "-nostdin", "-i"])
            .arg(path)
            .args([
                "-map", "0:a:0", "-ar", "48000", "-ac", "2", "-f", "f32le", "pipe:1",
            ])
            .output()
            .unwrap(),
    );
    assert_eq!(bytes.len() % 4, 0);
    bytes
        .chunks_exact(4)
        .map(|v| f32::from_le_bytes(v.try_into().unwrap()))
        .collect()
}

fn rms(values: &[f32]) -> f64 {
    // Ignore AAC priming/end padding. Both signals are a constant-amplitude tone.
    let drop = 48000 * 2 / 4;
    let middle = &values[drop..values.len() - drop];
    (middle.iter().map(|x| f64::from(*x).powi(2)).sum::<f64>() / middle.len() as f64).sqrt()
}

#[test]
fn reviewed_native_finish_and_portable_mix_survive_reopen_and_real_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source.mp4");
    let recovery = dir.path().join("recovery");
    let project_path = dir.path().join("studio.studiocut");
    test_media(&source);
    let untouched = fs::read(&source).unwrap();
    let asset = import_media(&dir.path().join("cache"), &source).unwrap();
    let mut project = create_project("Studio journey".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 3;
    let link = Uuid::new_v4();
    for kind in ["video", "audio"] {
        project.tracks.push(Track {
            id: Uuid::new_v4(),
            name: kind.into(),
            kind: kind.into(),
            muted: false,
            solo: false,
            locked: false,
            clips: vec![Clip {
                id: Uuid::new_v4(),
                asset_id: asset.id,
                link_id: Some(link),
                start: 0,
                source_in: 15,
                duration: 60,
                caption: None,
                effects: None,
            }],
        });
    }
    project.assets.push(asset);
    project.validate().unwrap();
    let mut opened_file = ProjectFile::save_new(&project, &project_path).unwrap();
    let video_id = project.tracks[0].clips[0].id;
    let audio_id = project.tracks[1].clips[0].id;
    let audio_track = project.tracks[1].id;
    let edl = Edl {
        version: 1,
        project_id: project.id,
        base_revision: project.revision,
        summary: "Review picture grade and transform, and reduce clip gain".into(),
        operations: vec![
            Operation::Grade {
                clip_id: video_id,
                brightness: 0.05,
                contrast: 1.0,
                saturation: 1.0,
                balance: [0.0; 3],
            },
            Operation::Transform {
                clip_id: video_id,
                keys: vec![TransformKey {
                    frame: 0,
                    scale: 0.5,
                    x: 0.0,
                    y: 0.0,
                    opacity: 1.0,
                }],
            },
            Operation::AudioFinish {
                clip_id: audio_id,
                denoise: false,
                level: false,
                role: "normal".into(),
                auto_duck: false,
                gain: 0.5,
            },
        ],
    };
    let mut history = History::default();
    let edited = edl::apply(&project, &edl, &mut history).unwrap();
    assert_eq!(edited.revision, project.revision + 1);
    assert_eq!(edited.schema_version, 6);
    assert!(
        edl::apply(&edited, &edl, &mut history).is_err(),
        "review is revision-bound"
    );
    assert_eq!(
        load_project(&project_path).unwrap(),
        project,
        "review changes stay in memory until save"
    );

    let mut decisions = edited.render_settings.clone();
    decisions.track_gains.insert(audio_track, -6.0);
    let mixed = history
        .apply_render_settings(&edited, decisions, edited.revision)
        .unwrap();
    let undone = history.travel(&mixed, true).unwrap();
    assert!(undone.render_settings.is_empty());
    let final_edit = history.travel(&undone, false).unwrap();
    assert_eq!(final_edit.render_settings.track_gains[&audio_track], -6.0);
    for track in &final_edit.tracks {
        assert_eq!(track.clips[0].link_id, Some(link));
        assert_eq!(
            (
                track.clips[0].start,
                track.clips[0].source_in,
                track.clips[0].duration
            ),
            (0, 15, 60)
        );
    }
    opened_file.save(&recovery, &final_edit).unwrap();
    let (reopened, fresh_file) = ProjectFile::open(&project_path).unwrap();
    assert_eq!(reopened, final_edit);
    assert!(fresh_file.pending_recovery(&recovery).unwrap().is_none());
    let mut config = ExportSettings {
        encoder: "libx264".into(),
        fps: 30,
        ..Default::default()
    };
    config.track_gains.insert(audio_track.to_string(), 12.0);
    reopened
        .render_settings
        .apply_to_export(&reopened, &mut config);
    assert_eq!(config.track_gains[&audio_track.to_string()], -6.0);
    let manager = ExportManager::default();
    assert!(
        manager
            .start(reopened.clone(), source.clone(), config.clone())
            .is_err(),
        "cannot overwrite the original"
    );
    let master = dir.path().join("master.mp4");
    let initial = manager.start(reopened, master.clone(), config).unwrap();
    let result = wait(&manager, initial.id);
    assert_eq!(result.state, "completed", "{result:?}");

    let probe = successful(
        Command::new(ffprobe_path())
            .args([
                "-v",
                "error",
                "-count_frames",
                "-show_entries",
                "stream=codec_type,nb_read_frames,duration:format=duration",
                "-of",
                "json",
            ])
            .arg(&master)
            .output()
            .unwrap(),
    );
    let probe: serde_json::Value = serde_json::from_slice(&probe).unwrap();
    let streams = probe["streams"].as_array().unwrap();
    let video = streams.iter().find(|s| s["codec_type"] == "video").unwrap();
    let audio = streams.iter().find(|s| s["codec_type"] == "audio").unwrap();
    assert_eq!(
        video["nb_read_frames"]
            .as_str()
            .unwrap()
            .parse::<u32>()
            .unwrap(),
        60
    );
    for stream in [video, audio] {
        let duration = stream["duration"].as_str().unwrap().parse::<f64>().unwrap();
        assert!((duration - 2.0).abs() < 0.07, "AV clock drift: {stream}");
    }

    // Color/transform effect actually reached pixels: a half-size centered
    // blue source leaves a black corner; the source had no black border.
    let source_pixels = rgb_frame(&source);
    let master_pixels = rgb_frame(&master);
    assert_eq!(master_pixels.len(), 16 * 16 * 3);
    assert!(source_pixels[2] > 150, "the original corner is blue");
    assert!(
        master_pixels[..3].iter().all(|c| *c < 25),
        "transform must leave a black corner"
    );
    let center = (8 * 16 + 8) * 3;
    assert!(
        master_pixels[center + 2] > 130
            && u16::from(master_pixels[center + 2]) > u16::from(master_pixels[center]) + 40
    );
    // Portable track gain (-6 dB) and EDL clip gain (0.5x) multiply.
    // AAC and mono/stereo rematrix may vary a little between FFmpeg builds.
    let original_samples = audio_pcm(&source);
    let master_samples = audio_pcm(&master);
    assert!((master_samples.len() as i64 - 2 * 48000 * 2).abs() <= 4096);
    let reduction = 20.0 * (rms(&master_samples) / rms(&original_samples)).log10();
    assert!(
        (-14.5..=-9.5).contains(&reduction),
        "expected approximately -12 dB, got {reduction}"
    );
    assert_eq!(
        fs::read(&source).unwrap(),
        untouched,
        "editing/rendering never changes original media"
    );
    assert_eq!(
        load_project(&project_path).unwrap(),
        final_edit,
        "render never mutates the saved project"
    );
}
