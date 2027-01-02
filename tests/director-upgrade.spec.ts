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
        if (cmd === 'director_resources') {
          return {availableMib:w.availableMib??8192,models:[{name:'qwen3:1.7b',bytes:1400000000}],error:null};
        }
        if (cmd === 'director_readiness') {
          const model = args.config.model;
          const blocked = w.missingModels?.includes(model);
          return {
            configuration:{state:'ready',message:'Mock adapter validated'},
            credential:{state:blocked?'blocked':'ready',message:blocked?'No credential. Save one in Setup.':'Mock session credential present'},
            availability:{state:'unknown',message:'No live account/model check performed'},
            credentialSource:blocked?null:(args.config.provider==='ollama'?'notRequired':'session'),
            acceptsFrames:args.config.provider==='gemini'||args.config.provider==='openai',
          };
        }
        if (cmd === 'director_credential') {
          if (args.key) w.missingModels = (w.missingModels??[]).filter((m:string)=>m!==args.config.model);
          else w.missingModels = [...(w.missingModels??[]),args.config.model];
          return null;
        }
        if (cmd === 'crew_stop') return {run:args.run,accepted:true,inFlight:true};
        if (cmd === 'director_propose') {
          const n = w.calls.filter((v: any) => v.cmd === cmd).length;
          if(args.crewTask)args.crewEvents?.onmessage?.({task:args.crewTask,phase:'admitted',ordinal:args.crewTask.sequence*2-1});
          if (w.holdAt === n) await new Promise<void>(resolve => { w.releasePass = resolve; });
          if (w.failAt === n) throw new Error(w.failureMessage || 'Simulated failure');
          if(args.crewTask)args.crewEvents?.onmessage?.({task:args.crewTask,phase:'result-ready',ordinal:args.crewTask.sequence*2});
          return {
            id: 'pass' + n,
            ...(args.crewTask ? {crewReceipt:{task:w.badReceiptAt===n?{...args.crewTask,revision:args.crewTask.revision+1}:args.crewTask,proposalId:'pass'+n,stopAfterTask:false}} : {}),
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

test('late scene scopes preserve IDs and keep unrelated sources out of catalog and assembly', async () => {
  const { outboundCatalog, scopedProject } = await import('../src/directorScope');
  const { assemble, projectBrief } = await import('../src/studioAgent');
  const p = structuredClone(project) as import('../src/project').Project;
  const early = {...p.assets[0],name:'Private footage',bin:'earlier',audioStream:null};
  const late = {...early,id:crypto.randomUUID(),name:'Late footage',bin:'late'};
  p.assets = [early,late];
  const clips = Array.from({length:205},(_,i)=>({ id:crypto.randomUUID(), assetId:i===204?late.id:early.id,
    linkId:null,start:i*4,sourceIn:10,duration:4 }));
  p.tracks = [{id:crypto.randomUUID(),name:'Picture',kind:'video',locked:false,muted:false,solo:false,clips}];
  const target = clips[204];
  const cap = {...target,id:crypto.randomUUID(),caption:{preset:'minimal' as const,timing:'word' as const,
    words:[{text:'Excluded earlier dialogue',start:0,end:2},{text:'In scope',start:10,end:12}]}};
  p.tracks.push({id:crypto.randomUUID(),name:'Captions',kind:'caption',locked:false,muted:false,solo:false,clips:[cap]});
  const scope = {kind:'scene',startFrame:816,endFrame:820} as const;
  const preview = outboundCatalog(p,scope);
  const blob = JSON.stringify(preview.data);
  expect(blob).toContain(target.id);
  expect(blob).toContain('In scope');
  expect(blob).not.toContain('Excluded earlier dialogue');
  expect(blob).not.toContain('Private footage');
  expect(blob).not.toContain(early.id);
  expect(blob).not.toContain('/media/');
  expect(preview.omittedClips).toBe(204);
  const refs = projectBrief(scopedProject(p,scope),{notes:'',references:[clips[0].id,target.id],decisions:[]},
    {clipId:clips[0].id, revision:p.revision,unavailable:[]});
  expect(refs.references.map(r=>r.clipId)).toEqual([target.id]);
  expect(refs.scan).toBeUndefined();
  const draft=assemble(p,scope);
  expect(draft.projectId).toBe(p.id);
  const inserts = draft.operations.filter(op=>op.type==='insert');
  expect(inserts).toHaveLength(1);
  expect(inserts[0].clip.assetId).toBe(late.id);
  expect(inserts[0].clip.sourceIn).toBe(10);
  expect(inserts[0].clip.duration).toBe(4);
  expect(inserts[0].clip.start).toBe(820);
  expect(()=>outboundCatalog(p,{kind:'bin',bin:'earlier'})).toThrow(/200 clips/);
  expect(()=>outboundCatalog(p,{kind:'scene',startFrame:817,endFrame:820})).toThrow(/No complete clips/);
});

test('explicit scope changes consent and is sent to the proposal transport', async ({page}) => {
  await native(page);
  await page.getByRole('link', {name:'AI Director'}).click();
  await page.getByLabel('Editing goal').fill('Use only this bin');
  await page.getByLabel(/I approve sending/).check();
  await page.getByLabel('Context and assembly scope').selectOption('bin');
  await expect(page.getByLabel(/I approve sending/)).not.toBeChecked();
  await expect(button(page,'Generate edit proposal')).toBeDisabled();
  await page.getByText('Review outbound catalog, brief, model recipients and limits').click();
  await page.getByText(/Catalog and transcript/).click();
  await expect(page.getByText(/"scope":/)).toContainText('"kind": "bin"');
  await page.getByLabel(/I approve sending/).check();
  await button(page,'Generate edit proposal').click();
  await expect(page.getByRole('heading',{name:'Pass 1'})).toBeVisible();
  const sent = await page.evaluate(()=>(window as any).calls.find((c:any)=>c.cmd==='director_propose').args);
  expect(sent.scope).toEqual({kind:'bin',bin:''});
});

test('job tray cancellation reports real active crew request and terminal stop', async ({page})=>{
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel(/Three passes/).check();
  await page.getByLabel('Editing goal').fill('Maintain continuity');
  await page.evaluate(()=>{(window as any).holdAt=2;});
  await page.getByLabel(/I approve sending/).check();
  await button(page,'Run three passes').click();
  await expect(page.getByTestId('crew-Sound & color')).toContainText('Working');
  const snapshot = await page.evaluate(async()=>{
    const {useJobs} = await import('/src/jobRegistry.ts');
    const job = Object.values(useJobs.getState().records).find((r:any)=>r.label==='AI Director crew') as any;
    return {id:job.id,projectId:job.projectId,status:job.status,detail:job.detail,hasCancel:!!job.cancel,progress:job.progress};
  });
  expect(snapshot.projectId).toBe(project.id);
  expect(snapshot.status).toBe('running');
  expect(snapshot.detail).toContain('Sound & color');
  expect(snapshot.hasCancel).toBe(true);
  expect(snapshot.progress).toBeUndefined();
  await page.evaluate(async id=>{
    const {useJobs}=await import('/src/jobRegistry.ts');
    useJobs.getState().records[id].cancel?.();
  },snapshot.id);
  await page.evaluate(()=>(window as any).releasePass());
  await expect(page.getByTestId('crew-Continuity editor')).toContainText('Blocked');
  const final = await page.evaluate(async id=>{
    const {useJobs}=await import('/src/jobRegistry.ts');
    const job=useJobs.getState().records[id];
    return {status:job.status,hasCancel:!!job.cancel,detail:job.detail};
  },snapshot.id);
  expect(final.status).toBe('cancelled');
  expect(final.hasCancel).toBe(false);
  expect(final.detail).toContain('Stopped after validating');
});

test('local model readiness checks block unavailable credentials without any generation', async ({page})=>{
  await native(page);
  // Optional role has a different explicit model with missing credentials.
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel(/Three passes/).check();
  const setup=page.locator('.director-setup');
  await setup.getByRole('combobox',{name:'Provider',exact:true}).selectOption('openai');
  await page.evaluate(()=>{(window as any).missingModels=['gpt-6.3-astra'];});
  await button(page,'Assign current model to Sound & color').click();
  await setup.getByRole('combobox',{name:'Provider',exact:true}).selectOption('ollama');
  await setup.getByRole('combobox',{name:'Model',exact:true}).selectOption('__custom');
  await page.getByLabel('Custom model id').fill('local-editor');
  await page.getByLabel('Editing goal').fill('Verify my crew');
  const role=page.getByTestId('readiness-Sound & color');
  await expect(role).toContainText('blocked · No credential');
  await expect(role).toContainText('unknown · No live account/model check performed');
  await expect(page.getByTestId('readiness-Picture editor')).toContainText('ready · Mock session credential present');
  await expect(page.getByTestId('readiness-Picture editor')).toContainText('Metadata only');
  expect(await page.evaluate(()=> (window as any).calls.filter((c:any)=>c.cmd==='director_propose').length)).toBe(0);
  await page.getByLabel(/I approve sending/).check();
  await expect(button(page,'Run three passes')).toBeDisabled();
  await button(page,'Load Sound & color into Setup').click();
  await page.getByLabel('API key / access token').fill('fixture-not-real-key');
  await button(page,'Save credential').click();
  await expect(role).toContainText('ready · Mock session credential present');
  await expect(role).toContainText('unknown · No live account/model check performed');
  expect(await page.evaluate(()=> (window as any).calls.filter((c:any)=>c.cmd==='director_propose').length)).toBe(0);
  await button(page,'Forget credential').click();
  await expect(role).toContainText('blocked · No credential');
  expect(await page.evaluate(()=> (window as any).calls.filter((c:any)=>c.cmd==='director_propose').length)).toBe(0);
});

test('preflight treats invalid config and unavailable native response conservatively', async ()=>{
  const { offlineReadiness,readinessBlocked,isReadiness }=await import('../src/directorRuntime');
  const config={provider:'ollama',model:'local-model',endpoint:'http://127.0.0.1:11434/api/chat',maxTokens:1024} as const;
  expect(offlineReadiness(config).credential.state).toBe('unknown');
  expect(offlineReadiness(config).availability.state).toBe('unknown');
  expect(offlineReadiness(config).acceptsFrames).toBe(false);
  expect(readinessBlocked(offlineReadiness({...config,endpoint:'https://example.invalid/api/chat'}))).toBe(true);
  expect(readinessBlocked(offlineReadiness({...config,model:''}))).toBe(true);
  expect(isReadiness(null)).toBe(false);
  expect(isReadiness({configuration:{state:'ready',message:'fake'}})).toBe(false);
});

test('generation preflight rechecks all role credentials and stops before any paid request',async({page})=>{
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel(/Three passes/).check();
  await page.getByLabel('Editing goal').fill('Keep exact revisions');
  await expect(page.getByTestId('readiness-Sound & color')).toContainText('ready · Mock session credential present');
  await page.getByLabel(/I approve sending/).check();
  // External credential state can change without a form edit. The cached check is
  // still ready, but pressing Run performs a fresh no-generation native check.
  await page.evaluate(()=>{(window as any).missingModels=['gemini-3.5-flash-lite'];});
  await button(page,'Run three passes').click();
  await expect(page.getByTestId('crew-Picture editor')).toContainText('Blocked');
  await expect(page.getByTestId('readiness-Sound & color')).toContainText('blocked · No credential');
  expect(await page.evaluate(()=> (window as any).calls.filter((c:any)=>c.cmd==='director_propose').length)).toBe(0);
});

test('native task envelopes bind roles, exact dependency and opt-in custom guidance', async ({page})=>{
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel(/Three passes/).check();
  await page.getByLabel('Editing goal').fill('Preserve interview pacing');
  await page.getByText('Built-in and custom agent guidance',{exact:true}).click();
  await page.getByLabel('Project crew guidance').fill('Keep the contrast natural.');
  await page.getByLabel('Session crew guidance').fill('Preserve the silence.');
  await page.getByLabel('Custom guidance for Sound & color').fill('Reduce abrupt music.');
  await page.getByLabel(/I approve sending/).check();
  await page.getByLabel('Include custom crew guidance in the approved request').check();
  await expect(page.getByLabel(/I approve sending/)).not.toBeChecked();
  await page.getByLabel(/I approve sending/).check();
  await button(page,'Run three passes').click();
  await expect(page.getByRole('heading',{name:'Pass 3'})).toBeVisible();
  const req=await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.cmd==='director_propose').map((c:any)=>c.args));
  expect(req.map((r:any)=>r.crewTask.sequence)).toEqual([1,2,3]);
  expect(req.map((r:any)=>r.crewTask.role)).toEqual(['Picture editor','Sound & color','Continuity editor']);
  expect(new Set(req.map((r:any)=>r.crewTask.runId)).size).toBe(1);
  expect(req[1].crewTask.dependsOnTaskId).toBe(req[0].crewTask.taskId);
  expect(req[1].crewTask.previousProposalId).toBe('pass1');
  expect(req[2].crewTask.dependsOnTaskId).toBe(req[1].crewTask.taskId);
  expect(req[2].crewTask.previousProposalId).toBe('pass2');
  expect(req[0].instruction).toContain('Keep the contrast natural.');
  expect(req[0].instruction).toContain('Preserve the silence.');
  expect(req[0].instruction).not.toContain('Reduce abrupt music.');
  expect(req[1].instruction).toContain('Reduce abrupt music.');
  expect(req[1].instruction).toContain('Custom guidance cannot authorize media sharing');
  await page.getByText(/Agent message flow/).click();
  const journal=page.getByLabel('Agent event journal');
  await expect(journal).toContainText('completed');
  await expect(journal.getByRole('listitem').filter({hasText:'acknowledged'})).toHaveCount(3);
  await expect(journal.getByRole('listitem').filter({hasText:'handoff'})).toHaveCount(3);
  await expect(journal.getByRole('listitem').filter({hasText:'native-admitted'})).toHaveCount(3);
  await expect(journal.getByRole('listitem').filter({hasText:'native-result-ready'})).toHaveCount(3);
});

test('crew journal refuses mismatched receipts and never replay-dispatches',async()=>{
  const {CrewFlow,readFlow,guidanceFor,emptyGuidance}=await import('../src/crewFlow');
  const prior=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const map=new Map<string,string>();
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(key:string)=>map.get(key)??null,setItem:(key:string,value:string)=>map.set(key,value)}});
  try {
    const p=project as import('../src/project').Project;
    let records:import('../src/crewFlow').FlowEvent[]=[];
    const flow=new CrewFlow(p,['Picture editor','Sound & color','Continuity editor'],r=>records=r,()=>1);
    const first=flow.dispatch(p,null);
    expect(()=>flow.dispatch(p,null)).toThrow(/dispatch refused/i);
    expect(()=>flow.acknowledge({task:{...first,revision:first.revision+1},proposalId:'p1',stopAfterTask:false},'p1',p)).toThrow(/mismatched/);
    flow.acknowledge({task:first,proposalId:'p1',stopAfterTask:false},'p1',p);
    expect(()=>flow.dispatch({...p,revision:p.revision+1},'p1')).toThrow(/dispatch refused/i);
    expect(()=>flow.dispatch(p,'wrong predecessor')).toThrow(/dependency/);
    const second=flow.dispatch(p,'p1');
    expect(second.dependsOnTaskId).toBe(first.taskId);
    flow.requestStop();
    flow.acknowledgeStop({run:flow.run,accepted:true,inFlight:true});
    flow.acknowledge({task:second,proposalId:'p2',stopAfterTask:true},'p2',p);
    expect(()=>flow.dispatch(p,'p2')).toThrow(/dispatch refused/i);
    flow.finish(false);
    expect(records.map(r=>r.kind)).toEqual(['queued','dispatch','acknowledged','handoff','dispatch','stop-requested','stop-acknowledged','acknowledged','handoff','cancelled']);
    expect(readFlow(p)).toEqual(records);
    expect(readFlow({...p,revision:p.revision+1})).toEqual([]);
    const altered=structuredClone(records);altered[2].kind='handoff';
    map.set('studiocut.crew.flow.'+p.id,JSON.stringify(altered));
    expect(readFlow(p)).toEqual([]);
    const guidance={...emptyGuidance(),project:'Private project note'};
    expect(guidanceFor('Director',guidance,'Private session note',false)).not.toHaveProperty('project');
    expect(()=>guidanceFor('Director',guidance,'x'.repeat(601),true)).toThrow(/600 UTF-8 bytes/);
  }finally {
    if(prior)Object.defineProperty(globalThis,'localStorage',prior);
    else Reflect.deleteProperty(globalThis,'localStorage');
  }
});

test('mismatched native task receipt fails closed before next provider pass',async({page})=>{
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel(/Three passes/).check();
  await page.getByLabel('Editing goal').fill('Build a cut');
  await page.evaluate(()=>{(window as any).badReceiptAt=2});
  await page.getByLabel(/I approve sending/).check();
  await button(page,'Run three passes').click();
  await expect(page.getByRole('complementary',{name:'Chat and edit approval'}).getByText(/acknowledgement missing, stale or mismatched/)).toBeVisible();
  const count=await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.cmd==='director_propose').length);
  expect(count).toBe(2);
  await button(page,'Review saved crew draft').click();
  await expect(page.getByRole('heading',{name:'Pass 1'})).toBeVisible();
});

test('scene source catalog and exact assembly respect scope and shared-reference protection', async()=>{
  const {createSceneAsset}=await import('../src/project');
  const {defaultScene3D}=await import('../src/scene3d');
  const {outboundCatalog,scopedProject,validateScopedProposal}=await import('../src/directorScope');
  const {assemble}=await import('../src/studioAgent');
  const {compileEdl}=await import('../src/edl');
  const base=project as import('../src/project').Project;
  const asset=crypto.randomUUID(),other=crypto.randomUUID(),id=crypto.randomUUID();
  const scene=defaultScene3D(31);
  let p=createSceneAsset(base,asset,'Selected procedural',scene);
  p=createSceneAsset(p,other,'Unrelated procedural',defaultScene3D(12));
  p={...p,tracks:[{id:crypto.randomUUID(),name:'3D',kind:'video',muted:false,solo:false,locked:false,clips:[
    {id,assetId:asset,start:0,sourceIn:0,duration:31,linkId:null},
    {id:crypto.randomUUID(),assetId:asset,start:31,sourceIn:0,duration:31,linkId:null},
    {id:crypto.randomUUID(),assetId:other,start:62,sourceIn:0,duration:12,linkId:null},
  ]}]};
  const scope={kind:'clip',clipId:id} as const;
  const catalog=outboundCatalog(p,scope);
  expect(catalog.data.assets.map(a=>a.id)).toEqual([asset]);
  expect(catalog.data.assets[0].frames).toBe(31);
  expect(catalog.data.assets[0].scene3d).toEqual(scene);
  expect(JSON.stringify(catalog.data)).not.toContain('scene3d:');
  const draft=assemble(p,scope);
  const placements=draft.operations.filter(op=>op.type==='insert');
  expect(placements).toHaveLength(1);
  if(placements[0].type==='insert')expect(placements[0].clip.duration).toBe(31);
  const update:import('../src/edl').Edl={version:1,projectId:p.id,baseRevision:p.revision,summary:'Change background',operations:[{type:'sceneUpdate',assetId:asset,scene:{...scene,background:'#112233'}}]};
  expect(()=>compileEdl(p,update)).not.toThrow();
  expect(()=>validateScopedProposal(p,scopedProject(p,scope),update)).toThrow(/outside the selected scope/);
  const created=crypto.randomUUID(),track=crypto.randomUUID();
  const newScene:import('../src/edl').Edl={version:1,projectId:p.id,baseRevision:p.revision,summary:'Add 3D picture',operations:[
    {type:'sceneCreate',assetId:created,name:'New scene',scene},
    {type:'addTrack',trackId:track,name:'New 3D',kind:'video'},
    {type:'insert',trackId:track,clip:{id:crypto.randomUUID(),assetId:created,start:0,sourceIn:0,duration:31,linkId:null}},
  ]};
  expect(()=>validateScopedProposal(p,scopedProject(p,scope),newScene)).not.toThrow();
});

test('loading and restoring a vision route retains pinned-only scope and clears approval', async ({page}) => {
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  const frames=page.getByLabel(/Include video frames/);
  const pins=page.getByLabel(/Only pinned shots/);
  await frames.check();
  await pins.check();
  await page.getByLabel(/I approve sending/).check();
  const router=page.locator('details.model-router');
  await router.locator('summary').click();
  await router.getByLabel('Editing task').selectOption('crew');
  await button(page,'Use suggested route').click();
  await expect(frames).toBeChecked();
  await expect(pins).toBeChecked();
  await expect(page.getByLabel(/I approve sending/)).not.toBeChecked();
  await button(page,'Restore previous setup').click();
  await expect(frames).toBeChecked();
  await expect(pins).toBeChecked();
  expect(await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.cmd==='director_propose'))).toHaveLength(0);
});

test('router recommends a mixed crew, rechecks RAM and requires approval without changing saved assignments',async({page})=>{
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel('Editing goal').fill('Keep the reaction shot');
  const external = page.getByLabel(/I approve sending/);
  await external.check();
  const router=page.locator('details.model-router');
  await router.locator('summary').click();
  await router.getByLabel('Editing task').selectOption('crew');
  await router.getByLabel('API calls per run').selectOption('1');
  await expect(external).not.toBeChecked();
  await router.getByLabel('API output tokens').selectOption('2048');
  await expect(external).toHaveCount(0);
  await expect(button(page,'Use suggested route')).toBeDisabled();
  await button(page,'Check local tools').click();
  await expect(router).toContainText('1 estimated to fit');
  await button(page,'Use suggested route').click();
  await expect(page.getByTestId('crew-Sound & color')).toContainText('qwen3:1.7b');
  await expect(external).not.toBeChecked();
  await expect(button(page,'Run three passes')).toBeDisabled();
  await external.check();
  await page.evaluate(()=>{(window as any).availableMib=1200;});
  await button(page,'Run three passes').click();
  await expect(page.getByRole('alert').filter({hasText:/RAM has changed/})).toBeVisible();
  await expect(external).not.toBeChecked();
  const requests=()=>page.evaluate(()=>(window as any).calls.filter((c:any)=>c.cmd==='director_propose'));
  expect(await requests()).toHaveLength(0);
  await page.evaluate(()=>{(window as any).availableMib=8192;});
  await button(page,'Check local tools').click();
  await external.check();
  await button(page,'Run three passes').click();
  await expect(page.getByRole('heading',{name:'Pass 3'})).toBeVisible();
  expect((await requests()).map((x:any)=>[x.args.config.provider,x.args.config.maxTokens]))
    .toEqual([['gemini',2048],['ollama',4096],['ollama',4096]]);
  expect(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.includes('crew.routes')))).toEqual([]);
  await button(page,'Restore previous setup').click();
  await expect(page.getByLabel(/Three passes/)).not.toBeChecked();
  await expect(button(page,'Generate edit proposal')).toBeDisabled();
});

test('project local-only mode blocks manual cloud edits and titles, allows Ollama, and never uploads dialogue',async({page})=>{
  await native(page);
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByLabel('Editing goal').fill('Keep it short');
  const router=page.locator('.model-router');
  await router.locator('summary').click();
  await router.getByLabel('API calls per run').selectOption('0');
  await expect(button(page,'Generate edit proposal')).toBeDisabled();
  await expect(button(page,'Suggest titles & hooks')).toBeDisabled();
  await expect(page.getByLabel(/I approve sending/)).toHaveCount(0);
  await button(page,'Check local tools').click();
  await button(page,'Use suggested route').click();
  await button(page,'Generate edit proposal').click();
  await expect(page.getByRole('heading',{name:'Pass 1'})).toBeVisible();
  await router.getByLabel('Editing task').selectOption('dialogue');
  await router.getByText('Open dialogue analysis').click();
  await expect(page).toHaveURL(/edit\?panel=analysis/);
  const calls = await page.evaluate(()=>(window as any).calls.filter((c:any)=>['director_propose','transcribe_clip'].includes(c.cmd)));
  expect(calls).toHaveLength(1);
  expect(calls[0].args.config.provider).toBe('ollama');
  expect(calls[0].args.consent).toBe(false);
  await page.reload();
  await button(page,'Open project').click();
  await page.getByRole('link',{name:'AI Director'}).click();
  await router.locator('summary').click();
  await expect(router.getByLabel('API calls per run')).toHaveValue('0');
  await expect(button(page,'Suggest titles & hooks')).toBeDisabled();
});

test('search jumps to the active project clip and keeps context private', async ({page})=>{
  await native(page);
  await button(page,'Append to timeline').click();
  await page.getByRole('link',{name:'AI Director'}).click();
  await page.getByText(/Project memory ·/).click();
  await page.getByLabel('Director notes').fill('अगला दृश्य · Hold for dialogue');
  const search=page.getByLabel('Search this project');
  await search.fill('अगला');
  await expect(page.locator('.memory-search')).toContainText('1 match');
  await search.fill('TAKE.mov');
  await page.locator('.memory-search button').first().click();
  await button(page,'Pin selected clip').click();
  await search.fill('Reference');
  await expect(page.locator('.memory-search')).toContainText('take.mov');
  await expect(page.getByLabel(/Include notes/)).not.toBeChecked();
  expect(await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.cmd==='director_propose'))).toEqual([]);
});

test('memory search respects caption trims and excludes source paths', async()=>{
  const {memoryIndex,locateMatch}=await import('../src/MemorySearch');
  const index=memoryIndex({...project,tracks:[{name:'CC',kind:'caption',clips:[{
    assetId:project.assets[0].id,id:'cap',start:100,sourceIn:20,duration:50,caption:{words:[
      {text:'hidden',start:0,end:20},{text:'visible',start:27,end:39},{text:'दृश्य',start:42,end:59},{text:'later',start:70,end:84}
    ]}
  }]}]} as any,{notes:'',references:[],decisions:[]});
  expect(index).toHaveLength(1);
  expect(index[0]).toMatchObject({kind:'Dialogue',text:'visible दृश्य',frame:107});
  expect(locateMatch(index[0],'दृश्य').frame).toBe(122);
  expect(JSON.stringify(index)).not.toContain('/media/');
});
