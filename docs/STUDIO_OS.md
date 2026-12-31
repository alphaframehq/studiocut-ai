# StudioCut AI Editing OS — product and acceptance contract

## Intent
A professional native editing workspace that combines a layered nonlinear editor, movie-aware AI crew and deterministic finishing/delivery. It is one system, not a collection of unrelated generators. Model selection is provider-neutral, including local execution; a paid or cloud model is never required to edit manually.

## User journey
Projects → Media → Director → Edit → Finish → Review → Deliver.
Canonical native hash routes are project-scoped: `#/projects` and `#/studio/:id/{media,director,edit,finish,review,deliver}`. Contextual tools (analysis, scopes, mixer, proxies, model/API/MCP settings) remain accessible within one project. Existing links normalize to the appropriate workspace. A route must not silently replace an open project or discard edits.

## Shared boundaries
- **Project:** versioned metadata, originals and derived media; stable IDs, named scene/sequence boundaries, revision-bound decisions, portable project memory/settings and conflict-safe save/recovery.
- **Editor:** one authoritative typed command/EDL system, revision and track validation, undo, linked audio/video, layer transforms and compositing. Add UI and AI capabilities together; do not advertise effects without an executable preview/render path.
- **Crew:** Director, story/picture, sound/color and continuity/QC roles. Explicit capability-compatible per-role routing, locally executable analysis, consented data scope, resumable checkpoints, bounded usage, reviewable operations. Provider/model readiness is verified separately. Do not invent footage or model output.
- **Media:** bounded decoders, proxy fallback, exact source timing, consistent layer order, preview disclosures, deterministic export and measured master QC; preserve source files.
- **Quality:** automated behavior gates, native journeys, fixtures with exact provenance, visible failure recovery. No untested release or hidden side effects.

## Delivery order and done-when
1. **Safe native foundation:** project routes, save/external conflict/recovery, onboarding and diagnostics. Existing v1–v6 load; independent existing files survive, stale edits refuse, every route reachable, browser tests green.
2. **Professional editor:** source/program views, layer ordering, insert vs place/overwrite, linked cuts, snap, multi-selection, effects/opacity/transform/transition, timeline thumbnails/waves. Validate undo, overlap/lock limits, matching program/export sample frames.
3. **Agentic crew:** provider-neutral capacity/routing, scene evidence, durable project-level context, cancellation and review/checkpoint; native EDL actions for actual finishing. Verify a mixed-provider fixture, stale state rejection, no implicit cloud spend. Real account/provider verification is separate, opt-in.
4. **Long-form media & delivery:** chapter/range rendering within bounded decoder budget, seamless picture/audio at boundaries, export queue and measured QC, stems and mastering/interchange. Representative >128 active clip fixture and long project render must succeed before calling long-form ready.
5. **Integrated release quality:** complete native import → analysis → review/edit → save/reopen → export journey, representative footage, platform/encoder matrix, profiling and updater tests. Exact branch/CI receipts and any external hardware/credential dependencies are recorded.

A milestone passes only its defined acceptance checks. Professional studio maturity requires real movie editorial review and native hardware/account qualifications, not a percentage inferred from test count. Marketplace, social features, duplicate engines, gratuitous services and nonessential cloud/multiplayer features are outside the initial core.
