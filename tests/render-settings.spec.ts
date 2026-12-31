import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
const projectId = '123e4567-e89b-42d3-a456-426614174010';
const audioId = '123e4567-e89b-42d3-a456-426614174011';
const picId = '123e4567-e89b-42d3-a456-426614174012';
const clipId = '123e4567-e89b-42d3-a456-426614174013';
const assetId = '123e4567-e89b-42d3-a456-426614174014';
const legacy = {
  schemaVersion: 6, id: projectId, name: 'Portable mix', revision: 1, createdAt: 1,
  settings: { width: 1920, height: 1080, fps: 25, audioSampleRate: 48000 },
  tracks: [{ id: audioId, name: 'Dialogue', kind: 'audio', muted: false, solo: false, locked: false, clips: [] }],
  assets: [], markers: [],
};
async function open(page: Page, value: unknown) {
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({ name: 'portable.studiocut', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  await expect(page.locator('.studio')).toBeVisible();
}
async function mixer(page: Page) {
  await page.getByRole('link', { name: 'Finish', exact: true }).click();
  await page.getByRole('link', { name: 'Mixer', exact: true }).click();
}
test('legacy device gain is explicit, undoable, and portable across a fresh profile', async ({ page, browser }) => {
  await page.addInitScript(({ projectId, audioId }) => localStorage.setItem(`studiocut-mixer-gain:${projectId}:${audioId}`, '-3.5'), { projectId, audioId });
  await open(page, legacy);
  await mixer(page);
  const slider = page.getByRole('slider', { name: 'Gain for Dialogue' });
  await expect(slider).toHaveValue('0');
  await page.getByRole('button', { name: 'Import device gain (-3.5 dB)' }).click();
  await expect(slider).toHaveValue('-3.5');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(slider).toHaveValue('0');
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(slider).toHaveValue('-3.5');
  await slider.press('ArrowRight');
  await page.getByRole('button', { name: 'Apply gain', exact: true }).click();
  await expect(slider).toHaveValue('-3');
  const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Control+s')]);
  const saved = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(saved.renderSettings.trackGains[audioId]).toBe(-3);
  expect(saved.revision).toBeGreaterThan(1);
  const fresh = await browser.newContext();
  try {
    const reopened = await fresh.newPage();
    await open(reopened, saved);
    await mixer(reopened);
    await expect(reopened.getByRole('slider', { name: 'Gain for Dialogue' })).toHaveValue('-3');
    await expect(reopened.getByRole('button', { name: /Import device gain/ })).toHaveCount(0);
  } finally { await fresh.close(); }
});

test('saved face crop stops applying after split and returns on undo', async ({ page }) => {
  const asset = { id: assetId, sourcePath: '/fixture/take.mov', name: 'Take', kind: 'video', duration: 4, width: 1920, height: 1080, fps: 25, sizeBytes: 100, modifiedNs: '42', videoStream: 0, audioStream: null, videoCodec: 'h264', audioCodec: null, channels: null, sampleRate: null, createdAt: 1, bin: '' };
  const clip = { id: clipId, assetId, linkId: null, start: 0, sourceIn: 0, duration: 100 };
  const file = { ...legacy, assets: [asset], tracks: [{ id: picId, name: 'Picture', kind: 'video', muted: false, solo: false, locked: false, clips: [clip] }], renderSettings: { trackGains: {}, faceTracks: { [clipId]: { target: '9:16', assetId, sourcePath: asset.sourcePath, sourceModifiedNs: asset.modifiedNs, sourceSizeBytes: asset.sizeBytes, sourceIn: 0, duration: 100, speed: 1, keyframes: [{ tSeconds: 0, focusX: .4, focusY: .6 }, { tSeconds: 4, focusX: .7, focusY: .6 }] } } } };
  await open(page, file);
  const footer = page.getByText('Face-tracked 9:16 preview is approximate', { exact: false });
  await expect(footer).toBeVisible();
  await page.locator('.timeline-clip').click();
  await page.getByLabel('Playhead frame', { exact: true }).fill('50');
  await page.locator('.preview-heading').click();
  await page.keyboard.press('s');
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await expect(footer).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(footer).toBeVisible();
});

test('native close is revision-bound; refusal leaves the current session open', async ({ page }) => {
  await page.addInitScript((project) => {
    const w = window as any;
    w.isTauri = true;
    w.closes = [];
    w.__TAURI_INTERNALS__ = {
      convertFileSrc: () => '',
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'open_project') return { project, path: '/fixture/portable.studiocut' };
        if (cmd === 'check_recovery') return null;
        if (cmd === 'close_project') {
          w.closes.push(args);
          if (w.closes.length === 1) throw new Error('Project changed; review the current edit before closing');
          return null;
        }
        if (cmd === 'media_missing') return [];
        return null;
      },
    };
  }, legacy);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(page.locator('.studio')).toBeVisible();
  await page.getByRole('button', { name: 'Close project session' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Project changed; review' })).toBeVisible();
  await expect(page.locator('.studio')).toBeVisible();
  expect(await page.evaluate(() => (window as any).closes[0])).toEqual({ projectId, revision: 1 });
  await page.getByRole('button', { name: 'Close project session' }).click();
  await expect(page).toHaveURL(/#\/projects$/);
  await expect(page.getByRole('button', { name: 'Close project session' })).toHaveCount(0);
});
