//! Real local transcription against the whisper.cpp fixtures.
//!
//! The fixtures are NOT in the repo: CI sets the three
//! `STUDIOCUT_TEST_*` variables below (Windows CI downloads the same
//! whisper.cpp b5907 binary, the same ggml-tiny.en.bin model and the
//! same jfk.wav speech sample). A missing variable FAILS the test with
//! a message naming it — the test never silently skips, so a
//! misconfigured runner cannot look green.

use std::{path::PathBuf, time::Instant};
use studiocut_ai::{
    create_project, media,
    timeline::{Clip, Track},
    transcription,
};
use uuid::Uuid;

/// Fixture path from the environment. Panics naming the exact variable
/// when it is unset, so a missing fixture fails loudly instead of
/// silently skipping the test.
fn fixture_env(name: &str) -> PathBuf {
    std::env::var(name)
        .unwrap_or_else(|_| {
            panic!(
                "test fixture missing: set {name} to the local fixture path \
             (whisper-cli binary, ggml model, or speech WAV)"
            )
        })
        .into()
}

#[test]
fn real_local_transcription_of_jfk_speech() {
    let binary = fixture_env("STUDIOCUT_TEST_WHISPER_CLI");
    let model = fixture_env("STUDIOCUT_TEST_WHISPER_MODEL");
    let wav = fixture_env("STUDIOCUT_TEST_SPEECH_WAV");
    assert!(
        binary.is_file(),
        "STUDIOCUT_TEST_WHISPER_CLI is not a file: {}",
        binary.display()
    );
    assert!(
        model.is_file(),
        "STUDIOCUT_TEST_WHISPER_MODEL is not a file: {}",
        model.display()
    );
    assert!(
        wav.is_file(),
        "STUDIOCUT_TEST_SPEECH_WAV is not a file: {}",
        wav.display()
    );

    // The local binary + model must be usable before transcribing.
    transcription::local_available(
        binary.to_str().expect("fixture paths must be valid UTF-8"),
        model.to_str().expect("fixture paths must be valid UTF-8"),
    )
    .expect("local transcription must be available with the fixtures");
    let listed = transcription::scan_local_models(
        model.to_str().expect("fixture paths must be valid UTF-8"),
    )
    .expect("scanning the model folder must succeed");
    assert!(
        listed.iter().any(|m| m.id == "ggml-tiny.en.bin"),
        "scan_local_models must list ggml-tiny.en.bin, got {:?}",
        listed.iter().map(|m| &m.id).collect::<Vec<_>>()
    );
    assert!(listed.iter().all(|m| m.path.is_some()));

    let root = tempfile::tempdir().unwrap();
    let asset = media::import_media(&root.path().join("cache"), &wav).unwrap();
    assert_eq!(asset.kind, "audio");
    assert!(asset.audio_stream.is_some());
    let duration = asset.duration.expect("speech WAV must probe a duration");
    assert!(
        (duration - 11.0).abs() < 0.1,
        "jfk.wav must be the ~11 s sample, got {duration}"
    );

    let mut project = create_project("Transcription".into(), 1920, 1080, 30).unwrap();
    project.schema_version = 3;
    let clip = Clip {
        id: Uuid::new_v4(),
        asset_id: asset.id,
        link_id: None,
        start: 0,
        source_in: 0,
        duration: (duration * 30.0).floor() as u32,
        caption: None,
        effects: None,
    };
    let clip_id = clip.id;
    let clip_frames = clip.duration;
    project.assets.push(asset);
    project.tracks.push(Track {
        id: Uuid::new_v4(),
        name: "Audio".into(),
        kind: "audio".into(),
        muted: false,
        solo: false,
        locked: false,
        clips: vec![clip],
    });
    project.validate().unwrap();

    let started = Instant::now();
    let transcript = transcription::transcribe(
        &project,
        clip_id,
        transcription::TranscriptionOptions {
            provider: "local".into(),
            binary: binary.to_string_lossy().into_owned(),
            model: model.to_string_lossy().into_owned(),
            api_key: String::new(),
            endpoint: String::new(),
            language: String::new(),
            allow_upload: false,
        },
    )
    .expect("local transcription of jfk.wav must succeed");
    let elapsed = started.elapsed();
    println!(
        "Transcribed {} words in {elapsed:?}: {}",
        transcript.items.len(),
        transcript
            .items
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    );

    // NOTE — timing is "segment", not "word", for this fixture, and
    // that is the parser's designed fallback, not a failure: the raw
    // whisper-cli JSON does carry per-token timestamps, but two tokens
    // are degenerate — the second "ask" (8240→8240 ms) and the final
    // "." (10760→10760 ms) have zero duration, so `parse()` drops
    // them, the surviving word list no longer reconciles with the
    // segment text, and the words are cleared in favour of the
    // segment timings (see `transcription::parse`). Word-level
    // captions would silently drop "ask", so the conservative
    // segment timing is the correct result here. This assertion pins
    // that fallback behaviour for this exact fixture.
    assert_eq!(transcript.timing, "segment");
    assert!(!transcript.items.is_empty(), "transcript must have items");
    assert!(
        transcript.items.len() >= 20,
        "expected ~22 segments for the JFK sample, got {}",
        transcript.items.len()
    );
    let clip_seconds = clip_frames as f64 / 30.0;
    for item in &transcript.items {
        assert!(!item.text.trim().is_empty(), "word text must not be blank");
        assert!(
            item.start >= 0.0 && item.start < item.end && item.end <= clip_seconds + 0.05,
            "item {:?} out of range for a {clip_seconds} s clip",
            item
        );
    }
    // The raw whisper JSON splits words across segments with leading
    // spaces, so normalise whitespace before asserting on the text.
    let joined = transcript
        .items
        .iter()
        .map(|w| w.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let normalized: String = joined
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    assert!(
        normalized.contains("fellow americans"),
        "transcript must contain the JFK \"fellow Americans\" line, got: {joined}"
    );
    assert!(
        normalized.contains("ask not what your country can do for you"),
        "transcript must contain the JFK \"ask not\" line, got: {joined}"
    );
}
