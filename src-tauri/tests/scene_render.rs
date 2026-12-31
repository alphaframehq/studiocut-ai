//! Synthetic PNG frames exercise the same native handoff as the live WebGL
//! scene engine. Actual Three.js rendering is independently browser-tested.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant},
};
use studiocut_ai::{
    create_project,
    edl::Effects,
    filtergraph::{compile, ExportSettings},
    finishing::{ClipMask, Finishing, MaskShape, TransformKey},
    media::{ffmpeg_path, import_media},
    render::ExportManager,
    scene3d::{create_scene_asset, Scene3D, SceneCamera, SceneLight},
    scene_frames::SceneFrames,
    timeline::{Clip, Track},
};
use uuid::Uuid;

fn configuration() -> ExportSettings {
    ExportSettings {
        encoder: "libx264".into(),
        fps: 30,
        ..Default::default()
    }
}
fn track(
    asset_id: Uuid,
    name: &str,
    source_in: u32,
    duration: u32,
    effects: Option<Effects>,
) -> Track {
    Track {
        id: Uuid::new_v4(),
        name: name.into(),
        kind: "video".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![Clip {
            id: Uuid::new_v4(),
            asset_id,
            link_id: None,
            start: 0,
            source_in,
            duration,
            effects,
            caption: None,
        }],
    }
}
fn png(root: &Path, color: &str) -> String {
    let path = root.join(format!("{color}.png"));
    let source=format!("color=c=black@0.0:s=1920x1080:r=30,format=rgba,drawbox=x=480:y=270:w=960:h=540:color={color}@0.5:t=fill:replace=1");
    assert!(Command::new(ffmpeg_path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            &source,
            "-frames:v",
            "1",
            "-threads",
            "1",
            "-c:v",
            "png",
            "-pix_fmt",
            "rgba"
        ])
        .arg(&path)
        .status()
        .unwrap()
        .success());
    STANDARD.encode(fs::read(path).unwrap())
}
#[test]
fn exact_scene_lease_rejects_replay_and_preserves_alpha_through_native_export() {
    let root = tempfile::tempdir().unwrap();
    let mut project = create_project("Scene bridge".into(), 1920, 1080, 30).unwrap();
    let scene_id = Uuid::new_v4();
    let scene = Scene3D {
        version: 1,
        duration_frames: 31,
        objects: vec![],
        camera: SceneCamera {
            position: [0.0, 0.0, 5.0],
            target: [0.0, 0.0, 0.0],
            fov: 45.0,
        },
        light: SceneLight {
            position: [3.0, 5.0, 5.0],
            color: "#FFFFFF".into(),
            intensity: 1.0,
        },
        background: None,
    };
    project = create_scene_asset(&project, scene_id, "Editable scene", scene, 1).unwrap();
    // Use source frames 29 and 30, straddling the independently verified
    // 30fps chunk boundary. Earlier red frames must never replace them.
    let finishing = Finishing {
        mask: Some(ClipMask {
            shape: MaskShape::Rectangle,
            x: 0.5,
            y: 0.5,
            width: 0.8,
            height: 0.8,
            feather: 0.0,
        }),
        transforms: vec![TransformKey {
            frame: 0,
            scale: 0.8,
            x: 0.0,
            y: 0.0,
            opacity: 0.5,
        }],
        ..Default::default()
    };
    project.tracks.push(track(
        scene_id,
        "Scene",
        29,
        2,
        Some(Effects {
            finishing: Some(finishing),
            ..Default::default()
        }),
    ));
    let blue = root.path().join("blue.mp4");
    assert!(Command::new(ffmpeg_path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=64x36:r=30:d=0.2",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-pix_fmt",
            "yuv420p"
        ])
        .arg(&blue)
        .status()
        .unwrap()
        .success());
    let base = import_media(&root.path().join("media-cache"), &blue).unwrap();
    project
        .tracks
        .push(track(base.id, "Background", 0, 2, None));
    project.assets.push(base);
    project.validate().unwrap();
    let settings = configuration();
    assert!(compile(&project, &settings)
        .unwrap_err()
        .contains("lease missing"));
    let manager = ExportManager::default();
    let output = root.path().join("scene-final.mp4");
    assert!(manager
        .start(project.clone(), output.clone(), settings.clone())
        .unwrap_err()
        .contains("frame lease"));
    let red = png(root.path(), "red");
    let lime = png(root.path(), "lime");
    let white = png(root.path(), "white");
    let frames = SceneFrames::default();
    let cache = root.path().join("scene-cache");
    let mut wrong = settings.clone();
    wrong.fps = 25;
    assert!(frames.begin(&project, &wrong, &cache).is_err());
    let plan = frames.begin(&project, &settings, &cache).unwrap();
    assert_eq!(plan.assets.len(), 1);
    assert_eq!(plan.assets[0].asset_id, scene_id);
    assert_eq!(plan.assets[0].frame_count, 31);
    assert!(frames
        .push_frame(&project, plan.token, scene_id, 1, &red)
        .is_err());
    assert_eq!(
        fs::read_dir(&cache).unwrap().count(),
        0,
        "out-of-order failure cleaned staging"
    );
    let plan = frames.begin(&project, &settings, &cache).unwrap();
    let mut stale = project.clone();
    stale.assets[0].scene3d.as_mut().unwrap().camera.fov = 50.0;
    assert_eq!(stale.revision, project.revision);
    assert!(frames
        .push_frame(&stale, plan.token, scene_id, 0, &red)
        .is_err());
    assert_eq!(
        fs::read_dir(&cache).unwrap().count(),
        0,
        "same revision mutation rejected"
    );
    let plan = frames.begin(&project, &settings, &cache).unwrap();
    frames
        .push_frame(&project, plan.token, scene_id, 0, &red)
        .unwrap();
    assert!(frames
        .push_frame(&project, plan.token, scene_id, 0, &red)
        .is_err());
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    let plan = frames.begin(&project, &settings, &cache).unwrap();
    assert!(frames.take(&project, plan.token, &settings).is_err());
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    let plan = frames.begin(&project, &settings, &cache).unwrap();
    let cancelled = plan.token;
    frames.cancel(cancelled).unwrap();
    frames.cancel(cancelled).unwrap();
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    let plan = frames.begin(&project, &settings, &cache).unwrap();
    frames.cancel(cancelled).unwrap(); // stale cancellation cannot destroy newer staging
    for frame in 0..31 {
        let png = if frame == 29 {
            &lime
        } else if frame == 30 {
            &white
        } else {
            &red
        };
        frames
            .push_frame(&project, plan.token, scene_id, frame, png)
            .unwrap();
    }
    let lease = frames.take(&project, plan.token, &settings).unwrap();
    assert!(frames.take(&project, plan.token, &settings).is_err());
    frames.cancel(plan.token).unwrap(); // handed off; native render owns cleanup
    let original = project.clone();
    let job = manager
        .start_with_scene_sources(project.clone(), output.clone(), settings, None, Some(lease))
        .unwrap();
    let started = Instant::now();
    loop {
        let snapshot = manager.status(Some(job.id), None).unwrap().unwrap();
        if snapshot.state == "completed" {
            assert!(snapshot.disclosure.contains("live 3D scene source"));
            break;
        }
        if snapshot.state == "failed" || snapshot.state == "cancelled" {
            panic!("{snapshot:?}");
        }
        assert!(
            started.elapsed() < Duration::from_secs(90),
            "scene export timed out"
        );
        thread::sleep(Duration::from_millis(25));
    }
    let progress = manager
        .progress(Some(job.id), Some(job.sequence))
        .unwrap()
        .unwrap();
    assert!(progress.events.iter().any(|s| s
        .disclosure
        .contains("Verified lossless 3D alpha chunk 1/2")));
    assert!(progress.events.iter().any(|s| s
        .disclosure
        .contains("Verified lossless 3D alpha chunk 2/2")));
    // The background thread drops its lease after publishing the result.
    for _ in 0..20 {
        if fs::read_dir(&cache).unwrap().count() == 0 {
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        fs::read_dir(&cache).unwrap().count(),
        0,
        "render lease cleaned"
    );
    assert_eq!(project, original);
    assert_eq!(project.assets[0].source_path, format!("scene3d:{scene_id}"));
    let result = Command::new(ffmpeg_path())
        .args(["-v", "error", "-i"])
        .arg(&output)
        .args([
            "-an",
            "-vf",
            "scale=100:100",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ])
        .output()
        .unwrap();
    assert!(result.status.success(), "{:?}", result.stderr);
    assert_eq!(result.stdout.len(), 2 * 100 * 100 * 3);
    let pixel = |frame: usize, x: usize, y: usize| {
        let i = (frame * 10000 + y * 100 + x) * 3;
        &result.stdout[i..i + 3]
    };
    for frame in 0..2 {
        let p = pixel(frame, 5, 5);
        assert!(
            p[0] < 20 && p[1] < 20 && p[2] > 220,
            "transparent exterior {p:?}"
        );
    }
    let green = pixel(0, 50, 50);
    assert!(
        green[0] < 25 && green[1] > 35 && green[1] < 100 && green[2] > 145,
        "first used frame {green:?}"
    );
    let white = pixel(1, 50, 50);
    assert!(
        white[0] > 35 && white[0] < 100 && white[1] > 35 && white[2] > 220,
        "second used frame {white:?}"
    );
}
