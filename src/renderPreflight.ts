import type { Project } from './project';
import { audible, timelineEnd } from './timeline';

// Mirror the authoritative Rust render/segments.rs preflight. The guard
// remains 128 per compiled graph; ordinary hard cuts target smaller batches.
export const MAX_ACTIVE_RENDER_CLIPS = 128;
const TARGET = 32;
export function renderPreflight(project: Project, outputFps = project.settings.fps) {
  const tracks = project.tracks.filter(t => audible(t, project.tracks));
  const videoClips = tracks.filter(t => t.kind === 'video').reduce((n, t) => n + t.clips.length, 0);
  const audioClips = tracks.filter(t => t.kind === 'audio').reduce((n, t) => n + t.clips.length, 0);
  const activeMediaClips = videoClips + audioClips;
  const result = { videoClips, audioClips, activeMediaClips, limit: MAX_ACTIVE_RENDER_CLIPS,
    durationSeconds: timelineEnd(project.tracks) / project.settings.fps,
    segments: 1, error: null as string | null,
    warning: !videoClips && audioClips ? 'Audio-only export produces video with a black picture.' : null,
  };
  if (activeMediaClips <= MAX_ACTIVE_RENDER_CLIPS) return result;
  if (outputFps !== project.settings.fps)
    return {...result, error: 'Long-form export requires the project frame rate; convert the finished master separately.'};
  if (tracks.some(t => t.kind === 'audio' && t.clips.some(c => c.effects?.finishing?.autoDuck)))
    return {...result, error: 'Long-form export cannot preserve continuous automatic sidechain ducking yet. Use explicit clip gain automation or export shorter sections.'};
  const intervals = tracks.flatMap(t => t.clips.map(c => ({start:c.start, end:c.start+c.duration, weight: t.kind === 'caption' ? 0 : 1})))
    .sort((a,b)=>a.start-b.start || a.end-b.end || a.weight-b.weight);
  const captions = intervals.some(i=>i.weight===0);
  const blocks: {end:number, weight:number}[] = [];
  for (const clip of intervals) {
    const last = blocks.at(-1);
    let boundary = clip.start;
    if (last && captions) {
      while (boundary >= last.end && (boundary*100)%outputFps!==0) boundary--;
    }
    if (!last || boundary >= last.end) blocks.push({end:clip.end,weight:clip.weight});
    else { last.end=Math.max(last.end,clip.end); last.weight+=clip.weight; }
  }
  let count=0;
  for (const block of blocks) {
    if (block.weight > MAX_ACTIVE_RENDER_CLIPS)
      return {...result,error:'Long-form export found more than 128 enabled media entries without a safe cut between them. Split long overlapping clips or use shorter independent scenes. No effects were dropped.'};
    if (count>0 && block.weight>0 && count+block.weight>TARGET) {result.segments++;count=0;}
    count+=block.weight;
  }
  return {...result, warning:`Long-form delivery: ${result.segments} bounded lossless ranges, assembled into one master. Keep substantial free disk space for temporary render files. Automatic sidechain ducking and frame-rate conversion are unavailable for this path.`};
}
