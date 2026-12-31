# Studio OS implementation status

Working branch: `upgrade/ai-editing-os`. Base: `5d39db00525d50fb9c904a667d3cb0cfe5c60e70`.
This is an incremental upgrade, not a declaration of Premiere/Resolve parity. Use [the product contract](STUDIO_OS.md) for acceptance; CI validates exact commits, not just the branch name.

| Area | Implemented slice | Remaining qualification |
|---|---|---|
| Native workspace | Project-scoped routes and contextual tools, safe close/reopen, source range monitor, linked place/insert, multi-clip move/delete, track reorder/snap | Native GUI walkthrough on supported desktop platforms; further editing depth |
| Picture and sound | Program monitor composites enabled layers, transform/opacity, accurate range-based source editing, portable mixer/face settings; typed AI grade/transform/audio/retime commands | Native finishing/preview comparison on representative footage; advanced masks/effects and mastering |
| AI crew | Explicit per-role providers, credential/capability guidance, revision-bound checkpoints and scene/clip/bin scope, outbound catalog and consent, real crew state/stop, shared job tray | Credentialed real account checks, independent editorial evaluation, durable full production scene memory |
| Long-form | Bounded lossless hard-cut ranges, one master encode/limiter, continuous stateless audio bed, final audio QC, fail closed for unsupported stateful crossing | Actual native suite and representative 20+ minute film project; crossing stateful effects, arbitrary rate conversion, full delivery/interchange |
| Safety and QA | App-owned recovery, conflicting saves denied, stale native session guard, active mutable jobs block replacement, immutable export continuation explicit, Playwright CI, checksum-pinned FFmpeg downloads | Latest combined native CI, real GUI/GPU/platform/signing/updater qualification |

Known delivery constraints are deliberate: 128 media entries per graph, safe scene partitioning for larger timelines, maximum 32 crossing stateless audio beds, same-frame-rate segmented render, and no global auto-duck crossing sections. Unsupported graphs fail visibly rather than changing edits. Never advertise an untested output guarantee or real paid model availability.

Evidence so far: hosted run [52972551811](https://github.com/alphaframehq/studiocut-ai/actions/runs/52972551811) passed 19 browser and 235 Linux Rust tests for its exact earlier tree. Subsequent local integrated browser run passed 29 tests; further scoped crew/job and media tests passed independently. Latest code and CI evidence must be rechecked after integration. Browser fixtures use mocked provider/IPC where identified; direct FFmpeg fixtures are synthetic and do not constitute movie quality certification.
