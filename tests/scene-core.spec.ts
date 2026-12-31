import { test, expect } from '@playwright/test';
import { defaultScene3D, sampleTransform, validateScene3D } from '../src/scene3d';
import { validateProject, createSceneAsset, updateSceneAsset, sceneAssetsChanged, type Project } from '../src/project';
import { editTimeline, emptyHistory, remember, travel, sourceFrameLimit } from '../src/timeline';

const uuid = () => crypto.randomUUID();
function base():Project {
  return {schemaVersion:1,id:uuid(),name:'Native scene project',createdAt:1,revision:0,
    settings:{width:640,height:360,fps:30,audioSampleRate:48000},assets:[],tracks:[],markers:[]};
}
test('scene3d contract and source timing are bounded and preserve stable asset identity',()=>{
  const scene=defaultScene3D(17);
  scene.objects[0].keyframes=[{frame:4,position:[4,0,0],rotation:[0,90,0],scale:[2,2,2]}];
  expect(sampleTransform(scene.objects[0],2).position).toEqual([2,0,0]);
  expect(sampleTransform(scene.objects[0],2).rotation).toEqual([0,45,0]);
  expect(sampleTransform(scene.objects[0],99).scale).toEqual([2,2,2]);
  const p=base(), id=uuid();
  const candidate=createSceneAsset(p,id,'Shot',scene);
  expect(candidate.schemaVersion).toBe(7);
  expect(candidate.revision).toBe(p.revision);
  const created=validateProject({...candidate,revision:1});
  const a=created.assets[0];
  expect(a.sourcePath).toBe('scene3d:'+id);
  expect(a.audioStream).toBeNull();
  expect(sourceFrameLimit(a,30)).toBe(17);
  const version6={...created,schemaVersion:6 as const};
  expect(()=>validateProject(version6)).toThrow(/v7/);
  expect(()=>validateProject({...created,assets:[{...a,sourcePath:'/tmp/fake.mov'}]})).toThrow(/Scene3D/);
  expect(()=>validateProject({...created,assets:[{...a,duration:99}]})).toThrow(/Scene3D/);
  const edited=editTimeline(created,{type:'addClip',assetId:id,start:0});
  expect(edited.tracks).toHaveLength(1);
  expect(edited.tracks[0].clips[0].duration).toBe(17);
  expect(edited.schemaVersion).toBe(7);
  expect(()=>editTimeline(edited,{type:'trim',clipId:edited.tracks[0].clips[0].id,edge:'out',frame:18})).toThrow();
  const locked=editTimeline(edited,{type:'toggle',trackId:edited.tracks[0].id,flag:'locked'});
  const changed=structuredClone(scene);changed.objects[0].color='#123456';
  expect(()=>updateSceneAsset(locked,id,changed)).toThrow(/Unlock/);
  const reordered=Object.fromEntries(Object.entries(scene).reverse()) as typeof scene;
  // A semantically unchanged scene can have different JSON property order.
  expect(()=>updateSceneAsset(locked,id,reordered)).not.toThrow();
  const reorderedAsset={...locked.assets[0],scene3d:reordered};
  expect(sceneAssetsChanged(locked,{...locked,assets:[reorderedAsset]})).toBe(false);
  const shorter=structuredClone(scene);shorter.durationFrames=5;
  expect(()=>validateProject(updateSceneAsset(edited,id,shorter))).toThrow(/clip/);
});

test('scene undo/redo restores embedded definitions and does not roll back file media',()=>{
  const p=base(),scene=defaultScene3D(12),id=uuid();
  p.schemaVersion=2;
  p.assets.push({id:uuid(),sourcePath:'/not/probed/file.mp4',name:'Original file',sizeBytes:1,modifiedNs:'0',
    kind:'video',duration:1,width:640,height:360,fps:30,videoStream:0,audioStream:null,videoCodec:null,audioCodec:null,
    sampleRate:null,channels:null,createdAt:1,bin:''});
  const created=validateProject({...createSceneAsset(p,id,'Shot',scene),revision:1});
  const history=remember(emptyHistory(),p,true);
  const renamed=validateProject({...created,revision:2,assets:created.assets.map(a=>a.kind==='video'?{...a,name:'Renamed file'}:a)});
  const undone=travel(renamed,history,'undo');
  expect(undone.project.assets).toHaveLength(1);
  expect(undone.project.assets[0].name).toBe('Renamed file');
  const redo=travel(undone.project,undone.history,'redo');
  expect(redo.project.assets[1].scene3d).toEqual(scene);
  const changed=structuredClone(scene);changed.objects[0].position=[1,2,3];
  const next=validateProject({...updateSceneAsset(redo.project,id,changed),revision:redo.project.revision+1});
  const step=remember(redo.history,redo.project,true);
  const previous=travel(next,step,'undo');
  expect(previous.project.assets[1].scene3d).toEqual(scene);
  const recaptured=travel(previous.project,previous.history,'redo');
  expect(recaptured.project.assets[1].scene3d).toEqual(changed);
  expect(recaptured.project.schemaVersion).toBe(7);
});

test('scene parser rejects unknown fields, non-finite transforms and duplicate/unsorted keys',()=>{
  const scene=defaultScene3D(10);
  expect(()=>validateScene3D({...scene,extra:123})).toThrow();
  expect(()=>validateScene3D({...scene,background:undefined})).toThrow();
  const invalid=structuredClone(scene);invalid.objects[0].scale[0]=Infinity;
  expect(()=>validateScene3D(invalid)).toThrow();
  const repeated=structuredClone(scene);repeated.objects.push(repeated.objects[0]);
  expect(()=>validateScene3D(repeated)).toThrow();
  const unordered=structuredClone(scene);unordered.objects[0].keyframes=[
    {frame:5,position:[0,0,0],rotation:[0,0,0],scale:[1,1,1]},
    {frame:4,position:[0,0,0],rotation:[0,0,0],scale:[1,1,1]},
  ];
  expect(()=>validateScene3D(unordered)).toThrow();
});

test('browser store scene actions are revision-bound, editable and undoable through the normal timeline',async({page})=>{
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {useProject}=await import('/src/store.ts');
    const {defaultScene3D}=await import('/src/scene3d.ts');
    const store=useProject.getState();
    const ok=await store.createProject('Scene store',640,360,30);
    const base=useProject.getState().project!;
    const scene=defaultScene3D(17);
    const created=await store.createScene3D('Editable shot',scene,base.id,base.revision);
    let project=useProject.getState().project!;
    const id=project.assets.at(-1)!.id;
    await store.edit({type:'addClip',assetId:id,start:0});
    project=useProject.getState().project!;
    const changed=structuredClone(scene);changed.objects[0].color='#112233';
    const stale=await store.updateScene3D(id,changed,base.id,base.revision);
    const updated=await store.updateScene3D(id,changed,project.id,project.revision);
    await store.undo();
    const undoColor=useProject.getState().project!.assets[0].scene3d!.objects[0].color;
    await store.undo(true);
    const final=useProject.getState().project!;
    return {ok,created,stale,updated,undoColor,finalColor:final.assets[0].scene3d!.objects[0].color,
      duration:final.tracks[0].clips[0].duration,schema:final.schemaVersion,assetCount:final.assets.length};
  });
  expect(result).toEqual({ok:true,created:true,stale:false,updated:true,undoColor:'#67C5E8',finalColor:'#112233',duration:17,schema:7,assetCount:1});
});

test('scene identity collisions and virtual face plans are rejected before edits or export',()=>{
  const id=uuid(), scene=defaultScene3D(12);
  let project=validateProject({...createSceneAsset(base(),id,'Shot',scene),revision:1});
  project=editTimeline(project,{type:'addClip',assetId:id,start:0});
  const clip=project.tracks[0].clips[0];
  const marker=uuid();project.markers=[{id:marker,frame:0,label:'Start'}];
  for(const occupied of [id,project.id,project.tracks[0].id,clip.id,marker])
    expect(()=>createSceneAsset(project,occupied.toUpperCase(),'Collision',scene)).toThrow(/unique UUID/);
  const linked=structuredClone(project);
  const link=uuid();linked.tracks[0].clips[0].linkId=link;
  expect(()=>createSceneAsset(linked,link,'Collision',scene)).toThrow(/unique UUID/);
  const corrupt=structuredClone(project);corrupt.tracks[0].id=id;
  expect(()=>validateProject(corrupt)).toThrow(/collides/);
  const plan={target:'9:16' as const,assetId:id,sourcePath:`scene3d:${id}`,sourceModifiedNs:'0',sourceSizeBytes:1,
    sourceIn:0,duration:12,speed:1,keyframes:[{tSeconds:0,focusX:.5,focusY:.5}]};
  expect(()=>validateProject({...project,renderSettings:{trackGains:{},faceTracks:{[clip.id]:plan}}})).toThrow(/Scene3D/);
  const disguised={...plan,sourcePath:'/not-probed/file.mp4'};
  expect(()=>validateProject({...project,renderSettings:{trackGains:{},faceTracks:{[uuid()]:disguised}}})).toThrow(/Scene3D/);
  const forged={...disguised,assetId:uuid()};
  expect(()=>validateProject({...project,renderSettings:{trackGains:{},faceTracks:{[clip.id]:forged}}})).toThrow(/Scene3D/);
  expect(()=>validateProject({...project,renderSettings:{trackGains:{},faceTracks:{[uuid()]:forged}}})).not.toThrow();
  const {scene3d:_,...asset}=project.assets[0];
  expect(()=>validateProject({...project,assets:[{...asset,kind:'video',sourcePath:`SCENE3D:${id}`}]})).toThrow(/masquerade/);
});

test('scene validator rejects sparse vectors and non-RFC4122 UUIDs; name trimming matches native',async()=>{
  const {trimSceneName}=await import('../src/scene3d');
  const bad=defaultScene3D(10);
  bad.objects[0].position=[0,,0] as unknown as [number,number,number];
  expect(()=>validateScene3D(bad)).toThrow();
  const variant=defaultScene3D(10);variant.objects[0].id='123e4567-e89b-42d3-0456-426614174000';
  expect(()=>validateScene3D(variant)).toThrow();
  const blank=defaultScene3D(10);blank.objects[0].name='\uFEFF\u0085';
  expect(()=>validateScene3D(blank)).toThrow();
  expect(trimSceneName('\u0085\uFEFFShot\uFEFF')).toBe('Shot');
});
