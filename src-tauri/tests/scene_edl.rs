use serde_json::json;
use studiocut_ai::{create_project, edl, timeline::History, Project};
use uuid::Uuid;

fn proposal(p: &Project, operations: serde_json::Value) -> edl::Edl {
    serde_json::from_value(json!({
        "version": 1, "projectId": p.id, "baseRevision": p.revision,
        "summary": "Create a dynamic 3D scene", "operations": operations
    }))
    .unwrap()
}

#[test]
fn editable_scene_proposal_is_durable_revisioned_and_undoable() {
    let p = create_project("3D EDL".into(), 1920, 1080, 30).unwrap();
    let asset = Uuid::new_v4();
    let track = Uuid::new_v4();
    let clip = Uuid::new_v4();
    let scene = json!({
        "version": 1, "durationFrames": 30, "background": null,
        "objects": [{
            "id": Uuid::new_v4(), "name":"Hero", "mesh":"box", "color":"#00CCFF",
            "position":[0,0,0], "rotation":[0,0,0], "scale":[1,1,1],
            "keyframes":[{"frame":29,"position":[1,0,0],"rotation":[0,90,0],"scale":[1,1,1]}]
        }],
        "camera":{"position":[0,2,5],"target":[0,0,0],"fov":45},
        "light":{"position":[3,4,5],"color":"#FFFFFF","intensity":2}
    });
    let first = proposal(
        &p,
        json!([
            {"type":"sceneCreate","assetId":asset,"name":"Hero scene","scene":scene},
            {"type":"addTrack","trackId":track,"name":"3D","kind":"video"},
            {"type":"insert","trackId":track,"clip":{"id":clip,"assetId":asset,"linkId":null,"start":0,"sourceIn":0,"duration":30}}
        ]),
    );
    let mut history = History::default();
    let next = edl::apply(&p, &first, &mut history).unwrap();
    assert_eq!(next.schema_version, 7);
    assert_eq!(next.revision, 1);
    assert_eq!(next.assets[0].kind, "scene3d");
    assert_eq!(next.tracks[0].clips[0].asset_id, asset);
    assert!(edl::apply(&next, &first, &mut history).is_err());
    let mut changed = scene.clone();
    changed["objects"][0]["color"] = json!("#FFAA00");
    let second = proposal(
        &next,
        json!([
            {"type":"sceneUpdate","assetId":asset,"scene":changed},
            {"type":"grade","clipId":clip,"brightness":0.1,"contrast":1,"saturation":1,"balance":[0,0,0]}
        ]),
    );
    let after = edl::apply(&next, &second, &mut history).unwrap();
    assert_eq!(after.schema_version, 7);
    assert_eq!(after.revision, 2);
    assert_ne!(after.assets, next.assets);
    let mut locked = next.clone();
    locked.tracks[0].locked = true;
    assert!(edl::apply(&locked, &second, &mut History::default()).is_err());
    let undone = history.travel(&after, true).unwrap();
    assert_eq!(undone.assets, next.assets);
    assert_eq!(undone.tracks, next.tracks);
    let before = history.travel(&undone, true).unwrap();
    assert_eq!(before.assets, p.assets);
    assert_eq!(before.tracks, p.tracks);
    let redone = history.travel(&before, false).unwrap();
    assert_eq!(redone.assets, next.assets);
    assert_eq!(redone.tracks, next.tracks);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("dynamic.studiocut");
    studiocut_ai::save_project(&after, &file).unwrap();
    assert_eq!(studiocut_ai::load_project(&file).unwrap(), after);
}
