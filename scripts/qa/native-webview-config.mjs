// Build-only overlay for a disposable Windows Actions runner. WebView2 150+
// can ignore environment browser arguments on elevated hosts; pass QA options
// through Tauri's supported native window config instead.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const QA_PORT = 9222;
export function qualificationConfig(base, appDir) {
  assert(base.app.windows.length === 1 && base.app.windows[0].label === 'main',
    'Review QA config when changing the native window topology');
  assert(path.isAbsolute(appDir), 'Use a dedicated absolute QA data directory');
  return {
    app: {
      appDirectoriesOverride: appDir,
      windows: [{
        ...base.app.windows[0],
        additionalBrowserArgs: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${QA_PORT}`,
      }],
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.STUDIOCUT_NATIVE_QA, '1');
  assert(process.env.RUNNER_TEMP);
  const appDir = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP, 'studiocut-qa-data-'));
  const base = JSON.parse(await fs.readFile('src-tauri/tauri.conf.json', 'utf8'));
  await fs.writeFile(
    path.join(process.env.RUNNER_TEMP, 'studiocut-native-qa-config.json'),
    JSON.stringify(qualificationConfig(base, appDir)), { flag: 'wx' },
  );
}
