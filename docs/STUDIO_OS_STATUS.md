# Studio OS implementation status

Integration branch **integration/studio-os** combines **upgrade/ai-editing-os** at 4aa42b8 and **refactor/studio-director** at 1a90e4f.
This is an incremental upgrade, not a declaration of Premiere/Resolve parity. Use [the product contract](STUDIO_OS.md) for acceptance; CI validates exact commits, not just the branch name.

| Area | Implemented slice | Remaining qualification |
|---|---|---|
| Native workspace | Project-scoped routes and contextual tools, safe close/reopen, source range monitor, linked place/insert, multi-clip move/delete, track reorder/snap, source-time thumbnail strips and cropped waveforms, searchable source bin, timecode, frame stepping, independent draft screening and short browser imports | Native GUI walkthrough on supported desktop platforms; further editing depth |
| Picture and sound | Program monitor composites enabled layers, transform/opacity, accurate range-based source editing, portable mixer/face settings, rectangle/ellipse feathered masks; typed AI grade/transform/audio/retime/mask commands, opacity fades over lower layers, active-track gap review | Native finishing/preview comparison on representative footage; tracked masks, blend modes, slip/slide editing and wider effect stack qualification |
| AI crew | Task-based recommendations, per-run API limits, optional local model discovery with RAM checks, searchable project memory, explicit per-role providers, credential/capability guidance, revision-bound checkpoints and scene/clip/bin scope, outbound catalog and consent, real crew state/stop, no-charge local model/credential readiness, shared job tray for crew, analysis, proxies and export, custom shot order, opt-in source sharing, project scene markers, portable direction JSON and isolated pause drafts | Credentialed real account checks, independent editorial evaluation, multi-sequence continuity, reference tracking across conform changes |
| Long-form | Bounded lossless hard-cut ranges, one master encode/limiter, continuous stateless audio bed, native ProRes 422 Standard MOV + 48 kHz 24-bit PCM delivery, 360p review copies, revision-checked queue, final audio QC, full-length single-track float WAV stems, SRT captions, fail closed for unsupported stateful crossing | Representative 20+ minute film project; crossing stateful effects, arbitrary rate conversion, cross-track sidechain stems, AAF/XML interchange |
| Safety and QA | App-owned recovery, conflicting saves denied, stale native session guard, active mutable jobs block replacement, immutable export continuation explicit, Playwright CI, checksum-pinned FFmpeg downloads | Latest combined native CI, real GUI/GPU/platform/signing/updater qualification |

Known delivery constraints are deliberate: 128 media entries per graph, safe scene partitioning for larger timelines, maximum 32 crossing stateless audio beds, same-frame-rate segmented render, and no global auto-duck crossing sections. Unsupported graphs fail visibly rather than changing edits. Never advertise an untested output guarantee or real paid model availability.

## Evidence

Check CI and Native WebView2 qualification for the exact commit. The browser suite uses fixtures for provider and native interactions. The [native harness](NATIVE_QUALIFICATION.md) exercises the packaged debug application with generated sources, including save/reopen, 3D compositing, serial delivery and a long review copy. Inspect the workflow conclusion and JSON receipts before claiming a pass. The platform and real production checks above remain separate.
