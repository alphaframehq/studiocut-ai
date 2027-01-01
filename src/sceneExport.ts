import { invoke } from '@tauri-apps/api/core';
import type { Project, Asset } from './project';
import { audible } from './timeline';
import { publishJob } from './jobRegistry';
import type { NativeExportJob } from './nativeExportObserver';

export type SceneExportSettings = {
  stemTrackId?: string;
  height: number; fps: number; aspect: string; fill: string; useProxy: boolean;
  container: string; encoder: string; trackGains: Record<string, number>;
  faceTracks: Record<string, {tSeconds:number; focusX:number; focusY:number}[]>;
};
type SceneFramePlan = {
  token: string; width: number; height: number; fps: number;
  assets: {assetId:string; frameCount:number}[];
};
const yieldUI = () => new Promise<void>(resolve => setTimeout(resolve, 0));

export function activeSceneAssets(project: Project): Asset[] {
  const ids = new Set(project.tracks.filter(t => t.kind === 'video' && audible(t,project.tracks))
    .flatMap(t => t.clips.map(c => c.assetId)));
  return project.assets.filter(a => a.kind === 'scene3d' && ids.has(a.id));
}

export function sceneDeliveryError(project:Project, settings: Pick<SceneExportSettings,'height'|'fps'|'aspect'|'fill'|'useProxy'>): string|null {
  const scenes = activeSceneAssets(project);
  if (!scenes.length) return null;
  const width = settings.aspect === 'square' ? settings.height : settings.aspect === 'vertical'
    ? Math.ceil((settings.height*9/16)/2)*2 : settings.height*16/9;
  if (settings.fps !== project.settings.fps || settings.height !== project.settings.height || width !== project.settings.width || settings.fill !== 'fit')
    return 'Dynamic 3D delivery currently requires the project canvas, fit and matching frame rate. Use Project canvas.';
  if (settings.useProxy)
    return 'Dynamic 3D delivery requires original media; turn off proxy export.';
  if (scenes.length > 4 || scenes.reduce((n,a)=>n+(a.scene3d?.durationFrames??0),0)>300 || width*settings.height>2_073_600)
    return 'This 3D delivery exceeds the current bounded scene budget (4 scenes, 300 total source frames, Full HD pixel count). Shorten the scenes or export a smaller section.';
  const ids = new Set(scenes.map(a=>a.id));
  if (project.tracks.filter(t=>t.kind==='video'&&audible(t,project.tracks)).some(t=>t.clips.some(c=>ids.has(c.assetId)&&(c.effects?.finishing?.speed??1)!==1)))
    return 'Dynamic 3D delivery currently requires 1× scene playback.';
  return null;
}

/**
 * Stages one real frame at a time using the same renderer as the program
 * monitor. Native ack provides backpressure; every frame is written to a
 * bounded private cache, not accumulated in JS memory. A native-owned token
 * is transferred once to export_start, never inserted as imported media.
 */
export async function startSceneAwareExport(
  project: Project,
  output: string,
  settings: SceneExportSettings,
): Promise<NativeExportJob> {
  if(settings.stemTrackId){
    const {stemTrackId,...wav}=settings;
    return invoke<NativeExportJob>('export_start',{projectId:project.id,revision:project.revision,output,settings:wav,stemTrackId});
  }
  const scenes=activeSceneAssets(project);
  const params={projectId:project.id,revision:project.revision,output,settings};
  if (!scenes.length) return invoke<NativeExportJob>('export_start',params);
  const issue=sceneDeliveryError(project,settings);
  if(issue)throw new Error(issue);
  const id=`scene-prep:${crypto.randomUUID()}`;
  let token:string|undefined;
  let accepted=0;
  let handoff=false;
  let total=scenes.reduce((n,a)=>n+(a.scene3d?.durationFrames??0),0);
  const stop=new AbortController();
  const cancel=()=>{if(handoff)return;stop.abort();report('running','Stop requested; waiting for the current frame acknowledgement.');};
  function report(status:'running'|'succeeded'|'failed'|'cancelled',detail:string) {
    publishJob({id,projectId:project.id,label:'3D render preparation',mutatesProject:true,status,detail,
      progress:total>0?accepted/total:undefined,cancel:status==='running'&&!stop.signal.aborted&&!handoff?cancel:undefined});
  }
  const check=()=>{
    if(stop.signal.aborted)throw new DOMException('3D preparation cancelled','AbortError');
  };
  report('running','Allocating a private, revision-bound frame stream.');
  try {
    const plan=await invoke<SceneFramePlan>('scene_export_begin',{projectId:project.id,revision:project.revision,settings});
    token=plan.token;
    if (!token || plan.width!==project.settings.width || plan.height!==project.settings.height || plan.fps!==project.settings.fps || !Array.isArray(plan.assets) || plan.assets.length!==scenes.length)
      throw new Error('Native scene frame plan does not match this edit.');
    const requested=new Set<string>();
    for(const item of plan.assets){
      const asset=scenes.find(a=>a.id===item.assetId);
      if(!asset?.scene3d||requested.has(item.assetId)||item.frameCount!==asset.scene3d.durationFrames)
        throw new Error('Native scene frame plan has an unexpected source.');
      requested.add(item.assetId);
    }
    check();
    const {SceneRenderer}=await import('./sceneRenderer');
    for (const item of plan.assets) {
      const asset=scenes.find(a=>a.id===item.assetId)!;
      // One canvas and one active asset at any time.
      const renderer=new SceneRenderer(asset.scene3d!);
      try{
        for(let frame=0;frame<item.frameCount;frame++){
          check();
          const pngBase64=renderer.renderFramePng(frame,plan.width,plan.height);
          await invoke('scene_export_frame',{projectId:project.id,revision:project.revision,token,assetId:item.assetId,frame,pngBase64});
          accepted++;
          if(!stop.signal.aborted)report('running',`Acknowledged source frame ${accepted}/${total} · ${asset.name}`);
          await yieldUI();
        }
      } finally {renderer.dispose();}
    }
    check();
    handoff=true;
    report('running','All source frames acknowledged; transferring ownership to native export. Cancellation moves to the native Video export job.');
    const job=await invoke<NativeExportJob>('export_start',{...params,sceneToken:token});
    token=undefined;
    report('succeeded','Frame stream accepted by native renderer; monitor the Video export job.');
    return job;
  } catch(error){
    if(token){
      try{await invoke('scene_export_discard',{token});}
      catch(cleanup){
        // A rejected frame or failed native take consumes and drops the lease.
        // An explicit native 'unknown or consumed' response confirms no current
        // lease is owned by this token; transport failures remain visible.
        if(!String(cleanup).includes('Unknown or consumed scene frame session')){
          report('failed',`3D preparation stopped; cache cleanup could not be confirmed: ${String(cleanup)}`);
          throw new Error(`${String(error)}; frame cache cleanup: ${String(cleanup)}`);
        }
      }
    }
    report(stop.signal.aborted?'cancelled':'failed',String(error));
    throw error;
  }
}
