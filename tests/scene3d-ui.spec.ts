import {test,expect} from '@playwright/test';

test('the shared WebGL renderer draws alpha and deterministic source-frame interpolation',async({page})=>{
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {SceneRenderer}=await import('/src/sceneRenderer.ts');
    const {defaultScene3D}=await import('/src/scene3d.ts');
    const spec=defaultScene3D(10);spec.camera.position=[0,0,5];spec.camera.target=[0,0,0];
    spec.objects[0].position=[-1,0,0];spec.objects[0].color='#EE5522';
    spec.objects[0].keyframes=[{frame:9,position:[1,0,0],rotation:[0,0,0],scale:[1,1,1]}];
    const renderer=new SceneRenderer(spec);
    const sample=async(frame:number)=>{
      const png=renderer.renderFramePng(frame,128,128);const image=new Image();image.src='data:image/png;base64,'+png;await image.decode();
      const canvas=document.createElement('canvas');canvas.width=128;canvas.height=128;const ctx=canvas.getContext('2d')!;ctx.drawImage(image,0,0);
      const pixels=ctx.getImageData(0,0,128,128).data;let count=0,totalX=0;
      for(let y=0;y<128;y++)for(let x=0;x<128;x++)if(pixels[(y*128+x)*4+3]>127){count++;totalX+=x;}
      return {png,centroid:totalX/count,count,corner:pixels[3]};
    };
    const first=await sample(0),middle=await sample(4.5),last=await sample(9),again=await sample(0);
    let badFrame=false;try{renderer.renderFramePng(10,128,128);}catch{badFrame=true;}
    renderer.dispose();let disposed=false;try{renderer.renderFramePng(0,128,128);}catch{disposed=true;}
    return {first:{x:first.centroid,count:first.count,corner:first.corner},middle:{x:middle.centroid,count:middle.count},last:{x:last.centroid,count:last.count},same:first.png===again.png,badFrame,disposed};
  });
  expect(result.first.count).toBeGreaterThan(50);expect(result.first.corner).toBe(0);
  expect(result.first.x).toBeLessThan(50);expect(result.middle.x).toBeGreaterThan(55);expect(result.middle.x).toBeLessThan(72);expect(result.last.x).toBeGreaterThan(78);
  expect(result.same).toBe(true);expect(result.badFrame).toBe(true);expect(result.disposed).toBe(true);
});

test('author an animated 3D scene in Finish and play it as a real editable timeline source',async({page})=>{
  await page.setViewportSize({width:1280,height:900});
  await page.goto('/');await page.getByRole('button',{name:'New project',exact:true}).click();await page.getByRole('button',{name:'Create project',exact:true}).click();
  await page.getByRole('link',{name:'Finish',exact:true}).click();await page.getByRole('link',{name:'3D Scene',exact:true}).click();
  const inspector=page.getByRole('region',{name:'3D scene inspector'});
  await expect(inspector.locator('canvas[aria-label="Draft 3D preview"]')).toBeVisible();
  await inspector.getByLabel('Scene name',{exact:true}).fill('Animated cube');
  await inspector.getByLabel('Scene duration (frames)').fill('20');
  await inspector.getByLabel('Object color').fill('#3377ee');
  await inspector.getByLabel('Scene source frame',{exact:true}).fill('19');
  await inspector.getByRole('button',{name:'Add key at source frame'}).click();
  await inspector.getByLabel('Position X',{exact:true}).fill('2');
  await inspector.getByRole('button',{name:'Create 3D scene',exact:true}).click();
  await expect(inspector.getByText('Scene created. Append it to the timeline when ready.')).toBeVisible();
  await inspector.getByRole('button',{name:'Append scene to timeline',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(1);
  const canvas=page.locator('canvas[aria-label="Live 3D layer Animated cube"]');
  await expect(canvas).toBeVisible();
  const first=await canvas.evaluate((c:HTMLCanvasElement)=>c.toDataURL());
  await page.getByLabel('Playhead frame',{exact:true}).fill('19');
  await expect.poll(()=>canvas.evaluate((c:HTMLCanvasElement)=>c.toDataURL())).not.toBe(first);
  // Move key later without replacing the virtual source; current timeline re-renders directly.
  await inspector.getByLabel('Position X',{exact:true}).fill('-2');
  const before=await canvas.evaluate((c:HTMLCanvasElement)=>c.toDataURL());
  await inspector.getByRole('button',{name:'Update scene',exact:true}).click();
  await expect(inspector.getByText('Scene updated. Existing timeline instances now use the new model.')).toBeVisible();
  await expect.poll(()=>canvas.evaluate((c:HTMLCanvasElement)=>c.toDataURL())).not.toBe(before);
  await expect(page.locator('.timeline-clip')).toHaveCount(1);
  await expect(page.locator('.picture-layer').locator('video,img')).toHaveCount(0);
});

test('transparent 3D program layer reveals lower footage and retains timeline mask and opacity',async({page})=>{
  await page.setViewportSize({width:1280,height:900});await page.goto('/');
  const fixture=await page.evaluate(async()=>{
    const {defaultScene3D}=await import('/src/scene3d.ts');
    const {createSceneAsset}=await import('/src/project.ts');
    const {defaultFinishing}=await import('/src/finishing.ts');
    const id=(n:number)=>'123e4567-e89b-42d3-a456-'+String(n).padStart(12,'0');
    const canvas=document.createElement('canvas');canvas.width=64;canvas.height=36;const ctx=canvas.getContext('2d')!;ctx.fillStyle='#ff0000';ctx.fillRect(0,0,64,36);
    const png=canvas.toDataURL('image/png').split(',')[1];
    const asset={id:id(2),sourcePath:'/media/red.png',name:'red.png',kind:'image',duration:null,width:64,height:36,fps:null,sizeBytes:atob(png).length,modifiedNs:'1',videoStream:0,audioStream:null,videoCodec:'png',audioCodec:null,channels:null,sampleRate:null,createdAt:1,bin:''};
    const project={id:id(1),schemaVersion:6,name:'Composite scene',revision:0,createdAt:1,settings:{width:320,height:180,fps:25,audioSampleRate:48000},assets:[asset],tracks:[],markers:[]};
    const scene=defaultScene3D(20);scene.camera.position=[0,0,4];scene.camera.target=[0,0,0];scene.objects[0].color='#0000FF';
    const next=createSceneAsset(project as any,id(3),'Blue model',scene,1);
    const track=(n:number,name:string,clips:any[])=>({id:id(n),name,kind:'video',muted:false,solo:false,locked:false,clips});
    const clip=(n:number,assetId:string)=>({id:id(n),assetId,linkId:null,start:0,sourceIn:0,duration:20});
    const finishing={...defaultFinishing(),transforms:[{frame:0,scale:1,x:0,y:0,opacity:.5}],mask:{shape:'ellipse',x:.5,y:.5,width:.75,height:.75,feather:0}};
    next.tracks=[track(4,'3D overlay',[{...clip(5,id(3)),effects:{zoom:[],lut:null,duck:[],finishing}}]),track(6,'Lower image',[clip(7,id(2))])] as any;
    return {project:next,png};
  });
  await page.getByLabel('Open project file').setInputFiles({name:'scene-layer.studiocut',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(fixture.project))});
  await page.getByLabel('Reattach red.png').setInputFiles({name:'red.png',mimeType:'image/png',buffer:Buffer.from(fixture.png,'base64')});
  const overlay=page.locator('.scene-picture-layer');
  await expect(overlay.locator('canvas')).toBeVisible();await expect(overlay.locator('.picture-transform')).toHaveCSS('opacity','0.5');
  await expect(overlay.locator('.picture-crop')).toHaveCSS('mask-image',/radial-gradient/);
  await expect.poll(()=>page.locator('.picture-layer img').evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(64);
  const shot=await page.locator('.picture-composition').screenshot();
  const pixels=await page.evaluate(async encoded=>{const image=new Image();image.src='data:image/png;base64,'+encoded;await image.decode();const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const ctx=canvas.getContext('2d')!;ctx.drawImage(image,0,0);return{corner:[...ctx.getImageData(5,5,1,1).data],center:[...ctx.getImageData(Math.floor(canvas.width/2),Math.floor(canvas.height/2),1,1).data]};},shot.toString('base64'));
  expect(pixels.corner[0]).toBeGreaterThan(240);expect(pixels.corner[2]).toBeLessThan(10);
  expect(pixels.center[0]).toBeLessThan(190);expect(pixels.center[0]).toBeGreaterThan(80);expect(pixels.center[2]).toBeGreaterThan(30);
});
