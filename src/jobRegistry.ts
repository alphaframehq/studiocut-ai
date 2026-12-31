import { create } from 'zustand';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type JobUpdate = {
  /** Stable, producer-namespaced actual run ID. */
  id: string;
  /** null when an existing process does not expose its project identity. */
  projectId: string | null;
  label: string;
  /** Defaults to true. Only proven immutable snapshot jobs may continue across project replacement. */
  mutatesProject?: boolean;
  status: JobStatus;
  detail?: string;
  /** 0 to 1; omit when the producer has no measured progress. */
  progress?: number;
  cancel?: () => void | Promise<void>;
  /** If the producer provides an actual event timestamp, preserve it. */
  updatedAt?: number;
};
export type JobRecord = Omit<JobUpdate, 'updatedAt'> & { updatedAt: number };
export const activeJob = (job: JobRecord) => job.status === 'queued' || job.status === 'running';
export const useJobs = create<{ records: Record<string, JobRecord> }>(() => ({ records: {} }));
const HISTORY_LIMIT = 40;
export function publishJob(update: JobUpdate) {
  const previous = useJobs.getState().records[update.id];
  const progress = typeof update.progress === 'number' && Number.isFinite(update.progress) && update.progress >= 0 && update.progress <= 1 ? update.progress : undefined;
  const cancel = update.status === 'running' || update.status === 'queued' ? update.cancel : undefined;
  const unchanged = previous && previous.projectId === update.projectId && previous.label === update.label && previous.mutatesProject === update.mutatesProject && previous.status === update.status && previous.detail === update.detail && previous.progress === progress;
  const updatedAt = update.updatedAt ?? (unchanged ? previous.updatedAt : Date.now());
  if (previous && unchanged && previous.cancel === cancel && previous.updatedAt === updatedAt) return;
  const entry: JobRecord = {...update, progress, cancel, updatedAt};
  useJobs.setState(({records}) => {
    const next = {...records,[entry.id]:entry};
    const historic = Object.values(next).filter(job => !activeJob(job)).sort((a,b)=>b.updatedAt-a.updatedAt);
    for (const old of historic.slice(HISTORY_LIMIT)) delete next[old.id];
    return {records:next};
  });
}
/** Remove only a producer's own entry; do not represent removal as cancellation. */
export function removeJob(id: string) {
  useJobs.setState(({records}) => { const next={...records}; delete next[id]; return {records:next}; });
}

/** Unassigned jobs are conservatively relevant to whichever project is being replaced. */
export function projectReplacementJobs(projectId: string) {
  const relevant = Object.values(useJobs.getState().records).filter(job => activeJob(job) && (job.projectId === null || job.projectId === projectId));
  return { mutable: relevant.filter(job => job.mutatesProject !== false), immutable: relevant.filter(job => job.mutatesProject === false) };
}
