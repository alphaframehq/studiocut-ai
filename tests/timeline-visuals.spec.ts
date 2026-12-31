import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {defaultFinishing} from '../src/finishing';
const id=(n:number)=>'123e4567-e89b-42d3-a456-'+String(n).padStart(12,'0');
// Original synthetic red (0–2s) then blue (2–4s) picture, with silence.
// Native mock returns measured peak buckets as a controlled fixture, not generated UI bars.
// ffmpeg -f lavfi -i color=c=red:s=64x64:r=25:d=2 -f lavfi -i color=c=blue:s=64x64:r=25:d=2 -f lavfi -i anullsrc=r=48000:cl=mono -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0[v]' -map '[v]' -map 2:a -t 4 -c:v libvpx -b:v 20k -c:a libopus -b:a 8k timeline-color.webm
const video=readFileSync(new URL('./fixtures/timeline-color.webm',import.meta.url));
const jpeg=readFileSync(new URL('./fixtures/timeline-first.jpg',import.meta.url));
const asset={id:id(2),sourcePath:'/media/timeline-color.webm',name:'timeline-color.webm',kind:'video',duration:4,width:64,height:64,fps:25,sizeBytes:video.length,modifiedNs:'1',videoStream:0,audioStream:1,videoCodec:'vp8',audioCodec:'opus',channels:1,sampleRate:48000,createdAt:1,bin:''};
const clip=(n:number,link:number,start:number,sourceIn:number)=>({id:id(n),assetId:asset.id,linkId:id(link),start,sourceIn,duration:25,effects:{zoom:[],lut:null,duck:[],finishing:{...defaultFinishing(),speed:2}}});
const project={id:id(1),name:'Visual timeline',schemaVersion:6,createdAt:1,revision:1,settings:{width:1920,height:1080,fps:25,audioSampleRate:48000},assets:[asset],markers:[],tracks:[
  {id:id(10),name:'Picture',kind:'video',muted:false,solo:false,locked:false,clips:[clip(11,101,0,50),clip(12,102,25,0),clip(13,103,10000,0)]},
  {id:id(20),name:'Dialogue',kind:'audio',muted:false,solo:false,locked:false,clips:[clip(21,101,0,50),clip(22,102,25,0),clip(23,103,10000,0)]},
]};
test('visible timeline samples actual retimed picture and cropped peak buckets with one shared asset request',async({page})=>{
  await page.setViewportSize({width:1280,height:900});
  await page.addInitScript(({p,videoUri,thumb})=>{
    const w=window as any;w.isTauri=true;w.previews=0;w.playbackSources=0;w.playbackStacks=[];
    w.__TAURI_INTERNALS__={convertFileSrc:()=>videoUri,invoke:async(cmd:string,args:any)=>{
      if(cmd==='open_project')return{project:p,path:'/test.studiocut'};
      if(cmd==='media_preview'){w.previews++;return{thumbnail:thumb,peaks:[.1,.2,.8,.9]};}
      if(cmd==='playback_source'){w.playbackSources++;w.playbackStacks.push(new Error().stack);return '/verified/source';}
      if(cmd==='media_missing')return[];
      if(cmd==='edit_timeline'){p.tracks=args.tracks;p.revision++;return structuredClone(p);}
      return null;
    }};
  },{p:project,videoUri:'data:video/webm;base64,'+video.toString('base64'),thumb:[...jpeg]});
  await page.goto('/');await page.getByRole('button',{name:'Open project',exact:true}).click();
  // Enlarge timeline so both picture and audio rows intersect its scroll viewport.
  await page.getByRole('separator',{name:'Timeline height'}).focus();
  for(let i=0;i<5;i++)await page.keyboard.press('ArrowUp');
  const visibleVideo=page.locator('.track-row').first().locator('.timeline-clip');
  const visibleAudio=page.locator('.track-row').nth(1).locator('.timeline-clip');
  await expect(visibleVideo.nth(0).getByRole('img',{name:/Source thumbnail at/})).toBeVisible();
  await expect(visibleVideo.nth(1).getByRole('img',{name:/Source thumbnail at/})).toBeVisible();
  const pixel=async(index:number)=>visibleVideo.nth(index).getByRole('img',{name:/Source thumbnail at/}).evaluate(async(img:HTMLImageElement)=>{await img.decode();const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;const x=c.getContext('2d')!;x.drawImage(img,0,0);return [...x.getImageData(48,27,1,1).data];});
  const blue=await pixel(0),red=await pixel(1);
  expect(blue[2]).toBeGreaterThan(200);expect(blue[0]).toBeLessThan(40);
  expect(red[0]).toBeGreaterThan(200);expect(red[2]).toBeLessThan(40);
  await expect(visibleAudio.nth(0).getByRole('img',{name:/Source waveform/})).toBeVisible();
  await expect(visibleAudio.nth(1).getByRole('img',{name:/Source waveform/})).toBeVisible();
  const peaks=async(index:number)=>visibleAudio.nth(index).locator('[data-peak]').evaluateAll(elements=>elements.map(el=>Number(el.getAttribute('data-peak'))));
  expect(Math.min(...await peaks(0))).toBeGreaterThanOrEqual(.8);
  expect(Math.max(...await peaks(1))).toBeLessThanOrEqual(.2);
  await expect(visibleVideo.nth(2).locator('.timeline-visual')).toHaveCount(0);
  await expect(visibleAudio.nth(2).locator('.timeline-visual')).toHaveCount(0);
  // Media bin and two linked clips reused the exact same fingerprint request.
  expect(await page.evaluate(()=>(window as any).previews)).toBe(1);
  // The program monitor may resolve separately on StrictMode's initial replay. The thumbnail cache must not resolve once per tile/clip.
  expect(await page.evaluate(()=>(window as any).playbackStacks.filter((s:string)=>s.includes('mediaPreviewCache.ts')).length)).toBe(1);
  await page.getByRole('button',{name:'Mute Dialogue'}).click();
  await expect(page.locator('.track-row').nth(1)).toHaveClass(/track-excluded/);
  await expect(page.locator('.track-row').nth(1).getByText('Muted',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Lock Picture'}).click();
  await expect(page.locator('.track-row').first().getByText('Locked',{exact:true})).toBeVisible();
});

test('missing cached media produces truthful timeline placeholder rather than fake waveform',async({page})=>{
  // Browser preview without attached originals has no native cached peaks.
  await page.goto('/');await page.getByLabel('Open project file').setInputFiles({name:'visual.studiocut',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(project))});
  await expect(page.locator('.track-row').first().getByText('Thumbnails unavailable',{exact:true}).first()).toBeVisible();
  await expect(page.locator('.track-row').nth(1).locator('[data-peak]')).toHaveCount(0);
});
