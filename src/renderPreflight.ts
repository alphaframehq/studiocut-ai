import type { Project } from './project';
import { audible, timelineEnd } from './timeline';

// Same resource limit and mute/solo rules as Rust filtergraph.rs.
export const MAX_ACTIVE_RENDER_CLIPS = 128;
export function renderPreflight(project: Project) {
  const tracks = project.tracks.filter(t => t.kind !== 'caption' && audible(t, project.tracks));
  const videoClips = tracks.filter(t => t.kind === 'video').reduce((n, t) => n + t.clips.length, 0);
  const audioClips = tracks.filter(t => t.kind === 'audio').reduce((n, t) => n + t.clips.length, 0);
  const activeMediaClips = videoClips + audioClips;
  return {
    videoClips, audioClips, activeMediaClips,
    limit: MAX_ACTIVE_RENDER_CLIPS,
    durationSeconds: timelineEnd(project.tracks) / project.settings.fps,
    error: activeMediaClips > MAX_ACTIVE_RENDER_CLIPS
      ? 'This cut exceeds the current 128-entry decoder budget. Export individual shorter sequences from separate saved copies; linked picture and audio count separately. Muting a track changes the delivered cut. Keep your original project intact.'
      : null,
    warning: !videoClips && audioClips ? 'Audio-only export produces video with a black picture.' : null,
  };
}
