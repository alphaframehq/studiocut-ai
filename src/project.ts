import type { Track, Clip } from './timeline';
import { validateEffects } from './edl';
import type { ReframeKeyframe } from './analysis';
import { validateScene3D, validSceneName, trimSceneName, sameSceneValue, type Scene3D } from './scene3d';

export type Asset = {
  id: string; sourcePath: string; name: string; sizeBytes: number; modifiedNs: string;
  kind: 'video' | 'audio' | 'image' | 'scene3d'; duration: number | null; width: number | null; height: number | null;
  fps: number | null; videoStream: number | null; audioStream: number | null;
  videoCodec: string | null; audioCodec: string | null; sampleRate: number | null; channels: number | null; createdAt: number; bin: string; scene3d?: Scene3D;
};
export type Marker = { id: string; frame: number; label: string };
export const MAX_PROJECT_BYTES = 4_194_304;
export type FaceTrack = {
  target: '9:16' | '1:1'; assetId: string; sourcePath: string; sourceModifiedNs: string;
  sourceSizeBytes: number; sourceIn: number; duration: number; speed: number; keyframes: ReframeKeyframe[];
};
export type RenderSettings = { trackGains: Record<string, number>; faceTracks: Record<string, FaceTrack> };
export const emptyRenderSettings = (): RenderSettings => ({ trackGains: {}, faceTracks: {} });
export type Project = {
  schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  id: string;
  name: string;
  revision: number;
  createdAt: number;
  settings: { width: number; height: number; fps: number; audioSampleRate: 48000 };
  assets: Asset[];
  tracks: Track[];
  markers: Marker[];
  renderSettings?: RenderSettings;
};

const uuid = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const keys = (obj: object, allowed: string[]) => Object.keys(obj).every(key => allowed.includes(key));
const uint = (n: number) => Number.isSafeInteger(n) && n >= 0;

export const isSceneSourcePath=(v:string)=>v.toLowerCase().startsWith('scene3d:');
const virtualAsset=(a:Asset)=>a.kind==='scene3d'||a.scene3d!=null||isSceneSourcePath(a.sourcePath);
const sameId=(a:string|null,b:string)=>a!==null && a.toLowerCase()===b.toLowerCase();
function sceneIdConflicts(project:Project,id:string):boolean {
  return sameId(project.id,id) || project.markers.some(m=>sameId(m.id,id)) ||
    project.tracks.some(t=>sameId(t.id,id)||t.clips.some(c=>sameId(c.id,id)||sameId(c.linkId,id)));
}
export function faceTrackMatches(project: Project, clip: Clip, plan: FaceTrack): boolean {
  return clip.assetId === plan.assetId && clip.sourceIn === plan.sourceIn && clip.duration === plan.duration
    && (clip.effects?.finishing?.speed ?? 1) === plan.speed
    && !isSceneSourcePath(plan.sourcePath)
    && project.assets.some(a => !virtualAsset(a) && a.id === plan.assetId && a.sourcePath === plan.sourcePath
      && a.modifiedNs === plan.sourceModifiedNs && a.sizeBytes === plan.sourceSizeBytes);
}
export function activeFaceTracks(project: Project): Record<string, FaceTrack> {
  const result: Record<string, FaceTrack> = {};
  const saved = project.renderSettings?.faceTracks ?? {};
  for (const track of project.tracks.filter(t => t.kind === 'video')) {
    for (const clip of track.clips) {
      const plan = saved[clip.id];
      if (plan && faceTrackMatches(project, clip, plan)) result[clip.id] = plan;
    }
  }
  return result;
}
const mapObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function validateRenderSettings(settings: RenderSettings, fps: number, project?:Project): void {
  if (!mapObject(settings) || !keys(settings, ['trackGains', 'faceTracks'])) throw new Error('Invalid project render settings.');
  // Match Rust's serde defaults for missing optional fields. Nulls remain invalid.
  if (settings.trackGains === undefined) settings.trackGains = {};
  if (settings.faceTracks === undefined) settings.faceTracks = {};
  if (!mapObject(settings.trackGains) || !mapObject(settings.faceTracks)) throw new Error('Invalid project render settings.');
  const gains = Object.entries(settings.trackGains);
  const faces = Object.entries(settings.faceTracks);
  const sceneIds=new Set(project?.assets.filter(virtualAsset).map(a=>a.id.toLowerCase())??[]);
  const sceneClipIds=new Set(project?.tracks.flatMap(t=>t.clips)
    .filter(c=>sceneIds.has(c.assetId.toLowerCase())).map(c=>c.id.toLowerCase())??[]);
  if (gains.length > 32 || faces.length > 2000 || gains.some(([id,gain]) => !uuid(id) || typeof gain !== 'number' || !Number.isFinite(gain) || gain < -60 || gain > 12)) throw new Error('Invalid project mixer decisions.');
  for (const [id, plan] of faces as [string, FaceTrack][]) {
    if (mapObject(plan) && typeof plan.sourcePath==='string' && isSceneSourcePath(plan.sourcePath))
      throw new Error('Face tracking is unavailable for embedded Scene3D sources.');
    if (!uuid(id) || !mapObject(plan) || !keys(plan, ['target','assetId','sourcePath','sourceModifiedNs','sourceSizeBytes','sourceIn','duration','speed','keyframes'])
        || !['9:16','1:1'].includes(plan.target) || !uuid(plan.assetId) || typeof plan.sourcePath !== 'string' || !plan.sourcePath || plan.sourcePath.includes('\0')
        || typeof plan.sourceModifiedNs !== 'string' || !/^\d+$/.test(plan.sourceModifiedNs) || BigInt(plan.sourceModifiedNs) > (1n << 128n)-1n
        || !uint(plan.sourceSizeBytes) || plan.sourceSizeBytes === 0 || !uint(plan.sourceIn) || plan.sourceIn > 21600*fps
        || !uint(plan.duration) || plan.duration === 0 || plan.duration > 21600*fps || !Number.isFinite(plan.speed) || plan.speed < .25 || plan.speed > 4
        || !Array.isArray(plan.keyframes) || !plan.keyframes.length || plan.keyframes.length > 256
        || plan.keyframes.some((k,i) => !mapObject(k) || !keys(k,['tSeconds','focusX','focusY'])
          || ![k.tSeconds,k.focusX,k.focusY].every(Number.isFinite) || k.tSeconds < 0 || k.tSeconds > plan.duration/fps+0.001
          || k.focusX < 0 || k.focusX > 1 || k.focusY < 0 || k.focusY > 1 || (i > 0 && k.tSeconds <= plan.keyframes[i-1].tSeconds))) {
      throw new Error('Invalid project face-tracking decision.');
    }
    if(sceneIds.has(plan.assetId.toLowerCase())||sceneClipIds.has(id.toLowerCase()))
      throw new Error('Face tracking is unavailable for embedded Scene3D sources.');
  }
}
export function validateRenderChange(project: Project, settings: RenderSettings): void {
  validateRenderSettings(settings, project.settings.fps,project);
  const previous = project.renderSettings ?? emptyRenderSettings();
  for (const [id,gain] of Object.entries(settings.trackGains)) {
    if (previous.trackGains[id] !== gain && !project.tracks.some(t => t.id === id && t.kind === 'audio' && !t.locked)) throw new Error('Choose an unlocked audio track.');
  }
  for (const id of Object.keys(previous.trackGains)) {
    if (!(id in settings.trackGains) && project.tracks.some(t => t.id === id && t.locked)) throw new Error('Unlock the audio track before resetting gain.');
  }
  for (const [id,plan] of Object.entries(settings.faceTracks)) {
    if (JSON.stringify(previous.faceTracks[id]) !== JSON.stringify(plan) && !project.tracks.some(t => t.kind === 'video' && !t.locked && t.clips.some(c => c.id === id && plan.speed === 1 && faceTrackMatches(project,c,plan)))) throw new Error('Face tracking requires an unchanged, unlocked picture clip.');
  }
  for (const id of Object.keys(previous.faceTracks)) {
    if (!(id in settings.faceTracks) && project.tracks.some(t => t.locked && t.clips.some(c => c.id === id))) throw new Error('Unlock the picture track before resetting face tracking.');
  }
}

export function validateProject(value: unknown): Project {
  if (!value || typeof value !== 'object') throw new Error('This file is not a StudioCut project.');
  const p = value as Project;
  const s = p.settings;
  if (![1, 2, 3, 4, 5, 6, 7].includes(p.schemaVersion)) throw new Error('Unsupported project version.');
  if (!uuid(p.id)) throw new Error('Invalid project identity.');
  if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 120) throw new Error('Project name must be 1–120 characters.');
  if (!uint(p.revision) || !uint(p.createdAt) || (p.schemaVersion === 1 && p.revision !== 0)) throw new Error('Invalid project revision or creation date.');
  if (!s || !Number.isInteger(s.width) || !Number.isInteger(s.height) || s.width < 16 || s.width > 8192 || s.height < 16 || s.height > 8192 || ![24, 25, 30, 50, 60].includes(s.fps) || s.audioSampleRate !== 48000) throw new Error('Unsupported project settings.');
  if (!Array.isArray(p.assets) || !Array.isArray(p.tracks) || (p.schemaVersion < 3 && p.tracks.length) || (p.schemaVersion === 1 && p.assets.length)) throw new Error('Unsupported project graph. Your file has not been changed.');
  // Markers are optional: v1–v6 files load with an empty list.
  if (p.markers === undefined) p.markers = [];
  if (!Array.isArray(p.markers) || p.markers.length > 200) throw new Error('Invalid timeline markers.');
  const markerIds = new Set<string>();
  for (const m of p.markers) {
    if (!m || !uuid(m.id) || markerIds.has(m.id) || !uint(m.frame) || m.frame > 21600 * 60 || typeof m.label !== 'string' || !m.label.trim() || m.label.length > 80 || !keys(m, ['id', 'frame', 'label'])) throw new Error('Invalid timeline marker.');
    markerIds.add(m.id);
  }
  const ids = new Set<string>();
  for (const a of p.assets) {
    // Bins are optional in older files: missing means Unsorted ("").
    if (a.bin === undefined) a.bin = '';
    if (!a || typeof a !== 'object' || !uuid(a.id) || ids.has(a.id) || typeof a.sourcePath !== 'string' || !a.sourcePath || a.sourcePath.includes('\0') || typeof a.name !== 'string' || !a.name || typeof a.bin !== 'string' || a.bin.includes('\0') || a.bin.length > 80 || !uint(a.sizeBytes) || a.sizeBytes === 0 || !uint(a.createdAt) || typeof a.modifiedNs !== 'string' || !/^\d+$/.test(a.modifiedNs) || BigInt(a.modifiedNs) > (1n << 128n) - 1n || !['video', 'audio', 'image','scene3d'].includes(a.kind)
      || (a.duration !== null && (!Number.isFinite(a.duration) || a.duration <= 0 || a.duration > 21600))
      || (a.fps !== null && (!Number.isFinite(a.fps) || a.fps < 0))
      || [a.width, a.height, a.sampleRate, a.channels].some(n => n !== null && (!uint(n) || n === 0 || n > 4294967295))
      || [a.videoStream, a.audioStream].some(n => n !== null && (!uint(n) || n > 4294967295))
      || [a.videoCodec, a.audioCodec].some(n => n !== null && typeof n !== 'string')
      || (a.videoStream === null && a.audioStream === null) || (a.kind === 'audio' && a.audioStream === null)
      || (a.kind !== 'audio' && (a.videoStream === null || a.width === null || a.height === null)) || (a.kind !== 'image' && a.duration === null)
      || !keys(a, ['id', 'sourcePath', 'name', 'sizeBytes', 'modifiedNs', 'kind', 'duration', 'width', 'height', 'fps', 'videoStream', 'audioStream', 'videoCodec', 'audioCodec', 'sampleRate', 'channels', 'createdAt', 'bin','scene3d'])) throw new Error('Invalid media metadata.');
    if (a.kind === 'scene3d') {
      const scene=validateScene3D(a.scene3d);
      if (p.schemaVersion<7 || !validSceneName(a.name) || a.sourcePath!==`scene3d:${a.id.toLowerCase()}` ||
          a.modifiedNs!=='0' || a.sizeBytes!==1 || a.videoStream!==0 || a.audioStream!==null ||
          a.videoCodec!==null || a.audioCodec!==null || a.sampleRate!==null || a.channels!==null ||
          a.width!==s.width || a.height!==s.height || a.fps!==s.fps ||
          a.duration===null || Math.abs(a.duration-scene.durationFrames/s.fps)>1e-9)
        throw new Error('Scene3D metadata must match the v7 project canvas and frame rate.');
    } else if (a.scene3d!=null || isSceneSourcePath(a.sourcePath)) {
      throw new Error('Scene3D sources cannot masquerade as file media.');
    }
    ids.add(a.id);
  }
  const trackIds = new Set<string>();
  const clipIds = new Set<string>();
  const links = new Map<string, { kind: string; clip: Clip }[]>();
  let count = 0;
  if (p.tracks.length > 32) throw new Error('Maximum 32 tracks.');
  for (const t of p.tracks) {
    if (!t || !uuid(t.id) || trackIds.has(t.id) || typeof t.name !== 'string' || !t.name.trim() || t.name.length > 80 || !['video', 'audio', 'caption'].includes(t.kind) || (t.kind === 'caption' && p.schemaVersion < 4) || [t.muted, t.solo, t.locked].some(v => typeof v !== 'boolean') || !Array.isArray(t.clips) || !keys(t, ['id', 'name', 'kind', 'muted', 'solo', 'locked', 'clips'])) throw new Error('Invalid timeline track.');
    trackIds.add(t.id);
    let end = 0;
    for (const c of t.clips) {
      const asset = p.assets.find(a => a.id === c?.assetId);
      const sourceDuration = Math.ceil(c?.duration * (c?.effects?.finishing?.speed ?? 1));
      const sourceLimit = asset?.scene3d?.durationFrames ?? Math.floor((asset?.duration ?? 0) * s.fps);
      if (c?.effects?.finishing && p.schemaVersion < 6) throw new Error('Finishing requires project v6.');
      if (!c || !uuid(c.id) || clipIds.has(c.id) || !asset || ![c.start, c.sourceIn, c.duration].every(uint) || c.duration === 0 || c.start < end || c.start + c.duration > 21600 * s.fps || c.sourceIn + sourceDuration > 21600 * s.fps || (asset.kind !== 'image' && c.sourceIn + sourceDuration > sourceLimit) || (t.kind === 'audio' ? asset.audioStream === null : t.kind === 'video' && (asset.videoStream === null || asset.kind === 'audio')) || (asset.kind === 'scene3d' && (t.kind !== 'video' || c.linkId !== null || (c.effects?.finishing?.speed ?? 1)!==1)) || (c.linkId !== null && !uuid(c.linkId)) || !keys(c, ['id', 'assetId', 'linkId', 'start', 'sourceIn', 'duration', 'caption', 'effects'])) throw new Error('Invalid clip: check source bounds, overlaps, and track type.');
      if (c.effects != null) {
        if (p.schemaVersion < 5) throw new Error('Effects require project v5.');
        validateEffects(c.effects, t.kind, asset.kind === 'image' ? 21600 * s.fps : sourceLimit);
      }
      if (t.kind === 'caption') {
        const caption = c.caption;
        if (!caption || c.linkId !== null || !['hormozi', 'minimal', 'documentary', 'neon'].includes(caption.preset) || !['word', 'segment'].includes(caption.timing) || !Array.isArray(caption.words) || !caption.words.length || caption.words.length > 200 || !keys(caption, ['preset', 'timing', 'words'])) throw new Error('Invalid caption clip.');
        let previous = 0;
        for (const word of caption.words) {
          if (!word || typeof word.text !== 'string' || !word.text.trim() || word.text.length > 500 || !uint(word.start) || !uint(word.end) || word.start < previous || word.end <= word.start || word.end > Math.floor((asset.duration ?? 0) * s.fps) || !keys(word, ['text', 'start', 'end'])) throw new Error('Invalid caption timestamps.');
          previous = word.end;
        }
      } else if (c.caption != null) throw new Error('Caption data must belong to a caption track.');
      end = c.start + c.duration;
      clipIds.add(c.id);
      count++;
      if (c.linkId) links.set(c.linkId, [...(links.get(c.linkId) ?? []), { kind: t.kind, clip: c }]);
    }
  }
  if (count > 2000) throw new Error('Maximum 2,000 clips.');
  for (const pair of links.values()) {
    const [a, b] = pair;
    if (pair.length !== 2 || a.kind === b.kind || (a.clip.effects?.finishing?.speed ?? 1) !== (b.clip.effects?.finishing?.speed ?? 1) || ['assetId', 'start', 'sourceIn', 'duration'].some(k => a.clip[k as keyof Clip] !== b.clip[k as keyof Clip])) throw new Error('Linked clips must be a synchronized video/audio pair.');
  }
  if (!keys(p, ['schemaVersion', 'id', 'name', 'revision', 'createdAt', 'settings', 'assets', 'tracks', 'markers', 'renderSettings']) || !keys(s, ['width', 'height', 'fps', 'audioSampleRate'])) throw new Error('This project contains unsupported fields.');
  for(const asset of p.assets.filter(a=>a.kind==='scene3d'))
    if(sceneIdConflicts(p,asset.id) || p.assets.some(other=>other!==asset&&sameId(other.id,asset.id)))
      throw new Error('Scene3D asset ID collides with an existing project identity.');
  if (p.renderSettings !== undefined) validateRenderSettings(p.renderSettings, s.fps,p);
  if (new TextEncoder().encode(JSON.stringify(p, null, 2)).length > MAX_PROJECT_BYTES) throw new Error('Project file exceeds 4 MiB.');
  return p;
}

/** Shared deterministic scene asset mutation; caller owns revision and final graph validation. */
export function createSceneAsset(project:Project,assetId:string,name:string,scene:Scene3D,createdAt=project.createdAt):Project {
  validateScene3D(scene);
  const trimmed=trimSceneName(name);
  if (!uuid(assetId) || project.assets.some(a=>sameId(a.id,assetId)) || sceneIdConflicts(project,assetId) ||
      !validSceneName(trimmed) || !uint(createdAt)) throw new Error('Scene asset needs a unique UUID and name of 1–120 characters.');
  const asset:Asset={
    id:assetId,sourcePath:`scene3d:${assetId.toLowerCase()}`,name:trimmed,sizeBytes:1,modifiedNs:'0',kind:'scene3d',
    duration:scene.durationFrames/project.settings.fps,width:project.settings.width,height:project.settings.height,fps:project.settings.fps,
    videoStream:0,audioStream:null,videoCodec:null,audioCodec:null,sampleRate:null,channels:null,createdAt,bin:'',
    scene3d:structuredClone(scene),
  };
  return {...project,schemaVersion:7,assets:[...project.assets,asset]};
}
export function updateSceneAsset(project:Project,assetId:string,scene:Scene3D):Project {
  validateScene3D(scene);
  const asset=project.assets.find(a=>a.id===assetId && a.kind==='scene3d');
  if (!asset) throw new Error('Scene3D asset not found.');
  if (!sameSceneValue(asset.scene3d,scene) && project.tracks.some(t=>t.locked && t.clips.some(c=>c.assetId===assetId)))
    throw new Error('Unlock all tracks using this Scene3D asset before editing it.');
  return {...project,schemaVersion:7,assets:project.assets.map(a=>a.id===assetId
    ? {...a,duration:scene.durationFrames/project.settings.fps,scene3d:structuredClone(scene)} : a)};
}
export const sceneAssetsChanged = (a:Project,b:Project) =>
  !sameSceneValue(a.assets.filter(x=>x.kind==='scene3d'),b.assets.filter(x=>x.kind==='scene3d'));
