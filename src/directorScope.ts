import type { Project } from './project';
import { compileEdl, type Edl } from './edl';

export type ContextScope =
  | { kind: 'project' }
  | { kind: 'clip'; clipId: string }
  | { kind: 'bin'; bin: string }
  | { kind: 'scene'; startFrame: number; endFrame: number };
export const wholeProject: ContextScope = { kind: 'project' };

// A scope is a view over the existing project, never a second editable project.
// Retain original UUIDs and clip positions. Linked halves are admitted together.
export function scopedProject(project: Project, scope: ContextScope): Project {
  if (scope.kind === 'project') return project;
  const clips = project.tracks.flatMap(t => t.clips);
  const selected = new Set<string>();
  const assets = new Set<string>();
  switch (scope.kind) {
    case 'clip': {
      const clip = clips.find(c => c.id === scope.clipId);
      if (!clip) throw new Error('Choose an existing timeline clip for this scope.');
      selected.add(clip.id);
      if (clip.linkId) for (const c of clips) if (c.linkId === clip.linkId) selected.add(c.id);
      break;
    }
    case 'bin':
      for (const asset of project.assets) if (asset.bin === scope.bin) assets.add(asset.id);
      if (!assets.size) throw new Error('Choose a non-empty media bin for this scope.');
      for (const clip of clips) if (assets.has(clip.assetId)) selected.add(clip.id);
      break;
    case 'scene':
      if (!Number.isSafeInteger(scope.startFrame) || !Number.isSafeInteger(scope.endFrame) ||
          scope.startFrame < 0 || scope.endFrame <= scope.startFrame ||
          scope.endFrame > 21600 * project.settings.fps)
        throw new Error('Scene range needs valid start and end frames.');
      for (const clip of clips)
        if (clip.start >= scope.startFrame && clip.start + clip.duration <= scope.endFrame) selected.add(clip.id);
      if (!selected.size) throw new Error('No complete clips inside this scene range. Adjust its boundaries.');
      break;
  }
  for (const clip of clips) if (selected.has(clip.id)) assets.add(clip.assetId);
  if (selected.size > 200 || assets.size > 100) throw new Error('Scope exceeds 100 assets or 200 clips. Choose a smaller scene or clip.');
  return { ...project, assets: project.assets.filter(a => assets.has(a.id)),
    tracks: project.tracks.map(t => ({ ...t, clips: t.clips.filter(c => selected.has(c.id)) })) };
}
export function scopeLabel(scope: ContextScope): string {
  switch (scope.kind) {
    case 'project': return 'Whole project (bounded catalog)';
    case 'clip': return 'One clip and its linked sound/picture';
    case 'bin': return scope.bin ? 'Media bin: ' + scope.bin : 'Unsorted media bin';
    case 'scene': return 'Scene frames ' + scope.startFrame + '–' + scope.endFrame;
  }
}

// Semantically mirrors Rust context_scoped; no endpoint, credential, filename path,
// or raw media bytes can enter the catalog. The native builder independently checks.
export function outboundCatalog(project: Project, scope: ContextScope) {
  const scoped = scopedProject(project, scope);
  const limited = scope.kind !== 'project';
  let remaining = 200, textRemaining = 8000;
  const assets = scoped.assets.slice(0,100).map(a => ({
    id:a.id, name:Array.from(a.name).slice(0,120).join(''), kind:a.kind,
    frames:a.scene3d?.durationFrames ?? (a.duration === null ? null : Math.floor(a.duration * project.settings.fps)),
    ...(a.scene3d ? {scene3d:a.scene3d} : {}),
    audio:a.audioStream !== null, video:a.videoStream !== null,
  }));
  const tracks = scoped.tracks.filter(t => !limited || t.clips.length).map(t => {
    const clips = t.clips.slice(0,remaining).map(c => {
      const transcript = [];
      for (const w of c.caption?.words ?? []) {
        if (limited && (w.start < c.sourceIn || w.end > c.sourceIn + c.duration)) continue;
        const chars = Array.from(w.text).slice(0,textRemaining);
        textRemaining -= chars.length;
        if (chars.length) transcript.push({ text:chars.join(''), start:w.start, end:w.end });
      }
      return { id:c.id, assetId:c.assetId, linkId:c.linkId, start:c.start, sourceIn:c.sourceIn,
        duration:c.duration, transcript };
    });
    remaining -= clips.length;
    return { id:t.id, kind:t.kind, locked:t.locked, clips };
  });
  const data = { projectId:project.id, revision:project.revision, fps:project.settings.fps, assets, tracks,
    ...(limited ? {scope} : {}) };
  const bytes = new TextEncoder().encode(JSON.stringify(data)).length;
  if (bytes > 96000) throw new Error('Context exceeds 96 KB; select a smaller scene or clip.');
  return { data, bytes, omittedAssets:project.assets.length-assets.length,
    omittedClips:project.tracks.reduce((n,t)=>n+t.clips.length,0)-(200-remaining) };
}


/** Native/TS parity: updating a procedural source changes every timeline reference,
 * even if the clip objects themselves are unchanged. */
export function validateScopedProposal(project:Project,scoped:Project,edl:Edl) {
  if(edl.operations.some(op=>op.type==='ripple'))throw new Error('Scoped draft would ripple the full timeline.');
  const allowed=new Set(scoped.tracks.flatMap(t=>t.clips.map(c=>c.id)));
  for(const op of edl.operations)if(op.type==='sceneUpdate'&&project.tracks.flatMap(t=>t.clips)
    .some(c=>c.assetId===op.assetId&&!allowed.has(c.id)))throw new Error('Scene update affects a reference outside the selected scope; choose whole project or include every reference.');
  compileEdl(scoped,edl);
  const next=compileEdl(project,edl);
  for(const track of project.tracks) {
    const after=next.tracks.find(t=>t.id===track.id);
    if(!after)throw new Error('Scoped draft removed a track.');
    for(const clip of track.clips)if(!allowed.has(clip.id)&&!after.clips.some(c=>JSON.stringify(c)===JSON.stringify(clip)))throw new Error('Scoped edit would change footage outside the selected scope.');
  }
  return next;
}
