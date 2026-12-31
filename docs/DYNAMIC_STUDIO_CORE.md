# Dynamic studio core: 3D, agent flow and streaming

StudioCut should be a hybrid **editing OS**, not a reimplementation of Blender, Godot, Premiere or Resolve. The same project revision, timeline clock, layer order, approval history, local renderer and job registry own all edits. Use existing rendering engines and exchange formats, not duplicated modeling/encoding subsystems.

## Integration gates

| Area | First integrated slice | Later studio-grade qualification |
| --- | --- | --- |
| Scene graph | Versioned editable native scene asset, bounded objects, basic geometric meshes, material color, transform keys, static camera and light, transparency | Asset interchange (self-contained GLB/glTF), model/material editing, animation channels, rotating/composable cameras, rigging, texture/shader controls and reusable scene references |
| Timeline | Live WebView 3D rendering sampled from exact source frame, shared clip timing/layer transform/mask, lock and undo checks, portable project history | Multicam/nested sequences, camera/light keyframes, complex scene caching, tracked compositing and motion blur |
| AI direction | Typed scene create/update actions in reviewed EDL, same project/asset scope and revision checks | Workflow-specific AI scene/asset generation adapters, controlled model/tool selection, visual evaluation on real footage |
| Renderer | The same scene renderer produces interactive frames and frame-indexed delivery inputs. Native side validates and accepts one bounded frame at a time into a private temporary lease, encodes independently verified lossless alpha chunks of at most 30 frames, checks exact PTS/count/codec configuration, assembles with stream copy, then FFmpeg composites all layers in original project order | Arbitrary scene lengths, durable verified chunk checkpoints, render scheduling, GPU qualification and device capability negotiation, HDR/color-managed pipeline, distributed render workers only where appropriate |
| Agent flow | Existing director crew uses typed correlated dispatch, acknowledgements, dependency-aware handoffs, bounded events, explicit cancellation and actual outcomes. Role guidance stays scoped and user-editable | Remote transport with authenticated sockets where required, reconnect/replay/leases across real remote workers, verified external provider capabilities |
| Control plane | One project/job registry, no hidden spending, no fake provider availability, no untrusted catalog or prompt instructions overriding permission policy | Auditable persistent autosave/recovery under crash/failure and long-running multi-device workloads |

The first slice intentionally limits scene domains (max 300 source frames per scene, aggregate bounded batch and Full HD pixel budget); it may reject proxy/reframing or unsupported retiming instead of silently degrading. Actual limits are enforced at frontend/native entry points. Existing ordinary picture/audio delivery and long-form bounded lossless ranges remain independently supported. The generated frames are export-only intermediates, not new imported media, and must never change the project or source files. A scene remains editable after render, save, close, reopen and undo/redo.

## Worker boundaries

- Core contract: validate the same typed scene in TypeScript and Rust; versioned assets, exact source bounds and locked references, revisioned create/update and durable history.
- Interactive engine: WebView renderer with actual scene graph, source-frame interpolation and deterministic frame sampling. Scene states and typed actions are engine-independent; interchangeable asset formats are a subsequent capability, not a claim from primitive-only tests.
- Streaming renderer: one-at-a-time acknowledgements and bounded memory, private cache leases, no caller-selected intermediate path, no overwrite, exact source count, individually qualified alpha chunks and seam verification, cleanup/cancellation, native FFmpeg timeline compositing.
- Orchestration: real dispatch/handoff and job lifecycle, provider capability/consent checks, custom guidance and scoped context without a second dashboard or mandatory remote backend.
- Integration owner: checked scene EDL and shared approval, full production build, frontend and native regressions, actual WebView2 scene-to-export journey and measured rendered output, exact repo head checked before declaring a milestone verified.

## Acceptance checklist

1. Old projects open without migration surprises; v7 scenes serialize/reopen exactly. Invalid or oversized specs, stale revisions, locked scene references, duplicate IDs, non-finite values and out-of-bounds trims fail without mutating the project.
2. Create a primitive scene, place it on an upper video layer over a real generated picture, scrub its motion, edit its transform keys, and verify different actual pixels (not a simulated visual status).
3. AI proposals are typed, reviewable, atomic and undoable. Provider payloads omit unrelated media; scope and permissions cannot be expanded by custom instructions or content embedded in a scene.
4. Begin export only for a current immutable snapshot. Frame inputs are ordered, acknowledged, bounded and revision-bound; duplicate, missing, malformed, wrong-sized, oversized or stale frame submissions fail closed. Cancellation releases temporary resources.
5. Native renderer uses actual delivered frames, preserves transparent foreground/background layering and measured animation, with exact expected picture/audio duration and frame counts. No unauthorized fallback, no overwrite. Final renderer can cancel and clean staging safely.
6. Browser tests, Rust tests, actual native Windows qualification, release build and launch smoke all pass on the exact commit. Report separately mocks, software/GPU rendering, real local FFmpeg and native WebView evidence. A successful fixture does not prove full cinema quality, HDR, hardware/provider account qualification, or all operating systems.

No external 3D editor/editor license, provider account, or paid call must be required to use the core local editing path. No parallel editor clone or hidden remote bridge is introduced.
