# StudioCut AI

[![CI](https://github.com/alphaframehq/studiocut-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/alphaframehq/studiocut-ai/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[Download v0.1.0 for Windows or Linux](https://github.com/alphaframehq/studiocut-ai/releases/tag/v0.1.0)

StudioCut is a local-first video editor built with React, TypeScript, Rust and Tauri.
The studio workflow described below is under development on this branch.
The published v0.1.0 installers predate these changes.

The Editing OS upgrade uses a single native project workspace:
**Media → Director → Edit → Finish → Review → Deliver**. See the
[product contract](docs/STUDIO_OS.md), [implementation status](docs/STUDIO_OS_STATUS.md)
and [native qualification guide](docs/NATIVE_QUALIFICATION.md). Manual and AI editing
share the same validated timeline and rendering path; cloud providers are optional.

Originals are referenced by path and fingerprint. The optional cloud transcription
service receives selected audio after approval. The Director can receive catalog
metadata, transcript, preferences, a prior edit list and optionally sampled frames.
Review the consent controls before using a cloud service.

## Studio workflow

1. Choose a project canvas or open a local `.studiocut` file. Save once on desktop to enable autosave. Save as always requires a new filename. If the saved file has changed outside the current session, StudioCut refuses to overwrite it: use Save as to preserve both versions. Returning to Projects keeps your editing session open.
2. Import footage. Append clips in order or place a clip at the playhead. Use the timeline to trim and split. J and L cuts unlink the audio pair and require spare source audio and free timeline space.
3. In **AI Director**, select sources in story order or choose a bin, clip or named scene. **Scan sequence** measures original-speed shots locally with FFmpeg. Linked audio is counted once. Only isolated pauses are proposed for ripple removal. Preview checked operations against the current revision before approval.
4. Pin up to six timeline clips and enter continuity notes under **Project memory**. Pinning stores clip identifiers locally. To share a middle frame from each pinned shot, enable vision and select **Only pinned shots**. Missing references are skipped. This device keeps up to eight project decision records and derives preferences from repeated votes. Project context is opt-in. Use **Export direction** to carry notes, pins, decisions and role guidance in a separate JSON file. Reopen the matching project revision and review the file before replacing local memory. Clear it in the same panel. Existing global style feedback and conversation history are separate.
5. Choose a model and save its credential. OpenAI's `gpt-6.3-astra` uses the Responses API. Gemini Live takes typed questions, returns a transcript and optional spoken playback, and can transfer a response to an editable brief. It uses a separate single-use token. Questions and approved context go to Gemini. In whole-project scope you can opt in to send an ungraded source image or share up to 12 playback frames over one minute. These images can include details hidden by masks or crops. Microphone input is disabled. Provider availability and billing depend on your account.
6. Generate one proposal or assign supported provider/model targets separately to picture, sound/color and continuity before running the three sequential crew passes. Each pass revises a complete EDL against the original revision. Review any successful pass, including after an interruption. Stopping takes effect after the current request. New edits invalidate old proposals. Inspect the operation list and approve the changes you want. Use undo to restore the previous timeline.
7. In **Finish**, add a fade to the selected picture or overlap a lower layer for a dissolve. Check active picture and sound coverage in **Review** and jump to gaps. Set named scene boundaries there for later Director passes.
8. Open Export and verify canvas, frame rate and output file. Use a 360p review copy for quick feedback. For multiple files, add up to eight distinct paths to the session queue and choose **Start queue**. Edits clear pending outputs. Cancellation or failure stops the batch. Under **Audio stems and subtitles**, save enabled captions as plain SRT or queue an original-media stereo float WAV per enabled track. WAV preserves timeline gaps, clip processing and track gain before the master limiter. Tracks with automatic ducking or over 128 clips require a separate finishing pass. Check the finished render for grading, audio processing and sync.

Browser preview imports supported local media up to 64 MB and three minutes per file. Browser stream metadata is provisional. Reattach originals after reopening. Use the desktop app for verified FFprobe metadata, model requests, long footage, FFmpeg analysis and rendering.

### Portable mix and reframe choices

Mixer gains now belong to the project, not the device. Select **Finish → Mixer**, choose a gain, and click **Apply gain**. A legacy device-local gain is offered as **Import device gain** until explicitly saved. Stored face-tracking keyframes follow the selected, original-speed source clip and matching cover export aspect. Trim, split, retime, or source replacement invalidates the old crop until it is tracked again; undo can restore a matching plan. Both decisions are revisioned and included in project save, recovery and edit undo.

Existing v1–v6 files still open without migration; editable 3D scenes use schema v7. Projects with new render decisions include an optional extension field and require a current StudioCut build to reopen; project data never contains credentials or executable FFmpeg expressions. Project JSON is bounded at 4 MiB (32 tracks and 2,000 clips); original footage remains external.

### Dynamic 3D and agent flow

Under **Finish → 3D Scene**, create a parametric scene, set object transforms and source-frame keys, camera and light, and place it on a picture track. A lazy-loaded Three.js engine renders the scene against the same playhead and existing layer compositing. Its scene graph stays editable and revisioned in the project; save/reopen and undo do not require a separate editor or flattened import. AI can propose typed scene creation and updates subject to the existing review/approval.

For delivery, choose the matching project canvas, Fit, original media and project frame rate. The same scene renderer produces one frame at a time, with native acknowledgements and bounded private staging; native FFmpeg verifies bounded lossless alpha chunks and exact frame timestamps, assembles them without re-encoding, and composites the scene with picture/audio. The first slice supports primitive geometry and a bounded Full HD frame budget, not arbitrary model imports, rigging, HDR or unrestricted cinematic 3D. See the [dynamic core and qualification gates](docs/DYNAMIC_STUDIO_CORE.md).

The Director crew uses correlated [local native IPC task acknowledgements](docs/AGENT_FLOW.md), exact dependency handoffs, cancellation boundaries and scoped custom creative instructions. The existing role setup/monitor remains the user interface; the core does not expose a new network server or require one model provider.

## Features

### Editing

- **Projects** — versioned `.studiocut` files (schema v1–v7), atomic
  save/reopen, 50-step session undo.
- **Media import** — FFprobe metadata, SQLite index, thumbnails, waveforms.
- **Timeline** — multi-track video, audio and caption editing: move, trim,
  split, ripple delete, mute/solo/lock, linked audio/video clips, zoom,
  speed 0.25–4×.
- **Preview** — real video preview driven by an audio-master clock (48 kHz).

### AI Director

- **Chat-to-Edit** — describe the edit in plain language; the Director
  proposes one JSON edit decision list (maximum 64 operations), which you
  review and approve before anything touches the timeline. Every applied
  proposal is one undo checkpoint.
- **Bring your own key** — 9 providers (Gemini, OpenAI, Claude, Groq,
  OpenRouter, OpenAI-compatible, Ollama, Bedrock, Vertex). Keys are stored
  in the operating-system credential manager or session-only memory, never
  in project files. Environment-variable fallback is supported for the
  main providers (see [Settings](#settings)).

### Choosing an engine

Open **AI Director → Model router** to choose the task and set the maximum external calls and total requested API output tokens per run. The defaults allow three calls and 24,576 output tokens, each pass capped by its own configuration. Local only blocks Director cloud edits and titles and hides Gemini Live. Other tools such as transcription have their own approval controls. Changing a limit resets approval. Input, reasoning and provider prices can affect the bill.

**Check local tools** inspects available memory, Ollama on the default loopback port and the configured Whisper executable and model. It does not download models. Models identified as below one billion parameters are suggested only for titles and hooks. Manual setup remains available. Select **Use suggested route** to load the displayed models for this session. A vision route retains the frame selection and any pinned-only restriction. Review the recipients and scope before approving the run. Restore the previous setup to return to manual assignments. A blocked or failed run stops without automatic retries or paid substitutions.

**Project memory → Search this project** finds local notes, recent decisions, markers, source names, bins, references and visible caption text. Jump to a matching timeline item without widening the sharing scope. Search terms are transient.

### Transcription and analysis

- **Silence detection** (50 ms RMS) and local Whisper transcription via
  `whisper-cli`, or bring-your-own-key cloud transcription.
- **Kinetic captions** in 4 presets (Hormozi, Minimal, Documentary, Neon).
- **Shot detection** uses a brightness/texture heuristic — not machine
  learning and not face detection.
- Speaker turns and beat detection use timing and energy heuristics. Reframing
  supports a local BlazeFace model with motion and centre-crop fallbacks.

### MCP

- **Model Context Protocol client** — connect external MCP servers with
  your own server URL and credentials, so MCP tools can feed the Director.
  MCP servers are bring-your-own; none is bundled or hosted by StudioCut AI.

### Scopes, mixer and proxy

- **Video scopes** are a grading aid. Every scope is an approximation of
  the full-resolution frame — the UI always shows the approximation notice.
  See `src-tauri/src/scopes.rs`.
- **Audio mixer** — per-track mixing controls in the studio panel.
- **Proxy editing** — a toggle for lighter proxy previews while editing.

### Finishing and export

- Color grading, LUTs (`.cube`), audio mastering with ducking.
- Deterministic FFmpeg export (MP4/MOV, 1080p/4K, 24/25/30/50/60 fps) with
  progress, cancel, FFprobe validation and atomic publish. Existing files
  are never overwritten.
- **License gate** — an offline Ed25519 license, bound to the machine
  fingerprint. It gates only AI Director proposals and export; editing,
  import and transcription work unlicensed. Development builds bypass
  the gate.

## Screenshots

These historical Windows captures show the earlier layout.

Real screenshots of the running application, captured by the Windows CI
smoke test on 28 November 2026. The app was launched from the release
build on a `windows-latest` runner and stayed alive for the full
20-second check. The main-window screenshot is from GitHub Actions run
46153145807 (commit `446505f`); the Settings screenshot is from a later
run of the same smoke test (commit `3e45d97`). No mock-up or generated
image is shown as a screenshot of the app.

![StudioCut AI main window on Windows, fully rendered](docs/screenshots/screenshot-02-after-10s.png)

The main window after launch (1024×768): the dark studio theme, the
"Make room for your next story" welcome, Create a project and Open
project actions, the Media and Project tabs, and the empty Project
Library. The Setup Check panel at the bottom right reports FFmpeg and
FFprobe as found (the bundled sidecars); whisper-cli is marked missing
because no whisper binary is configured on the CI runner — local
transcription is optional.

![StudioCut AI Settings dialog on Windows](docs/screenshots/screenshot-03-settings.png)

The Settings dialog open over the main window: the API keys tab shows
the provider dropdown set to Gemini, the model field
(`gemini-2.0-flash`), the Gemini API key field, and the storage choice
between OS credential storage (selected) and session-only memory, with
a Save key button. The other tabs are AI & encoding, Transcription, My
style and License. Behind the dialog, the main window shows the Setup
Check panel reporting FFmpeg and FFprobe as found; whisper-cli is
marked missing because no whisper binary is configured on the CI
runner.

## Transcription models

Local transcription is optional and uses whisper.cpp. Download the
prebuilt `whisper-cli` binary for your platform from the
[whisper.cpp releases](https://github.com/ggml-org/whisper.cpp/releases)
(CPU builds are about 5–10 MB; CUDA builds are about 700 MB and are
only needed for GPU transcription), then download one GGML model file:

| Model | Size | Best for | Download |
|---|---|---|---|
| **tiny.en** (recommended) | 74 MB | Fastest start; the smallest download | [ggml-tiny.en.bin](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin) |
| base.en | 141 MB | Better accuracy, still small | [ggml-base.en.bin](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin) |
| small.en | 465 MB | Higher accuracy on longer audio | [ggml-small.en.bin](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin) |
| medium.en | 1.4 GB | Near-best accuracy, slower | [ggml-medium.en.bin](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.en.bin) |
| large-v3 | 2.9 GB | Best accuracy; multilingual | [ggml-large-v3.bin](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin) |

For English, start with *tiny.en*. For Hindi or Hinglish, choose the multilingual [base](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin) or [small](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin) model. Test mixed-language names and timings before approval. See the [optional tools and licensing review](docs/OPTIONAL_TOOLS.md). Point the app at the binary
and the model file in Settings → Transcription.

No download is needed for cloud transcription: set an API key in
Settings → Transcription and the app transcribes through your own
provider key. See [`SETUP_BINARIES.md`](SETUP_BINARIES.md) for the
full setup guide.

## Architecture

```mermaid
flowchart TD
    UI["React + TypeScript UI<br/>src/ — Timeline, Preview, DirectorPanel,<br/>AnalysisPanel, McpPanel, ScopesPanel, AudioMixer"]
    LIB["Tauri commands<br/>src-tauri/src/lib.rs"]
    UI --> LIB
    LIB --> DIR["director.rs · agents.rs"]
    LIB --> TR["transcription.rs"]
    LIB --> MED["media.rs · timeline.rs · edl.rs"]
    LIB --> REN["render.rs · filtergraph.rs"]
    LIB --> ANA["analysis.rs · scopes.rs · ai_gaps.rs"]
    LIB --> MCP["mcp.rs · proxy.rs"]
    LIB --> LIC["license.rs · credentials.rs"]
    REN --> FF["FFmpeg / FFprobe"]
    TR --> WH["whisper-cli (optional)"]
```

Desktop operations use Tauri commands. The UI prepares and checks drafts, and Rust validates the final changes. Gemini Live uses a WebSocket from the WebView after the backend creates a temporary token.

## Requirements

| Piece | Why | Install |
|---|---|---|
| Node.js 24 (CI) / recent LTS + npm | Frontend development and build | Node.js installer or package manager |
| Rust 1.91 | Tauri backend | rustup |
| `ffmpeg` + `ffprobe` v6+, with libass + libx264 | Import, preview audio, export | See [`SETUP_BINARIES.md`](SETUP_BINARIES.md) |
| `whisper-cli` + GGML `.bin` model (optional) | Local transcription | See [`SETUP_BINARIES.md`](SETUP_BINARIES.md) |

FFmpeg location: on `PATH`, or point at it explicitly — the backend
honours `FFMPEG_PATH` and `FFPROBE_PATH` (full path to the binary).
The release workflow bundles FFmpeg and FFprobe sidecars. For local builds follow [SETUP_BINARIES.md](SETUP_BINARIES.md).

Without FFmpeg, import and export fail with a clear error; the editor
UI still opens.

## Setup and run

```bash
npm install
npm run dev          # web preview only (port 3000; Tauri features disabled)
npm run tauri dev    # full desktop app (dev build: license gate bypassed)
npm run build        # tsc + vite build
npm run tauri build  # release desktop build (license-gated; builds the installer for the host OS)
```

### Project format

StudioCut AI projects are `.studiocut` files (JSON, schema v1–v7). The
application upgrades older schemas on open and saves atomically.

## Settings (in-app, Settings button)

- **API keys** — the 9 providers listed above. Environment-variable
  fallback: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`,
  `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `AWS_BEARER_TOKEN_BEDROCK`,
  `VERTEX_ACCESS_TOKEN`.
- **API connections** — save a base URL and key once in the API Connections
  panel (toolbar toggle, off by default), test it there, then pick it in the
  AI Director (OpenAI-compatible provider) or in a custom MCP server form.
  OpenAI-compatible APIs work immediately; any other API needs a connector
  and is out of scope for this feature. Choosing a connection is always
  explicit — nothing is switched automatically.
- **AI & encoding** — preferred encoder (Auto / libx264 / NVENC /
  VideoToolbox / AMF / QSV). It is the default in the Export dialog;
  hardware candidates are probe-checked and fall back to libx264 with a
  disclosure.
- **Transcription** — `whisper-cli` path/command and GGML model path.
  Saved persistently and shared with the Analysis panel. See
  [Transcription models](#transcription-models).
- **My style** — one saved look and pace (caption preset, export aspect,
  frame fill, pace, intro style, music mood) applied to export and
  captions.
- **License** — paste a `base64payload.signature` license file to
  activate.

## Release

### Installers

`npm run tauri build` builds the installer for the host operating system
only: `.deb` on Linux, NSIS/MSI on Windows, `.dmg` on macOS. Build each
platform on its native operating system (or in CI, one job per operating
system); cross-platform installer builds are not supported. The bundle
targets are configured in `src-tauri/tauri.conf.json` (`deb`, `nsis`,
`msi`, `dmg`). No code-signing identity or certificate is configured in
this repository: before distributing a build, sign it with the platform
identity (Apple Developer ID with notarization on macOS; a code-signing
certificate on Windows) and record the identity used.

The published release includes Windows NSIS and MSI installers and a Linux Debian package. macOS packaging is disabled in the release matrix.

### Issuing a license

Release builds require an offline Ed25519 license signed by the vendor
key; development builds bypass the gate. Licenses are issued with the
`license-tool` binary (`src-tauri/src/bin/license-tool.rs`):

```bash
cargo run --locked --release --bin license-tool -- generate-key
cargo run --locked --release --bin license-tool -- issue --seed <hex-seed> --name "Jane Doe" --email jane@example.com --fingerprint <machine-fingerprint> --expires never
cargo run --locked --release --bin license-tool -- verify --license <license-text> --fingerprint <machine-fingerprint> --public-key <hex-public-key>
```

`generate-key` prints a new private seed and the matching public key.
Store the private seed offline and never commit it. Paste the printed
public key into `LICENSE_PUBLIC_KEY` in `src-tauri/src/license.rs` and
rebuild before issuing licenses with the new key; licenses signed with a
previous key stop verifying after the public key is replaced, so plan key
rotation before any public release. The machine fingerprint is shown in
the application under Settings › License; a license is bound to that
single machine. `--expires` accepts `never` or a Unix timestamp in
seconds. On Windows, `generate-key` needs `--seed` with 32 random bytes
(for example from `openssl rand -hex 32`); on Linux and macOS it reads
`/dev/urandom`.

### Updates

The updater is configured in `src-tauri/tauri.conf.json` under
`plugins.updater`, with the real public key and the GitHub Releases
endpoint (`https://github.com/alphaframehq/studiocut-ai/releases/latest/download/latest.json`),
and `bundle.createUpdaterArtifacts` is enabled. The updater plugin is
wired into the build (`tauri-plugin-updater` in `src-tauri/Cargo.toml`,
registered in `src-tauri/src/main.rs`, capability granted in
`src-tauri/capabilities/main.json`). The private signing key is supplied
as the `TAURI_SIGNING_PRIVATE_KEY` environment variable at build time;
never commit it. The published release includes an updater manifest. End-to-end update installation requires separate verification.

### Still manual before release

- Code signing and, on macOS, notarization.
- The first published update served from the real update endpoint, with
  the signature verified by a fresh install.

## Tests

Continuous integration (`.github/workflows/ci.yml`) is the source of
truth: frontend build, Rust formatting, and the Rust test suite on
`ubuntu-latest`. `cargo test` cannot run on a minimal Linux VM without
the Tauri system libraries and FFmpeg installed.

```bash
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
```

Run the browser regression suite after `npm ci` with `npx playwright install chromium` and `npm test`. Set `CHROMIUM_PATH` to use an installed Chromium executable instead.
The tests exercise real React components. Desktop IPC and provider responses in these tests use fixtures. They do not call paid models or prove native integration. Rust export tests run FFmpeg on generated footage.

## Layout

```
src/               React + TypeScript UI (store, timeline, panels, modals)
src-tauri/src/     Rust backend (media, timeline, analysis, director, render, …)
src-tauri/tests/   integration tests + fixtures
src-tauri/luts/    bundled LUT presets (CC0)
PLAN.md            milestone plan + qualification evidence (read the limits, not just the ticks)
SETUP_BINARIES.md  per-OS install guide for ffmpeg / whisper.cpp
STYLE_GUIDE.md     UI style guide
```

## Known limits (honest list)

- Native Windows smoke tests check launch. Real footage review, macOS qualification, hardware encoding and live provider sessions require separate checks.
- Preview approximates color, speed and audio. FFmpeg applies the full export graph. The preview uses Web Audio playback rate, so pitch can differ from the exported audio.

- One export job at a time; max 128 media inputs per graph. Supported long-form projects use bounded lossless ranges and one continuous master encode; unsupported stateful crossing effects and frame-rate conversion fail visibly.
- Autosave starts after a desktop project has a saved path. Recovery snapshots are kept in application data, not beside the original project. A legacy sibling autosave project can still be opened manually; it is never automatically removed. Browser edits require manual downloads.

- Video scopes are approximations of the full-resolution frame (see
  [Features](#features)).
- Model passes can use explicitly configured provider/model routes and are limited to validated edit operations. Local readiness is checked without paid calls; real account/model availability remains unknown until verified. Project memory adapts prompts without training model weights.

- Release builds need a vendor-signed license to run Director/export;
  see the Release section for the issuing tool.

## Support

StudioCut AI is developed by AlphaFrame. If it helps your work, you can
support its development:

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-devnarayan9-FFDD00?logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/devnarayan9)

The same link is available in the application under Settings, at the
bottom of the dialog.

## License

MIT — see [`LICENSE`](LICENSE) (Copyright 2026 AlphaFrame). The bundled
LUT presets in `src-tauri/luts/` are CC0 (see
`src-tauri/luts/LICENSE.txt`).
