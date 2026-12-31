use std::fs;
use studiocut_ai::{create_project, load_project, save_project, MAX_PROJECT_BYTES};

#[test]
fn create_atomic_save_replace_and_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("edit with spaces.studiocut");
    let mut project = create_project("  First edit  ".into(), 1920, 1080, 30).unwrap();
    assert_eq!(project.name, "First edit");
    save_project(&project, &path).unwrap();
    assert_eq!(load_project(&path).unwrap(), project);
    let original = fs::File::open(&path).unwrap();
    project.name = "Second edit".into();
    // On Windows the open handle on the destination blocks the replace
    // (Rust opens files without FILE_SHARE_DELETE), so release it first.
    // Unix keeps the handle open to verify the old inode is untouched.
    #[cfg(not(unix))]
    drop(original);
    save_project(&project, &path).unwrap();
    assert_eq!(load_project(&path).unwrap(), project);
    #[cfg(unix)]
    {
        let old: studiocut_ai::Project = serde_json::from_reader(original).unwrap();
        assert_eq!(
            old.name, "First edit",
            "Replacement must not rewrite the original inode"
        );
    }
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
}

#[test]
fn rejects_invalid_boundaries_and_preserves_existing_files() {
    for size in [15, 8193] {
        assert!(create_project("Edit".into(), size, 1080, 30).is_err());
    }
    for size in [16, 8192] {
        assert!(create_project("Edit".into(), size, size, 30).is_ok());
    }
    assert!(create_project(" ".into(), 1920, 1080, 30).is_err());
    assert!(create_project("a".repeat(121), 1920, 1080, 30).is_err());
    assert!(create_project("Edit".into(), 1920, 1080, 29).is_err());
    let directory = tempfile::tempdir().unwrap();
    let project = create_project("Edit".into(), 1920, 1080, 30).unwrap();
    for name in ["source.mp4", "not-a-project.studiocut"] {
        let path = directory.path().join(name);
        fs::write(&path, b"untouched").unwrap();
        assert!(save_project(&project, &path).is_err());
        assert_eq!(fs::read(path).unwrap(), b"untouched");
    }
    let path = directory.path().join("valid.studiocut");
    save_project(&project, &path).unwrap();
    let before = fs::read(&path).unwrap();
    let mut invalid = project;
    invalid.settings.width = 0;
    assert!(save_project(&invalid, &path).is_err());
    assert_eq!(fs::read(&path).unwrap(), before);
    assert!(save_project(&invalid, &directory.path().join("missing/file.studiocut")).is_err());
    fs::write(&path, vec![b' '; MAX_PROJECT_BYTES as usize + 1]).unwrap();
    assert!(load_project(&path).unwrap_err().contains("exceeds"));
    fs::write(&path, b"{broken").unwrap();
    assert!(load_project(&path).is_err());
    assert!(load_project(&directory.path().join("missing.studiocut")).is_err());
}

#[test]
fn autosave_backup_round_trips_as_a_valid_project() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("edit.studiocut");
    let project = create_project("Backup".into(), 1920, 1080, 30).unwrap();
    save_project(&project, &path).unwrap();
    let backup = studiocut_ai::autosave_path(&path);
    save_project(&project, &backup).unwrap();
    assert_eq!(load_project(&backup).unwrap(), project);
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
}

#[test]
fn native_recovery_never_writes_or_removes_legacy_sibling() {
    use studiocut_ai::project_file::ProjectFile;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("owned-recovery");
    let path = dir.path().join("edit.studiocut");
    let sibling = dir.path().join("edit.autosave.studiocut");
    let unrelated = create_project("Other project".into(), 1920, 1080, 30).unwrap();
    save_project(&unrelated, &sibling).unwrap();

    let mut draft = create_project("Draft".into(), 1920, 1080, 30).unwrap();
    let mut file = ProjectFile::save_new(&draft, &path).unwrap();
    draft.name = "Updated".into();
    file.save(&root, &draft).unwrap();
    assert_eq!(load_project(&path).unwrap(), draft);
    assert_eq!(load_project(&sibling).unwrap(), unrelated);
    assert!(file.pending_recovery(&root).unwrap().is_none());
}

#[test]
fn stale_native_session_cannot_overwrite_other_project_edits() {
    use studiocut_ai::project_file::ProjectFile;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("owned-recovery");
    let path = dir.path().join("edit.studiocut");
    let base = create_project("Draft".into(), 1920, 1080, 30).unwrap();
    let mut first = ProjectFile::save_new(&base, &path).unwrap();
    let (mut second_project, mut second) = ProjectFile::open(&path).unwrap();
    let mut new = base.clone();
    new.name = "First writer".into();
    first.save(&root, &new).unwrap();
    second_project.name = "Second writer".into();
    assert!(second
        .save(&root, &second_project)
        .unwrap_err()
        .contains("outside"));
    assert_eq!(load_project(&path).unwrap(), new);
    assert!(ProjectFile::save_new(&second_project, &path).is_err());
    assert_eq!(load_project(&path).unwrap(), new);
    let copy = dir.path().join("copy.studiocut");
    ProjectFile::save_new(&second_project, &copy).unwrap();
    assert_eq!(load_project(&copy).unwrap(), second_project);
}

#[test]
fn failed_recovery_write_preserves_original() {
    use studiocut_ai::project_file::ProjectFile;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("not-a-directory");
    fs::write(&root, b"untouched").unwrap();
    let path = dir.path().join("edit.studiocut");
    let base = create_project("Draft".into(), 1920, 1080, 30).unwrap();
    let mut file = ProjectFile::save_new(&base, &path).unwrap();
    let mut draft = base.clone();
    draft.name = "Updated".into();
    assert!(file.save(&root, &draft).is_err());
    assert_eq!(load_project(&path).unwrap(), base);
    assert_eq!(fs::read(root).unwrap(), b"untouched");
}

#[test]
fn portable_decisions_round_trip_undo_and_ignore_changed_sources() {
    use studiocut_ai::{
        ai_gaps::ReframeKeyframe,
        filtergraph::ExportSettings,
        media::Asset,
        render_settings::{FaceTrack, RenderSettings},
        timeline::{Clip, History, Track},
    };
    use uuid::Uuid;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("portable.studiocut");
    let mut base = create_project("Portable mix".into(), 1920, 1080, 30).unwrap();
    base.schema_version = 6;
    let asset = Asset {
        id: Uuid::new_v4(),
        source_path: "/fixture/take.mov".into(),
        name: "take".into(),
        size_bytes: 123,
        modified_ns: "42".into(),
        kind: "video".into(),
        duration: Some(5.0),
        width: Some(1920),
        height: Some(1080),
        fps: Some(30.0),
        video_stream: Some(0),
        audio_stream: Some(1),
        video_codec: Some("h264".into()),
        audio_codec: Some("aac".into()),
        sample_rate: Some(48000),
        channels: Some(2),
        created_at: 0,
        bin: String::new(),
        scene3d: None,
    };
    let clip = Clip {
        id: Uuid::new_v4(),
        asset_id: asset.id,
        link_id: None,
        start: 0,
        source_in: 12,
        duration: 90,
        caption: None,
        effects: None,
    };
    let audio_id = Uuid::new_v4();
    base.tracks = vec![
        Track {
            id: Uuid::new_v4(),
            name: "Picture".into(),
            kind: "video".into(),
            muted: false,
            solo: false,
            locked: false,
            clips: vec![clip.clone()],
        },
        Track {
            id: audio_id,
            name: "Dialogue".into(),
            kind: "audio".into(),
            muted: false,
            solo: false,
            locked: false,
            clips: vec![],
        },
    ];
    let face = FaceTrack {
        target: "9:16".into(),
        asset_id: asset.id,
        source_path: asset.source_path.clone(),
        source_modified_ns: asset.modified_ns.clone(),
        source_size_bytes: asset.size_bytes,
        source_in: clip.source_in,
        duration: clip.duration,
        speed: 1.0,
        keyframes: vec![
            ReframeKeyframe {
                t_seconds: 0.0,
                focus_x: 0.4,
                focus_y: 0.6,
            },
            ReframeKeyframe {
                t_seconds: 3.0,
                focus_x: 0.7,
                focus_y: 0.5,
            },
        ],
    };
    base.assets = vec![asset];
    base.validate().unwrap();
    let legacy = serde_json::to_string(&base).unwrap();
    assert!(!legacy.contains("renderSettings"));
    assert!(serde_json::from_str::<studiocut_ai::Project>(&legacy)
        .unwrap()
        .render_settings
        .is_empty());
    let mut choices = RenderSettings::default();
    choices.track_gains.insert(audio_id, -3.5);
    choices.face_tracks.insert(clip.id, face);
    let mut history = History::default();
    let current = history
        .apply_render_settings(&base, choices.clone(), base.revision)
        .unwrap();
    assert_eq!(current.revision, base.revision + 1);
    assert!(history
        .apply_render_settings(&current, choices.clone(), base.revision)
        .is_err());
    let undo = history.travel(&current, true).unwrap();
    assert!(undo.render_settings.is_empty());
    let restored = history.travel(&undo, false).unwrap();
    assert_eq!(restored.render_settings, choices);
    save_project(&restored, &path).unwrap();
    let reopened = load_project(&path).unwrap();
    assert_eq!(reopened.render_settings, restored.render_settings);
    assert!(!fs::read_to_string(&path).unwrap().contains("ffmpegFilter"));
    let mut export = ExportSettings {
        fill: "cover".into(),
        aspect: "vertical".into(),
        ..Default::default()
    };
    export.track_gains.insert(audio_id.to_string(), 12.0);
    reopened
        .render_settings
        .apply_to_export(&reopened, &mut export);
    assert_eq!(export.track_gains[&audio_id.to_string()], -3.5);
    assert_eq!(export.face_tracks[&clip.id.to_string()].len(), 2);
    let mut retrimmed = reopened.clone();
    retrimmed.tracks[0].clips[0].source_in += 1;
    retrimmed.validate().unwrap();
    retrimmed
        .render_settings
        .apply_to_export(&retrimmed, &mut export);
    assert!(export.face_tracks.is_empty());
    assert_eq!(export.track_gains[&audio_id.to_string()], -3.5);
    let mut relinked = reopened.clone();
    relinked.assets[0].modified_ns = "43".into();
    relinked
        .render_settings
        .apply_to_export(&relinked, &mut export);
    assert!(export.face_tracks.is_empty());

    let mut locked = reopened.clone();
    locked.tracks[1].locked = true;
    let mut changed = choices.clone();
    changed.track_gains.insert(audio_id, 3.0);
    assert!(history
        .apply_render_settings(&locked, changed, locked.revision)
        .is_err());
    let mut invalid = choices;
    invalid.track_gains.insert(audio_id, 13.0);
    assert!(history
        .apply_render_settings(&reopened, invalid, reopened.revision)
        .is_err());
}
