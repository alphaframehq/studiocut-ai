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
async function native(page: Page) {
  await page.addInitScript((p) => {
    const w = window as any;
    w.isTauri = true;
    w.calls = [];
    w.sent = [];
    w.__TAURI_INTERNALS__ = {
      convertFileSrc: () => '',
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
        if (cmd === 'director_propose') {
          const n = w.calls.filter((v: any) => v.cmd === cmd).length;
          if (w.holdAt === n) await new Promise<void>(resolve => { w.releasePass = resolve; });
          if (w.failAt === n) throw new Error(w.failureMessage || 'Simulated failure');
          return {
            id: 'pass' + n,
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

test('crew routes stay explicit and checkpoint survives reopen without model calls', async ({ page }) => {
  await native(page);
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.getByLabel(/Three passes/).check();
  const provider = page.locator('.director-setup').getByRole('combobox', { name: 'Provider', exact: true });
  await provider.selectOption('openai');
  await button(page, 'Assign current model to Picture editor').click();
  await provider.selectOption('ollama');
  await page.locator('.director-setup').getByRole('combobox', { name: 'Model', exact: true }).selectOption('__custom');
  await page.getByLabel('Custom model id').fill('local-editor');
  await button(page, 'Assign current model to Sound & color').click();
  await page.getByLabel('Editing goal').fill('Keep dialogue');
  await expect(button(page, 'Run three passes')).toBeDisabled();
  await page.getByLabel(/I approve sending/).check();
  await button(page, 'Run three passes').click();
  await expect(page.getByRole('heading', {name: 'Pass 3'})).toBeVisible();
  for (const role of ['Picture editor','Sound & color','Continuity editor'])
    await expect(page.getByTestId('crew-' + role)).toContainText('Completed');
  const req = await page.evaluate(() => (window as any).calls.filter((c:any) => c.cmd === 'director_propose').map((c:any) => c.args));
  expect(req.map((r:any) => r.config.provider)).toEqual(['openai', 'ollama', 'ollama']);
  expect(req[1].previousProposalId).toBe('pass1');
  await page.reload();
  await button(page, 'Open project').click();
  await page.getByRole('link', {name:'AI Director'}).click();
  await button(page, 'Review saved crew draft').click();
  await expect(page.getByRole('heading', {name:'Pass 3'})).toBeVisible();
  expect(await page.evaluate(() => (window as any).calls.filter((c:any) => c.cmd === 'director_propose').length)).toBe(0);
});

test('crew capability and checkpoint contracts fail closed', async () => {
  const { capabilities, resolveCrew, validateRoute, readCheckpoint, writeCheckpoint, writeRoutes, readRoutes } =
    await import('../src/directorRuntime');
  const values = new Map<string,string>();
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k:string) => values.get(k) ?? null, setItem: (k:string,v:string) => values.set(k,v),
    removeItem: (k:string) => values.delete(k),
  }});
  try {
    const local = {provider:'ollama', model:'local-editor', endpoint:'http://127.0.0.1:11434/api/chat', maxTokens:1024} as const;
    const vision = {provider:'openai', model:'gpt-6.3-astra', endpoint:'', maxTokens:4096} as const;
    expect(capabilities(local).acceptsFrames).toBe(false);
    expect(capabilities(vision).acceptsFrames).toBe(true);
    expect(capabilities({...vision,model:'unknown'}).acceptsFrames).toBe(false);
    expect(() => validateRoute({...local,endpoint:'http://example.com/api/chat'})).toThrow();
    expect(() => validateRoute({...local,maxTokens:10000})).toThrow();
    expect(writeRoutes(project.id, {'Picture editor': vision})).toBe(true);
    expect(resolveCrew(local, readRoutes(project.id),true).map(r=>r.config.provider)).toEqual(['openai','ollama','ollama']);
    expect(resolveCrew(local,readRoutes('other'),true).map(r=>r.config.provider)).toEqual(['ollama','ollama','ollama']);
    const edl = {version:1, projectId:project.id,baseRevision:1,summary:'Review me',
      operations:[{type:'addTrack',trackId:'123e4567-e89b-42d3-a456-426614174002',name:'Picture',kind:'video'}]} as import('../src/edl').Edl;
    const p = project as import('../src/project').Project;
    expect(writeCheckpoint(project.id,{label:'Picture editor',edl,proposalId:'test',at:Date.now()})).toBe(true);
    expect(readCheckpoint(p)?.edl).toEqual(edl);
    expect(readCheckpoint({...p, revision:2})).toBeNull();
    expect(writeCheckpoint(project.id,null)).toBe(true);
    expect(readCheckpoint(p)).toBeNull();
  } finally {
    if(prior) Object.defineProperty(globalThis,'localStorage',prior);
    else Reflect.deleteProperty(globalThis,'localStorage');
  }
});

for (const stop of [false, true]) test('crew monitor preserves observed states when ' + (stop ? 'stopped' : 'a provider blocks'), async ({page}) => {
  await native(page);
  await page.getByRole('link', {name:'AI Director'}).click();
  await page.getByLabel(/Three passes/).check();
  await page.getByLabel('Editing goal').fill('Continuity');
  await page.evaluate(stop => {
    (window as any).holdAt = 2;
    if (!stop) {
      (window as any).failAt = 2;
      (window as any).failureMessage = 'No gemini credential. Save one in OS storage.';
    }
  }, stop);
  await page.getByLabel(/I approve sending/).check();
  await button(page,'Run three passes').click();
  await expect(page.getByTestId('crew-Picture editor')).toContainText('Completed');
  await expect(page.getByTestId('crew-Sound & color')).toContainText('Working');
  await expect(page.getByTestId('crew-Continuity editor')).toContainText('Waiting');
  if (stop) await button(page,'Stop after request').click();
  await page.evaluate(() => (window as any).releasePass());
  await expect(page.getByTestId('crew-Sound & color')).toContainText(stop ? 'Completed' : 'Blocked');
  await expect(page.getByTestId('crew-Continuity editor')).toContainText('Blocked');
  await button(page, 'Review saved crew draft').click();
  await expect(page.getByRole('heading',{name:stop ? 'Pass 2' : 'Pass 1'})).toBeVisible();
  const count = await page.evaluate(() => (window as any).calls.filter((c:any)=>c.cmd==='director_propose').length);
  expect(count).toBe(2);
});
