import { create } from 'zustand';
import { useProject } from './store';
import { publishJob, removeJob } from './jobRegistry';
import { registerNativeExport, useNativeExportJob } from './nativeExportObserver';
import { startSceneAwareExport, type SceneExportSettings } from './sceneExport';
import type { Project } from './project';

type Item = {
  id: string;
  output: string;
  projectId: string;
  revision: number;
  session: number;
  settings: SceneExportSettings;
};
type Queue = { items: Item[]; running: boolean; message: string };
export const useDeliveryQueue = create<Queue>(() => ({ items: [], running: false, message: '' }));
const matches = (item: Item) => {
  const { project, session } = useProject.getState();
  return session === item.session && project?.id === item.projectId && project.revision === item.revision;
};
function pendingJob(item: Item) {
  publishJob({
    id: item.id,
    projectId: item.projectId,
    label: 'Queued delivery',
    status: 'queued',
    detail: item.output + ' · revision ' + item.revision,
    cancel: () => dropDelivery(item.id),
  });
}
export function dropDelivery(id: string) {
  useDeliveryQueue.setState((s) => ({ items: s.items.filter((item) => item.id !== id) }));
  removeJob(id);
}
function halt(message: string) {
  const pending = useDeliveryQueue.getState().items;
  useDeliveryQueue.setState({ items: [], running: false, message });
  for (const item of pending)
    publishJob({
      id: item.id,
      projectId: item.projectId,
      label: 'Queued delivery',
      status: 'cancelled',
      detail: item.output + ' · ' + message,
    });
}
export function addDelivery(project: Project, output: string, settings: SceneExportSettings) {
  const queue = useDeliveryQueue.getState();
  if (queue.running || queue.items.length >= 8)
    throw new Error('Wait for this batch to finish or remove an output. Maximum eight outputs.');
  if (!output.trim() || !output.toLowerCase().endsWith('.' + settings.container))
    throw new Error('Select a matching output file first.');
  if (queue.items.some((i) => i.output.toLowerCase() === output.toLowerCase()))
    throw new Error('Choose a different path for each output.');
  const item: Item = {
    id: 'delivery:' + crypto.randomUUID(),
    projectId: project.id,
    revision: project.revision,
    session: useProject.getState().session,
    output,
    settings: structuredClone(settings),
  };
  if (!matches(item)) throw new Error('Refresh settings for the current revision.');
  useDeliveryQueue.setState({ items: [...queue.items, item], message: '' });
  pendingJob(item);
}

// One native export at a time. Only the terminal event of the returned native
// job may release the next output. Connection loss leaves the queue paused.
function completion(id: string) {
  return new Promise<void>((resolve, reject) => {
    const inspect = () => {
      const { job } = useNativeExportJob.getState();
      if (job?.id === id && ['probing', 'rendering', 'validating'].includes(job.state)) return;
      unsubscribe();
      if (job?.id === id && job.state === 'completed') resolve();
      else reject(new Error(job?.id === id ? job.error || job.state : 'Renderer lost the active job.'));
    };
    const unsubscribe = useNativeExportJob.subscribe(inspect);
    inspect();
  });
}
export async function startBatch() {
  const queue = useDeliveryQueue.getState();
  const { job } = useNativeExportJob.getState();
  if (
    queue.running ||
    !queue.items.length ||
    (job && ['probing', 'rendering', 'validating'].includes(job.state))
  )
    return;
  useDeliveryQueue.setState({ running: true, message: 'Starting delivery queue…' });
  let completed = 0;
  try {
    while (useDeliveryQueue.getState().items.length) {
      const item = useDeliveryQueue.getState().items[0];
      const { project, busy, recovery } = useProject.getState();
      if (!project || busy || recovery || !matches(item))
        throw new Error('Project changed or busy. Recheck output settings.');
      dropDelivery(item.id);
      useDeliveryQueue.setState({ message: 'Preparing ' + item.output });
      const snapshot = await startSceneAwareExport(project, item.output, item.settings);
      registerNativeExport(snapshot, item.projectId);
      useDeliveryQueue.setState({ message: 'Rendering ' + item.output });
      await completion(snapshot.id);
      completed++;
    }
    useDeliveryQueue.setState({ running: false, message: completed + ' queued outputs completed.' });
  } catch (e) {
    halt('Queue stopped after ' + completed + ' completed outputs. ' + String(e));
  }
}
useProject.subscribe((state, prev) => {
  if (state.project === prev.project && state.session === prev.session) return;
  const { items, running } = useDeliveryQueue.getState();
  if (items.some((i) => !matches(i))) {
    if (!running) halt('Pending outputs cleared because the project changed.');
    else {
      for (const item of items) dropDelivery(item.id);
      useDeliveryQueue.setState({
        message: 'Project changed. Remaining outputs removed. The active render uses its original snapshot.',
      });
    }
  }
});
