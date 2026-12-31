import {test,expect} from '@playwright/test';
import {compileEdl,summarize,type Edl,type Operation} from '../src/edl';
import {validateProject,type Project} from '../src/project';
import type {Scene3D} from '../src/scene3d';

const id=(n:number)=>`123e4567-e89b-42d3-a456-${String(n).padStart(12,'0')}`;
const scene:Scene3D={version:1,durationFrames:30,background:null,camera:{position:[0,2,5],target:[0,0,0],fov:45},
  light:{position:[3,4,5],color:'#FFFFFF',intensity:2},
  objects:[{id:id(1),name:'Hero',mesh:'box',color:'#00CCFF',position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],
    keyframes:[{frame:29,position:[1,0,0],rotation:[0,90,0],scale:[1,1,1]}]}]};
const project=():Project=>({schemaVersion:1,id:id(2),name:'Dynamic scene',createdAt:1,revision:0,
  settings:{width:1920,height:1080,fps:30,audioSampleRate:48000},assets:[],tracks:[],markers:[]});
const edl=(p:Project,operations:Operation[]):Edl=>({version:1,projectId:p.id,baseRevision:p.revision,summary:'Build a dynamic 3D layer',operations});
const create:Operation={type:'sceneCreate',assetId:id(3),name:'Hero scene',scene};
const placement:Operation[]=[{type:'addTrack',trackId:id(4),name:'3D',kind:'video'},
  {type:'insert',trackId:id(4),clip:{id:id(5),assetId:id(3),linkId:null,start:0,sourceIn:0,duration:30}}];

test('scene EDL creates and places an editable 3D source, then updates and grades it atomically',()=>{
  const p=project();
  const first=edl(p,[create,...placement]);
  const next=compileEdl(p,first);
  expect(next.schemaVersion).toBe(7);
  expect(next.revision).toBe(1);
  expect(next.assets[0]).toMatchObject({id:id(3),kind:'scene3d',sourcePath:`scene3d:${id(3)}`,scene3d:scene});
  expect(next.tracks[0].clips[0].assetId).toBe(id(3));
  expect(summarize(first,p)[0]).toContain('editable 3D scene');
  const revised=structuredClone(scene);revised.objects[0].color='#FFAA00';
  const after=compileEdl(next,edl(next,[{type:'sceneUpdate',assetId:id(3),scene:revised},
    {type:'grade',clipId:id(5),brightness:0.1,contrast:1,saturation:1,balance:[0,0,0]}]));
  expect(after.schemaVersion).toBe(7);
  expect(after.revision).toBe(2);
  expect(after.assets[0].scene3d).toEqual(revised);
  expect(after.tracks[0].clips[0].effects?.finishing?.brightness).toBe(.1);
  expect(next.assets[0].scene3d).toEqual(scene);
  expect(p.assets).toEqual([]);
  expect(validateProject(JSON.parse(JSON.stringify(after)))).toEqual(after);
});

test('scene proposals reject stale revisions, locked shared references and invalid scene bounds',()=>{
  const p=project();
  const first=edl(p,[create,...placement]);
  const next=compileEdl(p,first);
  expect(()=>compileEdl(next,first)).toThrow(/stale/);
  expect(()=>compileEdl(p,edl(p,[{...create,scene:{...scene,durationFrames:301}} as Operation]))).toThrow();
  const locked=structuredClone(next);locked.tracks[0].locked=true;
  const changed=structuredClone(scene);changed.objects[0].color='#112233';
  expect(()=>compileEdl(locked,edl(locked,[{type:'sceneUpdate',assetId:id(3),scene:changed}]))).toThrow(/lock/i);
  expect(()=>compileEdl(next,edl(next,[{type:'sceneUpdate',assetId:id(3),scene:{...scene,durationFrames:2}}]))).toThrow();
  expect(()=>compileEdl(next,edl(next,[{type:'retime',clipId:id(5),speed:2}]))).toThrow(/3D/);
  expect(locked.assets[0].scene3d).toEqual(scene);
});
