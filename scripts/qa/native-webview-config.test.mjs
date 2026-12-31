import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { qualificationConfig, QA_PORT } from './native-webview-config.mjs';

test('native QA overlay changes only app data and the isolated debug window flags', async () => {
  const base = JSON.parse(await fs.readFile('src-tauri/tauri.conf.json', 'utf8'));
  const dir = path.resolve('test-qa-data');
  const overlay = qualificationConfig(base, dir);
  assert.deepEqual(Object.keys(overlay), ['app']);
  assert.deepEqual(Object.keys(overlay.app), ['appDirectoriesOverride', 'windows']);
  assert.equal(overlay.app.appDirectoriesOverride, dir);
  const { additionalBrowserArgs, ...window } = overlay.app.windows[0];
  assert.deepEqual(window, base.app.windows[0]);
  assert.equal(additionalBrowserArgs, `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${QA_PORT}`);
  assert.equal(base.app.windows[0].additionalBrowserArgs, undefined);
  assert.throws(() => qualificationConfig(base, 'relative-dir'));
  assert.throws(() => qualificationConfig({ app: { windows: [] } }, dir));
});
