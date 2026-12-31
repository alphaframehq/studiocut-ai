//! Scene context and scope contract. All inputs are synthetic procedural data.
use studiocut_ai::{
    create_project,
    director::{
        context_scoped, plan_vision_frames, scoped_project, validate_scoped_edl, ContextScope,
        VisionRequest,
    },
    edl::{self, Edl, Kind, Operation},
    scene3d::{create_scene_asset, Scene3D},
    timeline::{Clip, Track},
};
use uuid::Uuid;

fn scene() -> Scene3D {
    serde_json::from_value(serde_json::json!({
        "version":1,"durationFrames":31,"objects":[{
            "id":Uuid::new_v4(),"name":"Box","mesh":"box","color":"#67C5E8",
            "position":[0,0,0],"rotation":[0,0,0],"scale":[1,1,1],"keyframes":[]
        }],
        "camera":{"position":[4,3,5],"target":[0,0,0],"fov":45},
        "light":{"position":[3,5,4],"color":"#FFFFFF","intensity":2},"background":null
    }))
    .unwrap()
}
fn clip(id: Uuid, asset: Uuid, start: u32) -> Clip {
    Clip {
        id,
        asset_id: asset,
        link_id: None,
        start,
        source_in: 0,
        duration: 31,
        caption: None,
        effects: None,
    }
}
#[test]
fn scene_scope_exports_only_selected_metadata_and_refuses_shared_source_update() {
    let base = create_project("Scene scope".into(), 1920, 1080, 30).unwrap();
    let asset = Uuid::new_v4();
    let unrelated = Uuid::new_v4();
    let project = create_scene_asset(&base, asset, "Selected", scene(), 0).unwrap();
    let mut project = create_scene_asset(&project, unrelated, "Unrelated", scene(), 0).unwrap();
    let selected = Uuid::new_v4();
    project.tracks.push(Track {
        id: Uuid::new_v4(),
        name: "Pictures".into(),
        kind: "video".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![
            clip(selected, asset, 0),
            clip(Uuid::new_v4(), asset, 31),
            clip(Uuid::new_v4(), unrelated, 62),
        ],
    });
    project.validate().unwrap();
    let scope = ContextScope::Clip { clip_id: selected };
    let scoped = scoped_project(&project, &scope).unwrap();
    let catalog = context_scoped(&project, &scope).unwrap();
    let assets = catalog.data["assets"].as_array().unwrap();
    assert_eq!(assets.len(), 1);
    assert_eq!(assets[0]["id"], asset.to_string());
    assert_eq!(assets[0]["frames"], 31);
    assert_eq!(assets[0]["scene3d"]["durationFrames"], 31);
    assert!(!catalog.data.to_string().contains("scene3d:"));
    assert!(!catalog.data.to_string().contains("Unrelated"));
    let vision = VisionRequest {
        enabled: true,
        reference_clips: Some(vec![selected]),
        ..Default::default()
    };
    assert!(
        plan_vision_frames(&scoped, &vision).is_empty(),
        "virtual picture sources are not footage paths"
    );
    let mut changed = project.assets[0].scene3d.clone().unwrap();
    changed.background = Some("#112233".into());
    let update = Edl {
        version: 1,
        project_id: project.id,
        base_revision: project.revision,
        summary: "Change background".into(),
        operations: vec![Operation::SceneUpdate {
            asset_id: asset,
            scene: changed,
        }],
    };
    assert!(edl::compile(&project, &update).is_ok());
    assert!(validate_scoped_edl(&project, &scoped, &update)
        .unwrap_err()
        .contains("outside the selected scope"));
}

#[test]
fn scene_creation_and_placement_are_kept_as_one_valid_ordered_plan() {
    let project = create_project("Scene creation".into(), 1920, 1080, 30).unwrap();
    let asset = Uuid::new_v4();
    let track = Uuid::new_v4();
    let draft = Edl {
        version: 1,
        project_id: project.id,
        base_revision: project.revision,
        summary: "Create scene".into(),
        operations: vec![
            Operation::SceneCreate {
                asset_id: asset,
                name: "Generated scene".into(),
                scene: scene(),
            },
            Operation::AddTrack {
                track_id: track,
                name: "3D".into(),
                kind: Kind::Video,
            },
            Operation::Insert {
                track_id: track,
                clip: clip(Uuid::new_v4(), asset, 0),
            },
        ],
    };
    assert!(edl::compile(&project, &draft).is_ok());
    let (kept, dropped) = studiocut_ai::agents::qa_validate(&project, &draft);
    assert_eq!(kept.len(), 3);
    assert!(dropped.is_empty());
}
