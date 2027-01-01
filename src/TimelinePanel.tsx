import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Pause,
  Play,
  Scissors,
  Undo2,
  Redo2,
  Trash2,
  Magnet,
  SkipBack,
  SkipForward,
  ChevronLeft,
  ChevronRight,
  BookmarkPlus,
  Maximize,
  Lock,
  Unlock,
  VolumeX,
  Headphones,
  Link2,
  Film,
  AudioLines,
  Captions,
  MousePointer2,
  Layers,
} from 'lucide-react';
import { ClipArt } from './ClipArt';
import { timecode } from './sequence';
import { useProject } from './store';
import { newId, timelineEnd, type Clip, type Track } from './timeline';

export function Timeline() {
  const {
    project,
    frame,
    selected,
    playing,
    busy,
    history,
    edit,
    undo,
    applyEdl,
    seek,
    addMarker,
    removeMarker,
    applyAnalysis,
    replaceTracks,
  } = useProject();
  const [handles, setHandles] = useState(6);
  const [snapping, setSnapping] = useState(true);
  const [razor, setRazor] = useState(false);
  const [zoom, setZoom] = useState(36);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{
    id: string;
    x: number;
    original: number;
    current: number;
    edge?: 'in' | 'out';
  } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !project ||
        busy ||
        useProject.getState().recovery ||
        scrollRef.current?.closest('[hidden]') ||
        document.querySelector('dialog[open]') ||
        (event.target as HTMLElement).closest('input,select,textarea,[contenteditable]')
      )
        return;
      const letter = event.key.toLowerCase();
      if (event.ctrlKey || event.metaKey || event.altKey) {
        if (!event.altKey && (event.ctrlKey || event.metaKey) && (letter === 'z' || letter === 'y')) {
          event.preventDefault();
          void undo(event.shiftKey || letter === 'y');
        }
        return;
      }
      const end = timelineEnd(project.tracks);
      if (event.code === 'Space' && end && !(event.target as HTMLElement).closest('button,summary,a')) {
        event.preventDefault();
        if (event.repeat) return;
        if (frame >= end) seek(0);
        useProject.setState({ playing: !useProject.getState().playing });
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const amount = event.shiftKey ? project.settings.fps : 1;
        seek(Math.min(end, Math.round(frame) + (event.key === 'ArrowLeft' ? -amount : amount)));
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        seek(event.key === 'Home' ? 0 : end);
      }
      if (event.repeat) return;
      if (letter === 'n') setSnapping((v) => !v);
      if (letter === 'v') setRazor(false);
      if (letter === 'c') setRazor(true);
      if (selected && letter === 's')
        void edit({ type: 'split', clipId: selected, frame: Math.round(frame) });
      if (letter === 'm') {
        event.preventDefault();
        void addMarker(frame);
      }
      if (selected && event.key === 'Delete') void edit({ type: 'remove', clipId: selected });
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [project, frame, selected, undo, edit, seek, busy, addMarker]);
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !project) return;
    const x = (frame / project.settings.fps) * zoom;
    if (x < viewport.scrollLeft || x > viewport.scrollLeft + viewport.clientWidth - 165)
      viewport.scrollLeft = Math.max(0, x - 40);
  }, [project, frame, playing, selected, zoom]);
  const edges = useMemo(
    () =>
      [
        ...new Set(
          project?.tracks.flatMap((t) => t.clips.flatMap((c) => [c.start, c.start + c.duration])) ?? [],
        ),
      ].sort((a, b) => a - b),
    [project],
  );
  const index = useMemo(() => {
    const locked = new Set<string>();
    for (const t of project?.tracks ?? [])
      if (t.locked) for (const c of t.clips) locked.add(c.linkId || c.id);
    return { locked, assets: new Map(project?.assets.map((a) => [a.id, a])) };
  }, [project]);
  const end = project ? timelineEnd(project.tracks) : 0;
  const fps = project?.settings.fps ?? 30;
  const width = Math.max(1, (end / fps + 5) * zoom);
  const isLocked = (c: Clip) => index.locked.has(c.linkId || c.id);
  // Frame ticks move a CSS playhead without rebuilding every clip and handle.
  const rows = useMemo(
    () => project?.tracks.map(row),
    [project, busy, drag, selected, razor, snapping, zoom, index],
  );
  if (!project) return null;

  const interval = Math.max(1, Math.ceil(60 / zoom), Math.ceil(end / fps / 1000));

  const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === selected);
  function overlap(type: 'jCut' | 'lCut') {
    if (!clip?.linkId || !project) return;
    void applyEdl({
      version: 1,
      projectId: project.id,
      baseRevision: project.revision,
      summary: type === 'jCut' ? 'Advance the sound entrance.' : 'Extend the sound tail.',
      operations: [{ type, clipId: clip.id, frames: handles }],
    });
  }
  function begin(event: React.PointerEvent, c: Clip, edge?: 'in' | 'out') {
    if (busy || isLocked(c)) return;
    event.stopPropagation();
    useProject.setState({ selected: c.id, playing: false });
    if (razor && !edge) {
      const rect = event.currentTarget.getBoundingClientRect();
      void edit({
        type: 'split',
        clipId: c.id,
        frame: c.start + Math.round(((event.clientX - rect.left) / zoom) * fps),
      });
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const original = edge === 'out' ? c.start + c.duration : c.start;
    setDrag({ id: c.id, x: event.clientX, original, current: original, edge });
  }
  function move(event: React.PointerEvent) {
    const d = dragRef.current;
    if (!d || !project) return;
    let current = d.original + Math.round(((event.clientX - d.x) / zoom) * fps);
    // Snap-to-edge: clip edges magnetise to other clips, the playhead and 0.
    const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === d.id);
    const points = new Set<number>([
      0,
      Math.round(useProject.getState().frame),
      ...project.markers.map((m) => m.frame),
    ]);
    for (const t of project.tracks)
      for (const c of t.clips) {
        if (clip && (c.id === clip.id || (clip.linkId !== null && c.linkId === clip.linkId))) continue;
        points.add(c.start);
        points.add(c.start + c.duration);
      }
    const threshold = Math.round((8 / zoom) * fps);
    const snap = (value: number) => {
      if (!snapping || event.altKey || Math.abs(event.clientX - d.x) < 2) return value;
      let best = value,
        distance = threshold;
      for (const p of points)
        if (Math.abs(value - p) <= distance) {
          best = p;
          distance = Math.abs(value - p);
        }
      return best;
    };
    if (d.edge) current = snap(current);
    else if (clip) {
      const snappedStart = snap(current);
      current = snappedStart !== current ? snappedStart : snap(current + clip.duration) - clip.duration;
    }
    setDrag({ ...d, current: Math.max(0, current) });
  }
  function zoomToFit() {
    const el = scrollRef.current;
    if (!el || !project) return;
    const seconds = Math.max(1, end / fps);
    const available = Math.max(200, el.clientWidth - 174);
    el.scrollLeft = 0;
    setZoom(Math.min(120, Math.max(0.01, available / seconds)));
  }
  function finish() {
    const d = dragRef.current;
    if (!d) return;
    setDrag(null);
    if (d.current === d.original) return;
    void edit(
      d.edge
        ? { type: 'trim', clipId: d.id, edge: d.edge, frame: d.current }
        : { type: 'move', clipId: d.id, start: d.current },
    );
  }
  function row(track: Track) {
    if (!project) return null;
    return (
      <div className={`track-row ${track.locked ? 'track-locked' : ''}`} key={track.id}>
        <div className="track-head">
          <strong>
            {track.kind === 'audio' ? (
              <AudioLines size={13} />
            ) : track.kind === 'video' ? (
              <Film size={13} />
            ) : (
              <Captions size={13} />
            )}
            {track.name}
          </strong>
          <div>
            {(['muted', 'solo', 'locked'] as const).map((flag) => (
              <button
                key={flag}
                disabled={busy || (track.locked && flag !== 'locked')}
                aria-label={`${flag === 'muted' ? 'Mute' : flag === 'solo' ? 'Solo' : 'Lock'} ${track.name}`}
                title={flag === 'muted' ? 'Mute' : flag === 'locked' ? 'Lock' : 'Solo'}
                aria-pressed={track[flag]}
                onClick={() => void edit({ type: 'toggle', trackId: track.id, flag })}
              >
                {flag === 'muted' ? (
                  <VolumeX size={13} />
                ) : flag === 'solo' ? (
                  <Headphones size={13} />
                ) : track.locked ? (
                  <Lock size={13} />
                ) : (
                  <Unlock size={13} />
                )}
              </button>
            ))}
          </div>
        </div>
        <div
          className="track-lane"
          style={{ width, flexGrow: 1 }}
          onClick={(event) => {
            if (event.target === event.currentTarget)
              seek(
                Math.min(
                  end,
                  ((event.clientX - event.currentTarget.getBoundingClientRect().left) / zoom) * fps,
                ),
              );
          }}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            const assetId = event.dataTransfer.getData('application/studiocut-asset');
            if (assetId)
              void edit({
                type: 'addClip',
                assetId,
                trackId: track.id,
                start: Math.max(
                  0,
                  Math.round(
                    ((event.clientX - event.currentTarget.getBoundingClientRect().left) / zoom) * fps,
                  ),
                ),
              });
          }}
        >
          {track.clips.map((c) => {
            const asset = index.assets.get(c.assetId)!;
            const d = drag?.id === c.id ? drag : null;
            const start = d && d.edge !== 'out' ? d.current : c.start;
            const duration =
              d?.edge === 'in'
                ? c.duration + c.start - d.current
                : d?.edge === 'out'
                  ? d.current - c.start
                  : c.duration;
            return (
              <div
                key={c.id}
                className={`timeline-clip ${track.kind} ${selected === c.id ? 'selected' : ''}`}
                style={{ left: (start / fps) * zoom, width: Math.max(4, (duration / fps) * zoom) }}
                onDoubleClick={() => {
                  if (!razor) {
                    useProject.setState({ selected: c.id });
                    seek(c.start);
                    location.hash = '/inspector';
                  }
                }}
                onPointerDown={(event) => begin(event, c)}
                onPointerMove={move}
                onPointerUp={finish}
                onPointerCancel={() => setDrag(null)}
              >
                <button
                  className="trim-handle in"
                  aria-label={`Trim start ${asset.name} ${track.name}`}
                  disabled={isLocked(c)}
                  onPointerDown={(event) => begin(event, c, 'in')}
                  onKeyDown={(event) => {
                    if (event.key.startsWith('Arrow')) {
                      event.preventDefault();
                      event.stopPropagation();
                      void edit({
                        type: 'trim',
                        clipId: c.id,
                        edge: 'in',
                        frame: c.start + (event.key === 'ArrowLeft' ? -1 : 1),
                      });
                    }
                  }}
                />
                <button
                  className="clip-label"
                  aria-label={`Select ${asset.name} on ${track.name} at frame ${c.start}`}
                  onClick={() => useProject.setState({ selected: c.id })}
                >
                  {track.kind !== 'caption' && (
                    <ClipArt asset={asset} clip={c} fps={fps} audio={track.kind === 'audio'} />
                  )}
                  <span className="clip-name">
                    {c.linkId && <Link2 size={12} />}
                    {c.caption
                      ? c.caption.words
                          .filter((w) => w.end > c.sourceIn && w.start < c.sourceIn + c.duration)
                          .map((w) => w.text)
                          .join(' ')
                      : asset.name}
                    <small>{timecode(c.duration, fps)}</small>
                  </span>
                </button>
                <button
                  className="trim-handle out"
                  aria-label={`Trim end ${asset.name} ${track.name}`}
                  disabled={isLocked(c)}
                  onPointerDown={(event) => begin(event, c, 'out')}
                  onKeyDown={(event) => {
                    if (event.key.startsWith('Arrow')) {
                      event.preventDefault();
                      event.stopPropagation();
                      void edit({
                        type: 'trim',
                        clipId: c.id,
                        edge: 'out',
                        frame: c.start + c.duration + (event.key === 'ArrowLeft' ? -1 : 1),
                      });
                    }
                  }}
                />
              </div>
            );
          })}
          <div className="playhead-line" style={{ left: 'var(--frame-offset)' }} />
        </div>
      </div>
    );
  }
  return (
    <section className="editing-timeline" aria-label="Timeline editor">
      <div className="timeline-toolbar">
        <strong>
          <Layers size={15} />
          Timeline <span>· {project.tracks.length} tracks</span>
        </strong>
        <button aria-label="Undo" disabled={busy || !history.past.length} onClick={() => void undo()}>
          <Undo2 size={15} />
        </button>
        <button aria-label="Redo" disabled={busy || !history.future.length} onClick={() => void undo(true)}>
          <Redo2 size={15} />
        </button>
        <button
          aria-label="Selection tool"
          title="Select and move (V)"
          aria-pressed={!razor}
          onClick={() => setRazor(false)}
        >
          <MousePointer2 size={15} />
        </button>
        <button
          aria-label="Snapping"
          title="Snap to edits and markers (N). Hold Alt while dragging to bypass."
          aria-pressed={snapping}
          onClick={() => setSnapping(!snapping)}
        >
          <Magnet size={15} />
        </button>
        <button
          title="Razor (C)"
          aria-label="Razor tool"
          aria-pressed={razor}
          onClick={() => setRazor(!razor)}
        >
          <Scissors size={15} /> Razor
        </button>
        <button
          disabled={
            !clip ||
            busy ||
            isLocked(clip) ||
            Math.round(frame) <= clip.start ||
            Math.round(frame) >= clip.start + clip.duration
          }
          onClick={() => selected && void edit({ type: 'split', clipId: selected, frame: Math.round(frame) })}
        >
          Split at playhead
        </button>
        <button
          aria-label="Delete selected clip"
          disabled={!clip || busy || (clip && isLocked(clip))}
          onClick={() => selected && void edit({ type: 'remove', clipId: selected })}
        >
          <Trash2 size={15} />
        </button>
        <button
          disabled={!clip || busy || (clip && isLocked(clip))}
          title="Delete the selected clip and ripple-close the gap across all tracks (one undo)"
          onClick={() =>
            clip &&
            void applyAnalysis(
              { type: 'cuts', cuts: [{ start: clip.start, end: clip.start + clip.duration }] },
              project.id,
              project.revision,
            )
          }
        >
          Ripple-cut selection
        </button>
        <select
          aria-label="Add track"
          value=""
          disabled={busy}
          onChange={(e) => {
            const kind = e.target.value;
            if (kind === 'caption')
              void replaceTracks(
                [
                  ...project.tracks,
                  {
                    id: newId(),
                    name: 'Captions',
                    kind,
                    muted: false,
                    solo: false,
                    locked: false,
                    clips: [],
                  },
                ],
                project.id,
                project.revision,
              ).catch((e) => useProject.setState({ error: String(e) }));
            else if (kind === 'audio' || kind === 'video') void edit({ type: 'addTrack', kind });
          }}
        >
          <option value="" disabled>
            + Track
          </option>
          <option value="video">Video</option>
          <option value="audio">Audio</option>
          <option value="caption">Captions</option>
        </select>
        <button disabled={busy || !end} onClick={zoomToFit}>
          <Maximize size={14} />
          Zoom to fit
        </button>
        <button disabled={busy} onClick={() => void addMarker(frame)}>
          <BookmarkPlus size={14} />+ Marker
        </button>
        <label>
          Zoom
          <input
            aria-label="Timeline zoom"
            type="range"
            min="0.01"
            step="any"
            max="120"
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
          />
        </label>
      </div>
      <div className="transport">
        <button
          aria-label="Previous edit"
          disabled={!end || frame <= 0}
          onClick={() => seek(edges.filter((x) => x < frame).pop() ?? 0)}
        >
          <SkipBack size={14} />
        </button>
        <button
          aria-label={playing ? 'Pause preview' : 'Play preview'}
          disabled={!end || busy}
          onClick={() => {
            if (frame >= end) seek(0);
            useProject.setState({ playing: !playing });
          }}
        >
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button
          aria-label="Next edit"
          disabled={!end || frame >= end}
          onClick={() => seek(edges.find((x) => x > frame) ?? end)}
        >
          <SkipForward size={14} />
        </button>
        <button aria-label="Previous frame" disabled={frame <= 0} onClick={() => seek(Math.round(frame) - 1)}>
          <ChevronLeft size={15} />
        </button>
        <button aria-label="Next frame" disabled={frame >= end} onClick={() => seek(Math.round(frame) + 1)}>
          <ChevronRight size={15} />
        </button>
        <output aria-label="Playhead time">
          {timecode(frame, fps)} / {timecode(end, fps)}
        </output>
        <label>
          Playhead frame
          <input
            aria-label="Playhead frame"
            type="number"
            min="0"
            max={end}
            value={Math.round(frame)}
            onChange={(e) => seek(Math.min(end, Number(e.target.value)))}
          />
        </label>
        <input
          className="sequence-scrub"
          type="range"
          aria-label="Scrub sequence"
          min={0}
          max={end}
          value={Math.round(Math.min(frame, end))}
          disabled={!end}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <span>{fps} fps</span>
      </div>
      {project.markers.length > 0 && (
        <div className="marker-row" aria-label="Timeline markers">
          <span>MARKERS</span>
          {project.markers.map((m) => (
            <span key={m.id} className="marker-chip">
              <button onClick={() => seek(m.frame)} title={`Jump to ${m.label}`}>
                {m.label} · {(m.frame / fps).toFixed(2)}s
              </button>
              <button aria-label={`Delete ${m.label}`} onClick={() => void removeMarker(m.id)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="timeline-scroll" ref={scrollRef}>
        <div
          className="timeline-canvas"
          style={
            {
              width: width + 150,
              minWidth: '100%',
              '--frame-offset': (frame * zoom) / fps + 'px',
            } as React.CSSProperties
          }
        >
          <div className="timeline-ruler">
            <div className="ruler-label">{timecode(frame, fps)}</div>
            <div
              className="ruler"
              style={{ width, flexGrow: 1 }}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                seek(
                  Math.min(
                    end,
                    ((event.clientX - event.currentTarget.getBoundingClientRect().left) * fps) / zoom,
                  ),
                );
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  seek(
                    Math.min(
                      end,
                      ((event.clientX - event.currentTarget.getBoundingClientRect().left) * fps) / zoom,
                    ),
                  );
              }}
            >
              <i className="playhead-tip" style={{ left: (frame * zoom) / fps }} />
              {Array.from({ length: Math.ceil(width / (zoom * interval)) }, (_, i) => (
                <span key={i} style={{ left: i * zoom * interval }}>
                  {i * interval}s
                </span>
              ))}
              {project.markers.map((m) => (
                <span
                  key={m.id}
                  className="marker-tick"
                  style={{ left: (m.frame / fps) * zoom }}
                  title={m.label}
                />
              ))}
            </div>
          </div>
          {rows}
          {!project.tracks.length && (
            <p className="timeline-empty">
              <Film size={20} />{' '}
              <span>
                Add a clip from the <a href="#/media">media library</a> or{' '}
                <a href="#/director">draft a sequence</a>.
              </span>
            </p>
          )}
        </div>
      </div>
      {clip && (
        <div className="clip-inspector" key={`${clip.id}-${project.revision}`}>
          <strong>
            {clip.linkId ? <Link2 size={14} /> : null}
            {project.assets.find((a) => a.id === clip.assetId)?.name}
          </strong>
          <label>
            Start
            <input
              aria-label="Clip start frame"
              type="number"
              defaultValue={clip.start}
              disabled={busy || isLocked(clip)}
              onBlur={(e) => {
                const start = Number(e.target.value);
                if (start !== clip.start) void edit({ type: 'move', clipId: clip.id, start });
              }}
            />
          </label>
          <label>
            In
            <input
              aria-label="Clip trim in frame"
              type="number"
              defaultValue={clip.start}
              disabled={busy || isLocked(clip)}
              onBlur={(e) => {
                const frame = Number(e.target.value);
                if (frame !== clip.start) void edit({ type: 'trim', clipId: clip.id, edge: 'in', frame });
              }}
            />
          </label>
          <label>
            Out
            <input
              aria-label="Clip trim out frame"
              type="number"
              defaultValue={clip.start + clip.duration}
              disabled={busy || isLocked(clip)}
              onBlur={(e) => {
                const frame = Number(e.target.value);
                if (frame !== clip.start + clip.duration)
                  void edit({ type: 'trim', clipId: clip.id, edge: 'out', frame });
              }}
            />
          </label>
          <a href="#/inspector">Inspector</a>
          {clip.linkId && (
            <>
              <label>
                Overlap
                <input
                  type="number"
                  min={1}
                  max={fps * 10}
                  value={handles}
                  onChange={(e) =>
                    setHandles(Math.max(1, Math.min(fps * 10, Math.round(Number(e.target.value)))))
                  }
                />
              </label>
              <button
                title="Extend sound earlier and unlink the pair"
                disabled={busy || isLocked(clip)}
                onClick={() => overlap('jCut')}
              >
                J-cut
              </button>
              <button
                title="Extend sound later and unlink the pair"
                disabled={busy || isLocked(clip)}
                onClick={() => overlap('lCut')}
              >
                L-cut
              </button>
            </>
          )}
          <span>
            Source {timecode(clip.sourceIn, fps)} · {clip.duration}f
          </span>
        </div>
      )}
      <p className="timeline-help">
        Drag clips to move · Drag edges to trim · S to split · M to add a marker · Space to play · Ctrl/⌘ Z to
        undo · N for snapping · C for razor · V for selection
      </p>
    </section>
  );
}
