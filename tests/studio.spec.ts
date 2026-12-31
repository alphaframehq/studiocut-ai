import { test, expect, type Page } from '@playwright/test';

const project = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  schemaVersion: 6,
  name: 'Rushes',
  createdAt: 1,
  revision: 1,
  settings: { width: 1920, height: 1080, fps: 25, audioSampleRate: 48000 },
  tracks: [],
  markers: [],
  assets: [
    {
      id: '123e4567-e89b-42d3-a456-426614174001',
      sourcePath: '/media/take.mov',
      name: 'take.mov',
      kind: 'video',
      duration: 4,
      width: 1920,
      height: 1080,
      fps: 25,
      sizeBytes: 100,
      modifiedNs: '1',
      videoStream: 0,
      audioStream: 1,
      videoCodec: 'h264',
      audioCodec: 'aac',
      channels: 2,
      sampleRate: 48000,
      createdAt: 1,
      bin: '',
    },
  ],
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function load(page: Page) {
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({
    name: 'test.studiocut',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(project)),
  });
  await expect(page.locator('.studio')).toBeVisible();
}
async function native(page: Page) {
  await page.addInitScript((p) => {
    const w = window as any;
    w.isTauri = true;
    w.calls = [];
    w.sent = [];
    w.__TAURI_INTERNALS__ = {
      convertFileSrc: () => '',
      transformCallback: () => 1, unregisterCallback: () => {},
      invoke: async (cmd: string, args: any) => {
        w.calls.push({ cmd, args });
        if (cmd === 'open_project') return { project: structuredClone(p), path: '/test.studiocut' };
        if (cmd === 'set_markers') {
          p.markers = args.markers;
          p.revision++;
          return structuredClone(p);
        }
        if (cmd === 'save_project_silent') {
          if (!w.savedOnce) {
            w.savedOnce = true;
            return new Promise((resolve) => {
              w.finish = () => resolve('/test.studiocut');
            });
          }
          return '/test.studiocut';
        }
        if (cmd === 'media_missing') return [];
        if (cmd === 'detect_scenes') return [{ start: 0, end: 4, score: 0.4 }];
        if (cmd === 'detect_silence')
          return [
            { start: 27, end: 38 },
            { start: 60, end: 72 },
          ];
        if (cmd === 'measure_loudness') return { integratedLufs: -19, gainDb: 5 };
        if (cmd === 'edit_timeline') {
          p.tracks = args.tracks;
          p.revision++;
          return structuredClone(p);
        }
        if (cmd === 'media_preview') return { thumbnail: null, peaks: [] };
        if (cmd === 'choose_export_path') return '/out.mov';
        if (cmd === 'gemini_live_token') return 'mock-session';
        if (cmd === 'crew_stop') return {run:args.run,accepted:true,inFlight:true};
        if (cmd === 'director_propose') {
          const n = w.calls.filter((v: any) => v.cmd === cmd).length;
          if(args.crewTask)args.crewEvents?.onmessage?.({task:args.crewTask,phase:'admitted',ordinal:args.crewTask.sequence*2-1});
          if (w.failAt === n) throw new Error('Simulated failure');
          if(args.crewTask)args.crewEvents?.onmessage?.({task:args.crewTask,phase:'result-ready',ordinal:args.crewTask.sequence*2});
          return {
            id: 'pass' + n,
            ...(args.crewTask ? {crewReceipt:{task:args.crewTask,proposalId:'pass'+n,stopAfterTask:false}} : {}),
            edl: {
              version: 1,
              projectId: p.id,
              baseRevision: p.revision,
              summary: 'Pass ' + n,
              operations: [
                {
                  type: 'addTrack',
                  kind: 'video',
                  name: 'Picture',
                  trackId: '123e4567-e89b-42d3-a456-426614174002',
                },
              ],
            },
          };
        }
        return null;
      },
    };
    w.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (e: any) => void;
      constructor() {
        setTimeout(() => this.onopen?.(), 10);
      }
      send(raw: string) {
        const value = JSON.parse(raw);
        w.sent.push(value);
        const answer = value.setup
          ? { setupComplete: {} }
          : { serverContent: { outputTranscription: { text: 'Hold the final shot.' }, turnComplete: true } };
        setTimeout(() => this.onmessage?.({ data: JSON.stringify(answer) }), 10);
      }
      close() {
        this.readyState = 3;
      }
    };
  }, project);
  await page.goto('/');
  await button(page, 'Open project').click();
  await expect(page.locator('.studio')).toBeVisible();
}
test('canvas defaults, navigation, history and export settings', async ({ page }) => {
  await page.goto('/');
  await page.getByText('Portrait', { exact: true }).click();
  await page.locator('#frame-rate').selectOption('50');
  await button(page, 'Create project').click();
  await expect(page).toHaveURL(/#\/studio\/[^/]+\/media$/);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.getByLabel('Editing goal').fill('Preserve pauses');
  await page.getByRole('link', { name: /Finish/ }).click();
  await page.goBack();
  await expect(page.getByLabel('Editing goal')).toHaveValue('Preserve pauses');
  await button(page, 'Export').click();
  await expect(page.getByLabel('Resolution')).toHaveValue('1920');
  await expect(page.getByRole('combobox', { name: 'Frame rate' })).toHaveValue('50');
  await expect(button(page, 'Start export')).toBeDisabled();
  await button(page, 'Close export').click();
  await page.getByRole('link', { name: 'StudioCut projects' }).click();
  await page.getByText('Resume edit', { exact: false }).click();
  await expect(page).toHaveURL(/#\/studio\/[^/]+\/media$/);
});
test('assembly links sound, waits for approval, supports undo and stale review', async ({ page }) => {
  await load(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await button(page, 'Draft assembly').click();
  await expect(page.locator('.timeline-clip')).toHaveCount(0);
  await button(page, 'Approve & apply edits').click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await button(page, 'Undo').click();
  await expect(page.locator('.timeline-clip')).toHaveCount(0);
  await button(page, 'Draft assembly').click();
  await button(page, '+ Marker').click();
  await expect(button(page, 'Approve & apply edits')).toBeDisabled();
});
test('append, select, split, edit boundaries, save shortcut and project memory', async ({ page }) => {
  await load(page);
  await button(page, 'Append to timeline').click();
  await expect(page.locator('.timeline-clip.selected')).toHaveCount(1);
  await page.getByLabel('Playhead frame', { exact: true }).fill('50');
  await page.locator('.preview-heading').click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Control+s')]);
  expect(download.suggestedFilename()).toContain('.studiocut');
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await page.keyboard.press('s');
  await expect(page.locator('.timeline-clip')).toHaveCount(4);
  await button(page, 'Next edit').click();
  await expect(page.getByLabel('Playhead frame', { exact: true })).toHaveValue('100');
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.locator('summary').filter({ hasText: 'Project memory' }).click();
  await page.getByLabel('Director notes').fill('Warm key');
  await button(page, 'Pin selected clip').click();
  await expect(page.getByText(/Project memory · 1/)).toBeVisible();
  await load(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.locator('summary').filter({ hasText: 'Project memory' }).click();
  await expect(page.getByLabel('Director notes')).toHaveValue('Warm key');
  await button(page, 'Clear project memory').click();
  await expect(page.getByLabel('Director notes')).toHaveValue('');
});
test('autosave completion cannot acknowledge a newer edit', async ({ page }) => {
  await native(page);
  await button(page, '+ Marker').click();
  await page.waitForFunction(() => !!(window as any).finish);
  await button(page, '+ Marker').click();
  await expect(page.locator('.marker-chip')).toHaveCount(2);
  await page.evaluate(() => (window as any).finish());
  await expect(page.locator('.file-title')).toContainText('Unsaved changes');
  await expect(page.locator('.file-title')).toContainText('Saved', { timeout: 5000 });
  expect(
    await page.evaluate(() => (window as any).calls.filter((c: any) => c.cmd === 'save_project_silent').length),
  ).toBe(2);
});
for (const fail of [false, true])
  test('director passes with mocked IPC, interrupted = ' + fail, async ({ page }) => {
    await native(page);
    await page.evaluate((f) => {
      (window as any).failAt = f ? 2 : 0;
    }, fail);
    await page.getByRole('link', { name: 'AI Director' }).click();
    await page
      .locator('.director-setup')
      .getByRole('combobox', { name: 'Provider', exact: true })
      .selectOption('openai');
    await page.getByLabel('Editing goal').fill('Protect dialogue');
    await page.getByLabel(/Three passes/).check();
    await expect(button(page, 'Run three passes')).toBeDisabled();
    await page.getByLabel(/I approve sending/).check();
    await button(page, 'Run three passes').click();
    if (fail) {
      await expect(page.getByRole('complementary', { name: 'Chat and edit approval' }).getByText(/Simulated failure/)).toBeVisible();
      await button(page, 'Review Picture editor').click();
    }
    await expect(page.getByRole('heading', { name: fail ? 'Pass 1' : 'Pass 3' })).toBeVisible();
    const requests = await page.evaluate(() =>
      (window as any).calls.filter((c: any) => c.cmd === 'director_propose').map((c: any) => c.args),
    );
    expect(requests).toHaveLength(fail ? 2 : 3);
    expect(requests[0].config.model).toBe('gpt-6.3-astra');
    expect(requests[1].previousProposalId).toBe('pass1');
    expect(requests[1].vision.enabled).toBe(false);
    await expect(page.locator('.track-row')).toHaveCount(0);
  });
test('Live uses its own consent and sends a brief without changing the timeline', async ({ page }) => {
  await native(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page
    .locator('.director-setup')
    .getByRole('combobox', { name: 'Model', exact: true })
    .selectOption('__custom');
  await page.getByLabel('Custom model id').fill('gemini-test');
  await page.getByText('Gemini 4 Live · discuss the cut').click();
  await page.getByLabel('Live question').fill('How to end?');
  await expect(button(page, 'Start Live')).toBeDisabled();
  await page.getByLabel('Allow this Gemini Live session').check();
  await button(page, 'Start Live').click();
  await button(page, 'Use as edit brief').click();
  await expect(page.getByRole('textbox', { name: 'Edit request', exact: true })).toHaveValue(
    'Hold the final shot.',
  );
  await expect(page.locator('.track-row')).toHaveCount(0);
});
test('FFmpeg measurements become a reviewable reverse-ordered pause draft', async ({ page }) => {
  await native(page);
  await button(page, 'Append to timeline').click();
  await page.getByRole('link', { name: 'AI Director' }).click();
  await button(page, 'Analyse shot').click();
  await button(page, 'Review pause cuts (2)').click();
  await expect(page.getByRole('heading', { name: /Ripple-delete 2/ })).toBeVisible();
  const edl = await page.locator('.director-review pre').textContent();
  expect(JSON.parse(edl!).edl.operations.map((op: any) => op.start)).toEqual([60, 27]);
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
});
test('J cut keeps picture timing and advances sound after a trim', async ({ page }) => {
  await load(page);
  await button(page, 'Append to timeline').click();
  const trim = page.getByLabel('Clip trim in frame');
  await trim.fill('20');
  await trim.blur();
  await button(page, 'J-cut').click();
  await expect(page.getByRole('button', { name: /Select take.mov on Audio 1 at frame 14/ })).toHaveCount(1);
  await expect(page.getByRole('button', { name: /Select take.mov on Video 1 at frame 20/ })).toHaveCount(1);
  await button(page, 'Undo').click();
  await expect(page.getByRole('button', { name: /Select take.mov on Audio 1 at frame 20/ })).toHaveCount(1);
});
test('all tool routes remain reachable at native minimum size', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await load(page);
  for (const [stage, panel] of [
    ['media', null], ['media', 'proxies'], ['director', null], ['director', 'connections'],
    ['director', 'mcp'], ['edit', null], ['edit', 'analysis'], ['finish', null],
    ['finish', 'audio'], ['finish', 'scopes'], ['review', null], ['deliver', null],
  ]) {
    const stageLink = page.locator(`.tool-nav a[href$="/${stage}"]`);
    await stageLink.click();
    await expect(stageLink).toHaveAttribute('aria-current', 'page');
    if (panel) {
      const panelLink = page.locator(`.context-tools a[href$="?panel=${panel}"]`);
      await panelLink.click();
      await expect(panelLink).toHaveAttribute('aria-current', 'page');
    }
    await expect(page.locator('.dock-panel:visible')).toHaveCount(1);
    await expect(page.locator('.preview-player')).toBeVisible();
    expect(await page.locator('.studio-content').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
  expect(errors).toEqual([]);
});
test('export picker respects format and returns a path without starting a job', async ({ page }) => {
  await native(page);
  await button(page, 'Append to timeline').click();
  await button(page, 'Export').click();
  await page.getByRole('combobox', { name: 'Container' }).selectOption('mov');
  await button(page, 'Browse…').click();
  await expect(page.getByLabel('Absolute output path')).toHaveValue('/out.mov');
  await expect(button(page, 'Start export')).toBeEnabled();
  await page.getByRole('combobox', { name: 'Container' }).selectOption('mp4');
  await expect(page.getByLabel('Absolute output path')).toHaveValue('/out.mp4');
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.cmd === 'export_start'))).toBe(false);
});
test('project decisions inform repeated preferences only after opt-in', async ({ page }) => {
  await native(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  for (let i = 0; i < 2; i++) {
    await button(page, 'Draft assembly').click();
    await button(page, 'Discard proposal').click();
  }
  await page.getByLabel('Editing goal').fill('Build a sequence');
  await page.getByLabel(/Include notes/).check();
  await page.getByLabel(/I approve sending/).check();
  await button(page, 'Generate edit proposal').click();
  await expect(page.getByRole('heading', { name: 'Pass 1' })).toBeVisible();
  const prompt = await page.evaluate(
    () => (window as any).calls.find((c: any) => c.cmd === 'director_propose').args.instruction,
  );
  expect(prompt).toContain('["insert","avoid"]');
  await expect(page.getByLabel(/I approve sending/)).not.toBeChecked();
});
test('pinned vision is explicit, resets consent and sends only the pinned clip IDs', async ({ page }) => {
  await native(page);
  await button(page, 'Append to timeline').click();
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.locator('summary').filter({ hasText: 'Project memory' }).click();
  await button(page, 'Pin selected clip').click();
  await page.getByLabel('Editing goal').fill('Match the shot');
  await page.getByLabel(/Include video frames/).check();
  await page.getByLabel(/I approve sending/).check();
  await page.getByLabel(/Only pinned shots/).check();
  await expect(button(page, 'Generate edit proposal')).toBeDisabled();
  await page.getByLabel(/I approve sending/).check();
  await button(page, 'Generate edit proposal').click();
  await expect(page.getByRole('heading', { name: 'Pass 1' })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).calls);
  const sent = calls.find((c: any) => c.cmd === 'director_propose').args.vision;
  expect(sent.enabled).toBe(true);
  expect(sent.referenceClips).toEqual([
    calls.find((c: any) => c.cmd === 'edit_timeline').args.tracks[0].clips[0].id,
  ]);
});
