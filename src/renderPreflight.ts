import type { Project } from './project';
import { audible, timelineEnd } from './timeline';

// Mirror the authoritative Rust render/segments.rs preflight. The guard
// remains 128 per compiled graph; ordinary hard cuts target smaller batches.
export const MAX_ACTIVE_RENDER_CLIPS = 128;
const TARGET = 32;
// Playback changes the playhead, not the immutable project revision. Reuse
// the potentially expensive long-form partition across those frame updates.
const preflightCache = new WeakMap<Project,{revision:number,byFps:Map<number,ReturnType<typeof computePreflight>>}>();
export function renderPreflight(project: Project, outputFps = project.settings.fps) {
  let cached=preflightCache.get(project);
  if(!cached||cached.revision!==project.revision) {
    cached={revision:project.revision,byFps:new Map()};
    preflightCache.set(project,cached);
  }
  const existing=cached.byFps.get(outputFps);
  if(existing) return existing;
  const next=computePreflight(project,outputFps);
  cached.byFps.set(outputFps,next);
  return next;
}
function computePreflight(project: Project, outputFps: number) {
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
  const intervals = tracks.flatMap(t => t.clips.map(c => {
    const f = c.effects?.finishing;
    const bed = t.kind === 'audio' && (!f || (f.speed === 1 && !f.denoise && !f.level && !f.autoDuck));
    return {start:c.start,end:c.start+c.duration,media:t.kind!=='caption',bed,id:c.id};
  }));
  const captions=intervals.some(i=>!i.media);
  const aligned=(frame:number)=>!captions||(frame*100)%outputFps===0;
  const safe=(frame:number)=>!intervals.some(i=>!i.bed&&i.start<frame&&frame<i.end);
  const end=timelineEnd(project.tracks);
  const candidates=new Set<number>([end]);
  for (const edge of intervals.flatMap(i=>[i.start,i.end])) {
    let left=edge,right=edge;
    while (!aligned(left)&&left>Math.max(0,edge-outputFps)) left--;
    while (!aligned(right)&&right<Math.min(end,edge+outputFps)) right++;
    for (const frame of [left,right]) if (frame>0&&frame<end&&aligned(frame)&&safe(frame)) candidates.add(frame);
  }
  const sorted=[...candidates].sort((a,b)=>a-b);
  const ranges:{start:number,end:number}[]=[];
  let start=0;
  while (start<end) {
    let preferred:number|undefined,fallback:number|undefined;
    for(const boundary of sorted.filter(p=>p>start)) {
      const count=intervals.filter(i=>i.media&&i.start<boundary&&i.end>start).length;
      if(count>MAX_ACTIVE_RENDER_CLIPS) break;
      fallback??=boundary;
      if(count<=TARGET) preferred=boundary;
      else if(preferred!==undefined) break;
    }
    const boundary=preferred??fallback;
    if(boundary===undefined) return {...result,error:'Long-form export found more than 128 enabled media entries without a safe cut between them. Split overlapping picture, caption or stateful audio clips. No effects were dropped.'};
    ranges.push({start,end:boundary});start=boundary;
  }
  const beds=intervals.filter(i=>i.bed&&ranges.filter(r=>i.start<r.end&&i.end>r.start).length>1).length;
  if(beds>32) return {...result,error:'Long-form export supports at most 32 independent continuous audio beds; consolidate your bed tracks first.'};
  return {...result, segments:ranges.length, warning:`Long-form delivery: ${ranges.length} bounded lossless ranges, assembled into one master.${beds ? ` ${beds} continuous audio bed clip${beds===1?'':'s'} rendered once for uninterrupted sound.`:''} Keep substantial free disk space for temporary render files. Automatic sidechain ducking and frame-rate conversion are unavailable for this path.`};
}
