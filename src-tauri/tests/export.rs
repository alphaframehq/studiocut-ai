use std::{
    fs,
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant},
};
use studiocut_ai::{
    create_project,
    edl::{Effects, Lut},
    filtergraph::{compile, ExportSettings},
    finishing::{preset, validate_cube, Finishing, TransformKey},
    media::{ffmpeg_path, ffprobe_path, import_media},
    render::{parse_progress, ExportManager, Snapshot},
    timeline::{Clip, Track},
};
use uuid::Uuid;
fn settings() -> ExportSettings {
    ExportSettings {
        container: "mp4".into(),
        height: 1080,
        fps: 30,
        encoder: "libx264".into(),
        ..Default::default()
    }
}
fn fixture(root: &Path) -> studiocut_ai::Project {
    let source = root.join("source ' [clip].mp4");
    assert!(Command::new(ffmpeg_path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x90:rate=30:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=2",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest"
        ])
        .arg(&source)
        .status()
        .unwrap()
        .success());
    let mut p = create_project("Export integration".into(), 1920, 1080, 30).unwrap();
    p.schema_version = 6;
    let asset = import_media(&root.join("cache"), &source).unwrap();
    for kind in ["video", "audio"] {
        let mut f = Finishing::default();
        if kind == "video" {
            f.brightness = 0.02;
            f.cube = Some(preset("warm").unwrap());
            f.transforms = vec![
                TransformKey {
                    frame: 0,
                    scale: 0.8,
                    x: 0.0,
                    y: 0.0,
                    opacity: 0.6,
                },
                TransformKey {
                    frame: 60,
                    scale: 1.0,
                    x: 0.1,
                    y: 0.0,
                    opacity: 1.0,
                },
            ];
        } else {
            f.role = "voice".into();
            f.denoise = true;
            f.level = true;
        }
        p.tracks.push(Track {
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
                start: 6,
                source_in: 3,
                duration: 24,
                caption: None,
                effects: Some(Effects {
                    finishing: Some(f),
                    ..Default::default()
                }),
            }],
        });
    }
    let mut music = p.tracks[1].clone();
    music.id = Uuid::new_v4();
    music.name = "BGM".into();
    music.clips[0].id = Uuid::new_v4();
    let f = music.clips[0]
        .effects
        .as_mut()
        .unwrap()
        .finishing
        .as_mut()
        .unwrap();
    f.role = "music".into();
    f.auto_duck = true;
    f.speed = 1.5;
    p.tracks.push(music);
    let mut overlay = p.tracks[0].clone();
    overlay.id = Uuid::new_v4();
    overlay.clips[0].id = Uuid::new_v4();
    overlay.clips[0].start = 0;
    overlay.clips[0].duration = 12;
    overlay.clips[0].effects = Some(Effects {
        lut: Some(Lut::Cool),
        ..Default::default()
    });
    p.tracks.push(overlay);
    p.tracks.push(Track {
        id: Uuid::new_v4(),
        name: "Captions".into(),
        kind: "caption".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![Clip {
            id: Uuid::new_v4(),
            asset_id: asset.id,
            link_id: None,
            start: 6,
            source_in: 3,
            duration: 24,
            effects: None,
            caption: Some(studiocut_ai::timeline::Caption {
                preset: "neon".into(),
                timing: "word".into(),
                words: vec![studiocut_ai::timeline::CaptionWord {
                    text: "Real {export} \\ test".into(),
                    start: 3,
                    end: 27,
                }],
            }),
        }],
    });
    p.assets.push(asset);
    p.validate().unwrap();
    p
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
#[test]
fn real_export_progress_reconnect_cancellation_and_atomic_publication() {
    let root = tempfile::tempdir().unwrap();
    let p = fixture(root.path());
    let a = compile(&p, &settings()).unwrap();
    let b = compile(&p, &settings()).unwrap();
    assert_eq!(a, b);
    for filter in [
        "overlay=",
        "afftdn=",
        "acompressor=",
        "sidechaincompress=",
        "lut3d=",
        "ass=",
        "geq=",
        "atempo=1.50000000",
    ] {
        assert!(a.graph.contains(filter), "{filter}");
    }
    // geq must precede the animated scale: geq requires constant-size
    // frames, while scale with eval=frame changes the size on every
    // frame, which FFmpeg 9 rejects at geq. (The audio volume filter
    // also uses eval=frame, so the needle must be the scale itself.)
    let geq = a.graph.find("geq=").expect("geq in graph");
    let animated = a
        .graph
        .find("scale=w='max(2,trunc(")
        .expect("animated scale in graph");
    assert!(geq < animated, "geq must come before the animated scale");
    let manager = ExportManager::default();
    let output = root.path().join("finished.mp4");
    let initial = manager
        .start(p.clone(), output.clone(), settings())
        .unwrap();
    assert!(manager
        .start(p.clone(), root.path().join("other.mp4"), settings())
        .is_err());
    let reader1 = manager.clone();
    let reader2 = manager.clone();
    let id = initial.id;
    let client = thread::spawn(move || {
        let mut sequence = 0;
        for _ in 0..10 {
            let s = reader1.status(Some(id), Some(sequence)).unwrap().unwrap();
            assert!(s.sequence >= sequence);
            sequence = s.sequence;
            thread::sleep(Duration::from_millis(25));
        }
        sequence
    });
    let before = reader2.status(Some(id), None).unwrap().unwrap();
    assert_eq!(before.version, 1);
    let final_state = wait(&manager, id);
    assert_eq!(final_state.state, "completed", "{final_state:?}");
    assert_eq!(final_state.progress, 1.0);
    assert!(
        final_state.disclosure.contains("LUFS integrated"),
        "{final_state:?}"
    );
    assert!(
        final_state.disclosure.contains("dBTP true peak"),
        "{final_state:?}"
    );
    assert!(client.join().unwrap() >= initial.sequence);
    let replay = reader2
        .status(Some(id), Some(before.sequence))
        .unwrap()
        .unwrap();
    assert_eq!(replay.state, "completed");
    assert!(replay.sequence > before.sequence);
    assert!(output.is_file());
    assert_eq!(manager.cancel(id).unwrap().state, "completed");
    let bytes = fs::read(&output).unwrap();
    assert!(manager
        .start(p.clone(), output.clone(), settings())
        .is_err());
    assert_eq!(bytes, fs::read(&output).unwrap());
    let mut long = p.clone();
    long.tracks[0].clips[0].start = 3000;
    let cancel_path = root.path().join("cancelled.mp4");
    let job = manager
        .start(long, cancel_path.clone(), settings())
        .unwrap();
    let deadline = Instant::now();
    loop {
        let s = manager.status(Some(job.id), None).unwrap().unwrap();
        if s.state == "rendering" {
            break;
        }
        assert!(
            !["failed", "completed"].contains(&s.state.as_str()),
            "{s:?}"
        );
        assert!(deadline.elapsed() < Duration::from_secs(20));
        thread::sleep(Duration::from_millis(10));
    }
    thread::sleep(Duration::from_millis(100));
    manager.cancel(job.id).unwrap();
    manager.cancel(job.id).unwrap();
    assert_eq!(wait(&manager, job.id).state, "cancelled");
    assert!(!cancel_path.exists());
    assert!(!fs::read_dir(root.path()).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".studiocut-export-")));
    assert_eq!(fs::read(&output).unwrap(), bytes);
}
#[test]
fn cube_settings_and_progress_validation() {
    for name in ["identity", "warm", "cool"] {
        assert_eq!(validate_cube(&preset(name).unwrap()).unwrap(), 17);
    }
    for cube in [
        "LUT_3D_SIZE 2\n0 0 0",
        "LUT_3D_SIZE 100",
        "LUT_3D_SIZE 2\nNaN 0 0",
        "LUT_1D_SIZE 2",
    ] {
        assert!(validate_cube(cube).is_err());
    }
    assert_eq!(parse_progress("out_time_us=500000", 1.0), Some(0.5));
    assert_eq!(parse_progress("out_time_us=N/A", 1.0), None);
    assert_eq!(parse_progress("out_time_us=NaN", 1.0), None);
    assert_eq!(parse_progress("out_time_us=-1", 1.0), None);
    let mut config = settings();
    config.height = 360;
    assert!(config.validate().is_ok());
    assert_eq!(config.width(), 640);
    config.height = 720;
    assert!(config.validate().is_err());
}

#[test]
fn mov_4k_frame_rates_solo_and_persisted_finishing() {
    let root = tempfile::tempdir().unwrap();
    let mut p = fixture(root.path());
    p.tracks.retain(|t| t.kind != "caption");
    for track in &mut p.tracks {
        track.clips[0].start = 0;
        track.clips[0].duration = 6;
        track.clips[0].effects = None;
    }
    p.tracks[0].solo = true;
    let graph = compile(&p, &settings()).unwrap();
    assert_eq!(
        graph.inputs.iter().filter(|v| v.as_str() == "-i").count(),
        3
    );
    p.tracks[0].muted = true;
    assert!(!compile(&p, &settings()).unwrap().graph.contains("overlay="));
    p.tracks[0].muted = false;
    p.tracks[0].clips[0].effects = Some(Effects {
        finishing: Some(Finishing {
            speed: 2.0,
            ..Default::default()
        }),
        ..Default::default()
    });
    let path = root.path().join("finishing.studiocut");
    studiocut_ai::save_project(&p, &path).unwrap();
    let reopened = studiocut_ai::load_project(&path).unwrap();
    assert_eq!(reopened, p);
    let mut history = studiocut_ai::timeline::History::default();
    let mut tracks = p.tracks.clone();
    tracks[0].clips[0].effects = None;
    let next = history.apply(&p, tracks, p.revision).unwrap();
    assert!(next.tracks[0].clips[0].effects.is_none());
    assert_eq!(history.travel(&next, true).unwrap().tracks, p.tracks);
    let manager = ExportManager::default();
    for (container, height, fps) in [("mov", 2160, 24), ("mp4", 1080, 60)] {
        let config = ExportSettings {
            container: container.into(),
            height,
            fps,
            encoder: "hevc_videotoolbox".into(),
            ..Default::default()
        };
        let output = root.path().join(format!("short-{fps}.{container}"));
        let job = manager
            .start(reopened.clone(), output.clone(), config)
            .unwrap();
        let done = wait(&manager, job.id);
        assert_eq!(done.state, "completed", "{done:?}");
        if cfg!(target_os = "linux") {
            assert_eq!(done.encoder.as_deref(), Some("libx264"));
            assert!(done.disclosure.contains("CPU fallback"));
        }
        assert!(fs::metadata(output).unwrap().len() > 1000);
    }
    let mut invalid = reopened.clone();
    invalid.tracks[0].clips[0]
        .effects
        .as_mut()
        .unwrap()
        .finishing
        .as_mut()
        .unwrap()
        .speed = 4.0;
    invalid.tracks[0].clips[0].duration = 60;
    assert!(invalid.validate().is_err());
    let mut locked = reopened.clone();
    locked.tracks[0].locked = true;
    assert!(history
        .apply(&locked, next.tracks, locked.revision)
        .is_err());
    let mut bad = reopened.clone();
    bad.assets[0].source_path = root
        .path()
        .join("missing.mp4")
        .to_string_lossy()
        .into_owned();
    let output = root.path().join("failed.mp4");
    let job = manager.start(bad, output.clone(), settings()).unwrap();
    assert_eq!(wait(&manager, job.id).state, "failed");
    assert!(!output.exists());
}

#[test]
fn realtime_channel_two_clients_delivery_replay_and_vanished_reader() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let root = tempfile::tempdir().unwrap();
    let mut project = fixture(root.path());
    project.tracks[0].clips[0].start = 60;
    let manager = ExportManager::default();
    assert!(manager.progress(None, None).unwrap().is_none());
    let job = manager
        .start(project, root.path().join("channel.mp4"), settings())
        .unwrap();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let readers: Vec<_> = [false, true]
        .into_iter()
        .map(|vanish| {
            let client = manager.clone();
            let barrier = barrier.clone();
            let id = job.id;
            thread::spawn(move || {
                barrier.wait();
                let mut cursor = 1;
                let mut max_latency = 0;
                let mut saw_ffmpeg = false;
                let deadline = Instant::now();
                loop {
                    let batch = client.progress(Some(id), Some(cursor)).unwrap().unwrap();
                    assert_eq!(batch.version, 1);
                    assert_eq!(batch.message_type, "export.progress");
                    assert!(!batch.reset);
                    for event in batch.events {
                        assert_eq!(event.id, id);
                        assert_eq!(event.sequence, cursor + 1);
                        let now = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap()
                            .as_millis() as u64;
                        let latency = now.saturating_sub(event.timestamp);
                        max_latency = max_latency.max(latency);
                        assert!(latency < 1000, "delivery exceeded one second: {latency} ms");
                        cursor = event.sequence;
                        saw_ffmpeg |= event.state == "rendering" && event.progress > 0.0;
                        if vanish && saw_ffmpeg {
                            return (cursor, max_latency, saw_ffmpeg);
                        }
                        if event.state == "completed" {
                            assert!(saw_ffmpeg);
                            return (cursor, max_latency, saw_ffmpeg);
                        }
                        assert!(
                            !["failed", "cancelled"].contains(&event.state.as_str()),
                            "{event:?}"
                        );
                    }
                    assert!(deadline.elapsed() < Duration::from_secs(90));
                    thread::sleep(Duration::from_millis(25));
                }
            })
        })
        .collect();
    barrier.wait();
    let results: Vec<_> = readers
        .into_iter()
        .map(|reader| reader.join().unwrap())
        .collect();
    let (completed_cursor, latency1, _) = results[0];
    let (disconnected_cursor, latency2, _) = results[1];
    assert!(disconnected_cursor < completed_cursor);
    let replay = manager
        .progress(Some(job.id), Some(disconnected_cursor))
        .unwrap()
        .unwrap();
    assert!(!replay.reset);
    assert!(!replay.events.is_empty());
    assert_eq!(replay.events[0].sequence, disconnected_cursor + 1);
    assert_eq!(replay.events.last().unwrap().state, "completed");
    for pair in replay.events.windows(2) {
        assert_eq!(pair[1].sequence, pair[0].sequence + 1);
    }
    let duplicate = manager
        .progress(Some(job.id), Some(disconnected_cursor))
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&replay).unwrap(),
        serde_json::to_value(duplicate).unwrap()
    );
    assert!(manager
        .progress(Some(job.id), Some(completed_cursor))
        .unwrap()
        .unwrap()
        .events
        .is_empty());
    assert!(manager
        .progress(Some(job.id), Some(completed_cursor + 1))
        .is_err());
    let reset = manager
        .progress(Some(Uuid::new_v4()), Some(completed_cursor))
        .unwrap()
        .unwrap();
    assert!(reset.reset);
    assert_eq!(reset.events[0].id, job.id);
    assert!(root.path().join("channel.mp4").is_file());
    println!("Real FFmpeg progress: two clients max latency {latency1}/{latency2} ms; {} missed events replayed after reader disconnected; export completed", replay.events.len());
}

fn vertical_settings(fill: &str) -> ExportSettings {
    ExportSettings {
        container: "mp4".into(),
        height: 1080,
        fps: 30,
        encoder: "libx264".into(),
        aspect: "vertical".into(),
        fill: fill.into(),
        ..Default::default()
    }
}

fn probe_dimensions(path: &Path) -> (u32, u32) {
    let out = Command::new(ffprobe_path())
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    let (w, h) = text.trim().split_once(',').unwrap();
    (w.parse().unwrap(), h.parse().unwrap())
}

#[test]
fn vertical_and_square_exports_render_native_canvases() {
    let root = tempfile::tempdir().unwrap();
    let p = fixture(root.path());
    let cover = compile(&p, &vertical_settings("cover")).unwrap();
    assert!(
        cover.graph.contains("color=c=black:s=608x1080"),
        "vertical base canvas must be 608x1080"
    );
    assert!(
        cover.graph.contains("crop=608:1080"),
        "cover must center-crop"
    );
    let fit = compile(&p, &vertical_settings("fit")).unwrap();
    assert!(fit.graph.contains("color=c=black:s=608x1080"));
    assert!(fit.graph.contains("pad=608:1080"), "fit must pillarbox");
    assert!(compile(
        &p,
        &ExportSettings {
            aspect: "square".into(),
            fill: "fit".into(),
            ..vertical_settings("fit")
        }
    )
    .unwrap()
    .graph
    .contains("color=c=black:s=1080x1080"));
    let manager = ExportManager::default();
    let output = root.path().join("vertical.mp4");
    let job = manager
        .start(p.clone(), output.clone(), vertical_settings("cover"))
        .unwrap();
    let final_state = wait(&manager, job.id);
    assert_eq!(final_state.state, "completed", "{final_state:?}");
    assert_eq!(probe_dimensions(&output), (608, 1080));

    let portrait = root.path().join("portrait.mp4");
    let mut delivery = vertical_settings("cover");
    delivery.height = 1920;
    delivery.fps = 25;
    let job = manager.start(p, portrait.clone(), delivery).unwrap();
    let result = wait(&manager, job.id);
    assert_eq!(result.state, "completed", "{result:?}");
    assert_eq!(probe_dimensions(&portrait), (1080, 1920));
}

#[test]
fn long_form_export_preserves_picture_and_audio_across_bounded_ranges() {
    let root = tempfile::tempdir().unwrap();
    let mut project = create_project("Bounded hard cuts".into(), 1080, 1080, 30).unwrap();
    project.schema_version = 6;
    // Exactly 44 periods per 3-frame shot at 30 fps. Consecutive shots
    // alternate colour but reuse the same phase-aligned test tone.
    for color in ["red", "blue"] {
        let path = root.path().join(format!("{color}.mov"));
        assert!(Command::new(ffmpeg_path())
            .args([
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                &format!("color=c={color}:s=32x32:r=30:d=0.2"),
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=0.2",
                "-c:v",
                "libx264",
                "-threads",
                "1",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "pcm_s16le",
                "-shortest"
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        project
            .assets
            .push(import_media(&root.path().join("cache"), &path).unwrap());
    }
    let mut video = Track {
        id: Uuid::new_v4(),
        name: "Picture".into(),
        kind: "video".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![],
    };
    let mut audio = Track {
        id: Uuid::new_v4(),
        name: "Sound".into(),
        kind: "audio".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![],
    };
    for shot in 0..65u32 {
        let clip = Clip {
            id: Uuid::new_v4(),
            asset_id: project.assets[shot as usize % 2].id,
            link_id: Some(Uuid::new_v4()),
            start: shot * 3,
            source_in: 0,
            duration: 3,
            caption: None,
            effects: None,
        };
        let mut sound = clip.clone();
        sound.id = Uuid::new_v4();
        video.clips.push(clip);
        audio.clips.push(sound);
    }
    project.tracks.extend([video, audio]);
    project.validate().unwrap();
    let settings = ExportSettings {
        aspect: "square".into(),
        ..settings()
    };
    // The individual graph guard remains intact.
    assert!(compile(&project, &settings).unwrap_err().contains("128"));
    let manager = ExportManager::default();
    // Segment mode refuses FPS conversion before enqueuing work.
    let mut wrong = settings.clone();
    wrong.fps = 25;
    assert!(manager
        .start(project.clone(), root.path().join("wrong.mp4"), wrong)
        .unwrap_err()
        .contains("project frame rate"));
    let mut duck = project.clone();
    duck.tracks[1].clips[0].effects = Some(Effects {
        finishing: Some(Finishing {
            role: "music".into(),
            auto_duck: true,
            ..Default::default()
        }),
        ..Default::default()
    });
    assert!(manager
        .start(duck, root.path().join("duck.mp4"), settings.clone())
        .unwrap_err()
        .contains("sidechain ducking"));
    let mut bridged = project.clone();
    let mut still = bridged.assets[0].clone();
    still.id = Uuid::new_v4();
    still.kind = "image".into();
    still.duration = None;
    still.audio_stream = None;
    bridged.assets.push(still.clone());
    bridged.tracks.push(Track {
        id: Uuid::new_v4(),
        name: "Continuous overlay".into(),
        kind: "video".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![Clip {
            id: Uuid::new_v4(),
            asset_id: still.id,
            link_id: None,
            start: 0,
            source_in: 0,
            duration: 195,
            caption: None,
            effects: None,
        }],
    });
    assert!(manager
        .start(bridged, root.path().join("bridged.mp4"), settings.clone())
        .unwrap_err()
        .contains("no safe cut"));
    let output = root.path().join("long.mp4");
    let initial = manager
        .start(project.clone(), output.clone(), settings.clone())
        .unwrap();
    let result = wait(&manager, initial.id);
    assert_eq!(result.state, "completed", "{result:?}");
    assert!(
        result.disclosure.contains("5 bounded lossless ranges"),
        "{result:?}"
    );
    let picture = Command::new(ffmpeg_path())
        .args(["-v", "error", "-i"])
        .arg(&output)
        .args([
            "-an",
            "-vf",
            "scale=1:1",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ])
        .output()
        .unwrap();
    assert!(picture.status.success(), "{:?}", picture.stderr);
    assert_eq!(picture.stdout.len(), 195 * 3, "exact picture frame count");
    for (frame, rgb) in picture.stdout.chunks_exact(3).enumerate() {
        let red = frame / 3 % 2 == 0;
        assert!(
            if red {
                rgb[0] > 160 && rgb[2] < 80
            } else {
                rgb[2] > 160 && rgb[0] < 80
            },
            "wrong picture at frame {frame}: {rgb:?}"
        );
    }
    let sound = Command::new(ffmpeg_path())
        .args(["-v", "error", "-i"])
        .arg(&output)
        .args(["-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"])
        .output()
        .unwrap();
    assert!(sound.status.success(), "{:?}", sound.stderr);
    let samples: Vec<f32> = sound
        .stdout
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    // AAC may pad the last packet. Every planned seam must remain audible
    // with no silent gap or dropped shot; the output validator checks length.
    assert!(samples.len() >= 195 * 1600);
    for boundary in [48, 96, 144, 192] {
        let center = boundary as usize * 1600;
        for offset in [-480isize, 0, 480] {
            let start = center.checked_add_signed(offset).unwrap();
            let rms = (samples[start..start + 480]
                .iter()
                .map(|s| s * s)
                .sum::<f32>()
                / 480.0)
                .sqrt();
            assert!(rms > 0.02, "Audio dropout near frame {boundary}: {rms}");
        }
    }

    // A continuous ambient tone is intentionally not phase-aligned to the
    // scene boundaries. It must run as one complete PCM bed, not restart
    // at each segment. Existing 440Hz shot tones remain in the same mix.
    let bed_path = root.path().join("bed.wav");
    assert!(Command::new(ffmpeg_path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=733:sample_rate=48000:duration=7",
            "-c:a",
            "pcm_s16le"
        ])
        .arg(&bed_path)
        .status()
        .unwrap()
        .success());
    let bed = import_media(&root.path().join("cache"), &bed_path).unwrap();
    project.assets.push(bed.clone());
    project.tracks.push(Track {
        id: Uuid::new_v4(),
        name: "Ambient bed".into(),
        kind: "audio".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![Clip {
            id: Uuid::new_v4(),
            asset_id: bed.id,
            link_id: None,
            start: 0,
            source_in: 0,
            duration: 195,
            caption: None,
            effects: None,
        }],
    });
    // Without a state-safe split, these effects can be carried through a
    // complete short clip but cannot be silently moved to the bed path.
    for finishing in [
        Finishing {
            denoise: true,
            ..Default::default()
        },
        Finishing {
            level: true,
            ..Default::default()
        },
        Finishing {
            speed: 0.5,
            ..Default::default()
        },
    ] {
        let mut stateful = project.clone();
        stateful.tracks[2].clips[0].effects = Some(Effects {
            finishing: Some(finishing),
            ..Default::default()
        });
        assert!(manager
            .start(stateful, root.path().join("stateful.mp4"), settings.clone())
            .unwrap_err()
            .contains("no safe cut"));
    }
    let output = root.path().join("bed-master.mov");
    let master = ExportSettings {
        container: "mov".into(),
        encoder: "prores_ks".into(),
        ..settings
    };
    let job = manager.start(project, output.clone(), master).unwrap();
    let result = wait(&manager, job.id);
    assert_eq!(result.state, "completed", "{result:?}");
    assert!(
        result
            .disclosure
            .contains("1 continuous audio bed clips rendered once"),
        "{result:?}"
    );
    assert_master_streams(&output, 195, 195 * 1600);
    let probe = Command::new(ffmpeg_path())
        .args(["-v", "error", "-i"])
        .arg(&output)
        .args(["-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"])
        .output()
        .unwrap();
    assert!(probe.status.success());
    let samples: Vec<f32> = probe
        .stdout
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    assert_eq!(samples.len(), 195 * 1600);
    // Coherent tone projection over a 960-sample window before and after
    // every new range seam. A restart produces a phase jump; a missing bed
    // produces near-zero projection. Allow normal limiter variation.
    for boundary in [45usize, 90, 135, 180] {
        let center = boundary * 1600;
        for start in [center - 960, center] {
            let projection = (start..start + 960)
                .map(|i| {
                    samples[i] as f64 * (std::f64::consts::TAU * 733.0 * i as f64 / 48_000.0).sin()
                })
                .sum::<f64>()
                / 960.0;
            assert!(projection>0.02,"Missing/restarted continuous bed at frame {boundary}, sample {start}: {projection}");
        }
    }
}

#[test]
fn clip_masks_render_feathered_alpha_in_layer_order_and_roundtrip() {
    use studiocut_ai::finishing::{ClipMask, MaskShape};
    let root = tempfile::tempdir().unwrap();
    let mut project = create_project("Mask layers".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 6;
    for color in ["red", "blue"] {
        let source = root.path().join(format!("{color}.mp4"));
        assert!(Command::new(ffmpeg_path())
            .args([
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                &format!("color=c={color}:s=64x36:r=30:d=0.2"),
                "-c:v",
                "libx264",
                "-threads",
                "1",
                "-pix_fmt",
                "yuv420p"
            ])
            .arg(&source)
            .status()
            .unwrap()
            .success());
        let asset = import_media(&root.path().join("cache"), &source).unwrap();
        project.tracks.push(Track {
            id: Uuid::new_v4(),
            name: color.into(),
            kind: "video".into(),
            muted: false,
            solo: false,
            locked: false,
            clips: vec![Clip {
                id: Uuid::new_v4(),
                asset_id: asset.id,
                link_id: None,
                start: 0,
                source_in: 0,
                duration: 3,
                caption: None,
                effects: None,
            }],
        });
        project.assets.push(asset);
    }
    let old = serde_json::to_value(Finishing::default()).unwrap();
    assert!(old.get("mask").is_none());
    assert!(serde_json::from_value::<Finishing>(old)
        .unwrap()
        .mask
        .is_none());
    let mask = ClipMask {
        shape: MaskShape::Rectangle,
        x: 0.5,
        y: 0.5,
        width: 0.6,
        height: 0.6,
        feather: 0.5,
    };
    let finishing = Finishing {
        mask: Some(mask.clone()),
        transforms: vec![TransformKey {
            frame: 0,
            scale: 1.0,
            x: 0.0,
            y: 0.0,
            opacity: 0.8,
        }],
        ..Default::default()
    };
    assert!(finishing.validate("audio", 30).is_err());
    let mut invalid = mask.clone();
    invalid.x = 0.1;
    assert!(invalid.validate().is_err());
    invalid = mask.clone();
    invalid.feather = f64::NAN;
    assert!(invalid.validate().is_err());
    // Apply through the same revision/history boundary used by the inspector.
    let mut history = studiocut_ai::timeline::History::default();
    let mut tracks = project.tracks.clone();
    tracks[0].clips[0].effects = Some(Effects {
        finishing: Some(finishing),
        ..Default::default()
    });
    let next = history.apply(&project, tracks, project.revision).unwrap();
    let undo = history.travel(&next, true).unwrap();
    assert!(undo.tracks[0].clips[0].effects.is_none());
    let mut project = history.travel(&undo, false).unwrap();
    assert_eq!(project.tracks, next.tracks);
    let project_file = root.path().join("mask.studiocut");
    studiocut_ai::save_project(&project, &project_file).unwrap();
    assert_eq!(studiocut_ai::load_project(&project_file).unwrap(), project);

    let manager = ExportManager::default();
    for (shape, filename) in [
        (MaskShape::Rectangle, "rectangle.mp4"),
        (MaskShape::Ellipse, "ellipse.mp4"),
    ] {
        project.tracks[0].clips[0]
            .effects
            .as_mut()
            .unwrap()
            .finishing
            .as_mut()
            .unwrap()
            .mask
            .as_mut()
            .unwrap()
            .shape = shape;
        let graph = compile(&project, &settings()).unwrap();
        assert!(graph.graph.contains("255*(") && graph.graph.contains("clip((1-("));
        let path = root.path().join(filename);
        let id = manager
            .start(project.clone(), path.clone(), settings())
            .unwrap()
            .id;
        let result = wait(&manager, id);
        assert_eq!(result.state, "completed", "{result:?}");
        let frame = Command::new(ffmpeg_path())
            .args(["-v", "error", "-i"])
            .arg(&path)
            .args([
                "-an",
                "-vf",
                "scale=200:200",
                "-frames:v",
                "1",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "-",
            ])
            .output()
            .unwrap();
        assert!(frame.status.success(), "{:?}", frame.stderr);
        assert_eq!(frame.stdout.len(), 200 * 200 * 3);
        let pixel = |x: usize, y: usize| &frame.stdout[(y * 200 + x) * 3..(y * 200 + x) * 3 + 3];
        let center = pixel(100, 100);
        let outside = pixel(10, 100);
        let edge = pixel(55, 100);
        let corner = pixel(54, 54);
        assert!(
            center[0] > 180 && center[2] > 30 && center[2] < 80,
            "center {center:?}"
        ); // opacity 0.8
        assert!(outside[0] < 25 && outside[2] > 220, "outside {outside:?}");
        assert!(
            edge[0] > 65 && edge[0] < 145 && edge[2] > 105 && edge[2] < 205,
            "feather {edge:?}"
        );
        match shape {
            MaskShape::Rectangle => assert!(corner[0] > 25, "rectangle corner {corner:?}"),
            MaskShape::Ellipse => assert!(
                corner[0] < 25 && corner[2] > 220,
                "ellipse corner {corner:?}"
            ),
        }
    }
}

fn assert_master_streams(path: &Path, frames: u64, samples: u64) {
    let probe = Command::new(ffprobe_path())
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
    assert!(probe.status.success(), "{:?}", probe.stderr);
    let data: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
    let streams = data["streams"].as_array().unwrap();
    let video = streams.iter().find(|s| s["codec_type"] == "video").unwrap();
    let audio = streams.iter().find(|s| s["codec_type"] == "audio").unwrap();
    assert_eq!(video["codec_name"], "prores");
    assert_eq!(video["profile"], "Standard");
    assert_eq!(video["codec_tag_string"], "apcn");
    assert_eq!(video["pix_fmt"], "yuv422p10le");
    assert_eq!(video["bits_per_raw_sample"], "10");
    assert_eq!(
        video["nb_frames"].as_str().unwrap().parse::<u64>().unwrap(),
        frames
    );
    assert_eq!(audio["codec_name"], "pcm_s24le");
    assert_eq!(audio["bits_per_sample"], 24);
    assert_eq!(audio["sample_rate"], "48000");
    assert_eq!(audio["channels"], 2);
    assert_eq!(audio["time_base"], "1/48000");
    assert_eq!(audio["duration_ts"].as_u64().unwrap(), samples);
}
#[test]
fn prores_master_requires_original_mov_and_publishes_verified_422_pcm() {
    let root = tempfile::tempdir().unwrap();
    let project = fixture(root.path());
    let config = ExportSettings {
        container: "mov".into(),
        encoder: "prores_ks".into(),
        ..settings()
    };
    let mut wrong = config.clone();
    wrong.container = "mp4".into();
    assert!(wrong.validate().unwrap_err().contains("MOV"));
    wrong = config.clone();
    wrong.use_proxy = true;
    assert!(wrong.validate().unwrap_err().contains("original media"));
    let frames = project
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .map(|c| c.start + c.duration)
        .max()
        .unwrap() as u64;
    let output = root.path().join("master.mov");
    let manager = ExportManager::default();
    let result = wait(
        &manager,
        manager
            .start(project.clone(), output.clone(), config.clone())
            .unwrap()
            .id,
    );
    assert_eq!(result.state, "completed", "{result:?}");
    assert_eq!(result.encoder.as_deref(), Some("prores_ks"));
    assert!(result.disclosure.contains("8-bit compositing"));
    assert!(result.disclosure.contains("LUFS integrated"));
    assert_master_streams(&output, frames, frames * 1600);
    let bytes = fs::read(&output).unwrap();
    assert!(manager
        .start(project, output.clone(), config)
        .unwrap_err()
        .contains("overwrite"));
    assert_eq!(fs::read(output).unwrap(), bytes);
}

#[test]
fn stem_export_isolated_full_duration_float_pcm_before_master() {
    use studiocut_ai::render::isolate_stem;
    let root = tempfile::tempdir().unwrap();
    let mut original = fixture(root.path());
    original.tracks[1].clips[0].effects = None;
    original.tracks[1].clips[0].duration = 12;
    original.validate().unwrap();
    let settings = ExportSettings {
        encoder: "pcm_f32le".into(),
        container: "wav".into(),
        ..settings()
    };
    let manager = ExportManager::default();
    let out = root.path().join("track.wav");
    assert!(manager
        .start(original.clone(), out.clone(), settings.clone())
        .is_err());
    let mut snapshot = original.clone();
    assert!(isolate_stem(&mut snapshot, original.tracks[0].id).is_err());
    isolate_stem(&mut snapshot, original.tracks[2].id).unwrap();
    assert!(manager
        .start(snapshot, out.clone(), settings.clone())
        .unwrap_err()
        .contains("sidechain"));
    let mut snapshot = original.clone();
    isolate_stem(&mut snapshot, original.tracks[1].id).unwrap();
    assert!(!original.tracks[0].muted);
    let job = manager
        .start(snapshot.clone(), out.clone(), settings.clone())
        .unwrap();
    let result = wait(&manager, job.id);
    assert_eq!(result.state, "completed", "{result:?}");
    let decoded = Command::new(ffmpeg_path())
        .args(["-v", "error", "-i"])
        .arg(&out)
        .args(["-f", "f32le", "-"])
        .output()
        .unwrap();
    assert!(decoded.status.success());
    let samples: Vec<f32> = decoded
        .stdout
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    assert_eq!(samples.len(), 48000 * 2);
    assert!(samples[..18000].iter().all(|v| *v == 0.0));
    assert!(samples[22000..54000].iter().any(|v| v.abs() > 0.01));
    assert!(samples[59000..].iter().all(|v| *v == 0.0));
    assert!(manager.start(snapshot, out, settings).is_err());
}
