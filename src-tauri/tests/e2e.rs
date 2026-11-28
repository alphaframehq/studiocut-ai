//! End-to-end project journey through the backend functions the Tauri
//! commands call, in order: create → import → timeline → markers →
//! ripple delete → real export → save/load round-trip. No mocks: the
//! media is generated with the local ffmpeg and the export runs the
//! real `ExportManager`.

use std::{
    fs,
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant},
};
use studiocut_ai::{
    analysis::{self, Cut},
    create_project, load_project,
    media::{ffmpeg_path, ffprobe_path, import_media},
    render::{ExportManager, Snapshot},
    save_project,
    timeline::{Clip, Track},
    Marker,
};
use uuid::Uuid;

fn settings() -> studiocut_ai::filtergraph::ExportSettings {
    studiocut_ai::filtergraph::ExportSettings {
        container: "mp4".into(),
        height: 1080,
        fps: 30,
        encoder: "libx264".into(),
        ..Default::default()
    }
}

fn wait(manager: &ExportManager, id: Uuid) -> Snapshot {
    let start = Instant::now();
    loop {
        let s = manager.status(Some(id), None).unwrap().unwrap();
        if ["completed", "failed", "cancelled"].contains(&s.state.as_str()) {
            return s;
        }
        assert!(
            start.elapsed() < Duration::from_secs(90),
            "export timed out: {s:?}"
        );
        thread::sleep(Duration::from_millis(25));
    }
}

fn probe_streams(path: &Path) -> serde_json::Value {
    let out = Command::new(ffprobe_path())
        .args([
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .unwrap();
    assert!(out.status.success(), "ffprobe must read the export");
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn full_project_journey_create_import_markers_ripple_export_roundtrip() {
    let root = tempfile::tempdir().unwrap();

    // 1. Create a project and import a generated 3 s AV clip.
    let source = root.path().join("source.mp4");
    assert!(Command::new(ffmpeg_path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x90:rate=30:duration=3",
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
        .arg(&source)
        .status()
        .unwrap()
        .success());
    let asset = import_media(&root.path().join("cache"), &source).unwrap();
    assert!(asset.video_stream.is_some() && asset.audio_stream.is_some());

    // 2. Put the clip on a video track and a linked-style audio track.
    let mut project = create_project("Journey".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 3;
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
                link_id: None,
                start: 0,
                source_in: 0,
                duration: 90, // 3 s at 30 fps
                caption: None,
                effects: None,
            }],
        });
    }
    project.assets.push(asset);
    project.validate().unwrap();

    // 3. Set markers (the extracted lib function the command delegates to).
    let markers = vec![
        Marker {
            id: Uuid::new_v4(),
            frame: 0,
            label: "Intro".into(),
        },
        Marker {
            id: Uuid::new_v4(),
            frame: 45,
            label: "Filler starts".into(),
        },
    ];
    project = studiocut_ai::set_markers(&project, markers.clone()).unwrap();
    assert_eq!(project.markers, markers);
    assert_eq!(project.revision, 1);

    // 4. Ripple-delete the 1 s filler range (frames 30..60), leaving 2 s.
    let rippled =
        analysis::ripple(&project, &[Cut { start: 30, end: 60 }], project.revision).unwrap();
    assert_eq!(rippled.revision, 2);
    assert_eq!(rippled.markers, markers, "ripple must keep markers");
    for track in &rippled.tracks {
        assert_eq!(track.clips.len(), 2, "ripple must split each track's clip");
        assert_eq!(track.clips[0].start, 0);
        assert_eq!(track.clips[0].duration, 30);
        // The second piece shifts left by the 30-frame cut and resumes
        // from source frame 60.
        assert_eq!(track.clips[1].start, 30);
        assert_eq!(track.clips[1].source_in, 60);
        assert_eq!(track.clips[1].duration, 30);
    }

    // 5. Export the rippled 2 s timeline with the real ffmpeg.
    let manager = ExportManager::default();
    let output = root.path().join("journey.mp4");
    let job = manager
        .start(rippled.clone(), output.clone(), settings())
        .unwrap();
    let final_state = wait(&manager, job.id);
    assert_eq!(final_state.state, "completed", "{final_state:?}");
    assert!(output.is_file());
    assert!(fs::metadata(&output).unwrap().len() > 1000);
    let probe = probe_streams(&output);
    let kinds: Vec<&str> = probe["streams"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["codec_type"].as_str().unwrap())
        .collect();
    assert!(kinds.contains(&"video"), "export must have video: {probe}");
    assert!(kinds.contains(&"audio"), "export must have audio: {probe}");
    let duration: f64 = probe["format"]["duration"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        (duration - 2.0).abs() < 0.3,
        "export must be ~2 s after the ripple delete, got {duration}"
    );

    // 6. Save + load round-trip asserts equality.
    let path = root.path().join("journey.studiocut");
    save_project(&rippled, &path).unwrap();
    assert_eq!(load_project(&path).unwrap(), rippled);
}
