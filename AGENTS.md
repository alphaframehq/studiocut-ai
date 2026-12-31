# StudioCut AI engineering instructions

StudioCut is one local-first, native AI Editing OS. Human editing and AI-assisted or autonomous editing share the project model, timeline commands, native renderer and verification. Keep the React/TypeScript + Rust/Tauri + FFmpeg foundation. See [studio product contract](docs/STUDIO_OS.md) and existing [style guide](STYLE_GUIDE.md).

## Working contract
- Deliver vertical, working user journeys rather than disconnected panels or placeholder features. Prefer a small, backwards-compatible slice over a parallel engine or unnecessary dependency.
- Own the explicit files/modules assigned to you. Use an isolated branch/worktree; coordinate shared schema, IPC, command or route interfaces before changing them. Check the integration branch and peer handoffs before beginning the next slice.
- Preserve originals, project revisions, undo, linked A/V, locked tracks, time/source bounds and existing project compatibility. Never silently replace files, spend money, send media or fall back to a different paid model.
- AI providers are replaceable adapters. Capability, actual configuration and tested availability are separate facts; no provider is mandatory for manual/local editing. Make external payload scope, model, costs/limits and user approval visible.
- Use production paths and tests of observable behavior. Add a failing regression for each confirmed defect; verify positive and negative cases, cancellation, stale revisions and recovery where applicable. Do not loosen assertions or skip known failures to pass.
- Report the exact commit, commands/results, any untested runtime boundaries and next integration dependency. Commit coherent verified slices frequently. Integration owner checks the combined tree before publishing; no direct main merge/release without explicit approval.

## Verification
Use Node 24 and the Rust toolchain floor in Cargo.toml. Run:
```sh
npm ci
npm run build
npx playwright install chromium
npm test
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-fail-fast
git diff --check
```
For a local browser set CHROMIUM_PATH to a working executable; use a writable npm cache if needed. Run the actual native entry point on supported platforms for native UI, hardware and real export changes. Browser fixtures and synthetic media prove their scoped behavior only; never call them live-provider, hardware, cinematic-quality or complete release evidence. Use CI when local native dependencies are unavailable and inspect that exact commit's outcome. Keep secrets, original media and generated caches out of Git.
