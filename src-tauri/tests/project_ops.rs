//! Tests for the asset/marker operations extracted into
//! `studiocut_ai` (`set_markers`, `rename_asset`, `remove_asset`,
//! `relink_asset`, `missing_assets`) — the pure logic the Tauri
//! commands in `main.rs` delegate to. Each test drives the lib
//! function directly; the commands add only the workspace lock.

use std::{fs, path::Path, process::Command};
use studiocut_ai::{
    create_project, media,
    timeline::{Clip, Track},
    Marker, Project,
};
use uuid::Uuid;

fn sine_wav(root: &Path, name: &str, seconds: u32, frequency: u32) -> std::path::PathBuf {
    let path = root.join(name);
    let lavfi = format!("sine=frequency={frequency}:sample_rate=48000:duration={seconds}");
    assert!(Command::new(media::ffmpeg_path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            &lavfi,
            "-c:a",
            "pcm_s16le",
        ])
        .arg(&path)
        .status()
        .unwrap()
        .success());
    path
}

/// Project with one imported audio asset; optionally also on an audio
/// track as a clip (so `remove_asset` must refuse).
fn project_with_asset(with_clip: bool) -> (tempfile::TempDir, Project, Uuid) {
    let dir = tempfile::tempdir().unwrap();
    let wav = sine_wav(dir.path(), "take.wav", 2, 440);
    let asset = media::import_media(&dir.path().join("cache"), &wav).unwrap();
    let asset_id = asset.id;
    let mut project = create_project("Ops".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 3;
    project.assets.push(asset);
    if with_clip {
        project.tracks.push(Track {
            id: Uuid::new_v4(),
            name: "Audio".into(),
            kind: "audio".into(),
            muted: false,
            solo: false,
            locked: false,
            clips: vec![Clip {
                id: Uuid::new_v4(),
                asset_id,
                link_id: None,
                start: 0,
                source_in: 0,
                duration: 60,
                caption: None,
                effects: None,
            }],
        });
    }
    project.validate().unwrap();
    (dir, project, asset_id)
}

#[test]
fn rename_accepts_valid_name_and_rejects_empty_long_and_nul() {
    let (_dir, project, asset_id) = project_with_asset(false);
    let renamed =
        studiocut_ai::rename_asset(&project, asset_id, "  Interview take 2  ".into()).unwrap();
    assert_eq!(renamed.assets[0].name, "Interview take 2");
    assert_eq!(renamed.revision, project.revision + 1);
    assert_eq!(renamed.assets[0].id, asset_id);
    assert_eq!(renamed.assets[0].source_path, project.assets[0].source_path);
    assert_eq!(project.assets[0].name, "take.wav", "rename must not mutate");

    for bad in ["", "   ", &"x".repeat(121), "bad\0name"] {
        let err = studiocut_ai::rename_asset(&project, asset_id, bad.to_string()).unwrap_err();
        assert!(
            err.contains("1–120"),
            "rename of {bad:?} must fail with the length message, got {err}"
        );
    }
    // Exactly 120 characters is accepted.
    assert!(studiocut_ai::rename_asset(&project, asset_id, "x".repeat(120)).is_ok());
    // Unknown asset.
    assert_eq!(
        studiocut_ai::rename_asset(&project, Uuid::new_v4(), "New".into()).unwrap_err(),
        "Media not found"
    );
}

#[test]
fn remove_asset_refuses_referenced_asset_and_succeeds_otherwise() {
    let (_dir, project, asset_id) = project_with_asset(true);
    let err = studiocut_ai::remove_asset(&project, asset_id).unwrap_err();
    assert!(
        err.contains("Remove the clips"),
        "referenced asset must be refused, got {err}"
    );

    let (_dir, project, asset_id) = project_with_asset(false);
    let removed = studiocut_ai::remove_asset(&project, asset_id).unwrap();
    assert!(removed.assets.is_empty());
    assert_eq!(removed.revision, project.revision + 1);
    assert_eq!(
        studiocut_ai::remove_asset(&project, Uuid::new_v4()).unwrap_err(),
        "Media not found"
    );
}

#[test]
fn relink_keeps_id_and_created_at_and_takes_fresh_probe_fields() {
    let dir = tempfile::tempdir().unwrap();
    let first = sine_wav(dir.path(), "first.wav", 1, 440);
    let asset = media::import_media(&dir.path().join("cache"), &first).unwrap();
    let asset_id = asset.id;
    let created_at = asset.created_at;
    let mut project = create_project("Ops".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 3;
    project.assets.push(asset);
    project.validate().unwrap();

    let second = sine_wav(dir.path(), "second.wav", 2, 880);
    let probed = media::import_media(&dir.path().join("cache"), &second).unwrap();
    assert_ne!(probed.id, asset_id, "fresh probe must be a new asset id");
    let relinked = studiocut_ai::relink_asset(&project, asset_id, probed).unwrap();
    let asset = &relinked.assets[0];
    assert_eq!(asset.id, asset_id, "relink must keep the asset id");
    assert_eq!(asset.created_at, created_at, "relink must keep created_at");
    assert_eq!(asset.name, "second.wav");
    assert_eq!(
        asset.source_path,
        second.canonicalize().unwrap().to_string_lossy()
    );
    assert!((asset.duration.unwrap() - 2.0).abs() < 0.1);
    assert_eq!(relinked.revision, project.revision + 1);
    assert_eq!(
        studiocut_ai::relink_asset(&project, Uuid::new_v4(), relinked.assets[0].clone())
            .unwrap_err(),
        "Media not found"
    );
}

#[test]
fn media_missing_reports_moved_source_and_clears_when_restored() {
    let dir = tempfile::tempdir().unwrap();
    let wav = sine_wav(dir.path(), "take.wav", 2, 440);
    let asset = media::import_media(&dir.path().join("cache"), &wav).unwrap();
    let asset_id = asset.id;
    let mut project = create_project("Ops".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 3;
    project.assets.push(asset);
    project.validate().unwrap();

    assert!(studiocut_ai::missing_assets(&project).is_empty());
    let moved = dir.path().join("moved-away.wav");
    fs::rename(&wav, &moved).unwrap();
    assert_eq!(
        studiocut_ai::missing_assets(&project),
        vec![asset_id],
        "moved source must be reported missing"
    );
    fs::rename(&moved, &wav).unwrap();
    assert!(
        studiocut_ai::missing_assets(&project).is_empty(),
        "restored source must clear"
    );
}

#[test]
fn set_markers_round_trips_and_bumps_revision() {
    let (_dir, project, _asset_id) = project_with_asset(false);
    let markers = vec![
        Marker {
            id: Uuid::new_v4(),
            frame: 0,
            label: "Intro".into(),
        },
        Marker {
            id: Uuid::new_v4(),
            frame: 60,
            label: "Hook".into(),
        },
    ];
    let next = studiocut_ai::set_markers(&project, markers.clone()).unwrap();
    assert_eq!(next.markers, markers);
    assert_eq!(next.revision, project.revision + 1);
    assert_eq!(
        project.markers,
        Vec::<Marker>::new(),
        "input must not mutate"
    );

    // Replacing the list replaces it wholesale.
    let cleared = studiocut_ai::set_markers(&next, vec![]).unwrap();
    assert!(cleared.markers.is_empty());
    assert_eq!(cleared.revision, next.revision + 1);

    // Invalid markers fail validation and leave the project untouched.
    let bad_label = vec![Marker {
        id: Uuid::new_v4(),
        frame: 0,
        label: "   ".into(),
    }];
    assert!(studiocut_ai::set_markers(&project, bad_label).is_err());
    let duplicate = vec![
        Marker {
            id: Uuid::new_v4(),
            frame: 0,
            label: "One".into(),
        },
        Marker {
            id: markers[0].id,
            frame: 30,
            label: "Two".into(),
        },
        Marker {
            id: markers[0].id,
            frame: 60,
            label: "Three".into(),
        },
    ];
    assert!(studiocut_ai::set_markers(&project, duplicate).is_err());
}
