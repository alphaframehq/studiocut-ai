import {useEffect,useRef,useState} from 'react';
import {useProject} from './store';
import {defaultScene3D,validateScene3D,sampleTransform as scenePoseAt,type Scene3D,type SceneObject,type Vec3} from './scene3d';
import {SceneCanvas} from './SceneCanvas';
import {newId,timelineEnd} from './timeline';
import './scene3d.css';

function NumberField({label,value,min,max,step=1,onChange}: {label:string;value:number;min:number;max:number;step?:number;onChange:(n:number)=>void}){
  return <label>{label}<input type="number" min={min} max={max} step={step} value={value} onChange={e=>{const n=e.currentTarget.valueAsNumber;if(Number.isFinite(n)&&n>=min&&n<=max)onChange(n);}}/></label>;
}
function VectorFields({label,value,min,max,step=.1,onChange}:{label:string;value:Vec3;min:number;max:number;step?:number;onChange:(v:Vec3)=>void}){
  return <div role="group" aria-label={label} className="scene-fields"><span>{label}</span><div className="scene-vector">{(['X','Y','Z'] as const).map((axis,i)=><NumberField key={axis} label={`${label} ${axis}`} value={value[i]} min={min} max={max} step={step} onChange={n=>{const next:[number,number,number]=[...value];next[i]=n;onChange(next);}}/>)}</div></div>;
}
export function Scene3DPanel({active=true}:{active?:boolean}={}){
  const {project,selected,busy,createScene3D,updateScene3D}=useProject();
  const [assetId,setAssetId]=useState<string|null>(null),[name,setName]=useState('3D scene');
  const [draft,setDraft]=useState<Scene3D>(()=>defaultScene3D());
  const [objectId,setObjectId]=useState<string|null>(null),[frame,setFrame]=useState(0),[error,setError]=useState('');
  const opened=useRef<{id:string;revision:number}|null>(null);
  const [baseline,setBaseline]=useState<string|null>(null),[savedNotice,setSavedNotice]=useState('');
  const sceneAssets=project?.assets.filter(asset=>asset.kind==='scene3d'&&asset.scene3d)??[];
  const selectedAsset=project?.assets.find(asset=>asset.id===project.tracks.flatMap(t=>t.clips).find(c=>c.id===selected)?.assetId&&asset.kind==='scene3d'&&asset.scene3d);
  const object=draft.objects.find(o=>o.id===objectId)??draft.objects[0];
  const key=object?.keyframes.find(k=>k.frame===frame);
  const pose=key??object;
  const dirty=baseline!==JSON.stringify(draft);
  const valid=(()=>{try{validateScene3D(draft);return true;}catch{return false;}})();
  function load(id:string|null){
    if(dirty&&baseline!==null&&!window.confirm('Discard unsaved 3D scene changes?'))return;
    if(project)opened.current={id:project.id,revision:project.revision};
    const asset=sceneAssets.find(a=>a.id===id);
    const scene=structuredClone(asset?.scene3d??defaultScene3D());
    setAssetId(asset?.id??null);setName(asset?.name??'3D scene');setDraft(scene);setBaseline(JSON.stringify(scene));setObjectId(scene.objects[0]?.id??null);setFrame(0);setError('');setSavedNotice('');
  }
  useEffect(()=>{
    if(baseline===null){load(selectedAsset?.id??null);}
  // Opening the panel initializes once; explicit selection does not replace dirty drafts.
  },[baseline,selectedAsset?.id]);
  function patchObject(update:(object:SceneObject)=>SceneObject){
    if(!object)return;setDraft(scene=>({...scene,objects:scene.objects.map(o=>o.id===object.id?update(o):o)}));setSavedNotice('');
  }
  function patchPose(field:'position'|'rotation'|'scale',value:Vec3){
    patchObject(o=>key?{...o,keyframes:o.keyframes.map(k=>k.frame===key.frame?{...k,[field]:value}:k)}:{...o,[field]:value});
  }
  function addObject(){
    const id=newId();const item:SceneObject={id,name:`Object ${draft.objects.length+1}`,mesh:'sphere',color:'#6ad3b5',position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],keyframes:[]};
    setDraft(scene=>({...scene,objects:[...scene.objects,item]}));setObjectId(id);setSavedNotice('');
  }
  function addKey(){if(!object)return;const sampled=scenePoseAt(object,frame);patchObject(o=>({...o,keyframes:[...o.keyframes,{frame,...sampled}].sort((a,b)=>a.frame-b.frame)}));}
  async function save(){
    if(!project||busy)return;
    setError('');setSavedNotice('');
    try{
      validateScene3D(draft);
      if(!opened.current)throw new Error('Open a project before saving this draft.');
      if(assetId){
        const actual=useProject.getState().project?.assets.find(a=>a.id===assetId);
        if(!actual?.scene3d||JSON.stringify(actual.scene3d)!==baseline)throw new Error('The saved scene changed. Reload it before replacing its objects or animation.');
        if(!await updateScene3D(assetId,draft,opened.current.id,opened.current.revision))throw new Error(useProject.getState().error||'Scene update failed.');
        opened.current={id:project.id,revision:useProject.getState().project!.revision};setBaseline(JSON.stringify(draft));setSavedNotice('Scene updated. Existing timeline instances now use the new model.');
      }else{
        const before=new Set(project.assets.map(a=>a.id));
        if(!await createScene3D(name.trim(),draft,opened.current.id,opened.current.revision))throw new Error(useProject.getState().error||'Scene creation failed.');
        const created=useProject.getState().project?.assets.find(a=>a.kind==='scene3d'&&!before.has(a.id));
        if(!created?.scene3d)throw new Error('Scene creation returned no scene asset.');
        opened.current={id:project.id,revision:useProject.getState().project!.revision};setAssetId(created.id);setName(created.name);setBaseline(JSON.stringify(created.scene3d));setDraft(structuredClone(created.scene3d));setSavedNotice('Scene created. Append it to the timeline when ready.');
      }
    }catch(e){setError(String(e));}
  }
  async function insert(append:boolean){
    const state=useProject.getState();
    if(!assetId||!state.project||state.busy||dirty||!state.project.assets.some(a=>a.id===assetId&&a.scene3d))return;
    await state.edit({type:'addClip',assetId,start:append?timelineEnd(state.project.tracks):Math.round(state.frame)});
    const next=useProject.getState().project;if(next?.id===state.project.id)opened.current={id:next.id,revision:next.revision};
  }
  if(!project)return null;
  const aspect=project.settings.width/project.settings.height;
  const width=Math.min(320,Math.round(180*aspect)),height=Math.max(1,Math.round(width/aspect));
  const previewFrame=Math.max(0,Math.min(frame,draft.durationFrames-1));
  return <section className="scene-panel" aria-label="3D scene inspector">
    <header><h2>3D scene</h2><span className="kicker">LIVE LAYER</span></header>
    <p>Parametric 3D geometry lives inside the project. Edit object keyframes, then use the same source in any video track; no external media import required.</p>
    <label>Scene asset<select value={assetId??''} onChange={e=>load(e.target.value||null)}><option value="">New scene draft</option>{sceneAssets.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
    {assetId&&<button className="button secondary" disabled={busy} onClick={()=>load(assetId)}>Reload saved scene</button>}
    {selectedAsset&&selectedAsset.id!==assetId&&<button className="button secondary" disabled={busy} onClick={()=>load(selectedAsset.id)}>Edit selected scene</button>}
    {!assetId&&<label>Scene name<input value={name} maxLength={120} onChange={e=>setName(e.target.value)}/></label>}
    <NumberField label="Scene duration (frames)" value={draft.durationFrames} min={1} max={300} onChange={durationFrames=>{setDraft(s=>({...s,durationFrames}));setFrame(f=>Math.min(f,durationFrames-1));}}/>
    <div className="scene-draft-preview">{active&&<SceneCanvas scene={draft} frame={previewFrame} width={width} height={height} label="Draft 3D preview"/>}</div>
    <label>Scene source frame <strong>{previewFrame}</strong><input type="range" aria-label="Scene source frame" min={0} max={Math.max(0,draft.durationFrames-1)} step={1} value={previewFrame} onChange={e=>setFrame(Number(e.target.value))}/></label>
    <fieldset disabled={busy}><legend>Objects</legend>
      <label>Active object<select value={object?.id??''} onChange={e=>setObjectId(e.target.value)}>{draft.objects.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
      <div className="scene-actions"><button className="button secondary" disabled={draft.objects.length>=16} onClick={addObject}>Add object</button><button className="button secondary" disabled={!object||draft.objects.length<=1} onClick={()=>{setDraft(s=>({...s,objects:s.objects.filter(o=>o.id!==object?.id)}));setObjectId(null);}}>Remove object</button></div>
      {object&&pose&&<div className="scene-fields">
        <label>Object name<input value={object.name} maxLength={80} onChange={e=>patchObject(o=>({...o,name:e.target.value}))}/></label>
        <label>Primitive<select value={object.mesh} onChange={e=>patchObject(o=>({...o,mesh:e.target.value as SceneObject['mesh']}))}><option value="box">Box</option><option value="sphere">Sphere</option><option value="cone">Cone</option><option value="torus">Torus</option></select></label>
        <label>Object color<input type="color" value={object.color} onChange={e=>patchObject(o=>({...o,color:e.target.value}))}/></label>
        <p>{key?`Editing keyframe ${key.frame}.`:'Editing base transform (frame zero). Add a key at the source frame for animation.'}</p>
        <VectorFields label="Position" value={pose.position} min={-100} max={100} onChange={v=>patchPose('position',v)}/>
        <VectorFields label="Rotation (degrees)" value={pose.rotation} min={-3600} max={3600} step={1} onChange={v=>patchPose('rotation',v)}/>
        <VectorFields label="Scale" value={pose.scale} min={.01} max={100} onChange={v=>patchPose('scale',v)}/>
        <div className="scene-actions"><button className="button secondary" disabled={!!key||object.keyframes.length>=64} onClick={addKey}>Add key at source frame</button><button className="button secondary" disabled={!key} onClick={()=>patchObject(o=>({...o,keyframes:o.keyframes.filter(k=>k.frame!==frame)}))}>Remove current key</button></div>
        {object.keyframes.length>0&&<label>Jump to keyframe<select value={key?.frame??''} onChange={e=>{if(e.target.value!=='')setFrame(Number(e.target.value));}}><option value="">Between keys</option>{object.keyframes.map(k=><option value={k.frame} key={k.frame}>{k.frame}</option>)}</select></label>}
      </div>}
    </fieldset>
    <fieldset disabled={busy}><legend>Camera</legend>
      <VectorFields label="Camera position" value={draft.camera.position} min={-100} max={100} onChange={position=>setDraft(s=>({...s,camera:{...s.camera,position}}))}/>
      <VectorFields label="Camera target" value={draft.camera.target} min={-100} max={100} onChange={target=>setDraft(s=>({...s,camera:{...s.camera,target}}))}/>
      <NumberField label="Camera vertical FOV" value={draft.camera.fov} min={10} max={120} onChange={fov=>setDraft(s=>({...s,camera:{...s.camera,fov}}))}/>
    </fieldset>
    <fieldset disabled={busy}><legend>Light & background</legend>
      <VectorFields label="Light position" value={draft.light.position} min={-100} max={100} onChange={position=>setDraft(s=>({...s,light:{...s.light,position}}))}/>
      <label>Light color<input type="color" value={draft.light.color} onChange={e=>setDraft(s=>({...s,light:{...s.light,color:e.target.value}}))}/></label>
      <NumberField label="Light intensity" value={draft.light.intensity} min={0} max={10} step={.1} onChange={intensity=>setDraft(s=>({...s,light:{...s.light,intensity}}))}/>
      <label className="scene-check"><input type="checkbox" checked={draft.background===null} onChange={e=>setDraft(s=>({...s,background:e.target.checked?null:'#202020'}))}/>Transparent background</label>
      {draft.background!==null&&<label>Background color<input type="color" value={draft.background} onChange={e=>setDraft(s=>({...s,background:e.target.value}))}/></label>}
    </fieldset>
    {!valid&&<p className="scene-error" role="alert">Scene draft has invalid settings. Check the camera, transforms, duration and keyframes before saving.</p>}
    {error&&<p className="scene-error" role="alert">{error}</p>}{savedNotice&&<p role="status">{savedNotice}</p>}
    <div className="scene-actions"><button className="button primary" disabled={busy||!valid||(!assetId&&!name.trim())||(!!assetId&&!dirty)} onClick={()=>void save()}>{assetId?'Update scene':'Create 3D scene'}</button><button className="button secondary" disabled={busy} onClick={()=>load(null)}>New scene</button></div>
    {assetId&&<div className="scene-actions"><button className="button secondary" disabled={busy||dirty} onClick={()=>void insert(true)}>Append scene to timeline</button><button className="button secondary" disabled={busy||dirty} onClick={()=>void insert(false)}>Place scene at playhead</button></div>}
  </section>;
}
