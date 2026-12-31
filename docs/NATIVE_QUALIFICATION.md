# Native Windows qualification

The default CI launch smoke test proves the built release application starts and stays alive. It does not prove a desktop editing session. The Rust `studio_os.rs` integration test exercises actual import, revisioned editor operations, portable save/reopen, real FFmpeg rendering and measured output independently of the GUI.

The separate **Native WebView2 qualification** workflow exercises the debug-built, packaged native app on a disposable Windows runner. It does not run on ordinary pull requests or require a production license, signing key, production security setting changes or provider API credentials. It starts for relevant app or harness changes on the upgrade branch, or on explicit workflow dispatch. Failures remain failures; it is not a hidden pass or release gate.

## Boundaries and procedure

- A fresh temporary QA app data directory and loopback-only CDP port permit Playwright to attach to the actual native WebView, as documented by [Playwright](https://playwright.dev/docs/webview2) and [Microsoft](https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/debug-visual-studio-code). The CI-only build configuration passes the debugging flags through the native WebView2 API because newer runtimes may ignore environment flags on elevated runners. This overlay is generated outside the checkout and never used by ordinary builds or releases. No IPC mocks and no global debugging registry changes. Never enable this on a workstation with private project data or credentials; CDP lets local processes control the WebView.
- Generate a two-second color test pattern with a sine test tone via the digest-pinned FFmpeg used by CI. Use actual native path-based IPC to import and initially save it, then seed only its Recent Projects entry. Operating-system file selection dialogs are not tested; they are not WebView DOM nodes.
- Open the fixture from the real Projects UI, append synchronized picture/audio, measure audio with native FFmpeg, apply a portable mixer gain, save/close/reopen, and start the native render through the actual export form. Verify linked clips, persisted gain, both stream durations and picture frame count via FFprobe, and original/project-file integrity.
- A successful run captures editor, reopened, and delivery screenshots plus JSON output measurements. A failure may provide a failure screenshot and native logs. Check the exact job outcome; artifact existence alone does not imply success.
- Only a successfully completed runner job qualifies this specific native debug WebView journey. It does not qualify release licensing, signed installers, OS file-dialog behavior, hardware encoders, a real cinema production, macOS or cloud model calls.

Local Linux browser tests cannot validate WebView2 itself. The native workflow requires the Windows runner and real WebView2 runtime; retain the independent Rust and browser regression gates regardless of this workflow's result.
