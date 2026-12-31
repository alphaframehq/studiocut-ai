import type { Project } from './project';
import type { TransformKey } from './finishing';
import { audible } from './timeline';

/** FFmpeg iterates tracks in reverse order, so the first track is the topmost. */
export function pictureLayers(project: Project, frame: number) {
  return project.tracks.filter(t => t.kind === 'video' && audible(t, project.tracks))
    .flatMap(track => track.clips.filter(c => frame >= c.start && frame < c.start + c.duration)
      .map(clip => ({ track, clip, asset: project.assets.find(a => a.id === clip.assetId)! })))
    .reverse();
}

/** Consistent with filtergraph.rs curve(): source-frame interpolation, clamped at endpoints. */
export function transformAt(keys: TransformKey[], frame: number): TransformKey {
  if (!keys.length) return { frame, scale: 1, x: 0, y: 0, opacity: 1 };
  const right = keys.findIndex(key => key.frame > frame);
  if (right === 0) return keys[0];
  if (right < 0) return keys[keys.length - 1];
  const a = keys[right - 1], b = keys[right], t = (frame - a.frame) / (b.frame - a.frame);
  return {
    frame,
    scale: a.scale + (b.scale - a.scale) * t,
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    opacity: a.opacity + (b.opacity - a.opacity) * t,
  };
}
