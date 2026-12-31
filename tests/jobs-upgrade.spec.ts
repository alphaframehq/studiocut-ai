import {expect,test} from '@playwright/test';
const fixture={schemaVersion:6,id:'123e4567-e89b-42d3-a456-426614174000',name:'Job project',revision:0,createdAt:1,settings:{width:1920,height:1080,fps:25,audioSampleRate:48000},tracks:[],markers:[],assets:[{id:'123e4567-e89b-42d3-a456-426614174001',sourcePath:'/media/take.mov',name:'take.mov',kind:'video',duration:4,width:1920,height:1080,fps:25,sizeBytes:100,modifiedNs:'1',videoStream:0,audioStream:null,videoCodec:'h264',audioCodec:null,channels:null,sampleRate:null,createdAt:1,bin:''}]};
test('one export observer follows actual progress after modal closes, handles cancel request and terminal state',async({page})=>{
  await page.addInitScript(p=>{
    const w=window as any;w.isTauri=true;
    w.exportCalls={start:0,cancel:0,poll:0,inFlight:0,maxInFlight:0};
    w.job=null;
    const snapshot=(state:string,progress:number,sequence:number)=>({id:'actual-native-job',version:1,sequence,timestamp:Date.now(),state,progress,encoder:'libx264',disclosure:'Native status',output:'/out.mp4',error:null});
    w.setJob=(state:string,progress:number,sequence:number)=>{w.job=snapshot(state,progress,sequence);};
    w.__TAURI_INTERNALS__={convertFileSrc:()=>'',invoke:async(cmd:string,args:any)=>{
      if(cmd==='open_project')return{project:p,path:'/test.studiocut'};
      if(cmd==='edit_timeline'){p.tracks=args.tracks;p.revision++;return structuredClone(p);}
      if(cmd==='media_missing')return[];
      if(cmd==='media_preview')return{thumbnail:null,peaks:[]};
      if(cmd==='choose_export_path')return '/out.mp4';
      if(cmd==='export_start'){w.exportCalls.start++;w.setJob('probing',0,1);return w.job;}
      if(cmd==='export_cancel'){w.exportCalls.cancel++;return w.job;}
      if(cmd==='export_progress'){
        w.exportCalls.poll++;w.exportCalls.inFlight++;w.exportCalls.maxInFlight=Math.max(w.exportCalls.maxInFlight,w.exportCalls.inFlight);
        await new Promise(r=>setTimeout(r,120));w.exportCalls.inFlight--;
        if(!w.job)return null;
        const reset=args.id!==w.job.id||args.after===null;
        return{version:1,messageType:'export.progress',reset,events:reset||args.after<w.job.sequence?[w.job]:[]};
      }
      return null;
    }};
  },fixture);
  await page.goto('/');
  await page.getByRole('button',{name:'Open project',exact:true}).click();
  await page.getByRole('button',{name:'Append to timeline',exact:true}).click();
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await page.getByRole('button',{name:'Browse…',exact:false}).click();
  await page.getByRole('button',{name:'Start export',exact:true}).click();
  await expect(page.getByText('probing · 0%')).toBeVisible();
  await page.getByRole('button',{name:'Close export'}).click();
  await page.evaluate(()=>{(window as any).setJob('rendering',.42,2);});
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  const tray=page.getByRole('dialog',{name:'Job tray'});
  await expect(tray.getByText('Measured progress · 42%')).toBeVisible();
  await expect(tray.getByText(/Current project/)).toBeVisible();
  page.once('dialog',d=>d.dismiss());await tray.getByRole('button',{name:'Cancel Video export'}).click();
  expect(await page.evaluate(()=>(window as any).exportCalls.cancel)).toBe(0);
  page.once('dialog',d=>d.accept());await tray.getByRole('button',{name:'Cancel Video export'}).click();
  await expect(tray.getByText(/Cancellation requested; waiting for renderer/)).toBeVisible();
  await expect(tray.getByText('running',{exact:true})).toBeVisible();
  await page.evaluate(()=>{(window as any).setJob('cancelled',.42,3);});
  await expect(tray.getByText('cancelled',{exact:true})).toBeVisible();
  await tray.getByRole('button',{name:'Close jobs'}).click();
  await expect(page.getByRole('button',{name:'Jobs, 0 active'})).toBeVisible();
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await expect(page.getByText('cancelled · 42%')).toBeVisible();
  await page.getByRole('button',{name:'Close export'}).click();
  await page.getByRole('link',{name:'StudioCut projects'}).click();
  await page.getByRole('button',{name:'Jobs, 0 active'}).click();
  await expect(tray.getByText('cancelled',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).exportCalls)).toMatchObject({start:1,cancel:1,maxInFlight:1});
});

test('existing native status is not attributed to an arbitrary project or a fabricated new export',async({page})=>{
  await page.addInitScript(()=>{
    const w=window as any;w.isTauri=true;w.starts=0;
    w.__TAURI_INTERNALS__={invoke:async(cmd:string,args:any)=>{
      if(cmd==='export_start')w.starts++;
      return cmd==='export_progress'?{version:1,messageType:'export.progress',reset:!args.id,events:args.id?[]:[{version:1,id:'external-existing',sequence:4,timestamp:Date.now(),state:'rendering',progress:0.2,encoder:null,disclosure:'Existing renderer job',output:'/old.mp4',error:null}]}:null;
    },convertFileSrc:()=>''};
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  const tray=page.getByRole('dialog',{name:'Job tray'});
  await expect(tray.getByText('Project not reported by native job',{exact:false})).toBeVisible();
  await expect(tray.getByText('Measured progress · 20%')).toBeVisible();
  expect(await page.evaluate(()=>(window as any).starts)).toBe(0);
});

test('project close and switch block mutable work and confirm immutable continuation without cancelling jobs',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'New project',exact:true}).click();
  await page.getByLabel('Project name').fill('Guarded project');
  await page.getByRole('button',{name:'Create project'}).click();
  await expect(page).toHaveURL(/#\/studio\/[^/]+\/media$/);
  const projectId=new URL(page.url()).hash.split('/')[2];
  async function publish(job:{id:string;label:string;status:string;mutatesProject?:boolean}){
    await page.evaluate(async ({job,projectId})=>{
      // Real registry producer contract used by crew/analysis; no private UI state edits.
      const registry=await import('/src/jobRegistry.ts');
      const w=window as any;
      w.guardCancels=w.guardCancels??0;
      registry.publishJob({...job,projectId,cancel:()=>{w.guardCancels++;}} as any);
    },{job,projectId});
  }
  await publish({id:'crew:real-run',label:'Director picture editor',status:'running'});
  await page.getByRole('button',{name:'Close project session'}).click();
  await expect(page.locator('.studio-status').getByRole('alert')).toContainText('Director picture editor is active');
  await expect(page.locator('.studio')).toBeVisible();
  await page.getByRole('link',{name:'StudioCut projects'}).click();
  await page.getByRole('button',{name:'New project',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Create a project'})).not.toBeVisible();
  await publish({id:'crew:real-run',label:'Director picture editor',status:'succeeded'});
  await page.getByRole('button',{name:'New project',exact:true}).click();
  const setup=page.getByRole('dialog',{name:'Create a project'});
  await expect(setup).toBeVisible();
  // A real queued operation appears after project setup opens. The commit-time check must still refuse.
  await publish({id:'analysis:real-run',label:'Clip analysis',status:'queued'});
  await setup.getByRole('button',{name:'Create project'}).click();
  await expect(setup.getByRole('alert')).toContainText('Clip analysis is active');
  await setup.getByRole('button',{name:'Close dialog'}).click();
  await page.getByText('Resume edit',{exact:false}).click();
  await publish({id:'analysis:real-run',label:'Clip analysis',status:'succeeded'});
  await publish({id:'export:immutable',label:'Video export',status:'running',mutatesProject:false});
  let prompts:string[]=[];
  const deny=async (d:any)=>{prompts.push(d.message());if(d.message().includes('existing snapshot'))await d.dismiss();else await d.accept();};
  page.on('dialog',deny);
  await page.getByRole('button',{name:'Close project session'}).click();
  page.off('dialog',deny);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('continue in the background');
  await expect(page.getByText('Guarded project',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Jobs, 1 active'})).toBeVisible();
  const accept=async(d:any)=>{await d.accept();};
  page.on('dialog',accept);
  await page.getByRole('button',{name:'Close project session'}).click();
  await expect(page).toHaveURL(/#\/projects$/);
  page.off('dialog',accept);
  await expect(page.getByText('Guarded project',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Jobs, 1 active'}).click();
  await expect(page.getByRole('dialog',{name:'Job tray'}).getByText('running',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).guardCancels)).toBe(0);
});
