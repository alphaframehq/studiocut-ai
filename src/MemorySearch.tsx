import { useMemo, useState } from 'react';
import type { Project } from './project';
import type { Memory } from './studioAgent';
import { timecode } from './sequence';
import { useProject } from './store';

type Match = {
  kind: string;
  text: string;
  frame?: number;
  clip?: string;
  offsets?: { end: number; frame: number }[];
};
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

// Keep the index ephemeral. Only words still visible after trimming belong to this cut.
export function memoryIndex(project: Project, memory: Memory) {
  const items: Match[] = [];
  if (memory.notes) items.push({ kind: 'Notes', text: memory.notes });
  for (const d of memory.decisions) {
    const decision = [
      d.accepted.length && 'Kept ' + d.accepted.join(', '),
      d.declined.length && 'Declined ' + d.declined.join(', '),
    ]
      .filter(Boolean)
      .join(' · ');
    if (decision) items.push({ kind: 'Revision ' + d.revision, text: decision });
  }
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const used = new Set<string>();
  for (const marker of project.markers)
    items.push({ kind: 'Marker', text: marker.label, frame: marker.frame });
  for (const t of project.tracks)
    for (const c of t.clips) {
      const asset = assets.get(c.assetId);
      if (!asset) continue;
      used.add(c.assetId);
      if (c.caption) {
        const words = c.caption.words.filter((w) => w.end > c.sourceIn && w.start < c.sourceIn + c.duration);
        let end = -1;
        if (words.length)
          items.push({
            kind: 'Dialogue',
            text: words.map((w) => w.text).join(' '),
            frame: c.start + Math.max(0, words[0].start - c.sourceIn),
            offsets: words.map((w) => {
              end += normalize(w.text).length + 1;
              return { end, frame: c.start + Math.max(0, w.start - c.sourceIn) };
            }),
            clip: c.id,
          });
      }
      const pinned = memory.references.includes(c.id);
      if (pinned || t.kind !== 'caption')
        items.push({
          kind: pinned ? 'Reference' : t.name,
          text: [asset.bin, asset.name].filter(Boolean).join(' / '),
          frame: c.start,
          clip: c.id,
        });
    }
  for (const a of project.assets)
    if (!used.has(a.id)) items.push({ kind: 'Source', text: [a.bin, a.name].filter(Boolean).join(' / ') });
  return items.map((item) => ({ ...item, search: normalize(item.kind + ' ' + item.text) }));
}

export function locateMatch(item: Match, term: string): Match {
  if (!item.offsets) return item;
  const start = normalize(item.text).indexOf(normalize(term));
  const hit = item.offsets.find((w) => w.end > start);
  return hit ? { ...item, frame: hit.frame } : item;
}

export function MemorySearch({
  project,
  memory,
  working,
}: {
  project: Project;
  memory: Memory;
  working: boolean;
}) {
  const [query, setQuery] = useState('');
  const term = normalize(query);
  const enabled = !!term;
  const index = useMemo(() => (enabled ? memoryIndex(project, memory) : []), [project, memory, enabled]);
  const matches = index.filter((item) => item.search.includes(term));
  function jump(match: Match) {
    if (match.frame === undefined || useProject.getState().project !== project) return;
    useProject.setState({ selected: match.clip ?? null, frame: match.frame, playing: false });
  }
  return (
    <div className="memory-search">
      <label>
        Search this project
        <input
          type="search"
          value={query}
          maxLength={160}
          placeholder="Dialogue, notes, shots, markers…"
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {enabled && (
        <>
          <p aria-live="polite">
            {matches.length} {matches.length === 1 ? 'match' : 'matches'}
            {matches.length > 24 ? ' · first 24 shown' : ''} · Private search. Jumping keeps the current
            sharing scope.
          </p>
          {matches
            .slice(0, 24)
            .map((m) => locateMatch(m, term))
            .map((m, i) => (
              <div key={i}>
                {m.frame !== undefined && (
                  <button className="button secondary" disabled={working} onClick={() => jump(m)}>
                    Jump to {timecode(m.frame, project.settings.fps)}
                  </button>
                )}
                <p>
                  <b>{m.kind}</b> · {m.text}
                </p>
              </div>
            ))}
        </>
      )}
    </div>
  );
}
