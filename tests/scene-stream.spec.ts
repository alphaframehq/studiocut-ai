import {test,expect,type Page} from '@playwright/test';

// Real software WebGL frame generation, mocked native IPC to measure exactly
// the sequence/ack/cancel boundary. The separate native workflow validates
// actual FFmpeg compositing and the native cache, never these stubs.
async function start(page:Page, cancel=false) {
  await page.addInitScript(()=>{
    const w=window as any;w.isTauri=true;
    w.sceneCalls={frames:[],discard:0,starts:0,inFlight:0,maxInFlight:0,token:null,done:null,hold:true,firstAck:null};
    w.__TAURI_INTERNALS__={invoke:async(cmd:string,args:any)=>{
      const s=w.sceneCalls;
      if(cmd==='scene_export_begin')return {token:'test-scene-lease',width:1920,height:1080,fps:30,assets:[{assetId:w.sceneAssetId,frameCount:3}]};
      if(cmd==='scene_export_frame'){
        s.inFlight++;s.maxInFlight=Math.max(s.maxInFlight,s.inFlight);
        // Do not store huge PNG strings. Check signature, expected ordering and token.
        const bytes=Uint8Array.from(atob(args.pngBase64),c=>c.charCodeAt(0));
        const header=new DataView(bytes.buffer);
        s.frames.push({frame:args.frame,token:args.token,assetId:args.assetId,signature:[...bytes.slice(0,8)],width:header.getUint32(16),height:header.getUint32(20),depth:bytes[24],colorType:bytes[25]});
        if(args.frame===0&&s.hold)await new Promise<void>(resolve=>{s.firstAck=resolve;});
        s.inFlight--;
        return null;
      }
      if(cmd==='scene_export_discard'){s.discard++;return null;}
      if(cmd==='export_start'){s.starts++;s.token=args.sceneToken;return {version:1,id:'render',sequence:1,timestamp:Date.now(),state:'probing',progress:0,encoder:null,output:args.output,disclosure:'Fixture',error:null};}
      return null;
    }};
  });
  await page.goto('/');
  await page.evaluate(async()=>{
    const {defaultScene3D}=await import('/src/scene3d.ts');
    const {createSceneAsset,validateProject}=await import('/src/project.ts');
    const {editTimeline}=await import('/src/timeline.ts');
    const {startSceneAwareExport}=await import('/src/sceneExport.ts');
    const w=window as any;
    const p={schemaVersion:1,id:crypto.randomUUID(),name:'Frame stream',createdAt:1,revision:0,settings:{width:1920,height:1080,fps:30,audioSampleRate:48000},assets:[],tracks:[],markers:[]};
    w.sceneAssetId=crypto.randomUUID();
    const scene=defaultScene3D(3);
    const withScene=createSceneAsset(p as any,w.sceneAssetId,'Stream scene',scene);
    const project=editTimeline(validateProject(withScene),{type:'addClip',assetId:w.sceneAssetId,start:0});
    void startSceneAwareExport(project,'/new.mp4',{height:1080,fps:30,aspect:'landscape',fill:'fit',useProxy:false,container:'mp4',encoder:'libx264',trackGains:{},faceTracks:{}})
      .then(result=>{w.sceneCalls.done={status:'success',id:result.id};})
      .catch(error=>{w.sceneCalls.done={status:'error',message:String(error)};});
  });
  await expect.poll(()=>page.evaluate(()=>(window as any).sceneCalls.frames.length)).toBe(1);
  // While native has not acknowledged frame zero, no next frame or export
  // submission is permitted, regardless of how quickly WebGL renders.
  expect(await page.evaluate(()=>(window as any).sceneCalls.starts)).toBe(0);
  if(cancel)await page.evaluate(async()=>{
    const {useJobs}=await import('/src/jobRegistry.ts');
    const job=Object.values(useJobs.getState().records).find(j=>j.label==='3D render preparation');
    if(!job?.cancel)throw new Error('Missing actual scene cancellation handler');
    await job.cancel();
  });
  await page.evaluate(()=>{(window as any).sceneCalls.firstAck();});
  await expect.poll(()=>page.evaluate(()=>(window as any).sceneCalls.done?.status)).toBe(cancel?'error':'success');
  return page.evaluate(()=>{const s=(window as any).sceneCalls;return {frames:s.frames,discard:s.discard,starts:s.starts,maxInFlight:s.maxInFlight,token:s.token,done:s.done};});
}

test('3D frame stream uses native ack backpressure and starts export only after all source frames',async({page})=>{
  const s=await start(page);
  expect(s.frames.map((f:any)=>f.frame)).toEqual([0,1,2]);
  expect(s.frames.every((f:any)=>f.token==='test-scene-lease'&&f.signature.join(',')==='137,80,78,71,13,10,26,10'&&f.width===1920&&f.height===1080&&f.depth===8&&f.colorType===6)).toBe(true);
  expect(s.maxInFlight).toBe(1);
  expect(s.discard).toBe(0);
  expect(s.starts).toBe(1);
  expect(s.token).toBe('test-scene-lease');
});
test('3D stream cancellation waits for in-flight ack, discards partial lease and never starts export',async({page})=>{
  const s=await start(page,true);
  expect(s.frames.map((f:any)=>f.frame)).toEqual([0]);
  expect(s.starts).toBe(0);
  expect(s.discard).toBe(1);
  expect(s.done.message).toContain('cancelled');
});
