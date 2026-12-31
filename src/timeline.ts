import { validateProject, type Project, type RenderSettings, type Asset } from './project';

export type CaptionPreset = 'hormozi' | 'minimal' | 'documentary' | 'neon';
export type CaptionWord = { text: string; start: number; end: number };
export type ZoomKey = { frame: number; scale: number; x: number; y: number };
export type GainKey = { frame: number; gain: number };
export type Lut = 'identity' | 'warm' | 'cool';
export type Effects = { zoom: ZoomKey[]; lut: Lut | null; duck: GainKey[]; finishing?: import('./finishing').Finishing };
export type Clip = { id: string; assetId: string; linkId: string | null; start: number; sourceIn: number; duration: number; effects?: Effects; caption?: { preset: CaptionPreset; timing: 'word' | 'segment'; words: CaptionWord[] } };
export type Track = { id: string; name: string; kind: 'video' | 'audio' | 'caption'; muted: boolean; solo: boolean; locked: boolean; clips: Clip[] };
export type Edit =
  | { type: 'addTrack'; kind: Track['kind'] }
  | { type: 'addClip'; assetId: string; start: number; trackId?: string; mode?: 'place' | 'insert'; sourceIn?: number; duration?: number }
  | { type: 'reorderTrack'; trackId: string; direction: -1 | 1 }
  | { type: 'renameTrack'; trackId: string; name: string }
  | { type: 'move'; clipId: string; start: number }
  | { type: 'trim'; clipId: string; edge: 'in' | 'out'; frame: number }
  | { type: 'split'; clipId: string; frame: number }
  | { type: 'remove'; clipId: string }
  | { type: 'removeMany'; clipIds: string[] }
  | { type: 'moveMany'; clipIds: string[]; delta: number }
  | { type: 'toggle'; trackId: string; flag: 'muted' | 'solo' | 'locked' };
export const HISTORY_LIMIT = 50;
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function sourceOffset(clip: Clip, frames: number): number {
  const offset = frames * (clip.effects?.finishing?.speed ?? 1);
  if (!Number.isSafeInteger(offset)) throw new Error('Edit must land on a whole source frame at this speed.');
  return offset;
}
export const timelineEnd = (tracks: Track[]) => Math.max(0, ...tracks.flatMap(t => t.clips.map(c => c.start + c.duration)));
export const audible = (track: Track, tracks: Track[]) => !track.muted && (!tracks.some(t => t.kind === track.kind && t.solo) || track.solo);

/** Project-rate frame units: the native compiler converts these to source time. */
export function sourceFrameLimit(asset: Project['assets'][number], fps: number): number {
  return asset.scene3d?.durationFrames ?? (asset.kind === 'image' ? 21600 * fps : Math.floor((asset.duration ?? 0) * fps));
}
export function editTimeline(project: Project, edit: Edit): Project {
  const next = structuredClone(project);
  next.schemaVersion = project.schemaVersion >= 7 ? 7 : project.schemaVersion >= 6 ? 6 : project.schemaVersion >= 5 ? 5 : project.schemaVersion >= 4 ? 4 : 3;
  next.revision++;
  const tracks = next.tracks;
  const addTrack = (kind: Track['kind']) => {
    const track: Track = { id: newId(), name: `${kind === 'video' ? 'Video' : kind === 'audio' ? 'Audio' : 'Captions'} ${tracks.filter(t => t.kind === kind).length + 1}`, kind, muted: false, solo: false, locked: false, clips: [] };
    tracks.push(track);
    return track;
  };
  if (edit.type === 'addTrack') addTrack(edit.kind);
  else if (edit.type === 'reorderTrack' || edit.type === 'renameTrack') {
    const index = tracks.findIndex(t => t.id === edit.trackId);
    const track = tracks[index];
    if (!track || track.locked) throw new Error('Choose an unlocked track.');
    if (edit.type === 'renameTrack') {
      track.name = edit.name.trim();
    } else {
      const target = tracks.map((t, i) => ({t,i})).filter(({t,i}) => t.kind === track.kind && (edit.direction < 0 ? i < index : i > index));
      const other = (edit.direction < 0 ? target.at(-1) : target[0]);
      if (!other || other.t.locked) throw new Error('No unlocked adjacent track of this kind.');
      [tracks[index], tracks[other.i]] = [tracks[other.i], tracks[index]];
    }
  }
  else if (edit.type === 'toggle') {
    const track = tracks.find(t => t.id === edit.trackId);
    if (!track) throw new Error('Track not found.');
    if (track.locked && edit.flag !== 'locked') throw new Error('Unlock the track before editing.');
    track[edit.flag] = !track[edit.flag];
  } else if (edit.type === 'addClip') {
    const asset = next.assets.find(a => a.id === edit.assetId);
    if (!asset) throw new Error('Media not found.');
    const limit = sourceFrameLimit(asset, project.settings.fps);
    const sourceIn = edit.sourceIn ?? 0;
    const duration = edit.duration ?? (asset.kind === 'image' ? project.settings.fps * 5 : limit - sourceIn);
    if (!Number.isSafeInteger(sourceIn) || !Number.isSafeInteger(duration) || sourceIn < 0 || duration <= 0 || sourceIn + duration > limit || (asset.kind === 'image' && sourceIn !== 0)) {
      throw new Error('Invalid marked source range: choose an In before Out within the source bounds.');
    }
    if (edit.mode === 'insert') {
      // Boundary-only insertion is atomic across picture, sound and captions.
      // Refuse cuts through clips rather than silently split or detach material.
      // Markers are timeline-position annotations and are not part of this track edit.
      if (!Number.isInteger(edit.start) || edit.start < 0 || edit.start > timelineEnd(tracks)) throw new Error('Place the playhead within the timeline.');
      for (const track of tracks) {
        if (track.clips.some(c => c.start < edit.start && edit.start < c.start + c.duration)) throw new Error('Insert requires a clear boundary on every track. Split crossing clips first.');
        if (track.locked && track.clips.some(c => c.start >= edit.start)) throw new Error('Unlock downstream tracks before inserting.');
      }
      for (const track of tracks) for (const clip of track.clips) if (clip.start >= edit.start) clip.start += duration;
    }
    const kinds: Track['kind'][] = asset.kind === 'audio' ? ['audio'] : asset.audioStream === null ? ['video'] : ['video', 'audio'];
    const linkId = kinds.length === 2 ? newId() : null;
    for (const kind of kinds) {
      let track = edit.trackId && kind === kinds[0] ? tracks.find(t => t.id === edit.trackId) : undefined;
      if (edit.trackId && kind === kinds[0] && (!track || track.kind !== kind || track.locked)) throw new Error('Choose an unlocked matching track.');
      track ??= tracks.find(t => t.kind === kind && !t.locked && t.clips.every(c => edit.start + duration <= c.start || edit.start >= c.start + c.duration));
      track ??= addTrack(kind);
      track.clips.push({ id: newId(), assetId: asset.id, linkId, start: edit.start, sourceIn, duration });
    }
  } else if (edit.type === 'removeMany' || edit.type === 'moveMany') {
    const all = tracks.flatMap(track => track.clips.map(clip => ({track,clip})));
    const ids = new Set(edit.clipIds);
    if (!ids.size || [...ids].some(id => !all.some(({clip}) => clip.id === id))) throw new Error('Select existing clips first.');
    const links = new Set(all.filter(({clip}) => ids.has(clip.id) && clip.linkId).map(({clip}) => clip.linkId));
    const group = all.filter(({clip}) => ids.has(clip.id) || (clip.linkId && links.has(clip.linkId)));
    if (group.some(({track}) => track.locked)) throw new Error('Unlock every selected and linked track first.');
    if (edit.type === 'moveMany') {
      if (!Number.isSafeInteger(edit.delta) || edit.delta === 0) throw new Error('Enter a non-zero whole-frame offset.');
      for (const {clip} of group) clip.start += edit.delta;
    } else {
      const remove = new Set(group.map(({clip}) => clip.id));
      for (const track of tracks) track.clips = track.clips.filter(clip => !remove.has(clip.id));
    }
  } else {
    const selected = tracks.flatMap(t => t.clips).find(c => c.id === edit.clipId);
    if (!selected) throw new Error('Select a clip first.');
    const group = tracks.flatMap(track => track.clips.filter(c => c.id === selected.id || (selected.linkId !== null && c.linkId === selected.linkId)).map(clip => ({ track, clip })));
    if (group.some(({ track }) => track.locked)) throw new Error('Unlock all linked tracks before editing.');
    const rightLink = selected.linkId ? newId() : null;
    for (const { track, clip } of group) {
      if (edit.type === 'move') clip.start = edit.start;
      if (edit.type === 'trim') {
        if (edit.edge === 'in') {
          const delta = edit.frame - clip.start;
          clip.start += delta; clip.sourceIn += sourceOffset(clip, delta); clip.duration -= delta;
        } else clip.duration = edit.frame - clip.start;
      }
      if (edit.type === 'split') {
        const left = edit.frame - clip.start;
        if (left <= 0 || left >= clip.duration) throw new Error('Place the playhead inside the clip to split.');
        track.clips.push({ ...clip, id: newId(), linkId: rightLink, start: edit.frame, sourceIn: clip.sourceIn + sourceOffset(clip, left), duration: clip.duration - left });
        clip.duration = left;
      }
      if (edit.type === 'remove') track.clips = track.clips.filter(c => c.id !== clip.id);
    }
  }
  for (const t of tracks) t.clips.sort((a, b) => a.start - b.start);
  return validateProject(next);
}

type HistorySnapshot = { tracks: Track[]; renderSettings?: RenderSettings; sceneAssets?: {index:number;asset:Asset}[] };
export type History = { past: HistorySnapshot[]; future: HistorySnapshot[] };
export const emptyHistory = (): History => ({ past: [], future: [] });
function capture(project:Project,scenes:boolean):HistorySnapshot {
  return structuredClone({tracks:project.tracks,renderSettings:project.renderSettings,
    ...(scenes ? {sceneAssets:project.assets.map((asset,index)=>({asset,index})).filter(row=>row.asset.kind==='scene3d')} : {})});
}
export function remember(history: History, project: Project, scenes=false): History {
  return { past: [...history.past, capture(project,scenes)].slice(-HISTORY_LIMIT), future: [] };
}
export function travel(project: Project, history: History, direction: 'undo' | 'redo'): { project: Project; history: History } {
  const from = direction === 'undo' ? history.past : history.future;
  if (!from.length) throw new Error(`Nothing to ${direction}.`);
  const { tracks, renderSettings,sceneAssets } = structuredClone(from[from.length - 1]);
  const current = capture(project,sceneAssets!==undefined);
  const assets=sceneAssets===undefined?project.assets:project.assets.filter(a=>a.kind!=='scene3d');
  if(sceneAssets) for(const row of sceneAssets) assets.splice(Math.min(row.index,assets.length),0,row.asset);
  return {
    project: validateProject({ ...project, schemaVersion: project.schemaVersion >= 7 ? 7 : project.schemaVersion >= 6 ? 6 : project.schemaVersion >= 5 ? 5 : project.schemaVersion >= 4 || tracks.some(t => t.kind === 'caption') ? 4 : 3, revision: project.revision + 1, tracks, renderSettings,assets }),
    history: direction === 'undo'
      ? { past: from.slice(0, -1), future: [...history.future, current].slice(-HISTORY_LIMIT) }
      : { past: [...history.past, current].slice(-HISTORY_LIMIT), future: from.slice(0, -1) },
  };
}
