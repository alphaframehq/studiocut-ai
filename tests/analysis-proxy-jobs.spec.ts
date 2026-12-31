import {expect,test,type Page} from '@playwright/test';
const id=(n:number)=>'123e4567-e89b-42d3-a456-'+String(n).padStart(12,'0');
const asset={id:id(2),sourcePath:'/media/take.mov',name:'take.mov',kind:'video',duration:4,width:1920,height:1080,fps:25,sizeBytes:100,modifiedNs:'1',videoStream:0,audioStream:1,videoCodec:'h264',audioCodec:'aac',channels:2,sampleRate:48000,createdAt:1,bin:''};
const project={schemaVersion:6,id:id(1),name:'Analysis job project',revision:1,createdAt:1,settings:{width:1920,height:1080,fps:25,audioSampleRate:48000},tracks:[{id:id(3),name:'Picture',kind:'video',muted:false,solo:false,locked:false,clips:[{id:id(4),assetId:asset.id,linkId:id(7),start:0,sourceIn:0,duration:100}]},{id:id(5),name:'Dialogue',kind:'audio',muted:false,solo:false,locked:false,clips:[{id:id(6),assetId:asset.id,linkId:id(7),start:0,sourceIn:0,duration:100}]}],markers:[],assets:[asset]};
async function native(page:Page){
  await page.addInitScript(p=>{
    const w=window as any; w.isTauri=true;w.calls=[];
    const missing={state:'missing',proxyPath:null,width:null,height:null,sizeBytes:null,encoder:null,error:null};
    w.proxy=missing;
    w.__TAURI_INTERNALS__={convertFileSrc:()=>'',invoke:async(cmd:string,args:any)=>{
      w.calls.push(cmd);
      if(cmd==='open_project')return {project:p,path:'/analysis.studiocut'};
      if(cmd==='media_missing')return[];
      if(cmd==='media_preview')return{thumbnail:null,peaks:[.1,.5]};
      if(cmd==='list_transcription_models')return[];
      if(cmd==='diarization_capability'||cmd==='reframe_capability')return{method:'fixture',note:'Fixture capability'};
      if(cmd==='detect_silence')return new Promise((resolve,reject)=>{w.finishSilence=()=>resolve([{start:20,end:35}]);w.failSilence=()=>reject(new Error('Local DSP failed'));});
      if(cmd==='proxy_status')return w.proxy;
      if(cmd==='generate_proxy')return new Promise(resolve=>{w.finishProxy=(ok:boolean)=>{w.proxy=ok?{state:'ready',proxyPath:'/cache/proxy.mp4',width:960,height:540,sizeBytes:10,encoder:'libx264',error:null}:{...missing,state:'failed',error:'Native encoder failed'};resolve(w.proxy);};});
      if(cmd==='close_project')return null;
      if(cmd==='edit_timeline'){p.tracks=args.tracks;p.revision++;return structuredClone(p);}
      return null;
    }};
  },project);
  await page.goto('/');await page.getByRole('button',{name:'Open project',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
}
const tray=(page:Page)=>page.getByRole('dialog',{name:'Job tray'});
test('analysis has real running, completed review and failure states even when panel is hidden, without cancelling or applying',async({page})=>{
  await native(page);
  await page.getByRole('button',{name:'Select take.mov on Picture at frame 0'}).click();
  await page.getByRole('link',{name:'Edit',exact:true}).click();await page.getByRole('link',{name:'Analysis',exact:true}).click();
  await page.getByRole('button',{name:'Detect silence',exact:true}).click();
  await page.getByRole('link',{name:'Media',exact:true}).click();
  await expect(page.getByRole('button',{name:'Close project session'})).toBeDisabled();
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  await expect(tray(page).getByText('Detect silence',{exact:true})).toBeVisible();
  await expect(tray(page).getByText('running',{exact:true})).toBeVisible();
  await expect(tray(page).locator('progress')).toHaveCount(0);
  await expect(tray(page).getByRole('button',{name:/Cancel Detect silence/})).toHaveCount(0);
  await page.evaluate(()=>(window as any).finishSilence());
  await expect(tray(page).getByText('succeeded',{exact:true})).toBeVisible();
  await expect(tray(page).getByText('1 silence ranges detected. Review before applying.')).toBeVisible();
  await tray(page).getByRole('button',{name:'Close jobs'}).click();
  await expect(page.getByRole('button',{name:'Jobs, 0 active'})).toBeVisible();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  expect(await page.evaluate(()=>(window as any).calls.filter((c:string)=>c==='edit_timeline').length)).toBe(0);
  await page.getByRole('link',{name:'Edit',exact:true}).click();await page.getByRole('link',{name:'Analysis',exact:true}).click();
  await expect(page.getByRole('button',{name:/Apply 1 cuts/})).toBeEnabled();
  await page.getByRole('button',{name:'Detect silence',exact:true}).click();
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  await page.evaluate(()=>(window as any).failSilence());
  await expect(tray(page).getByText('failed',{exact:true})).toBeVisible();
  await expect(tray(page).getByText(/Local DSP failed/)).toBeVisible();
});

test('proxy job can continue after confirmed native close, reports actual failure and later ready cache',async({page})=>{
  await native(page);
  await page.getByRole('link',{name:'Proxies',exact:true}).click();
  await page.getByRole('button',{name:'Generate 540p proxy'}).click();
  await page.getByRole('link',{name:'AI Director',exact:true}).click();
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  await expect(tray(page).getByText('Generate 540p proxy',{exact:true})).toBeVisible();
  await expect(tray(page).getByText('running',{exact:true})).toBeVisible();
  await expect(tray(page).locator('progress')).toHaveCount(0);
  await expect(tray(page).getByRole('button',{name:/Cancel Generate/})).toHaveCount(0);
  await tray(page).getByRole('button',{name:'Close jobs'}).click();
  let prompt='';page.once('dialog',async d=>{prompt=d.message();await d.accept();});
  await page.getByRole('button',{name:'Close project session'}).click();
  await expect(page).toHaveURL(/#\/projects$/);expect(prompt).toContain('continue in the background');
  expect(await page.evaluate(()=>(window as any).calls.filter((c:string)=>c==='close_project').length)).toBe(1);
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  await page.evaluate(()=>(window as any).finishProxy(false));
  await expect(tray(page).getByText('failed',{exact:true})).toBeVisible();
  await expect(tray(page).getByText(/Native encoder failed/)).toBeVisible();
  await tray(page).getByRole('button',{name:'Close jobs'}).click();
  await page.getByRole('button',{name:'Open project',exact:true}).click();await page.getByRole('link',{name:'Proxies',exact:true}).click();
  await page.getByRole('button',{name:'Generate 540p proxy'}).click();
  await page.getByRole('link',{name:'AI Director',exact:true}).click();
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  await page.evaluate(()=>(window as any).finishProxy(true));
  await expect(tray(page).getByText('succeeded',{exact:true})).toBeVisible();
  await expect(tray(page).getByText(/proxy ready · libx264/)).toBeVisible();
  expect(await page.evaluate(()=>(window as any).calls.filter((c:string)=>c==='generate_proxy').length)).toBe(2);
});
