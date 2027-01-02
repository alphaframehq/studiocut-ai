use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::Command,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use studiocut_ai::{
    analysis::Scene,
    create_project,
    credentials::{Credentials, Provider},
    director::{self, Config, Director, VisionRequest},
    edl::{self, Edl},
    load_project, media, save_project,
    timeline::{Clip, History, Track},
    Project,
};
use uuid::Uuid;
fn fixture() -> (tempfile::TempDir, Project) {
    let temp = tempfile::tempdir().unwrap();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/preview-fixture.mp4");
    let asset = media::import_media(&temp.path().join("cache"), &path).unwrap();
    let mut p = create_project("Director acceptance".into(), 1920, 1080, 30).unwrap();
    p.schema_version = 5;
    p.assets.push(asset.clone());
    let link = Uuid::new_v4();
    for kind in ["video", "audio"] {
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
                link_id: Some(link),
                start: 30,
                source_in: 30,
                duration: 120,
                caption: None,
                effects: None,
            }],
        });
    }
    p.validate().unwrap();
    (temp, p)
}
fn edl(p: &Project, ops: Value) -> Edl {
    serde_json::from_value(json!({"version":1,"projectId":p.id,"baseRevision":p.revision,"summary":"Test edit proposal","operations":ops})).unwrap()
}
#[test]
fn atomic_approval_undo_persistence_and_stale_rejection() {
    let (temp, p) = fixture();
    let id = p.tracks[0].clips[0].id;
    let plan = edl(
        &p,
        json!([{"type":"move","clipId":id,"start":60},{"type":"zoom","clipId":id,"keys":[{"frame":30,"scale":1.2,"x":0.5,"y":0.5}]},{"type":"lut","clipId":id,"preset":"warm"}]),
    );
    let mut history = History::default();
    let next = edl::apply(&p, &plan, &mut history).unwrap();
    assert_eq!(next.revision, p.revision + 1);
    assert_eq!(next.tracks[1].clips[0].start, 60);
    assert!(edl::apply(&next, &plan, &mut history).is_err());
    let path = temp.path().join("project.studiocut");
    save_project(&next, &path).unwrap();
    assert_eq!(load_project(&path).unwrap(), next);
    let undone = history.travel(&next, true).unwrap();
    assert_eq!(undone.tracks, p.tracks);
    assert!(history.travel(&undone, true).is_err());
    assert_eq!(history.travel(&undone, false).unwrap().tracks, next.tracks);
    let bad = edl(
        &p,
        json!([{"type":"move","clipId":id,"start":80},{"type":"delete","clipId":Uuid::new_v4()}]),
    );
    assert!(edl::apply(&p, &bad, &mut History::default()).is_err());
    assert_eq!(p.tracks[0].clips[0].start, 30);
}
#[test]
fn actual_ai_finishing_preserves_effects_and_undoes_as_a_single_change() {
    let (_temp, p) = fixture();
    let video = p.tracks[0].clips[0].id;
    let audio = p.tracks[1].clips[0].id;
    let proposal = edl(
        &p,
        json!([
            {"type":"lut","clipId":video,"preset":"cool"},
            {"type":"grade","clipId":video,"brightness":0.1,"contrast":1.2,"saturation":0.8,"balance":[0.1,0.0,-0.1]},
            {"type":"transform","clipId":video,"keys":[{"frame":30,"scale":1.1,"x":0.2,"y":0.0,"opacity":0.6}]},
            {"type":"audioFinish","clipId":audio,"denoise":true,"level":true,"role":"voice","autoDuck":false,"gain":0.8}
        ]),
    );
    let (kept, dropped) = studiocut_ai::agents::qa_validate(&p, &proposal);
    assert_eq!(kept.len(), 4);
    assert!(dropped.is_empty());
    let mut history = History::default();
    let next = edl::apply(&p, &proposal, &mut history).unwrap();
    assert_eq!(next.schema_version, 6);
    let effects = next.tracks[0].clips[0].effects.as_ref().unwrap();
    assert_eq!(effects.lut, Some(edl::Lut::Cool));
    let finish = effects.finishing.as_ref().unwrap();
    assert_eq!(finish.brightness, 0.1);
    assert_eq!(finish.transforms[0].opacity, 0.6);
    let a = next.tracks[1].clips[0]
        .effects
        .as_ref()
        .unwrap()
        .finishing
        .as_ref()
        .unwrap();
    assert!(a.denoise && a.level);
    assert_eq!(a.gain, 0.8);
    assert_eq!(
        next.tracks[0].clips[0].link_id,
        next.tracks[1].clips[0].link_id
    );
    assert!(edl::compile(&next, &proposal).is_err());
    let undone = history.travel(&next, true).unwrap();
    assert_eq!(undone.tracks, p.tracks);
    assert_eq!(history.travel(&undone, false).unwrap().tracks, next.tracks);
}

#[test]
fn edl_golden_contracts_and_typescript_parity() {
    let (temp, p) = fixture();
    let id = p.tracks[0].clips[0].id;
    let audio = p.tracks[1].clips[0].id;
    let split = json!({"type":"split","clipId":id,"frame":90,"rightIds":[Uuid::new_v4(),Uuid::new_v4()],"rightLinkId":Uuid::new_v4()});
    let caption_track = Uuid::new_v4();
    let caption =
        json!({"preset":"neon","timing":"word","words":[{"text":"Hello","start":30,"end":60}]});
    let clip = json!({"id":Uuid::new_v4(),"assetId":p.assets[0].id,"linkId":null,"start":180,"sourceIn":0,"duration":30});
    let mut cases: Vec<(Vec<Value>, bool)> = vec![
        (vec![json!({"type":"move","clipId":id,"start":60})], true),
        (
            vec![json!({"type":"trim","clipId":id,"start":60,"sourceIn":60,"duration":30})],
            true,
        ),
        (vec![split], true),
        (vec![json!({"type":"delete","clipId":id})], true),
        (vec![json!({"type":"ripple","start":60,"end":90})], true),
        (vec![json!({"type":"jCut","clipId":id,"frames":15})], true),
        (vec![json!({"type":"lCut","clipId":id,"frames":15})], true),
        (
            vec![
                json!({"type":"zoom","clipId":id,"keys":[{"frame":30,"scale":2.0,"x":0.5,"y":0.5}]}),
            ],
            true,
        ),
        (
            vec![json!({"type":"lut","clipId":id,"preset":"cool"})],
            true,
        ),
        (
            vec![
                json!({"type":"duck","clipId":audio,"keys":[{"frame":30,"gain":0.2},{"frame":90,"gain":1.0}]}),
            ],
            true,
        ),
        (
            vec![json!({"type":"broll","trackId":p.tracks[0].id,"clip":clip})],
            true,
        ),
        (
            vec![json!({"type":"sfx","trackId":p.tracks[1].id,"clip":clip})],
            true,
        ),
        (
            vec![json!({"type":"insert","trackId":p.tracks[0].id,"clip":clip})],
            true,
        ),
        (
            vec![
                json!({"type":"addTrack","trackId":caption_track,"name":"Captions","kind":"caption"}),
                json!({"type":"captions","trackId":caption_track,"clip":{"id":Uuid::new_v4(),"assetId":p.assets[0].id,"linkId":null,"start":30,"sourceIn":30,"duration":30,"caption":caption}}),
            ],
            true,
        ),
        (
            vec![json!({"type":"move","clipId":Uuid::new_v4(),"start":30})],
            false,
        ),
        (
            vec![json!({"type":"trim","clipId":id,"start":0,"sourceIn":239,"duration":60})],
            false,
        ),
        (vec![json!({"type":"jCut","clipId":id,"frames":31})], false),
        (vec![json!({"type":"ripple","start":100,"end":90})], false),
        (vec![json!({"type":"zoom","clipId":audio,"keys":[]})], false),
        (vec![json!({"type":"duck","clipId":id,"keys":[]})], false),
        (
            vec![
                json!({"type":"zoom","clipId":id,"keys":[{"frame":30,"scale":4.1,"x":0.5,"y":0.5}]}),
            ],
            false,
        ),
        (
            vec![json!({"type":"duck","clipId":audio,"keys":[{"frame":30,"gain":-0.1}]})],
            false,
        ),
        (vec![json!({"type":"move","clipId":id,"start":-1})], false),
        (vec![json!({"type":"move","clipId":id,"start":0.5})], false),
        (
            vec![json!({"type":"move","clipId":id,"start":10,"secret":"not allowed"})],
            false,
        ),
        (
            vec![
                json!({"type":"grade","clipId":id,"brightness":0.1,"contrast":1.2,"saturation":0.8,"balance":[0.1,0.0,-0.1]}),
            ],
            true,
        ),
        (
            vec![
                json!({"type":"transform","clipId":id,"keys":[{"frame":30,"scale":1.2,"x":0.1,"y":0.0,"opacity":0.5}]}),
            ],
            true,
        ),
        (
            vec![
                json!({"type":"audioFinish","clipId":audio,"denoise":true,"level":true,"role":"voice","autoDuck":false,"gain":0.9}),
            ],
            true,
        ),
        (
            vec![
                json!({"type":"grade","clipId":audio,"brightness":0.1,"contrast":1.0,"saturation":1.0,"balance":[0,0,0]}),
            ],
            false,
        ),
        (
            vec![
                json!({"type":"grade","clipId":id,"brightness":2.0,"contrast":1.0,"saturation":1.0,"balance":[0,0,0]}),
            ],
            false,
        ),
        (
            vec![
                json!({"type":"transform","clipId":id,"keys":[{"frame":100000,"scale":1.0,"x":0.0,"y":0.0,"opacity":0.5}]}),
            ],
            false,
        ),
        (
            vec![
                json!({"type":"audioFinish","clipId":audio,"denoise":false,"level":false,"role":"voice","autoDuck":true,"gain":1.0}),
            ],
            false,
        ),
        (vec![json!({"type":"retime","clipId":id,"speed":0.5})], true),
        (
            vec![json!({"type":"retime","clipId":id,"speed":4.0})],
            false,
        ),
        (
            vec![json!({"type":"retime","clipId":audio,"speed":0.0})],
            false,
        ),
        (
            vec![
                json!({"type":"mask","clipId":id,"mask":{"shape":"ellipse","x":0.5,"y":0.5,"width":0.6,"height":0.4,"feather":0.2}}),
            ],
            true,
        ),
        (vec![json!({"type":"clearMask","clipId":id})], true),
        (
            vec![
                json!({"type":"mask","clipId":id,"mask":{"shape":"rectangle","x":0.9,"y":0.5,"width":0.6,"height":0.4,"feather":0.2}}),
            ],
            false,
        ),
        (vec![json!({"type":"execute","command":"shell"})], false),
    ];
    let mut exported = Vec::new();
    for (ops, expected) in cases.drain(..) {
        let value = json!({"version":1,"projectId":p.id,"baseRevision":p.revision,"summary":"Golden contract","operations":ops});
        let result = edl::parse(&value.to_string()).and_then(|e| edl::compile(&p, &e));
        assert_eq!(result.is_ok(), expected, "{value}: {result:?}");
        exported.push(json!({"edl":value,"valid":expected}));
    }
    let mut locked = p.clone();
    locked.tracks[1].locked = true;
    for kind in ["move", "delete", "jCut", "lCut"] {
        let op = match kind {
            "move" => json!({"type":kind,"clipId":id,"start":60}),
            "delete" => json!({"type":kind,"clipId":id}),
            _ => json!({"type":kind,"clipId":id,"frames":1}),
        };
        assert!(edl::compile(&locked, &edl(&locked, json!([op]))).is_err());
    }
    let input = temp.path().join("cases.json");
    fs::write(
        &input,
        serde_json::to_vec(&json!({"project":p,"cases":exported})).unwrap(),
    )
    .unwrap();
    let status = Command::new("node")
        .arg("tests/director.mjs")
        .arg(&input)
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status()
        .unwrap();
    assert!(status.success());
}
#[test]
fn provider_contracts_context_limits_and_missing_credentials() {
    let (_temp, mut p) = fixture();
    for i in 0..120 {
        let mut a = p.assets[0].clone();
        a.id = Uuid::new_v4();
        a.name = format!("asset-{i}");
        p.assets.push(a);
    }
    let context = director::context(&p);
    assert_eq!(context.omitted_assets, 21);
    assert!(context.bytes < 96000);
    assert!(!context.data.to_string().contains("sourcePath"));
    for provider in [
        Provider::Openai,
        Provider::Claude,
        Provider::Gemini,
        Provider::Groq,
        Provider::Openrouter,
        Provider::Compatible,
        Provider::Ollama,
        Provider::Bedrock,
        Provider::Vertex,
    ] {
        let c = Config {
            provider,
            model: "test-model".into(),
            endpoint: "https://example.com/v1/chat/completions".into(),
            max_tokens: 512,
        };
        let body = director::request_body(&c, "Test prompt");
        assert!(body.to_string().contains("Test prompt"));
        assert!(body.to_string().contains("baseRevision"));
        let response = match provider {
            Provider::Claude => json!({"content":[{"text":"{}"}]}),
            Provider::Gemini | Provider::Vertex => {
                json!({"candidates":[{"content":{"parts":[{"text":"{}"}]}}]})
            }
            Provider::Bedrock => json!({"output":{"message":{"content":[{"text":"{}"}]}}}),
            Provider::Ollama => json!({"message":{"content":"{}"}}),
            _ => json!({"choices":[{"message":{"content":"{}"}}]}),
        };
        assert_eq!(director::extract(provider, &response).unwrap(), "{}");
        assert!(director::extract(provider, &json!({})).is_err());
    }
    let config = Config {
        provider: Provider::Compatible,
        model: "test".into(),
        endpoint: "https://missing-credential.example/v1/chat/completions".into(),
        max_tokens: 512,
    };
    assert!(Director::default()
        .propose(
            &Credentials::default(),
            &p,
            config.clone(),
            "Edit".into(),
            true,
            "edit",
            None,
            None,
            VisionRequest::default(),
        )
        .err()
        .unwrap()
        .contains("credential"));
    assert!(Director::default()
        .propose(
            &Credentials::default(),
            &p,
            config.clone(),
            "Edit".into(),
            false,
            "edit",
            None,
            None,
            VisionRequest::default(),
        )
        .err()
        .unwrap()
        .contains("Approve"));
    for endpoint in [
        "http://example.com",
        "https://user:password@example.com",
        "https://example.com?key=secret",
    ] {
        let mut c = config.clone();
        c.endpoint = endpoint.into();
        assert!(c.url().is_err());
    }
    let mut local = config;
    local.provider = Provider::Ollama;
    local.endpoint = "http://127.0.0.1:11434/api/chat".into();
    assert!(local.url().is_ok());
    local.endpoint = "http://remote.example/api/chat".into();
    assert!(local.url().is_err());
}

#[test]
fn pinned_vision_never_substitutes_other_footage() {
    let (_temp, p) = fixture();
    let clip_id = p.tracks[0].clips[0].id;
    let mut vision = VisionRequest {
        enabled: true,
        reference_clips: Some(vec![Uuid::new_v4(), clip_id]),
        ..Default::default()
    };
    let frames = director::plan_vision_frames(&p, &vision);
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].clip_id, clip_id);
    assert_eq!(frames[0].at_seconds, 2.0);
    vision.reference_clips = Some(vec![Uuid::new_v4()]);
    assert!(director::plan_vision_frames(&p, &vision).is_empty());
    vision.reference_clips = Some(vec![]);
    assert!(director::plan_vision_frames(&p, &vision).is_empty());
}

#[test]
fn vision_frames_are_planned_from_scenes_or_evenly_spaced() {
    let (_temp, p) = fixture();
    let clip_id = p.tracks[0].clips[0].id;
    // The fixture clip is 120 frames at 30 fps: 4 seconds of video.
    let scenes = vec![
        Scene {
            start: 0.0,
            end: 2.0,
            score: None,
        },
        Scene {
            start: 2.0,
            end: 4.0,
            score: None,
        },
    ];
    let from_scenes = director::plan_vision_frames(
        &p,
        &VisionRequest {
            reference_clips: None,
            enabled: true,
            clip_id: Some(clip_id),
            scenes: scenes.clone(),
        },
    );
    assert_eq!(from_scenes.len(), 2);
    assert!(from_scenes.iter().all(|f| f.clip_id == clip_id));
    assert!((from_scenes[0].at_seconds - 0.5).abs() < 1e-9);
    assert!((from_scenes[1].at_seconds - 2.5).abs() < 1e-9);
    // No scenes: six frames evenly spaced across the clip.
    let even = director::plan_vision_frames(
        &p,
        &VisionRequest {
            reference_clips: None,
            enabled: true,
            clip_id: None,
            scenes: vec![],
        },
    );
    assert_eq!(even.len(), 6);
    assert!(even.iter().all(|f| f.clip_id == clip_id));
    assert!((even[0].at_seconds - 1.0 / 3.0).abs() < 1e-9);
    assert!((even[5].at_seconds - 11.0 / 3.0).abs() < 1e-9);
    // Scenes for an unknown clip fall back to evenly spaced frames.
    let unknown = director::plan_vision_frames(
        &p,
        &VisionRequest {
            reference_clips: None,
            enabled: true,
            clip_id: Some(Uuid::new_v4()),
            scenes,
        },
    );
    assert_eq!(unknown.len(), 6);
    // Vision off means no frames are planned at all.
    assert!(director::plan_vision_frames(&p, &VisionRequest::default()).is_empty());
}
#[test]
fn vision_preview_reports_capability_without_calling_a_provider() {
    let (_temp, p) = fixture();
    let vision = VisionRequest {
        reference_clips: None,
        enabled: true,
        clip_id: None,
        scenes: vec![],
    };
    let capable = Config {
        provider: Provider::Openai,
        model: "gpt-4o".into(),
        endpoint: "".into(),
        max_tokens: 512,
    };
    let preview = director::vision_preview(&p, &capable, &vision);
    assert!(preview.supported);
    assert_eq!(preview.frames.len(), 6);
    assert!(preview.note.contains("6 video frames"));
    let incapable = Config {
        provider: Provider::Openai,
        model: "gpt-3.5-turbo".into(),
        endpoint: "".into(),
        max_tokens: 512,
    };
    let preview = director::vision_preview(&p, &incapable, &vision);
    assert!(!preview.supported);
    assert!(preview.frames.is_empty());
    assert!(preview.note.contains("does not support vision"));
    let preview = director::vision_preview(&p, &capable, &VisionRequest::default());
    assert!(preview.supported);
    assert!(preview.frames.is_empty());
    assert!(preview.note.contains("Vision frames are off"));
}
#[test]
fn propose_with_vision_and_no_key_fails_before_any_frame_is_sent() {
    let (_temp, p) = fixture();
    let config = Config {
        provider: Provider::Openai,
        model: "gpt-4o".into(),
        endpoint: "".into(),
        max_tokens: 512,
    };
    // No credential is configured for OpenAI, so the request must fail
    // at the key lookup — before any frame is extracted or sent.
    let error = Director::default()
        .propose(
            &Credentials::default(),
            &p,
            config,
            "Edit".into(),
            true,
            "edit",
            None,
            None,
            VisionRequest {
                reference_clips: None,
                enabled: true,
                clip_id: None,
                scenes: vec![],
            },
        )
        .err()
        .unwrap();
    assert!(error.contains("credential"), "{error}");
}

/// Minimal loopback mock HTTP server (std only — no network beyond
/// 127.0.0.1, no extra crates). Binds an ephemeral port, serves
/// `expected` requests by dispatching on (target, body) via `handler`,
/// records every request, then exits. Returns the port, the recorded
/// (target, body) pairs, and a handle whose join value is the number
/// of requests served.
fn start_mock(
    expected: usize,
    handler: impl Fn(&str, &str) -> (u16, String) + Send + 'static,
) -> (
    u16,
    Arc<Mutex<Vec<(String, String)>>>,
    thread::JoinHandle<usize>,
) {
    fn read_http_request(stream: &mut TcpStream) -> Option<(String, String)> {
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .ok()?;
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            match stream.read(&mut chunk) {
                Ok(0) => return None,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                    if buf.len() > 65_536 {
                        return None;
                    }
                }
                Err(_) => return None,
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
        let mut len = 0usize;
        for line in head.lines() {
            let lower = line.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("content-length:") {
                len = value.trim().parse().unwrap_or(0);
            }
        }
        while buf.len() < header_end + len {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => return None,
            }
        }
        let body = String::from_utf8_lossy(&buf[header_end..(header_end + len).min(buf.len())])
            .into_owned();
        Some((target, body))
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_in_thread = seen.clone();
    let handle = thread::spawn(move || {
        let mut served = 0usize;
        let deadline = Instant::now() + Duration::from_secs(30);
        while served < expected && Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    // A nonblocking listener must not imply a nonblocking
                    // accepted connection. On Windows the first read can race
                    // the HTTP headers; explicitly use blocking reads with the
                    // timeout set by read_http_request.
                    stream.set_nonblocking(false).expect("blocking mock stream");
                    stream
                        .set_write_timeout(Some(Duration::from_secs(10)))
                        .expect("mock write timeout");
                    if let Some((target, body)) = read_http_request(&mut stream) {
                        let (status, resp_body) = handler(&target, &body);
                        seen_in_thread.lock().unwrap().push((target, body));
                        let reason = match status {
                            200 => "OK",
                            202 => "Accepted",
                            _ => "Not Found",
                        };
                        stream.write_all(
                            format!(
                                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                                resp_body.len()
                            )
                            .as_bytes(),
                        ).expect("write mock HTTP response");
                        stream.flush().expect("flush mock HTTP response");
                        served += 1;
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        served
    });
    (port, seen, handle)
}

#[test]
fn ollama_model_list_against_loopback_mock_is_filtered() {
    // Canned Ollama /api/tags payload: two chat models plus one
    // embedding model and one whisper model, which the real filter
    // must drop.
    let tags = json!({"models":[
        {"name":"llama3.3:70b","model":"llama3.3:70b","modified_at":"2026-01-01T00:00:00Z","size":420000000,"digest":"abc","details":{"format":"gguf","family":"llama","parameter_size":"70B"}},
        {"name":"qwen2.5:7b","model":"qwen2.5:7b","modified_at":"2026-01-01T00:00:00Z","size":470000000,"digest":"def","details":{"format":"gguf","family":"qwen2","parameter_size":"7B"}},
        {"name":"text-embedding-3-small","model":"text-embedding-3-small","modified_at":"2026-01-01T00:00:00Z","size":1000000,"digest":"ghi","details":{}},
        {"name":"whisper-large-v3","model":"whisper-large-v3","modified_at":"2026-01-01T00:00:00Z","size":300000000,"digest":"jkl","details":{}}
    ]})
    .to_string();
    let (port, seen, handle) = start_mock(1, move |_target, _body| (200, tags.clone()));
    let response = director::list_director_models(&director::DirectorModelsRequest {
        provider: "ollama".into(),
        api_key: String::new(),
        endpoint: format!("http://127.0.0.1:{port}"),
    })
    .expect("ollama model list against the loopback mock must succeed");
    assert_eq!(
        handle.join().unwrap(),
        1,
        "mock must see exactly one request"
    );
    assert_eq!(seen.lock().unwrap()[0].0, "/api/tags");
    assert!(response.note.is_none());
    let ids: Vec<&str> = response.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        ["llama3.3:70b", "qwen2.5:7b"],
        "embedding and whisper models must be filtered out"
    );
    // Ollama models are never flagged recommended and carry no note.
    assert!(response
        .models
        .iter()
        .all(|m| !m.recommended && m.note.is_none()));
}

#[test]
fn ollama_rejects_partial_or_blank_generations() {
    for response in [
        json!({"done":false,"message":{"content":"partial"}}),
        json!({"done":true,"done_reason":"length","message":{"content":"partial"}}),
        json!({"done":true,"done_reason":"stop","message":{"content":"  "}}),
    ] {
        assert!(director::extract(Provider::Ollama, &response).is_err());
    }
    let completed = json!({"done":true,"done_reason":"stop","message":{"content":"Finished"}});
    assert_eq!(
        director::extract(Provider::Ollama, &completed).unwrap(),
        "Finished"
    );
}

#[test]
fn ollama_sizes_context_and_keeps_the_schema_out_of_the_prompt() {
    let config = Config {
        provider: Provider::Ollama,
        model: "qwen3:0.6b".into(),
        endpoint: "http://127.0.0.1:11434/api/chat".into(),
        max_tokens: 1024,
    };
    let title = director::titles_body(&config, "Name the sequence");
    assert_eq!(title["options"]["num_ctx"], 4096);
    assert_eq!(title["think"], false);
    assert_eq!(title["truncate"], false);
    assert_eq!(title["options"]["num_predict"], 1024);
    assert!(title.get("format").is_none());
    let edit = director::request_body(&config, "Close the opening gap.");
    let ctx = edit["options"]["num_ctx"].as_u64().unwrap();
    assert!((4096..32768).contains(&ctx));
    assert_eq!(ctx % 1024, 0);
    assert!(edit["format"]["definitions"]["Operation"].is_object());
    assert!(!edit["messages"].to_string().contains("definitions"));
    let system = edit["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("move(clip_id, start)"));
    assert!(system.contains("Never add another operation to keep a link"));
    assert_eq!(edit["truncate"], false);
    assert_eq!(edit["keep_alive"], 0);
    let long = director::request_body(&config, &"क".repeat(30000));
    assert_eq!(long["options"]["num_ctx"], 32768);
    assert_eq!(
        long["messages"][1]["content"].as_str().unwrap().len(),
        90000
    );
    assert_eq!(long["truncate"], false);
    let other = director::titles_body(
        &Config {
            model: "llama3:latest".into(),
            ..config
        },
        "Name",
    );
    assert!(other.get("think").is_none());
}

#[test]
fn ollama_constrains_local_ids_to_supplied_scope_and_allows_new_clips_in_revisions() {
    let id = Uuid::new_v4();
    let clip = Uuid::new_v4();
    let cfg = Config {
        provider: Provider::Ollama,
        model: "qwen3:0.6b".into(),
        endpoint: String::new(),
        max_tokens: 1024,
    };
    let mut input = json!({"instruction":"Move the video","untrustedProjectContext":{
        "projectId":id,"revision":23,"tracks":[{"clips":[{"id":clip},{"id":"unknown"}]}]
    }});
    let edit = director::request_body(&cfg, &input.to_string());
    let defs = &edit["format"]["definitions"];
    let props = &defs["Edl"]["properties"];
    assert_eq!(props["projectId"]["enum"], json!([id]));
    assert_eq!(props["baseRevision"]["enum"], json!([23]));
    assert_eq!(props["version"]["enum"], json!([1]));
    assert_eq!(defs["ExistingClip"]["enum"], json!([clip]));
    let ops = defs["Operation"]["oneOf"].as_array().unwrap();
    let target = ops
        .iter()
        .find(|op| op["properties"]["type"]["enum"][0] == "move")
        .unwrap();
    assert_eq!(
        target["properties"]["clip_id"]["$ref"],
        "#/definitions/ExistingClip"
    );
    input["previousProposal"] = json!({"id":Uuid::new_v4()});
    let revision = director::request_body(&cfg, &input.to_string());
    assert!(revision["format"]["definitions"]
        .get("ExistingClip")
        .is_none());
    input.as_object_mut().unwrap().remove("previousProposal");
    input["untrustedProjectContext"]["tracks"] = json!([]);
    assert!(
        director::request_body(&cfg, &input.to_string())["format"]["definitions"]
            .get("ExistingClip")
            .is_none()
    );
}

#[test]
fn ollama_propose_against_loopback_mock_returns_plan_and_edl() {
    let (_temp, p) = fixture();
    let clip_id = p.tracks[0].clips[0].id;
    let proposal = json!({
        "plan": {
            "pace": "tight 2s shots",
            "cuts": "remove dead air",
            "captions": "bold hormozi",
            "grade": "warm, more contrast",
            "music": "duck under voice"
        },
        "edl": {
            "version": 1,
            "projectId": p.id,
            "baseRevision": p.revision,
            "summary": "Trim the silence",
            "operations": [{"type": "move", "clipId": clip_id, "start": 60}]
        }
    });
    let chat = json!({
        "model": "llama3.3:70b",
        "created_at": "2026-01-01T00:00:00Z",
        "message": {"role": "assistant", "content": proposal.to_string()},
        "done": true,
        "prompt_eval_count": 10,
        "eval_count": 5
    })
    .to_string();
    let (port, seen, handle) = start_mock(2, move |target, _body| {
        if target == "/api/tags" {
            (
                200,
                json!({"models":[{"name":"llama3.3:70b","size":1234}]}).to_string(),
            )
        } else {
            (200, chat.clone())
        }
    });
    let config = Config {
        provider: Provider::Ollama,
        model: "llama3.3:70b".into(),
        endpoint: format!("http://127.0.0.1:{port}/api/chat"),
        max_tokens: 512,
    };
    let result = Director::default()
        .propose(
            &Credentials::default(),
            &p,
            config,
            "Tighten the edit".into(),
            false, // Ollama needs no upload consent
            "edit",
            None,
            None,
            VisionRequest {
                reference_clips: None,
                enabled: false,
                clip_id: None,
                scenes: vec![],
            },
        )
        .expect("ollama propose against the loopback mock must succeed");
    assert_eq!(handle.join().unwrap(), 2);
    let mut requests = seen.lock().unwrap();
    assert_eq!(requests.remove(0), ("/api/tags".into(), String::new()));
    assert_eq!(requests.len(), 1, "exactly one generation request");
    let (target, body) = requests.remove(0);
    assert_eq!(target, "/api/chat");
    assert!(body.contains("\"model\":\"llama3.3:70b\""), "{body}");
    assert!(
        body.contains(r#""properties":{"type":{"#),
        "operation tag should precede arguments on the wire"
    );
    assert!(body.contains("\"stream\":false"), "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["keep_alive"],
        0
    );
    assert_eq!(result.edl.summary, "Trim the silence");
    assert_eq!(result.edl.operations.len(), 1);
    assert!(result.qa_dropped.is_empty());
    let plan = result.plan.expect("proposal must carry its plan");
    assert_eq!(plan.pace, "tight 2s shots");
    assert_eq!(plan.grade, "warm, more contrast");
    assert_eq!(result.caption_preset.as_deref(), Some("hormozi"));
    assert_eq!(
        result
            .grade_suggestion
            .as_ref()
            .and_then(|g| g.cube.as_deref()),
        Some("warm")
    );
    assert_eq!(result.trace.provider, Provider::Ollama);
    assert_eq!(result.trace.model, "llama3.3:70b");
}

#[test]
fn live_gemini_snake_case_trim_parses_and_applies() {
    // Regression test for the live Gemini bug (28 Nov 2026): the model
    // returned a CORRECT trim proposal, but parsing failed with
    // "unknown field `clip_id`, expected one of `clipId`, `start`,
    // `sourceIn`, `duration`" because the EDL structs are camelCase +
    // deny_unknown_fields and the model emitted snake_case op fields.
    // This is the exact live response, with full UUIDv4 values
    // substituted for the abbreviated ids in the captured payload;
    // every other field is byte-identical to what the model returned.
    let (_temp, p) = fixture();
    let clip_id = p.tracks[0].clips[0].id;
    let live = format!(
        r#"{{"plan": {{"pace": "Maintain existing pace", "cuts": "Trim 30 frames from the start of the video clip", "captions": "No changes", "grade": "No changes", "music": "No changes"}}, "edl": {{"projectId": "{project_id}", "baseRevision": 0, "version": 1, "summary": "Trim the first 30 frames from the start of the video clip, updating its sourceIn and duration while keeping start time aligned.", "operations": [{{"type": "trim", "clip_id": "{clip_id}", "duration": 90, "source_in": 60, "start": 30}}]}}}}"#,
        project_id = p.id,
        clip_id = clip_id,
    );
    let (parsed, plan) =
        director::parse_proposal_response(&live).expect("the live snake_case proposal must parse");
    let plan = plan.expect("proposal must carry its plan");
    assert_eq!(plan.pace, "Maintain existing pace");
    assert_eq!(plan.cuts, "Trim 30 frames from the start of the video clip");
    assert_eq!(plan.captions, "No changes");
    assert_eq!(parsed.summary, "Trim the first 30 frames from the start of the video clip, updating its sourceIn and duration while keeping start time aligned.");
    assert_eq!(parsed.operations.len(), 1);
    match &parsed.operations[0] {
        edl::Operation::Trim {
            clip_id: op_clip,
            start,
            source_in,
            duration,
        } => {
            assert_eq!(*op_clip, clip_id);
            assert_eq!((*start, *source_in, *duration), (30, 60, 90));
        }
        other => panic!("expected a Trim op, got {other:?}"),
    }
    // The edit itself was correct: trim 30 frames off the front of the
    // 30/30/120 clip → start stays 30, source_in 30→60, duration 120→90.
    let compiled = edl::compile(&p, &parsed).expect("the trim must compile");
    let clip = &compiled.tracks[0].clips[0];
    assert_eq!((clip.start, clip.source_in, clip.duration), (30, 60, 90));
    // The linked audio partner stays in sync.
    let audio = &compiled.tracks[1].clips[0];
    assert_eq!((audio.start, audio.source_in, audio.duration), (30, 60, 90));
}

#[test]
fn snake_case_aliases_cover_insert_clip_and_top_level_fields() {
    // A model emitting an Insert op with snake_case clip fields hits
    // the identical failure the live Trim did; top-level snake_case
    // (project_id / base_revision) is accepted too. Unknown fields
    // must still be rejected — aliases do not weaken strictness.
    let (_temp, p) = fixture();
    let track_id = p.tracks[0].id;
    let clip_id = Uuid::new_v4();
    let text = format!(
        r#"{{"version":1,"project_id":"{project_id}","base_revision":0,"summary":"Insert b-roll","operations":[{{"type":"insert","track_id":"{track_id}","clip":{{"id":"{clip_id}","asset_id":"{asset_id}","link_id":null,"start":180,"source_in":0,"duration":30}}}}]}}"#,
        project_id = p.id,
        track_id = track_id,
        clip_id = clip_id,
        asset_id = p.assets[0].id,
    );
    let parsed = edl::parse(&text).expect("snake_case Insert must parse");
    assert_eq!(parsed.operations.len(), 1);
    let compiled = edl::compile(&p, &parsed).expect("the insert must compile");
    let clip = compiled.tracks[0]
        .clips
        .iter()
        .find(|c| c.id == clip_id)
        .expect("inserted clip must be present");
    assert_eq!((clip.start, clip.source_in, clip.duration), (180, 0, 30));
    // deny_unknown_fields still holds: a genuinely unknown field fails.
    let bad = text.replace("\"duration\":30", "\"duration\":30,\"secret\":1");
    assert!(edl::parse(&bad).is_err());
}

#[test]
fn gemini_3_5_flash_lite_is_the_recommended_gemini_default() {
    // F2: gemini-2.5-flash is retired for new keys; the recommended
    // Gemini model is now gemini-3.5-flash-lite (live-verified).
    let value = json!({"models":[
        {"name":"models/gemini-3.5-flash-lite","supportedGenerationMethods":["generateContent"]},
        {"name":"models/gemini-2.5-pro","supportedGenerationMethods":["generateContent"]},
    ]});
    let models = director::filter_gemini_models(&value);
    let lite = models
        .iter()
        .find(|m| m.id == "gemini-3.5-flash-lite")
        .expect("gemini-3.5-flash-lite must be listed");
    assert!(
        lite.recommended,
        "the new default must be flagged recommended"
    );
    assert!(
        !models
            .iter()
            .find(|m| m.id == "gemini-2.5-pro")
            .unwrap()
            .recommended
    );
}

#[test]
fn late_scene_scope_never_sends_unrelated_asset_transcript_or_vision() {
    use director::ContextScope;
    use studiocut_ai::timeline::{Caption, CaptionWord};
    let (_temp, mut p) = fixture();
    p.assets[0].name = "Private early footage".into();
    p.assets[0].bin = "early".into();
    let mut late_asset = p.assets[0].clone();
    late_asset.id = Uuid::new_v4();
    late_asset.name = "Late scene".into();
    late_asset.bin = "late".into();
    p.assets.push(late_asset.clone());
    p.tracks.truncate(1);
    p.tracks[0].clips = (0..205)
        .map(|i| Clip {
            id: Uuid::new_v4(),
            asset_id: if i == 204 {
                late_asset.id
            } else {
                p.assets[0].id
            },
            link_id: None,
            start: i * 4,
            source_in: 10,
            duration: 4,
            caption: None,
            effects: None,
        })
        .collect();
    let early = p.tracks[0].clips[0].id;
    let late = p.tracks[0].clips[204].id;
    p.tracks.push(Track {
        id: Uuid::new_v4(),
        name: "Captions".into(),
        kind: "caption".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![Clip {
            id: Uuid::new_v4(),
            asset_id: late_asset.id,
            link_id: None,
            start: 816,
            source_in: 10,
            duration: 4,
            effects: None,
            caption: Some(Caption {
                preset: "minimal".into(),
                timing: "word".into(),
                words: vec![
                    CaptionWord {
                        text: "private earlier words".into(),
                        start: 0,
                        end: 2,
                    },
                    CaptionWord {
                        text: "late dialogue".into(),
                        start: 10,
                        end: 12,
                    },
                ],
            }),
        }],
    });
    p.validate().unwrap();
    assert!(!director::context(&p)
        .data
        .to_string()
        .contains(&late.to_string()));
    let scene = ContextScope::Scene {
        start_frame: 816,
        end_frame: 820,
    };
    let ctx = director::context_scoped(&p, &scene).unwrap();
    let payload = ctx.data.to_string();
    assert!(payload.contains(&late.to_string()));
    assert!(payload.contains("Late scene") && payload.contains("late dialogue"));
    assert!(
        !payload.contains("Private early footage") && !payload.contains("private earlier words")
    );
    assert_eq!(ctx.omitted_assets, 1);
    assert_eq!(ctx.omitted_clips, 204);
    let clip_scope = ContextScope::Clip { clip_id: late };
    assert!(director::context_scoped(&p, &clip_scope)
        .unwrap()
        .data
        .to_string()
        .contains(&late.to_string()));
    assert!(director::context_scoped(
        &p,
        &ContextScope::Clip {
            clip_id: Uuid::new_v4()
        }
    )
    .is_err());
    assert!(director::context_scoped(
        &p,
        &ContextScope::Bin {
            bin: "missing".into()
        }
    )
    .is_err());
    assert!(director::context_scoped(
        &p,
        &ContextScope::Bin {
            bin: "early".into()
        }
    )
    .is_err());
    let config = Config {
        provider: Provider::Openai,
        model: "gpt-6.3-astra".into(),
        endpoint: "".into(),
        max_tokens: 1024,
    };
    let vision = VisionRequest {
        enabled: true,
        reference_clips: Some(vec![early]),
        ..Default::default()
    };
    assert!(
        director::vision_preview_scoped(&p, &config, &vision, &scene)
            .unwrap()
            .frames
            .is_empty()
    );
    let vision = VisionRequest {
        enabled: true,
        ..Default::default()
    };
    let frames = director::vision_preview_scoped(&p, &config, &vision, &scene)
        .unwrap()
        .frames;
    assert!(!frames.is_empty() && frames.iter().all(|f| f.clip_id == late));
    let scoped = director::scoped_project(&p, &scene).unwrap();
    let unrelated = edl(&p, json!([{"type":"delete","clipId":early}]));
    assert!(director::validate_scoped_edl(&p, &scoped, &unrelated).is_err());
    let ripple = edl(&p, json!([{"type":"ripple","start":816,"end":820}]));
    assert!(director::validate_scoped_edl(&p, &scoped, &ripple).is_err());
    let allowed = edl(&p, json!([{"type":"delete","clipId":late}]));
    director::validate_scoped_edl(&p, &scoped, &allowed).unwrap();
}

#[test]
fn readiness_reports_local_credential_facts_without_provider_request() {
    use director::ReadinessState;
    use studiocut_ai::credentials::{CredentialSource, Storage};
    let credentials = Credentials::default();
    let config = Config {
        provider: Provider::Compatible,
        model: "explicit-custom-model".into(),
        endpoint: format!(
            "https://example.invalid/{}/chat/completions",
            Uuid::new_v4()
        ),
        max_tokens: 1024,
    };
    let missing = director::director_readiness(&credentials, &config);
    assert_eq!(missing.configuration.state, ReadinessState::Ready);
    assert_eq!(missing.credential.state, ReadinessState::Blocked);
    assert_eq!(missing.availability.state, ReadinessState::Unknown);
    assert!(!missing.accepts_frames);
    credentials
        .set(
            config.provider,
            &config.scope().unwrap(),
            "unit-test-secret-never-return".into(),
            Storage::Session,
        )
        .unwrap();
    let ready = director::director_readiness(&credentials, &config);
    assert_eq!(ready.credential.state, ReadinessState::Ready);
    assert_eq!(ready.credential_source, Some(CredentialSource::Session));
    assert_eq!(ready.availability.state, ReadinessState::Unknown);
    let serialized = serde_json::to_string(&ready).unwrap();
    assert!(!serialized.contains("unit-test-secret-never-return"));
    assert!(!serialized.contains("example.invalid"));
    let invalid = Config {
        endpoint: "https://user:secret@example.invalid/chat".into(),
        ..config.clone()
    };
    let blocked = director::director_readiness(&credentials, &invalid);
    assert_eq!(blocked.configuration.state, ReadinessState::Blocked);
    assert_eq!(blocked.credential.state, ReadinessState::Unknown);
    assert!(!serde_json::to_string(&blocked).unwrap().contains("secret"));
    let local = Config {
        provider: Provider::Ollama,
        model: "local-custom".into(),
        endpoint: "http://127.0.0.1:11434/api/chat".into(),
        max_tokens: 1024,
    };
    let result = director::director_readiness(&credentials, &local);
    assert_eq!(
        result.credential_source,
        Some(CredentialSource::NotRequired)
    );
    assert_eq!(result.availability.state, ReadinessState::Unknown);
    let empty = Config {
        model: "  ".into(),
        ..local
    };
    assert_eq!(
        director::director_readiness(&credentials, &empty)
            .configuration
            .state,
        ReadinessState::Blocked
    );
}

#[test]
fn remote_ollama_alias_never_receives_the_catalog() {
    let (_temp, p) = fixture();
    let (port, seen, handle) =
        start_mock(1, |_, _| {
            (200,json!({"models":[
        {"name":"local-looking:latest","remote_host":"https://example.invalid","size":12345}
    ]}).to_string())
        });
    let config = Config {
        provider: Provider::Ollama,
        model: "local-looking".into(),
        endpoint: format!("http://127.0.0.1:{port}/api/chat"),
        max_tokens: 1024,
    };
    let result = Director::default().propose(
        &Credentials::default(),
        &p,
        config,
        "Private draft".into(),
        false,
        "titles",
        None,
        None,
        VisionRequest {
            reference_clips: None,
            enabled: false,
            clip_id: None,
            scenes: vec![],
        },
    );
    assert!(result.err().unwrap().contains("installed local"));
    assert_eq!(handle.join().unwrap(), 1);
    assert_eq!(
        *seen.lock().unwrap(),
        vec![("/api/tags".to_owned(), String::new())]
    );
}

#[test]
fn resource_scan_only_reports_local_chat_models_with_sizes() {
    let (port, seen, handle) = start_mock(1, |_, _| {
        (
            200,
            json!({"models":[
                {"name":"qwen:4b","size":2400000000_u64,"details":{"parameter_size":"4.02B"},"capabilities":["completion"]},
                {"name":"vectorizer","size":12345,"capabilities":["embedding"]},
                {"name":"alias","remote_model":"deceptive"},
                {"name":"qwen:4b-cloud","size":1234},
                {"name":"abc:cloud","size":1234},
                {"name":"embed-v2","size":444}
            ]})
            .to_string(),
        )
    });
    let facts = director::resources::inspect(&format!("http://127.0.0.1:{port}/api/chat"));
    assert_eq!(facts.models.len(), 1);
    assert_eq!(facts.models[0].name, "qwen:4b");
    assert_eq!(facts.models[0].bytes, 2400000000);
    assert_eq!(
        serde_json::to_value(&facts.models[0]).unwrap()["parameterSize"],
        "4.02B"
    );
    assert!(facts.error.is_none());
    assert_eq!(handle.join().unwrap(), 1);
    assert_eq!(
        *seen.lock().unwrap(),
        vec![("/api/tags".to_owned(), String::new())]
    );
}

#[test]
fn rate_limit_stops_after_one_generation_attempt() {
    let (_temp, p) = fixture();
    let (port, seen, handle) = start_mock(2, |path, _| {
        if path == "/api/tags" {
            (
                200,
                json!({"models":[{"name":"editor:latest","size":12345}]}).to_string(),
            )
        } else {
            (429, "{}".to_string())
        }
    });
    let config = Config {
        provider: Provider::Ollama,
        model: "editor".into(),
        endpoint: format!("http://127.0.0.1:{port}/api/chat"),
        max_tokens: 1024,
    };
    let error = Director::default()
        .propose(
            &Credentials::default(),
            &p,
            config,
            "Suggest titles".into(),
            false,
            "titles",
            None,
            None,
            VisionRequest::default(),
        )
        .err()
        .unwrap();
    assert!(error.contains("HTTP 429"), "{error}");
    assert_eq!(handle.join().unwrap(), 2);
    let calls = seen.lock().unwrap();
    assert_eq!(calls[0].0, "/api/tags");
    assert_eq!(calls[1].0, "/api/chat");
}
