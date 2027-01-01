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
async function native(page: Page, fixture: any = project) {
  await page.addInitScript((p) => {
    const w = window as any;
    w.isTauri = true;
    w.calls = [];
    w.sent = [];
    w.__TAURI_INTERNALS__ = {
      convertFileSrc: () => '',
      transformCallback: () => 1,
      unregisterCallback: () => {},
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
        if (cmd === 'extract_thumbnail') return 'data:image/png;base64,AAAA';
        if (cmd === 'gemini_live_token') return 'mock-session';
        if (cmd === 'crew_stop') return { run: args.run, accepted: true, inFlight: true };
        if (cmd === 'director_propose') {
          const n = w.calls.filter((v: any) => v.cmd === cmd).length;
          if (args.crewTask)
            args.crewEvents?.onmessage?.({
              task: args.crewTask,
              phase: 'admitted',
              ordinal: args.crewTask.sequence * 2 - 1,
            });
          if (w.failAt === n) throw new Error('Simulated failure');
          if (args.crewTask)
            args.crewEvents?.onmessage?.({
              task: args.crewTask,
              phase: 'result-ready',
              ordinal: args.crewTask.sequence * 2,
            });
          return {
            id: 'pass' + n,
            ...(args.crewTask
              ? { crewReceipt: { task: args.crewTask, proposalId: 'pass' + n, stopAfterTask: false } }
              : {}),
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
  }, fixture);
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
    await page.evaluate(
      () => (window as any).calls.filter((c: any) => c.cmd === 'save_project_silent').length,
    ),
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
      await expect(
        page.getByRole('complementary', { name: 'Chat and edit approval' }).getByText(/Simulated failure/),
      ).toBeVisible();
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
    ['media', null],
    ['media', 'proxies'],
    ['director', null],
    ['director', 'connections'],
    ['director', 'mcp'],
    ['edit', null],
    ['edit', 'analysis'],
    ['finish', null],
    ['finish', 'audio'],
    ['finish', 'scopes'],
    ['review', null],
    ['deliver', null],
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
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.cmd === 'export_start'))).toBe(
    false,
  );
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

test('source trim and draft screening have independent playheads and one approval checkpoint', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByText('Landscape', { exact: true }).click();
  await button(page, 'Create project').click();
  // A short, real PCM recording with a single impulse, decoded by the browser.
  const data = Buffer.alloc(44 + 16000);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(16000, 40);
  data.writeInt16LE(16000, 8000);
  await page
    .getByLabel('Import local files')
    .setInputFiles({ name: 'test.wav', mimeType: 'audio/wav', buffer: data });
  await button(page, 'Open source monitor').click();
  const slider = page.getByLabel('Source scrubber');
  await slider.fill('6');
  await button(page, 'Mark In (I)').click();
  await slider.fill('24');
  await button(page, 'Mark Out (O)').click();
  await expect(page.getByText(/18 project-rate frames/)).toBeVisible();
  await button(page, 'Append range').click();
  await expect(page.locator('.timeline-clip')).toHaveCount(1);
  await expect(page.getByLabel('Clip trim out frame')).toHaveValue('18');
  await expect(page.getByLabel(/Source waveform/)).toHaveCount(1);
  await expect(page.getByText(/Source in: 6 · Duration: 18 frames/)).toBeVisible();
  await button(page, 'Undo').click();
  await expect(page.locator('.timeline-clip')).toHaveCount(0);
  page.on('dialog', (d) => d.accept());
  await load(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await button(page, 'Draft assembly').click();
  await button(page, 'Preview selected edits').click();
  await expect(page.getByRole('dialog', { name: 'Draft screening' })).toBeVisible();
  await page.getByLabel('Screening frame').fill('42');
  await expect(page.locator('.screening code').first()).toHaveText('00:00:01:17');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Playhead frame', { exact: true })).toHaveValue('0');
  await expect(page.locator('.timeline-clip')).toHaveCount(0);
  await button(page, 'Approve & apply edits').click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
});

test('specialist routing requires a fresh consent after editing any assignment and shares validated drafts', async ({
  page,
}) => {
  await native(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.getByLabel('Editing goal').fill('Keep dialogue in sync');
  await page.getByLabel(/Three passes/).check();
  const provider = page.locator('.director-setup').getByRole('combobox', { name: 'Provider', exact: true });
  await button(page, 'Assign current model to Picture editor').click();
  await provider.selectOption('ollama');
  await page
    .locator('.director-setup')
    .getByRole('combobox', { name: 'Model', exact: true })
    .selectOption('__custom');
  await page.getByLabel('Custom model id').fill('local-film');
  await button(page, 'Assign current model to Sound & color').click();
  await provider.selectOption('openai');
  await page.getByLabel(/I approve sending/).check();
  await button(page, 'Assign current model to Continuity editor').click();
  await expect(button(page, 'Run three passes')).toBeDisabled();
  await page.getByLabel(/I approve sending/).check();
  await button(page, 'Run three passes').click();
  await expect(page.getByRole('heading', { name: 'Pass 3' })).toBeVisible();
  const req = await page.evaluate(() =>
    (window as any).calls.filter((c: any) => c.cmd === 'director_propose').map((c: any) => c.args),
  );
  expect(req.map((r: any) => r.config.provider)).toEqual(['gemini', 'ollama', 'openai']);
  expect(req[1].config.model).toBe('local-film');
  expect(req[1].config.endpoint).toBe('http://127.0.0.1:11434/api/chat');
  expect(req[2].config.endpoint).toBe('');
  expect(req[2].previousEdl.summary).toBe('Pass 2');
  expect(req[2].vision.enabled).toBe(false);
  expect(req[0].instruction).not.toContain('measuredShots');
});

test('sequence scan deduplicates linked sound, retains approved context and excludes overlapping takes', async ({
  page,
}) => {
  await native(page);
  await button(page, 'Append to timeline').click();
  await page.getByRole('link', { name: 'AI Director' }).click();
  await button(page, 'Scan sequence (1)').click();
  await expect(button(page, 'Review sequence cuts (2)')).toBeVisible();
  await button(page, 'Review sequence cuts (2)').click();
  await expect(page.getByRole('heading', { name: /Ripple-delete 2/ })).toBeVisible();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await button(page, 'Discard proposal').click();
  await page.getByLabel('Editing goal').fill('Check pacing');
  await page.getByLabel(/Include notes/).check();
  await page.getByLabel(/I approve sending/).check();
  await button(page, 'Generate edit proposal').click();
  await expect(page.getByRole('heading', { name: 'Pass 1' })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).calls);
  expect(calls.filter((c: any) => c.cmd === 'measure_loudness')).toHaveLength(1);
  expect(calls.find((c: any) => c.cmd === 'director_propose').args.instruction).toContain(
    '"measuredShots":1',
  );
  await page.getByRole('link', { name: 'Media', exact: true }).click();
  await button(page, 'Place at playhead').click();
  await page.getByRole('link', { name: 'AI Director' }).click();
  await expect(page.locator('.scan-report')).toHaveCount(0);
  await button(page, 'Scan sequence (2)').click();
  await expect(page.getByText('2 shots scanned · 0 isolated pauses')).toBeVisible();
});

test('review and export agree on active gaps and a click seeks to the first uncovered frame', async ({
  page,
}) => {
  await load(page);
  await button(page, 'Append to timeline').click();
  await button(page, 'Append to timeline').click();
  const trim = page.getByLabel('Clip trim in frame');
  await trim.fill('115');
  await trim.blur();
  await button(page, 'Export').click();
  await expect(page.locator('.export-checks')).toContainText('2 picture or audio gaps');
  await page.getByText('Review sequence checks →').click();
  await expect(page).toHaveURL(/\/review$/);
  await page.getByRole('button', { name: /Picture gap/ }).click();
  await expect(page.getByLabel('Playhead frame', { exact: true })).toHaveValue('100');
  await button(page, 'Next frame').click();
  await expect(page.getByLabel('Playhead frame', { exact: true })).toHaveValue('101');
  await button(page, 'Mute Audio 1').click();
  await expect(page.getByRole('button', { name: /Audio gap/ })).toContainText('200f');
  await button(page, 'Safe area guides').click();
  await expect(page.locator('.safe-areas')).toBeVisible();
  await button(page, 'Expand monitor').click();
  await page.keyboard.press('Escape');
  await expect(button(page, 'Expand monitor')).toBeVisible();
});

test('custom shot order and dependencies are validated before approval', async ({ page }) => {
  const assets = ['A.mov', 'B.mov', 'C.mov'].map((name, i) => ({
    ...project.assets[0],
    name,
    id: project.assets[0].id.slice(0, -1) + (i + 1),
  }));
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({
    name: 'order.studiocut',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...project, assets })),
  });
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.getByText(/Shot order ·/).click();
  await page.getByRole('checkbox', { name: 'C.mov' }).check();
  await page.getByRole('checkbox', { name: 'A.mov' }).check();
  await button(page, 'Draft assembly').click();
  const first = page.locator('.director-review li input').first();
  await first.uncheck();
  await expect(button(page, 'Approve & apply edits')).toBeDisabled();
  await first.check();
  await button(page, 'Approve & apply edits').click();
  await expect(page.locator('.timeline-clip.video .clip-label')).toHaveCount(2);
  await expect(page.locator('.timeline-clip.video .clip-label').first()).toContainText('C.mov');
  await expect(page.locator('.timeline-clip.audio .clip-label').last()).toContainText('A.mov');
});

test('Gemini Live uses separate consent for stills and playback while Astra remains selected', async ({
  page,
}) => {
  await native(page, {
    ...project,
    assets: [{ ...project.assets[0], kind: 'image', duration: null, audioStream: null }],
  });
  await button(page, 'Append to timeline').click();
  await page.getByRole('link', { name: 'AI Director' }).click();
  const provider = page.locator('.director-setup').getByRole('combobox', { name: 'Provider', exact: true });
  await provider.selectOption('openai');
  await page.getByText('Gemini 4 Live · discuss the cut').click();
  await button(page, 'Preview source frame').click();
  await expect(page.getByLabel(/Send this ungraded frame/)).not.toBeChecked();
  const sent = () =>
    page.evaluate(() => (window as any).sent.filter((v: any) => v.realtimeInput?.video).length);
  await page.getByLabel('Allow this Gemini Live session').check();
  await page.getByLabel('Live question').fill('Discuss the opening');
  await button(page, 'Start Live').click();
  await expect(button(page, 'Use as edit brief')).toBeVisible();
  expect(await sent()).toBe(0);
  await page.getByLabel(/Send this ungraded frame/).check();
  await page.getByLabel('Live question').fill('Compare the still');
  await button(page, 'Send follow-up').click();
  await expect.poll(sent).toBe(1);
  await expect(page.getByLabel(/Send this ungraded frame/)).toHaveCount(0);
  await button(page, 'Share playback frames').click();
  await button(page, 'Play preview').click();
  await expect.poll(sent).toBeGreaterThan(1);
  await page.locator('.live-stop').click();
  const stopped = await sent();
  await page.waitForTimeout(1450);
  expect(await sent()).toBe(stopped);
  await page.getByRole('link', { name: 'Review', exact: true }).click();
  await page.getByRole('link', { name: 'AI Director' }).click();
  await expect(page.getByLabel('Allow this Gemini Live session')).not.toBeChecked();
  await expect(provider).toHaveValue('openai');
});

test('long-form preflight enforces the render budget only on enabled tracks', async ({ page }) => {
  const clips = Array.from({ length: 129 }, (_, i) => ({
    id: 'a536a51c-0000-4ab0-8c04-' + String(i).padStart(12, '0'),
    assetId: project.assets[0].id,
    duration: 100,
    start: i * 675,
    sourceIn: 0,
    linkId: null,
  }));
  const tracks = [
    {
      kind: 'video',
      id: 'a536a51c-0000-4ab0-8c05-000000000001',
      name: 'Camera A',
      muted: false,
      solo: false,
      locked: false,
      clips,
    },
  ];
  await native(page, { ...project, tracks });
  await button(page, 'Export').click();
  await button(page, 'Browse…').click();
  await expect(page.getByLabel('Render preflight')).toContainText('129 active media clips');
  await expect(page.getByLabel('Render preflight')).toContainText('bounded lossless ranges');
  await expect(button(page, 'Start export')).toBeEnabled();
  await page.getByRole('combobox', { name: 'Frame rate' }).selectOption('30');
  await expect(button(page, 'Start export')).toBeDisabled();
  await button(page, 'Close export').click();
  await button(page, 'Zoom to fit').click();
  await page.getByLabel('Scrub sequence').fill('86400');
  await expect(page.getByLabel('Playhead time')).toContainText('00:57:36:00');
  await button(page, 'Mute Camera A').click();
  await button(page, 'Export').click();
  await expect(page.getByLabel('Render preflight')).toContainText('0 active media clips');
});

test('working layouts retain the bin, monitor and active panel without page overflow', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await load(page);
  for (const width of [1536, 1280, 1024, 800, 390]) {
    await page.setViewportSize({ width, height: width === 800 ? 600 : 840 });
    await page.locator('.tool-nav a[href$="/director"]').click();
    await expect(page.locator('.preview-player')).toBeVisible();
    await expect(page.getByLabel('Editing goal')).toBeVisible();
    await expect(page.locator('.media-dock')).toBeVisible({ visible: width >= 1150 });
    expect(await page.locator('.studio-content').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
});

test('named scenes follow saved markers and direction import requires review on the same revision', async ({
  page,
}) => {
  await load(page);
  await button(page, 'Append to timeline').click();
  await page.getByRole('link', { name: 'Review', exact: true }).click();
  await page.getByLabel('Scene label').fill('Rainy street');
  await button(page, 'Start scene at playhead').click();
  await expect(page.getByRole('region', { name: 'Sequence checks' })).toContainText('Scene · Rainy street');
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.getByLabel('Named scene').selectOption('0');
  await expect(page.getByLabel('Scene end frame (exclusive)')).toHaveValue('100');
  await page.getByText(/Project memory ·/).click();
  await page.getByLabel('Director notes').fill('Protect the look');
  await button(page, 'Pin selected clip').click();
  const download = page.waitForEvent('download');
  await button(page, 'Export direction').click();
  const file = await download;
  const data = JSON.parse((await (await file.createReadStream()).toArray()).join(''));
  expect(data.memory.references).toHaveLength(1);
  expect(JSON.stringify(data)).not.toContain('/media/take');
  await button(page, 'Clear project memory').click();
  const upload = (value: any) =>
    page.getByLabel('Load direction').setInputFiles({
      name: 'direction.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(value)),
    });
  await upload({ ...data, revision: 0 });
  await expect(page.getByText(/Open the matching project/)).toBeVisible();
  await upload({
    ...data,
    memory: { ...data.memory, decisions: [{ revision: 0, accepted: ['bad-op'], declined: [] }] },
  });
  await expect(page.getByText(/Invalid decisions/)).toBeVisible();
  await upload(data);
  await expect(page.getByLabel('Director notes')).toHaveValue('');
  await button(page, 'Replace local direction').click();
  await expect(page.getByLabel('Director notes')).toHaveValue('Protect the look');
  await expect(page.getByLabel(/Include notes/)).not.toBeChecked();
  await page.getByLabel(/Include notes/).check();
  await page.getByText('Review extra context').click();
  await expect(page.getByText(/"sceneName": "Rainy street"/).first()).toBeVisible();
});

test('fade and dissolve interpolate in source frames, protect existing automation and undo', async ({
  page,
}) => {
  await load(page);
  await button(page, 'Append to timeline').click();
  await page.locator('.timeline-clip.video .clip-label').click();
  await page.getByRole('link', { name: 'Finish', exact: true }).click();
  await page.getByText('Fade and dissolve', { exact: true }).click();
  await page.getByLabel('Transition frames').fill('11');
  await button(page, 'Fade in').click();
  const layer = page.locator('.picture-transform');
  await expect(layer).toHaveCSS('opacity', '0');
  const scrub = page.getByLabel('Scrub sequence');
  await scrub.fill('5');
  await expect(layer).toHaveCSS('opacity', '0.5');
  await button(page, 'Fade in').click();
  await expect(page.getByText(/already has opacity automation/)).toBeVisible();
  await scrub.fill('10');
  await expect(layer).toHaveCSS('opacity', '1');
  await button(page, 'Fade out').click();
  await scrub.fill('99');
  await expect(layer).toHaveCSS('opacity', '0');
  await button(page, 'Undo').click();
  await expect(layer).toHaveCSS('opacity', '1');
});

test('queue snapshots settings, starts serially, rejects duplicate paths and stops after native failure', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any;
    w.starts = [];
    w.mockJob = (state: string, sequence: number) => ({
      id: String(w.starts.length),
      output: w.starts.at(-1).output,
      version: 1,
      timestamp: Date.now(),
      state,
      sequence,
      progress: 0,
      error: state === 'failed' ? 'Disk full' : null,
      disclosure: 'Test',
      encoder: 'libx264',
    });
  });
  await native(page);
  await page.evaluate(() => {
    const w = window as any;
    const original = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === 'export_start') {
        w.starts.push(args);
        w.job = w.mockJob('probing', 1);
        return w.job;
      }
      if (cmd === 'export_progress' && w.job)
        return { version: 1, messageType: 'export.progress', reset: true, events: [w.job] };
      return original(cmd, args);
    };
  });
  await button(page, 'Append to timeline').click();
  await button(page, 'Export').click();
  const add = async (name: string) => {
    await page.getByLabel('Absolute output path').fill('/' + name + '.mp4');
    await button(page, 'Add to queue').click();
  };
  await add('first');
  await add('first');
  await expect(page.getByText(/different path for each output/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Frame rate' }).selectOption('30');
  await add('second');
  await add('third');
  await button(page, 'Start queue').click();
  const starts = () =>
    page.evaluate(() => (window as any).starts.map((s: any) => [s.output, s.settings.fps]));
  await expect.poll(starts).toEqual([['/first.mp4', 25]]);
  await button(page, 'Close export').click();
  await page.evaluate(() => {
    const w = window as any;
    w.job = w.mockJob('completed', 2);
  });
  await expect.poll(starts).toEqual([
    ['/first.mp4', 25],
    ['/second.mp4', 30],
  ]);
  await page.evaluate(() => {
    const w = window as any;
    w.job = w.mockJob('failed', 2);
  });
  await button(page, 'Export').click();
  await expect(page.getByLabel('Delivery queue')).toContainText('Queue stopped after 1 completed outputs.');
  expect(await starts()).toHaveLength(2);
  await add('later');
  await button(page, 'Close export').click();
  await button(page, '+ Marker').click();
  await button(page, 'Export').click();
  await expect(page.getByLabel('Delivery queue')).toContainText('cleared because the project changed');
  await expect(button(page, 'Start queue')).toHaveCount(0);
});

test('stopping the scan during an analysis drops late results before the next command', async ({ page }) => {
  await native(page);
  await button(page, 'Append to timeline').click();
  await page.evaluate(() => {
    const w = window as any;
    const original = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === 'detect_scenes')
        return new Promise((resolve) => {
          w.lateResult = () => resolve([]);
        });
      return original(cmd, args);
    };
  });
  await page.getByRole('link', { name: 'AI Director' }).click();
  await button(page, 'Scan sequence (1)').click();
  await button(page, 'Stop scan').click();
  await page.evaluate(() => (window as any).lateResult());
  await expect(page.getByRole('alert').filter({ hasText: /Sequence scan stopped/ })).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).calls.filter((c: any) => c.cmd === 'detect_silence')),
  ).toHaveLength(0);
  await expect(page.locator('.scan-report')).toHaveCount(0);
});

test('stem sends the chosen track on the current revision separately from native settings', async ({
  page,
}) => {
  await native(page);
  await button(page, 'Append to timeline').click();
  await button(page, 'Export').click();
  await page.getByText('Audio stems and subtitles', { exact: true }).click();
  const id = await page.getByLabel('Stem track', { exact: true }).selectOption({ index: 1 });
  await page.getByLabel('Stem output path').fill('/dialogue.wav');
  await button(page, 'Queue stem').click();
  await expect(page.getByLabel('Delivery queue')).toContainText('WAV · Audio 1');
  await button(page, 'Start queue').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.find((c: any) => c.cmd === 'export_start')?.args))
    .toMatchObject({
      projectId: project.id,
      revision: 2,
      stemTrackId: id[0],
      output: '/dialogue.wav',
      settings: { useProxy: false, container: 'wav', encoder: 'pcm_f32le' },
    });
  const settings = await page.evaluate(
    () => (window as any).calls.find((c: any) => c.cmd === 'export_start').args.settings,
  );
  expect(settings).not.toHaveProperty('stemTrackId');
  await expect(page.getByLabel('Delivery queue')).toContainText('Queue stopped');
});

test('SRT export keeps trimmed Hindi text on timeline time, omits muted words and strips presentation', async ({
  page,
}) => {
  const track = {
    kind: 'caption',
    id: '123e4567-e89b-42d3-a456-426614174005',
    name: 'Speech',
    muted: false,
    solo: false,
    locked: false,
    clips: [
      {
        id: '123e4567-e89b-42d3-a456-426614174006',
        assetId: project.assets[0].id,
        sourceIn: 15,
        duration: 25,
        start: 38,
        linkId: null,
        caption: {
          preset: 'minimal',
          timing: 'word',
          words: [
            { start: 1, end: 13, text: 'Early' },
            { start: 15, end: 30, text: 'नमस्ते' },
            { start: 30, end: 40, text: 'भारत' },
            { start: 40, end: 45, text: 'Late' },
          ],
        },
      },
    ],
  };
  const muted = {
    ...track,
    id: '123e4567-e89b-42d3-a456-426614174007',
    muted: true,
    clips: [{ ...track.clips[0], id: '123e4567-e89b-42d3-a456-426614174008' }],
  };
  await page.goto('/');
  await page
    .getByLabel('Open project file')
    .setInputFiles({
      name: 'titles.studiocut',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ ...project, tracks: [track, muted] })),
    });
  await button(page, 'Export').click();
  await page.getByText('Audio stems and subtitles', { exact: true }).click();
  const pending = page.waitForEvent('download');
  await button(page, 'Download subtitles (.srt)').click();
  const file = await pending;
  const body = Buffer.concat(await (await file.createReadStream()).toArray()).toString();
  expect(body).toBe('1\r\n00:00:01,520 --> 00:00:02,520\r\nनमस्ते भारत\r\n');
});
