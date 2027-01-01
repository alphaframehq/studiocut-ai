import { renderPreflight } from './renderPreflight';
import type { Project } from './project';
import { audible, timelineEnd, type Clip } from './timeline';
import { compileEdl, type Edl } from './edl';
import { inspectShot, type Evidence } from './studioAgent';
import type { Cut } from './analysis';

export function timecode(frame: number, fps: number) {
  const f = Math.max(0, Math.floor(frame));
  const seconds = Math.floor(f / fps);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, f % fps]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

// The renderer takes duration from all tracks, including muted tails, then
// selects solo/mute independently per kind. Overlapping layers cover a gap.
function gaps(clips: Clip[], end: number) {
  const result: Cut[] = [];
  let cursor = 0;
  for (const c of [...clips].sort((a, b) => a.start - b.start)) {
    if (c.start > cursor) result.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.start + c.duration);
  }
  if (cursor < end) result.push({ start: cursor, end });
  return result;
}

export function inspectSequence(p: Project) {
  const end = timelineEnd(p.tracks);
  const active = p.tracks.filter((t) => audible(t, p.tracks));
  const picture = active.filter((t) => t.kind === 'video').flatMap((t) => t.clips);
  const sound = active.filter((t) => t.kind === 'audio').flatMap((t) => t.clips);
  const count = picture.length + sound.length;
  const issues = [
    ...gaps(picture, end).map((c) => ({ ...c, label: 'Picture gap' })),
    ...gaps(sound, end).map((c) => ({ ...c, label: 'Audio gap' })),
  ].sort((a, b) => a.start - b.start);
  const { error: limit, segments } = renderPreflight(p);
  return {
    end,
    issues,
    count,
    limit,
    segments,
    picture: picture.length,
    sound: sound.length,
    captions: active.filter((t) => t.kind === 'caption').reduce((n, t) => n + t.clips.length, 0),
  };
}

export function previewDecision(project: Project, edl: Edl) {
  try {
    if (!edl.operations.length) throw new Error('Select at least one edit.');
    const draft = compileEdl(project, edl);
    const result = inspectSequence(draft);
    return { draft, result, error: '' };
  } catch (e) {
    return {
      draft: null,
      result: null,
      error: e instanceof Error ? e.message : 'Check dependencies between selected edits.',
    };
  }
}

// One entry per actual shot. The audio side of a linked pair is already
// analysed from its video source. Skip stills, captions and retimed shots.
export function scanTargets(p: Project) {
  const assets = new Map(p.assets.map((a) => [a.id, a]));
  const linked = new Set<string>();
  return p.tracks
    .filter((t) => t.kind !== 'caption' && audible(t, p.tracks))
    .sort((a, b) => Number(a.kind === 'audio') - Number(b.kind === 'audio'))
    .flatMap((t) => t.clips)
    .filter((c) => {
      if (
        !['audio', 'video'].includes(assets.get(c.assetId)?.kind ?? '') ||
        (c.effects?.finishing?.speed ?? 1) !== 1
      )
        return false;
      if (!c.linkId) return true;
      if (linked.has(c.linkId)) return false;
      linked.add(c.linkId);
      return true;
    })
    .sort((a, b) => a.start - b.start);
}

export async function scanSequence(
  p: Project,
  shots: Clip[],
  check: () => void,
  progress: (step: string) => void,
) {
  const results: Evidence[] = [];
  for (const [i, shot] of shots.entries()) {
    check();
    const report = await inspectShot(
      p,
      shot.id,
      (step) => progress(i + 1 + ' / ' + shots.length + ' · ' + step),
      check,
    );
    check();
    results.push(report);
  }
  return results;
}

// A silence on one mic is not silence on other tracks. Offer automatic
// ripple ranges only on isolated linked takes or isolated audio, keeping
// all overlaps (including captions), locked material and whole takes.
export function isolatedPauses(p: Project, reports: Evidence[]) {
  const all = p.tracks.flatMap((t) => t.clips);
  const eligible = new Set(
    p.tracks
      .filter((t) => t.kind === 'audio' && audible(t, p.tracks))
      .flatMap((t) => t.clips.map((c) => c.linkId || c.id)),
  );
  const cuts: Cut[] = [];
  for (const r of reports) {
    const shot = all.find((c) => c.id === r.clipId);
    if (!shot || r.revision !== p.revision || !eligible.has(shot.linkId || shot.id)) continue;
    for (const cut of r.pauses ?? []) {
      if (
        cut.start < shot.start ||
        cut.end > shot.start + shot.duration ||
        cut.end <= cut.start ||
        cut.end - cut.start >= shot.duration
      )
        continue;
      if (p.tracks.some((t) => t.locked && t.clips.some((c) => c.start + c.duration > cut.start))) continue;
      if (
        all.some(
          (c) =>
            c.id !== shot.id &&
            !(shot.linkId && c.linkId === shot.linkId) &&
            c.start < cut.end &&
            c.start + c.duration > cut.start,
        )
      )
        continue;
      cuts.push(cut);
    }
  }
  return cuts.sort((a, b) => a.start - b.start);
}

export function pauseDraft(project: Project, cuts: Cut[]): Edl {
  if (!cuts.length) throw new Error('No pauses are available on this revision.');
  const operations = cuts
    .slice(0, 64)
    .sort((a, b) => b.start - a.start)
    .map(({ start, end }) => ({ type: 'ripple' as const, start, end }));
  const draft: Edl = {
    version: 1,
    projectId: project.id,
    baseRevision: project.revision,
    summary:
      'Ripple-delete ' +
      operations.length +
      ' measured pauses across all tracks. Review each range before applying.',
    operations,
  };
  compileEdl(project, draft);
  return draft;
}

export function sequenceContext(p: Project, reports: Evidence[]) {
  const { end, issues, picture, sound, captions } = inspectSequence(p);
  return {
    frames: end,
    picture,
    sound,
    captions,
    gaps: issues.length,
    firstGaps: issues.slice(0, 4),
    measuredShots: reports.length,
    samples: reports.slice(0, 8).map((r) => ({
      clipId: r.clipId,
      scenes: r.scenes?.length,
      pauses: r.pauses?.length,
      lufs: r.sound?.integratedLufs,
    })),
  };
}

// Scene starts use ordinary, portable project markers. Their out point is
// exclusive and follows the next scene boundary or the current timeline end.
export function scenesFromMarkers(project: Project) {
  const end = timelineEnd(project.tracks);
  const starts = project.markers
    .filter((m) => m.label.startsWith('Scene · ') && m.frame < end)
    .sort((a, b) => a.frame - b.frame);
  return starts
    .map((m, i) => ({
      name: m.label.slice('Scene · '.length),
      startFrame: m.frame,
      endFrame: starts[i + 1]?.frame ?? end,
    }))
    .filter((s) => s.endFrame > s.startFrame && s.name.trim());
}
