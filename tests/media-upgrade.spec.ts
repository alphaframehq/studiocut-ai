import { test, expect, type Page } from '@playwright/test';
const id = (n: number) => '123e4567-e89b-42d3-a456-'+String(n).padStart(12, '0');
const project = (assets: object[], tracks: object[]) => ({
  id: id(1), schemaVersion: 6, name: 'Layer test', createdAt: 1, revision: 1,
  settings: { width: 1920, height: 1080, fps: 25, audioSampleRate: 48000 }, tracks, assets, markers: [],
});
const imageAsset = (n: number, name: string, sizeBytes: number) => ({
  id: id(n), sourcePath: '/media/'+name, name, kind: 'image', duration: null, width: 64, height: 36,
  fps: null, sizeBytes, modifiedNs: '1', videoStream: 0, audioStream: null, videoCodec: 'png',
  audioCodec: null, channels: null, sampleRate: null, createdAt: 1, bin: '',
});
const clip = (n: number, asset: number, start = 0) => ({id:id(n), assetId:id(asset), start, sourceIn:0, duration:25, linkId:null});
const track = (n: number, name: string, clips: object[], muted = false) => ({id:id(n), name, kind:'video', muted, solo:false, locked:false, clips});
async function open(page: Page, value: object) {
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({name:'layers.studiocut', mimeType:'application/json', buffer: Buffer.from(JSON.stringify(value))});
  await expect(page.locator('.studio')).toBeVisible();
}
async function png(page: Page, color: string) {
  await page.goto('/');
  const data = await page.evaluate(color => {
    const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 36;
    const ctx = canvas.getContext('2d')!; ctx.fillStyle=color; ctx.fillRect(0, 0, 64, 36);
    return canvas.toDataURL('image/png').split(',')[1];
  }, color);
  return Buffer.from(data, 'base64');
}
test('program monitor composites upper track with opacity and exports mute order to preview', async ({page}) => {
  const red=await png(page,'#ff0000'), blue=await png(page,'#0000ff');
  const finishing={ speed:1, brightness:0, contrast:1, saturation:1, balance:[0,0,0], cube:null,
    transforms:[{frame:0, scale:1,x:0,y:0,opacity:0.5}], denoise:false, level:false, role:'normal', autoDuck:false,gain:1 };
  await open(page, project([imageAsset(2,'red.png',red.length),imageAsset(3,'blue.png',blue.length)], [
    track(10,'Top',[{...clip(11,2),effects:{zoom:[], lut:null, duck:[],finishing}}]),
    track(20,'Base',[clip(21,3)]),
  ]));
  await page.getByLabel('Reattach red.png').setInputFiles({name:'red.png',mimeType:'image/png',buffer:red});
  await page.getByLabel('Reattach blue.png').setInputFiles({name:'blue.png',mimeType:'image/png',buffer:blue});
  const layers = page.locator('.picture-layer');
  await expect(layers).toHaveCount(2);
  await expect(layers.first()).toHaveAttribute('data-track','Base');
  await expect(layers.last()).toHaveAttribute('data-track','Top');
  await expect(layers.last().locator('.picture-transform')).toHaveCSS('opacity','0.5');
  await expect.poll(async()=>page.locator('.picture-layer img').evaluateAll(imgs=>imgs.filter(i=>(i as HTMLImageElement).naturalWidth>0).length)).toBe(2);
  const pixels=await page.locator('.picture-composition').screenshot();
  const rgb=await page.evaluate(async base64=>{
    const img=new Image(); img.src='data:image/png;base64,'+base64; await img.decode();
    const c=document.createElement('canvas'); c.width=img.width;c.height=img.height;
    const ctx=c.getContext('2d')!;ctx.drawImage(img,0,0);
    return Array.from(ctx.getImageData(Math.floor(img.width/2),Math.floor(img.height/2),1,1).data);
  },pixels.toString('base64'));
  expect(rgb[0]).toBeGreaterThan(110);expect(rgb[0]).toBeLessThan(145);
  expect(rgb[2]).toBeGreaterThan(110);expect(rgb[2]).toBeLessThan(145);
  await page.getByRole('button',{name:'Mute Top',exact:true}).click();
  await expect(layers).toHaveCount(1);
  await expect(layers.first()).toHaveAttribute('data-track','Base');
});
test('export preflight plans long-form hard cuts above the decoder budget', async ({page}) => {
  const asset=imageAsset(2,'still.png',100);
  await open(page,project([asset],[track(3,'Picture',Array.from({length:129},(_,i)=>clip(100+i,2,i*25)))]));
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await expect(page.getByLabel('Render preflight')).toContainText('129 active media clips');
  await expect(page.getByLabel('Render preflight')).toContainText('5 bounded lossless ranges');
  // Browser cannot start a native render, but correct frame rate is accepted.
  await expect(page.getByRole('button',{name:'Start export',exact:true})).toBeDisabled();
  await page.getByRole('combobox',{name:'Frame rate'}).selectOption('30');
  await expect(page.getByLabel('Render preflight')).toContainText('requires the project frame rate');
});
test('long-form preflight refuses a continuous layer spanning all cut boundaries', async ({page}) => {
  const asset=imageAsset(2,'still.png',100);
  await open(page,project([asset],[
    track(3,'Picture',Array.from({length:129},(_,i)=>clip(100+i,2,i*25))),
    track(4,'Continuous layer',[{...clip(500,2),duration:129*25}])
  ]));
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await expect(page.getByLabel('Render preflight')).toContainText('without a safe cut between them');
});

test('long-form preflight preserves one continuous stateless audio bed, but refuses stateful crossing', async ({page}) => {
  const still=imageAsset(2,'still.png',100);
  const audio={...imageAsset(3,'bed.wav',100),kind:'audio',duration:130,width:null,height:null,videoStream:null,videoCodec:null,audioStream:0,audioCodec:'pcm_s16le',channels:2,sampleRate:48000};
  const bed={...clip(500,3),duration:129*25};
  const picture=track(4,'Picture',Array.from({length:129},(_,i)=>clip(100+i,2,i*25)));
  const bedTrack={...track(5,'Bed',[bed]),kind:'audio'};
  await open(page,project([still,audio],[picture,bedTrack]));
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await expect(page.getByLabel('Render preflight')).toContainText('1 continuous audio bed clip rendered once for uninterrupted sound');
  const finishing={speed:1,brightness:0,contrast:1,saturation:1,balance:[0,0,0],cube:null,transforms:[],denoise:true,level:false,role:'music',autoDuck:false,gain:1};
  await open(page,project([still,audio],[picture,{...bedTrack,clips:[{...bed,effects:{zoom:[],lut:null,duck:[],finishing}}]}]));
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await expect(page.getByLabel('Render preflight')).toContainText('without a safe cut between them');
});
