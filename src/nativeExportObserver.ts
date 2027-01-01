import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { publishJob, type JobStatus } from './jobRegistry';

export type NativeExportJob = {
  version: 1; id: string; sequence: number; timestamp: number; state: string;
  progress: number; encoder: string | null; disclosure: string; output: string; error: string | null;
};
type ProgressBatch = { version:number; messageType:string; reset:boolean; events:NativeExportJob[] };
const active = (job: NativeExportJob | null) => !!job && ['probing','rendering','validating'].includes(job.state);
export const useNativeExportJob = create<{job:NativeExportJob|null; projectId:string|null; connectionError:string; cancellationRequested:string|null}>(()=>({job:null,projectId:null,connectionError:'',cancellationRequested:null}));
const owners = new Map<string,string>();
let subscribers=0, timer: ReturnType<typeof setTimeout>|undefined, inFlight=false, generation=0, failures=0;
const registryId = (id:string) => `export:${id}`;
function status(job:NativeExportJob):JobStatus {
  if (active(job)) return 'running';
  if (job.state === 'completed') return 'succeeded';
  if (job.state === 'cancelled') return 'cancelled';
  if (job.state === 'failed') return 'failed';
  return 'unknown';
}
function report(job:NativeExportJob) {
  const requested=useNativeExportJob.getState().cancellationRequested===job.id;
  publishJob({id:registryId(job.id),projectId:owners.get(job.id)??null,label:job.output?.toLowerCase().endsWith('.wav')?'Audio stem':'Video export',mutatesProject:false,status:status(job),progress:job.progress,
    detail:[job.state,job.output,job.error||job.disclosure,requested&&active(job)?'Cancellation requested; waiting for renderer.':''].filter(Boolean).join(' · '),
    updatedAt:job.timestamp,cancel:active(job)&&!requested?()=>cancelNativeExport(job.id):undefined});
}
function observe(job: NativeExportJob, replacementAllowed: boolean) {
  if (job.version!==1 || typeof job.id!=='string' || !Number.isSafeInteger(job.sequence) || !Number.isFinite(job.timestamp)) throw new Error('Unsupported export progress event.');
  const state=useNativeExportJob.getState();
  if(state.job?.id===job.id && state.job.sequence>=job.sequence) return;
  if(state.job && state.job.id!==job.id){
    if(!replacementAllowed) return;
    // The native manager retains only its newest job. If a prior active state was missed,
    // do not invent a completion or keep a cancelled control for a non-retained job.
    if(active(state.job)) publishJob({id:registryId(state.job.id),projectId:state.projectId,label:'Video export',mutatesProject:false,status:'unknown',detail:'A newer export replaced the retained status; final outcome unavailable.'});
  }
  useNativeExportJob.setState({job,projectId:owners.get(job.id)??null,cancellationRequested:active(job)&&state.cancellationRequested===job.id?job.id:null,connectionError:''});
  report(job);
}
/** Register only the actual snapshot returned by export_start; no new job is created here. */
export function registerNativeExport(job: NativeExportJob, projectId:string) {
  if (!job || typeof job.id!=='string') throw new Error('Export did not return a job snapshot.');
  owners.set(job.id,projectId);
  if (owners.size>80) owners.delete(owners.keys().next().value!);
  // Prevent earlier in-flight read from replacing this newly returned snapshot.
  generation++;
  observe(job,true);
  const current=useNativeExportJob.getState().job;
  if(current?.id===job.id) {useNativeExportJob.setState({projectId}); report(current);}
  schedule(0);
}
export async function cancelNativeExport(id:string) {
  const state=useNativeExportJob.getState();
  if(state.job?.id!==id||!active(state.job)||state.cancellationRequested===id) return;
  useNativeExportJob.setState({cancellationRequested:id}); report(state.job!);
  try {
    const snapshot=await invoke<NativeExportJob>('export_cancel',{id});
    if(snapshot?.id===id)observe(snapshot,false);
    schedule(0);
  } catch(e) {
    if(useNativeExportJob.getState().job?.id===id){useNativeExportJob.setState({cancellationRequested:null});report(useNativeExportJob.getState().job!);}
    throw e;
  }
}
function schedule(delay: number) {
  if(timer!==undefined)clearTimeout(timer);
  timer=undefined;
  if(subscribers>0&&!inFlight) timer=setTimeout(()=>{timer=undefined;void poll();},delay);
}
async function poll(){
  if(inFlight||!subscribers)return;
  inFlight=true;
  const cursor=useNativeExportJob.getState().job;
  const epoch=generation;
  try {
    const batch=await invoke<ProgressBatch|null>('export_progress',{id:cursor?.id??null,after:cursor?.sequence??null});
    if(subscribers&&epoch===generation){
      if(batch){
        if(batch.version!==1||batch.messageType!=='export.progress'||!Array.isArray(batch.events))throw new Error('Unsupported export progress protocol.');
        for(const item of batch.events)observe(item,batch.reset);
      }
      useNativeExportJob.setState({connectionError:''});failures=0;
    }
  } catch(e) {
    if(subscribers&&epoch===generation){failure(e);}
  } finally {
    inFlight=false;
    schedule(epoch!==generation?0:failures?Math.min(10000,500*2**Math.min(failures,5)):active(useNativeExportJob.getState().job)?400:2000);
  }
}
function failure(error:unknown){
  failures++;
  useNativeExportJob.setState({connectionError:`Export progress disconnected; retrying: ${String(error)}`});
}
/** Single process-wide read loop. StrictMode cleanup and re-mount cannot overlap requests. */
export function subscribeNativeExportObserver(){
  subscribers++;schedule(0);
  return ()=>{subscribers=Math.max(0,subscribers-1);if(!subscribers&&timer!==undefined){clearTimeout(timer);timer=undefined;}};
}
