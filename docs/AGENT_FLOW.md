# Synchronous local agent message flow

The Director crew is one revision-bound workflow over the existing Tauri IPC and model adapters. It does not host a TCP/WebSocket server or claim that provider workers communicate over private sockets. Gemini Live continues to use its provider-supported WebSocket for the separate live brief. Actual edit-proposal adapters remain their existing request/response transports.

## Task lifecycle

1. Local readiness checks all explicitly routed models and credentials. They are not paid availability requests. The existing catalog/media consent controls remain mandatory for external provider requests.
2. Create one correlation/run ID and send a task envelope (project ID, revision, task ID, role, ordinal/total, prior task ID and previous proposal ID) with each real native `director_propose` invocation. Native admission verifies the ordered role, project revision, replay window and exact previous validated EDL hash. It refuses out-of-order, duplicate, changed dependency or stopped tasks before sending a provider request.
3. A per-task Tauri Channel pushes native admission and result-ready/failure notices while the real request runs; no estimated provider progress is invented. The typed channel ends with the command and does not create a public listener. The native Director validates the returned EDL and echoes the exact accepted task with a proposal identity. The frontend also validates the EDL and rejects a missing, stale or wrong acknowledgement before handing the draft to the next role. No edits are applied automatically. Previous completed drafts remain available if a later request fails.
4. Stop prevents new dispatch immediately, and sends the same run ID/project revision back to the native registry. An in-flight provider request may still finish; it is not a claim of server-side abort or avoided billing. The last validated draft remains reviewable. A native stop acknowledgement is recorded only when actually returned.
5. The existing Crew Monitor shows observed role state. Its bounded local journal replays events for the same project revision (up to 32 events), without resending requests or storing prompt/media/credential contents. Native replay admission keeps 16 recent in-memory runs; it resets when the app restarts and is not permanent billing deduplication. An evicted/restarted run must not be replayed automatically.

## Built-in and custom instructions

The Director, picture, sound/color and continuity roles have built-in editorial guidance. Under the existing Director setup, edit local project-wide or role-specific creative guidance and a temporary session preference. Each is bounded to 600 UTF-8 bytes; the total composed brief still fits the existing 4,000-byte limit. Saved project/role guidance is device-local (not yet portable project-file data); session guidance resets on project changes. It is **excluded** by default. Opt in to include it, inspect the exact role briefs in the outbound preview, and approve the unchanged media/model scope.

Priority: native consent/scope/EDL constraints and built-in role instructions, current explicit editing goal, temporary session guidance, role custom guidance, then project creative guidance. A custom instruction cannot grant credentials, initiate additional paid calls, access unrelated footage or permit shell/file/network tools. Provider output is always treated as a proposal and validated against native project bounds.

Tests distinguish native registry tests from browser IPC fixtures. Browser tests exercise actual UI and typed message lifecycle with mocked provider/IPC results; no external provider credentials or charges are required. Real model access and response quality still require separate opt-in qualification.
