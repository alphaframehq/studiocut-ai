use serde_json::json;
use studiocut_ai::{
    create_project, load_project, media, missing_assets, save_project,
    scene3d::{self, Scene3D},
    timeline::{Clip, History, Track},
};
use uuid::Uuid;

fn fixture(duration: u32) -> Scene3D {
    serde_json::from_value(json!({
        "version":1,"durationFrames":duration,"background":null,
        "camera":{"position":[4,3,5],"target":[0,0,0],"fov":45},
        "light":{"position":[3,5,4],"color":"#FFFFFF","intensity":2},
        "objects":[{"id":Uuid::new_v4(),"name":"Cube","mesh":"box","color":"#67C5E8","position":[0,0,0],"rotation":[0,0,0],"scale":[1,1,1],
            "keyframes":[{"frame":4,"position":[4,0,0],"rotation":[0,90,0],"scale":[2,2,2]}]}]
    })).unwrap()
}
fn scene_track(id: Uuid, duration: u32, locked: bool) -> Track {
    Track {
        id: Uuid::new_v4(),
        name: "Scene".into(),
        kind: "video".into(),
        muted: false,
        solo: false,
        locked,
        clips: vec![Clip {
            id: Uuid::new_v4(),
            asset_id: id,
            link_id: None,
            start: 0,
            source_in: 0,
            duration,
            caption: None,
            effects: None,
        }],
    }
}

#[test]
fn scene_asset_transaction_is_portable_and_uses_shared_history() {
    let base = create_project("Scene test".into(), 640, 360, 30).unwrap();
    let scene = fixture(17);
    let id = Uuid::new_v4();
    let mut history = History::default();
    let mut candidate = scene3d::create_scene_asset(
        &base,
        id,
        "  Editable shot  ",
        scene.clone(),
        base.created_at,
    )
    .unwrap();
    assert_eq!(candidate.revision, base.revision);
    candidate.revision += 1;
    let created = history.apply_scene_change(&base, candidate).unwrap();
    let asset = &created.assets[0];
    assert_eq!(created.schema_version, 7);
    assert_eq!(asset.source_path, format!("scene3d:{id}"));
    assert_eq!(asset.source_frame_limit(30), 17);
    assert_eq!(asset.name, "Editable shot");
    assert!(missing_assets(&created).is_empty());
    assert!(media::verified_source(asset)
        .unwrap_err()
        .contains("procedural"));
    let temp = tempfile::tempdir().unwrap();
    assert!(media::media_preview(temp.path(), asset)
        .err()
        .unwrap()
        .contains("scene renderer"));
    let undone = history.travel(&created, true).unwrap();
    assert!(undone.assets.is_empty());
    let restored = history.travel(&undone, false).unwrap();
    assert_eq!(restored.assets[0].scene3d.as_ref(), Some(&scene));
    let edited = history
        .apply(
            &restored,
            vec![scene_track(id, 17, false)],
            restored.revision,
        )
        .unwrap();
    assert_eq!(edited.schema_version, 7);
    assert!(history
        .apply(&edited, edited.tracks.clone(), edited.revision - 1)
        .is_err());
    let mut changed = scene.clone();
    changed.objects[0].color = "#112233".into();
    let mut next = scene3d::update_scene_asset(&edited, id, changed.clone()).unwrap();
    next.revision += 1;
    let updated = history.apply_scene_change(&edited, next).unwrap();
    let previous = history.travel(&updated, true).unwrap();
    assert_eq!(previous.assets[0].scene3d.as_ref(), Some(&scene));
    assert_eq!(previous.tracks, edited.tracks);
    let redo = history.travel(&previous, false).unwrap();
    assert_eq!(redo.assets[0].scene3d.as_ref(), Some(&changed));
    let path = temp.path().join("Scene.studiocut");
    save_project(&redo, &path).unwrap();
    assert_eq!(load_project(&path).unwrap(), redo);
}

#[test]
fn scene_update_is_bounded_and_locked_references_cannot_change() {
    let base = create_project("Scene limits".into(), 640, 360, 25).unwrap();
    let scene = fixture(12);
    let id = Uuid::new_v4();
    let mut project =
        scene3d::create_scene_asset(&base, id, "Shot", scene.clone(), base.created_at).unwrap();
    project.revision = 1;
    project.tracks = vec![scene_track(id, 12, true)];
    project.validate().unwrap();
    let mut changed = scene.clone();
    changed.objects[0].position = [1.0, 0.0, 0.0];
    assert!(scene3d::update_scene_asset(&project, id, changed)
        .unwrap_err()
        .contains("Unlock"));
    project.tracks[0].locked = false;
    let shorter = fixture(5);
    let mut next = scene3d::update_scene_asset(&project, id, shorter).unwrap();
    next.revision += 1;
    assert!(History::default()
        .apply_scene_change(&project, next)
        .is_err());
    let mut fake = project.clone();
    fake.assets[0].source_path = "C:/fake.mov".into();
    assert!(fake.validate().is_err());
    let mut fake = project.clone();
    fake.assets[0].duration = Some(3.0);
    assert!(fake.validate().is_err());
    let mut old = project.clone();
    old.schema_version = 6;
    assert!(old.validate().is_err());
    let mut linked = project.clone();
    linked.tracks[0].clips[0].link_id = Some(Uuid::new_v4());
    assert!(linked.validate().is_err());
}

#[test]
fn scene_schema_strict_validation_and_source_frame_interpolation() {
    let scene = fixture(10);
    scene.validate().unwrap();
    assert_eq!(scene.objects[0].transform_at(2.0).position, [2.0, 0.0, 0.0]);
    assert_eq!(
        scene.objects[0].transform_at(2.0).rotation,
        [0.0, 45.0, 0.0]
    );
    assert_eq!(scene.objects[0].transform_at(9.0).scale, [2.0, 2.0, 2.0]);
    let mut invalid = scene.clone();
    invalid.objects[0].scale[0] = f64::INFINITY;
    assert!(invalid.validate().is_err());
    let mut invalid = scene.clone();
    invalid.objects.push(invalid.objects[0].clone());
    assert!(invalid.validate().is_err());
    let mut invalid = scene.clone();
    let duplicate_key = invalid.objects[0].keyframes[0].clone();
    invalid.objects[0].keyframes.push(duplicate_key);
    assert!(invalid.validate().is_err());
    let mut value = serde_json::to_value(&scene).unwrap();
    value.as_object_mut().unwrap().remove("background");
    assert!(serde_json::from_value::<Scene3D>(value).is_err());
    let mut value = serde_json::to_value(&scene).unwrap();
    value["objects"][0]["mesh"] = json!("unsupported-file");
    assert!(serde_json::from_value::<Scene3D>(value).is_err());
}

#[test]
fn scene_history_never_undoes_unrelated_file_media_changes() {
    let mut base = create_project("Scene + footage".into(), 640, 360, 30).unwrap();
    base.schema_version = 2;
    let real_id = Uuid::new_v4();
    base.assets.push(media::Asset {
        id: real_id,
        source_path: "/not/probed/test.mp4".into(),
        name: "Original file title".into(),
        size_bytes: 1,
        modified_ns: "0".into(),
        kind: "video".into(),
        duration: Some(1.0),
        width: Some(640),
        height: Some(360),
        fps: Some(30.0),
        video_stream: Some(0),
        audio_stream: None,
        video_codec: None,
        audio_codec: None,
        sample_rate: None,
        channels: None,
        created_at: base.created_at,
        bin: String::new(),
        scene3d: None,
    });
    let id = Uuid::new_v4();
    let mut next =
        scene3d::create_scene_asset(&base, id, "Scene", fixture(12), base.created_at).unwrap();
    next.revision += 1;
    let mut history = History::default();
    let mut created = history.apply_scene_change(&base, next).unwrap();
    // Existing file metadata changes are not part of ordinary timeline history.
    created = studiocut_ai::rename_asset(&created, real_id, "Renamed file".into()).unwrap();
    let undone = history.travel(&created, true).unwrap();
    assert_eq!(undone.assets.len(), 1);
    assert_eq!(undone.assets[0].name, "Renamed file");
    let redo = history.travel(&undone, false).unwrap();
    assert_eq!(redo.assets[0].name, "Renamed file");
    assert_eq!(redo.assets[1].id, id);
}

#[test]
fn scene_identity_collisions_and_face_tracking_records_fail_closed() {
    use studiocut_ai::{
        ai_gaps::ReframeKeyframe,
        render_settings::{FaceTrack, RenderSettings},
    };
    let base = create_project("Scene identity".into(), 640, 360, 30).unwrap();
    let scene = fixture(12);
    let id = Uuid::new_v4();
    let mut project =
        scene3d::create_scene_asset(&base, id, "Shot", scene.clone(), base.created_at).unwrap();
    project.revision = 1;
    project.tracks = vec![scene_track(id, 12, false)];
    project.validate().unwrap();
    let track_id = project.tracks[0].id;
    let clip = project.tracks[0].clips[0].clone();
    let marker = Uuid::new_v4();
    project.markers.push(studiocut_ai::Marker {
        id: marker,
        frame: 0,
        label: "Start".into(),
    });
    for occupied in [id, project.id, track_id, clip.id, marker] {
        assert!(scene3d::create_scene_asset(
            &project,
            occupied,
            "Collision",
            scene.clone(),
            project.created_at
        )
        .is_err());
    }
    // Existing link UUIDs are part of the shared timeline ID space too.
    let mut with_link = project.clone();
    let link = Uuid::new_v4();
    with_link.tracks[0].clips[0].link_id = Some(link);
    assert!(scene3d::create_scene_asset(
        &with_link,
        link,
        "Collision",
        scene.clone(),
        project.created_at
    )
    .is_err());
    let mut corrupt = project.clone();
    corrupt.tracks[0].id = id;
    assert!(corrupt.validate().unwrap_err().contains("collides"));

    let asset = &project.assets[0];
    let plan = FaceTrack {
        target: "9:16".into(),
        asset_id: id,
        source_path: asset.source_path.clone(),
        source_modified_ns: asset.modified_ns.clone(),
        source_size_bytes: asset.size_bytes,
        source_in: 0,
        duration: 12,
        speed: 1.0,
        keyframes: vec![ReframeKeyframe {
            t_seconds: 0.0,
            focus_x: 0.5,
            focus_y: 0.5,
        }],
    };
    assert!(!plan.matches(&project, &clip));
    let mut settings = RenderSettings::default();
    settings.face_tracks.insert(clip.id, plan.clone());
    assert!(settings.validate_change(&project).is_err());
    let mut loaded = project.clone();
    loaded.render_settings = settings.clone();
    assert!(loaded.validate().is_err());
    // Disguise the virtual fingerprint as ordinary file metadata and an
    // orphaned clip. The existing virtual asset identity still rejects it.
    let mut disguised = plan.clone();
    disguised.source_path = "/not-probed/file.mp4".into();
    let mut orphan = RenderSettings::default();
    orphan.face_tracks.insert(Uuid::new_v4(), disguised.clone());
    assert!(orphan.validate_for_project(&project).is_err());
    // Conversely, a forged file asset ID cannot make a scene clip eligible.
    disguised.asset_id = Uuid::new_v4();
    let mut forged = RenderSettings::default();
    forged.face_tracks.insert(clip.id, disguised.clone());
    assert!(forged.validate_for_project(&project).is_err());
    let mut real_orphan = RenderSettings::default();
    real_orphan.face_tracks.insert(Uuid::new_v4(), disguised);
    assert!(real_orphan.validate_for_project(&project).is_ok());

    let mut fake = asset.clone();
    fake.kind = "video".into();
    fake.source_path = "/not-probed/virtual-disguise.mp4".into();
    assert!(media::verified_source(&fake)
        .unwrap_err()
        .contains("procedural"));
    let root = tempfile::tempdir().unwrap();
    assert!(media::media_preview(root.path(), &fake).is_err());
    let proxy = studiocut_ai::proxy::proxy_status(root.path(), &fake);
    assert!(proxy
        .error
        .as_deref()
        .unwrap_or_default()
        .contains("scenes"));
    assert!(studiocut_ai::proxy::generate_proxy(root.path(), &fake, "cpu").is_err());
    assert!(studiocut_ai::proxy::export_source(root.path(), &fake, true).is_err());
    let mut fake = asset.clone();
    fake.kind = "video".into();
    fake.scene3d = None;
    fake.source_path = format!("SCENE3D:{id}");
    assert!(media::verified_source(&fake)
        .unwrap_err()
        .contains("procedural"));
    assert!(fake.validate().is_err());
}

#[test]
fn scene_uuid_and_unicode_name_validation_match_editor_contract() {
    let mut scene = fixture(10);
    // Version nibble is 4, but the variant nibble is not RFC 4122.
    scene.objects[0].id = Uuid::parse_str("123e4567-e89b-42d3-0456-426614174000").unwrap();
    assert!(scene.validate().is_err());
    let mut scene = fixture(10);
    scene.objects[0].name = "\u{feff}\u{85}".into();
    assert!(scene.validate().is_err());
    assert_eq!(
        scene3d::trim_scene_name("\u{85}\u{feff}Shot\u{feff}"),
        "Shot"
    );
}
