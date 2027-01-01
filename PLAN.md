# StudioCut AI delivery plan

## Editing and Director acceptance

The desktop workflow runs from rushes through an approved picture and sound edit to a validated local export. Keep creative decisions reversible. Original files must remain intact. Treat any model response as a draft for the editor.

| Workflow | Implemented on the studio branch | Verification still required |
| --- | --- | --- |
| Ingest and edit | Source monitor, frame ranges, bins, linked cuts, scrubbing, snapping, timecode and scopes | Production codecs and long sessions on each target WebView |
| Local assistance | Ordered assembly and serial FFmpeg scene, pause and level measurements. Sequence proposals protect overlapping media and locks. | Listen to dialogue and room tone across real cuts |
| Model routing | Picture, sound/color and continuity passes with separate model choices, validated handoffs and interruption recovery | Credentialed Astra, Gemini and Ollama runs with approved footage |
| Context | Opt-in direction notes, pins, decisions and sequence evidence. Gemini Live supports explicit stills and bounded playback sharing. | Confirm image interpretation, quota behavior and latency on a real Live session |
| Review and delivery | Isolated draft playback, operation validation, gap navigation, render limits and export progress | Full native release qualification below |

### Reproducible checks

- Run `npm ci`, `npm run build`, `npx playwright install chromium` and `npm test`. Use `CHROMIUM_PATH` for a locally installed Chromium. Tests include real Web Audio decoding, order and range selection, independent preview clocks, stale approval, mock model handoffs and Live sharing, responsive navigation, mute/solo coverage and a 129-clip render-limit case.
- The browser fixtures simulate desktop IPC and provider responses. For native verification use the Rust tests and hardware checklist below. A launch screenshot establishes only that the captured screen rendered.
- Keep the 64-operation proposal limit and 128-active-clip render limit visible. For long-form qualification, assemble a representative reel under those limits, check gaps and sync across cuts, render, reopen and compare playback against that render. Larger single-render jobs need a separate renderer change and validation before release.
- Test sharing with a non-sensitive frame. Verify the independent consent controls and stop sharing. Confirm a follow-up changes only the brief until a proposed edit is approved.

## Color, audio and export milestone

## Goal and users
Editors can finish local projects and export a validated MP4/MOV without changing originals. Working means real FFmpeg output, FFprobe validation, observable progress, cancellation and atomic publication.

## Scope
In scope: deterministic complex graphs, layered video, black/silent gaps, trims, speed, animated transforms/opacity, captions, LUTs, color controls, audio processing, encoder probes, desktop export controls and tests.
Out of scope: distributed rendering, cloud jobs, HDR, signed installers and full preview parity for new finishing effects.

## Architecture
- Existing React/TypeScript + Tauri/Rust: preserve the local-first architecture; no new service or dependencies.
- Project v6 adds optional typed finishing settings within clip effects; Rust remains authoritative, TypeScript validates inspector edits. History remains one checkpoint per edit.
- `filtergraph.rs` compiles a project snapshot into argument vectors, graph text, generated ASS and validated LUT resources. First video track is topmost; solo applies within each track kind.
- `render.rs` owns one bounded export job per app, child processes, encoder probes, progress and finalization. FFmpeg is invoked without a shell. Media fingerprints are checked.
- Transport: Tauri IPC start/status/progress/cancel endpoints. `progress_channel.rs` retains 128 authoritative progress events, version 1 / export.progress, job UUID, monotonic sequence and timestamp. Clients poll every 250 ms and resume by job ID/sequence with exponential backoff. Retained events replay at least once; clients deduplicate by sequence. Expired cursors or replaced jobs receive an explicit latest-state reset. At most eight concurrent progress reads, one render job, and bounded diagnostics. Empty successful polls provide liveness. Local in-process fan-out only; a network server and distributed scale-out are not applicable to this offline desktop app.
- Storage: immutable project snapshot, temporary render directory beside output, non-overwriting atomic publication after FFprobe; imported LUT contents are bounded and stored in project effects, never external mutable references.
- Auth/hosting: OS user/local IPC only; no server, credentials or cloud deployment needed.

## Risks and assumptions
- Installed FFmpeg must include libass, libx264 and requested filters. Hardware support is verified with an actual short encode; CPU fallback is disclosed before rendering.
- Export supports landscape, vertical and square with fit or cover. Output FPS is independent of project FPS.
- New finishing controls are export-only; existing preview remains available and is explicitly labelled as not a finishing proof.
- Speed is output-duration preserving and consumes speed × duration source frames. Edits on retimed media must respect source mapping or reject unsupported analysis operations.
- .cube import supports bounded 3D LUTs, RGB domain 0..1 and finite values 0..1; other variants reject rather than silently reinterpret.
- Native file picker UI cannot be tested in this container; output path entry avoids that blocker. Cross-platform hardware and native WebView need local verification.

## Phase 1: Local finishing and export
Deliver the requested milestone as one end-to-end desktop channel.
- [x] Typed finishing settings and validated redistributable/imported LUTs.
- [x] Deterministic graph compiler for video, captions and mastered audio.
- [x] Real export start/status/cancel IPC with resumable bounded progress snapshots.
- [x] Export modal and undoable Color/Audio inspector controls.
- [x] Real FFmpeg/FFprobe tests including two progress readers, reconnect, cancellation and non-overwrite checks; Rust checks/build and responsive browser checks.

Verification: all 21 Rust tests passed, including real 1080p MP4/30 fps, 4K MOV/24 fps and 1080p MP4/60 fps exports, CPU fallback, save/reopen and cancellation. npm build, cargo check/build/fmt passed. Browser modal checked at 390/1280px; audio controls on mobile and grading undo/redo on desktop passed. Native IPC through the actual desktop WebView and hardware acceleration on supported machines remain Phase 2 checks.

Implementation limits: 128 active media clips per render bounds decoder usage; one active job, latest snapshot retained until the next job/app exit. Generated CC0 presets are bundled as deterministic lookup-table formulas, with licensing in src-tauri/luts/LICENSE.txt. Output publication requires same-filesystem hard-link support; unsupported filesystems fail safely rather than fall back to non-atomic copying.
Acceptance: an editor can export a local timeline, observe progress, cancel it without residue, and receive only a validated finished output.

## Phase 2: Native release qualification
Qualify the existing milestone on supported desktop hardware; no new functionality in this run.
- [ ] Verify native IPC/UI and OS-specific hardware encoders on Windows/macOS/Linux.
  - [x] Real requests for NVENC, VideoToolbox, AMF and QSV verified disclosed libx264 CPU fallback in Linux integration tests.
  - [ ] Native WebView IPC/UI, file dialogs and successful hardware encoding on supported Windows/macOS/Linux desktops.
- [ ] Compare representative grading, captions and mastering against exported reference media.
  - [x] Imported LUT, brightness, contrast, saturation and color balance: three decoded frames match independently encoded reference frames exactly.
  - [x] Four caption presets: seven frames each across caption and active-word boundaries match independent ASS reference exports (RGB PSNR above 38 dB; caption-region mean absolute error below one 8-bit code value).
  - [x] Normal-speed mastering: full duration, reference PCM comparison, ducking and music recovery pass.
  - [x] Delayed, speed-adjusted mastering: existing export tests and new signal regressions pass at 0.5x, 1x, 1.5x and 2x speeds.
  - [ ] Complete human review of representative editorial footage.
Acceptance: documented platform evidence establishes release readiness; no claim of platform verification from this Linux container.

### Qualification evidence — 2026-11-22
- `src-tauri/tests/qualification.rs` uses deterministic generated media and independently constructed FFmpeg/ASS references. Temporary media is automatically removed. These are rendering/signal checks, not human perceptual sign-off.
- Linux x86_64, FFmpeg 8.0.1-3ubuntu2. No desktop session, GPU devices or attached Windows/macOS runners. Hardware requests use disclosed libx264 fallback, which does not establish hardware support. Do not retry the established bwrap/glycin GTK picker sandbox failure here.
- `filtergraph.rs` omits unity-speed tempo filtering, combines audio rate/format/channel conversion, and pads/trims the final mix after limiting. Mastering reference RMSE is 0.000001 (threshold 0.003), with music amplitude 0.0800 before voice, 0.0104 under voice and 0.0735 after recovery.
- The original reference lost its music tail at end-of-stream. Its construction was corrected: stage processed voice to PCM, supply separate audible/control inputs, extend reference branches by one second, then trim the requested interval. Reference ducking/recovery assertions were added; no tolerance was loosened or test skipped.
- `render.rs::validate_output` requires audio/video stream durations within 0.15s of expected duration. A real malformed-export regression verifies rejection of short audio in a full-duration video.
- Resolved delayed-audio truncation: isolated graphs showed `adelay` feeding the sidechain/mix graph produced only leading silence when both voice and music start later. Removing speed processing did not resolve it. Replaced `adelay` placement with `asetpts=N/SR/TB+start/TB,aresample=48000:first_pts=0`. Real delayed AAC-source exports now preserve leading silence, both tones and tail audio at 0.5x/1x/1.5x/2x. Each one-second output decodes to 48,128 samples including AAC padding.
- Full suite: `cargo test --locked --manifest-path src-tauri/Cargo.toml --no-fail-fast` passed all 30 tests (exit 0). Includes four export and five qualification integration tests; cancellation, atomic publication, reconnect and 4K/24 plus 1080p/30/60 exports pass.
- `npm run build`, Cargo check/build (locked), and `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` passed after final source edits. Existing Vite dynamic-import warnings remain non-fatal. Cargo commands use `--manifest-path src-tauri/Cargo.toml`.
- Phase 2 remains incomplete only for native platform evidence and human footage review. These requirements are deferred, not dropped.

### Remaining platform acceptance
On each supported OS record OS/architecture, FFmpeg build, GPU/driver, selected encoder, output codec and decoded audio/video duration. Through the native WebView, import media, apply grading/captions/mastering, export with progress, close/reopen the modal, cancel another export and verify cleanup, then play the finished file. Verify native save/reopen and file dialogs locally. Run `cargo test --locked --manifest-path src-tauri/Cargo.toml --test qualification -- --nocapture` and the full build/test suite; compare representative real footage by eye/ear before sign-off.

Keep release sign-off open until native platform evidence and human footage review are recorded.
