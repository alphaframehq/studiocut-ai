# Optional tools for a commercial StudioCut build

This is an engineering recommendation for the desktop editor. The six candidates below are not installed by the integration. The existing native FFmpeg, FFprobe and optional whisper.cpp paths remain usable offline. A project can be edited without any Python runtime.

## Decisions

| Tool | Where it fits | Licensing and packaging decision |
|---|---|---|
| [WhisperX](https://github.com/m-bain/whisperX) | Optional dialogue analysis after rough selection. Word alignment, speaker labels and revision-bound subtitle suggestions. Start with CPU int8 and small batches. Load diarization only on request. | [BSD-2-Clause code](https://github.com/m-bain/whisperX/blob/main/LICENSE). Check every checkpoint. The [Hindi default](https://github.com/m-bain/whisperX/blob/main/whisperx/alignment.py) points to [a model card without a clear licence grant](https://huggingface.co/theainerd/Wav2Vec2-large-xlsr-hindi). Hold this alignment model out of commercial builds until rights are confirmed. [Community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) lists CC BY 4.0 and requires access terms. |
| [MoviePy](https://github.com/Zulko/moviepy) | Offline template prototyping and generating test fixtures. Python frame round trips are a poor fit for the interactive playback loop. | [MIT](https://github.com/Zulko/moviepy/blob/master/LICENCE.txt). Retain notices and review dependencies. Avoid shipping an extra FFmpeg distribution. |
| [LosslessCut](https://github.com/mifi/lossless-cut) | Independent operator utility for logging and trimming rushes. For built-in extraction use FFprobe keyframe checks and [FFmpeg stream copy](https://ffmpeg.org/ffmpeg.html#Streamcopy) only where boundaries and streams permit it. Use an encoded edit for precise cuts or effects. | [GPL-2.0](https://github.com/mifi/lossless-cut/blob/master/LICENSE). Commercial use is possible. Avoid copying app code into the editor. Distribution requires its own compliance review. |
| [AudioCraft](https://github.com/facebookresearch/audiocraft#license) | Audio generation research. Keep the published weights out of commercial jobs. | MIT code. The published model terms are CC BY-NC 4.0. Require separately cleared weights and usage rights for commercial work. |
| [Chatterbox](https://github.com/resemble-ai/chatterbox) | Optional narration and dubbing. Test [Turbo for English](https://huggingface.co/ResembleAI/chatterbox-turbo) and the [Hindi model](https://huggingface.co/ResembleAI/Chatterbox-Multilingual-hi) separately. Hindi and English code-switching needs a listening test. | MIT code and these model cards list MIT. Check the specific revision, dependencies, speaker consent and sample rights. Load one voice model at a time and retain generation provenance. |
| [Fish Speech](https://github.com/fishaudio/fish-speech) | Evaluate separately if the dubbing tests justify a larger model. | [Community terms](https://github.com/fishaudio/fish-speech/blob/main/LICENSE) restrict hosted services and limit eligible commercial use to below USD 500,000 aggregate annual revenue including affiliates, with additional customer and distribution conditions. [S2-Pro](https://huggingface.co/fishaudio/s2-pro) has separate research terms and requires commercial permission. No default bundle. |

### Implemented desktop routing

The main editing engine stays native. Use external APIs for heavyweight reasoning and optional local tools for focused tasks. The Director router checks configured API credentials locally and can allocate the picture pass to an API with two local text passes. A user must load the suggestion and separately approve the actual request. Each edit or titles run is subject to the project limits, including manual assignments. Live and transcription use separate consent flows. No commercial price estimate is inferred from token count.

Local discovery reads [Ollama tags](https://docs.ollama.com/api/tags) from the default loopback port without project data. Only sized, installed chat candidates are eligible. For suggestions, available host memory must cover twice the model file size plus 2 GiB reserved for other work. This conservative heuristic does not measure context cache, driver or GPU usage. A suggested local pass is checked again before starting the run. Manual selection supports custom loopback ports. Before sending project data, native dispatch rechecks inventory for the selected local model, refuses known cloud aliases and requests unload after completion. Use a trusted daemon with [cloud disabled](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features). A loopback address alone cannot guarantee where the server runs inference.

Dialogue work opens the existing Analysis panel. Whisper stays optional. The in-memory search index is limited to the current project, respects trimmed caption intervals and never adds search results to outbound requests.

### Lightweight default

Use the existing [whisper.cpp](https://github.com/ggml-org/whisper.cpp#memory-usage) executable and [Whisper weights](https://github.com/openai/whisper#license). Start with multilingual base for Hindi or Hinglish and measure accuracy against small. The approximate model memory estimates are 388 MB and 852 MB respectively. These exclude the rest of StudioCut. English-only checkpoints end in .en.

## Proposed worker contract

1. The Director requests a capability such as word alignment or narration. Rust verifies the project ID, revision, source fingerprint, range, explicit permissions and model availability. A provider cannot submit a shell command.
2. Keep a versioned manifest per worker. Pin executable and model checksums, code and weight licences, required notices, supported languages, resource estimates, network policy and proof of access. Reject an unknown or incompatible pack before installation. Show the planned download and ask before accessing gated assets or sending data.
3. Extract only the approved audio range to an app-owned temporary directory. Pass a job descriptor to a separate worker process over local pipes. Use bounded output, cancellation, timeout and cleanup. Never load two large local models at once by default. Keep the program monitor independent.
4. Return timestamps relative to the source selection, speaker labels and confidence or a new audio file with provenance. Check duration and format with FFprobe. Convert time to project frames once. Cache by content fingerprint, range, model revision and parameters. Recheck the edit revision before applying.
5. Preview captions, dialogue edits or a new voice track with the same review and undo controls. Do not overwrite originals, infer permission to clone a voice or automatically retry a failed job on a paid service. Project memory should store approved preferences and reference IDs. Raw voice samples need their own explicit retention choice.

## Acceptance before enabling a worker

- Benchmark cold start, peak RAM and VRAM, processing time per minute, playback responsiveness and cancellation on CPU-only and GPU hardware.
- Use consented Hindi, English and mixed-language dialogue with names, numbers, overlap and background sound. Check word error rate, timestamp drift, speaker turns, dubbed line duration and human ratings. Test failure paths for missing weights, network denial, cancelled jobs and stale revisions.
- Review the exact installer. The current release workflow fetches GPL FFmpeg builds. Inventory the matching build flags, licences, notices and corresponding source delivery for distributed binaries. Read [FFmpeg legal guidance](https://ffmpeg.org/legal.html) and have redistribution and codec obligations reviewed before shipping. A separate executable is not a blanket exemption.
