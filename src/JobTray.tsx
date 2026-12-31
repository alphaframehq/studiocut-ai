import { useEffect, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { activeJob, useJobs, type JobRecord } from './jobRegistry';
import { subscribeNativeExportObserver, useNativeExportJob } from './nativeExportObserver';
import { native, useProject } from './store';

/** Persistent app-header view over real jobs. It never creates a job or infers completion. */
export function JobTray(){
  const records=useJobs(s=>s.records);
  const connectionError=useNativeExportJob(s=>s.connectionError);
  const projectId=useProject(s=>s.project?.id);
  const jobs=Object.values(records).sort((a,b)=>Number(activeJob(b))-Number(activeJob(a))||b.updatedAt-a.updatedAt);
  const running=jobs.filter(activeJob).length;
  const dialog=useRef<HTMLDialogElement>(null);
  const [pending,setPending]=useState<Set<string>>(new Set());
  const [error,setError]=useState('');
  useEffect(()=>native?subscribeNativeExportObserver():undefined,[]);
  async function cancel(job:JobRecord){
    const latest=useJobs.getState().records[job.id];
    if(!latest?.cancel||!activeJob(latest)||pending.has(job.id))return;
    if(!window.confirm(`Request cancellation of ${latest.label}?`))return;
    setPending(prev=>new Set(prev).add(job.id));setError('');
    try{await latest.cancel();}catch(e){setError(String(e));}finally{setPending(prev=>{const next=new Set(prev);next.delete(job.id);return next;});}
  }
  return <>
    <button className="button secondary job-trigger" aria-label={`Jobs, ${running} active`} onClick={()=>{setError('');dialog.current?.showModal();}}><Activity size={15}/> Jobs <span>{running}</span></button>
    <dialog ref={dialog} className="job-tray" aria-label="Job tray">
      <header><div><span className="kicker">STUDIO ACTIVITY</span><h2>Jobs &amp; operations</h2></div><button className="button secondary" onClick={()=>dialog.current?.close()}>Close jobs</button></header>
      <p>{running} active · Recent observed runs in this app session. No job is started from this tray.</p>
      {connectionError && <p className="source-warning" role="status">{connectionError}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {!jobs.length ? <p>No observed jobs yet. Start an export or a supported crew operation to see its real status here.</p> : <ul className="job-list">{jobs.map(job=><li key={job.id}>
        <div className="job-heading"><strong>{job.label}</strong><span data-job-status={job.status}>{job.status}</span></div>
        <small>{job.projectId===null?'Project not reported by native job':job.projectId===projectId?'Current project':'Another project'} · {new Date(job.updatedAt).toLocaleTimeString()}</small>
        {job.detail && <p>{job.detail}</p>}
        {job.progress!==undefined && <label>Measured progress · {Math.round(job.progress*100)}%<progress aria-label={`${job.label} measured progress`} max={1} value={job.progress}/></label>}
        {activeJob(job)&&job.cancel&&<button className="button secondary" disabled={pending.has(job.id)} onClick={()=>void cancel(job)}>{pending.has(job.id)?'Requesting stop…':`Cancel ${job.label}`}</button>}
      </li>)}</ul>}
    </dialog>
  </>;
}
