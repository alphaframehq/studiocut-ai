import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Scissors, Undo2, Redo2, Trash2 } from 'lucide-react';
import { useProject } from './store';
import { studioHref } from './routes';
import { timecode } from './sequence';
import { TimelineVisual } from './TimelineVisual';
import { audible, newId, timelineEnd, type Clip, type Track } from './timeline';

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
  const [razor, setRazor] = useState(false);
  const [snapping, setSnapping] = useState(true);
  const [batch, setBatch] = useState(false);
  const [batchIds, setBatchIds] = useState<Set<string>>(new Set());
  const [batchOffset, setBatchOffset] = useState(1);
  const liveBatchIds = project?.tracks.flatMap(t => t.clips).filter(c => batchIds.has(c.id)).map(c => c.id) ?? [];
  function toggleBatchClip(c: Clip) {
    if (!project || busy) return;
    const ids = project.tracks.flatMap(t => t.clips).filter(other => other.id === c.id || (c.linkId !== null && other.linkId === c.linkId)).map(other => other.id);
    setBatchIds(prev => {
      const next = new Set(prev);
      const remove = ids.every(id => prev.has(id));
      for (const id of ids) if (remove) next.delete(id); else next.add(id);
      return next;
    });
  }
  async function batchRemove() {
    if (!liveBatchIds.length || busy || !window.confirm(`Delete ${liveBatchIds.length} selected clips, including linked picture and audio? Other clips will not move.`)) return;
    await edit({type:'removeMany',clipIds:liveBatchIds});
    if (!useProject.getState().error) setBatchIds(new Set());
  }
  function setBatchMode() {
    setBatch(!batch); setBatchIds(new Set()); setRazor(false);
    useProject.setState({selected:null,playing:false});
  }
  const [zoom, setZoom] = useState(36);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [windowBounds,setWindowBounds]=useState({left:0,right:0});
  useEffect(()=>{
    const element=scrollRef.current;if(!element)return;
    let raf=0;
    const update=()=>{cancelAnimationFrame(raf);raf=requestAnimationFrame(()=>{const left=element.scrollLeft,right=left+Math.max(0,element.clientWidth-150);setWindowBounds(prev=>prev.left===left&&prev.right===right?prev:{left,right});});};
    element.addEventListener('scroll',update,{passive:true});const observer=new ResizeObserver(update);observer.observe(element);update();
    return()=>{element.removeEventListener('scroll',update);observer.disconnect();cancelAnimationFrame(raf);};
  },[project?.id]);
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
      if (event.repeat) return;
      if (batch && event.key === 'Delete') { event.preventDefault(); void batchRemove(); return; }
      if (!batch && selected && letter === 's') void edit({ type: 'split', clipId: selected, frame: Math.round(frame) });
      if (letter === 'm') {
        event.preventDefault();
        void addMarker(frame);
      }
      if (!batch && selected && event.key === 'Delete') void edit({ type: 'remove', clipId: selected });
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [project, frame, selected, undo, edit, seek, busy, addMarker, batch, batchIds]);
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !project || (!playing && !selected)) return;
    const x = (frame / project.settings.fps) * zoom;
    if (x < viewport.scrollLeft || x > viewport.scrollLeft + viewport.clientWidth - 165)
      viewport.scrollLeft = Math.max(0, x - 40);
  }, [project, frame, playing, selected, zoom]);
  const edges = useMemo(
    () =>
      [
        ...new Set(project?.tracks.flatMap((t) => t.clips.flatMap((c) => [c.start, c.start + c.duration])) ?? []),
      ].sort((a, b) => a - b),
    [project],
  );
  if (!project) return null;
  const fps = project.settings.fps;
  const end = timelineEnd(project.tracks);
  const width = Math.max(1, (end / fps + 5) * zoom);
  const interval = Math.max(1, Math.ceil(60 / zoom), Math.ceil(end / fps / 1000));

  const clip = batch ? undefined : project.tracks.flatMap((t) => t.clips).find((c) => c.id === selected);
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
  const isLocked = (c: Clip) =>
    project.tracks.some(
      (t) => t.locked && t.clips.some((other) => other.id === c.id || (c.linkId && other.linkId === c.linkId)),
    );
  function begin(event: React.PointerEvent, c: Clip, edge?: 'in' | 'out') {
    if (batch) { event.stopPropagation(); return; }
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
    if (!snapping || event.altKey) { setDrag({ ...d, current: Math.max(0, current) }); return; }
    // Snap-to-edge: clip edges magnetise to other clips, the playhead and 0.
    const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === d.id);
    const points = new Set<number>([0, Math.round(frame)]);
    for (const t of project.tracks)
      for (const c of t.clips) {
        if (clip && (c.id === clip.id || (clip.linkId !== null && c.linkId === clip.linkId))) continue;
        points.add(c.start);
        points.add(c.start + c.duration);
      }
    const threshold = Math.max(2, Math.round((8 / zoom) * fps));
    const snap = (value: number) => {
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
    const seconds = end / fps + 5;
    const available = Math.max(200, el.clientWidth - 150);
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
    const siblings = project.tracks.filter(t => t.kind === track.kind);
    const position = siblings.findIndex(t => t.id === track.id);
    const excluded = !audible(track,project.tracks);
    return (
      <div className={`track-row ${track.locked ? 'track-locked' : ''} ${excluded?'track-excluded':''}`} key={track.id}>
        <div className="track-head" onKeyDown={event=>{
          if(!event.altKey||track.kind!=='video'||!['ArrowUp','ArrowDown'].includes(event.key))return;
          event.preventDefault();event.stopPropagation();
          const direction=event.key==='ArrowUp'?-1:1;
          if(!busy&&!track.locked&&siblings[position+direction]&&!siblings[position+direction].locked)void edit({type:'reorderTrack',trackId:track.id,direction});
        }}>
          <input key={track.name} className="track-name" aria-label={`Rename track ${track.name}`} defaultValue={track.name} maxLength={80} disabled={busy || track.locked} onBlur={e => { const name = e.currentTarget.value.trim(); if (!name) e.currentTarget.value = track.name; else if (name !== track.name) void edit({type:'renameTrack',trackId:track.id,name}); }} onKeyDown={e => { if(e.key==='Enter') e.currentTarget.blur(); }}/>
          <span>{track.kind === 'video' ? `Picture layer ${position + 1} · ${position === 0 ? 'top' : 'below'}` : track.kind}</span>
          {(excluded||track.locked||track.solo)&&<span className="track-state">{[track.muted?'Muted':excluded?'Excluded by solo':'',track.solo?'Solo':'',track.locked?'Locked':''].filter(Boolean).join(' · ')}</span>}
          {track.kind === 'video' && <div className="layer-controls"><button aria-label={`Raise ${track.name}`} title="Raise picture layer (Alt+Up within track header)" aria-keyshortcuts="Alt+ArrowUp" disabled={busy || track.locked || position === 0 || siblings[position-1]?.locked} onClick={() => void edit({type:'reorderTrack',trackId:track.id,direction:-1})}>↑</button><button aria-label={`Lower ${track.name}`} title="Lower picture layer (Alt+Down within track header)" aria-keyshortcuts="Alt+ArrowDown" disabled={busy || track.locked || position === siblings.length-1 || siblings[position+1]?.locked} onClick={() => void edit({type:'reorderTrack',trackId:track.id,direction:1})}>↓</button></div>}
          <div>
            {(['muted', 'solo', 'locked'] as const).map((flag) => (
              <button
                key={flag}
                disabled={busy || (track.locked && flag !== 'locked')}
                aria-label={`${flag === 'muted' ? 'Mute' : flag === 'solo' ? 'Solo' : 'Lock'} ${track.name}`}
                aria-pressed={track[flag]}
                onClick={() => void edit({ type: 'toggle', trackId: track.id, flag })}
              >
                {flag === 'muted' ? 'M' : flag === 'solo' ? 'S' : 'L'}
              </button>
            ))}
          </div>
        </div>
        <div
          className="track-lane"
          style={{ width, flexGrow: 1 }}
          onClick={(event) => {
            if (event.target === event.currentTarget)
              seek(((event.clientX - event.currentTarget.getBoundingClientRect().left) / zoom) * fps);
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
                  Math.round(((event.clientX - event.currentTarget.getBoundingClientRect().left) / zoom) * fps),
                ),
              });
          }}
        >
          {track.clips.map((c) => {
            const asset = project.assets.find((a) => a.id === c.assetId)!;
            const d = drag?.id === c.id ? drag : null;
            const start = d && d.edge !== 'out' ? d.current : c.start;
            const duration =
              d?.edge === 'in'
                ? c.duration + c.start - d.current
                : d?.edge === 'out'
                  ? d.current - c.start
                  : c.duration;
            const clipPx=Math.max(4,duration/fps*zoom), timelineX=start/fps*zoom;
            const visibleLeft=Math.max(0,windowBounds.left-timelineX),visibleRight=Math.min(clipPx,windowBounds.right-timelineX);
            const visualClip=d?.edge==='in'?{...c,sourceIn:Math.max(0,c.sourceIn+(d.current-c.start)*(c.effects?.finishing?.speed??1)),duration}: {...c,duration};
            return (
              <div
                key={c.id}
                className={`timeline-clip ${track.kind} ${(batch ? batchIds.has(c.id) : selected === c.id) ? 'selected' : ''}`}
                style={{ left: timelineX, width: clipPx }}
                onPointerDown={(event) => begin(event, c)}
                onPointerMove={move}
                onPointerUp={finish}
                onPointerCancel={() => setDrag(null)}
              >
                {track.kind!=='caption'&&visibleRight-visibleLeft>=12&&duration>0&&<TimelineVisual asset={asset} clip={visualClip} kind={track.kind} fps={fps} zoom={zoom} clipWidth={clipPx} left={visibleLeft} right={visibleRight}/>}
                <button
                  className="trim-handle in"
                  aria-label={`Trim start ${asset.name} ${track.name}`}
                  disabled={batch || isLocked(c)}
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
                  aria-pressed={batch ? batchIds.has(c.id) : undefined}
                  onClick={() => batch ? toggleBatchClip(c) : useProject.setState({ selected: c.id })}
                >
                  {c.linkId ? '↔ ' : ''}
                  {c.caption
                    ? c.caption.words
                        .filter((w) => w.end > c.sourceIn && w.start < c.sourceIn + c.duration)
                        .map((w) => w.text)
                        .join(' ')
                    : asset.name}
                  <small>{c.duration} frames</small>
                </button>
                <button
                  className="trim-handle out"
                  aria-label={`Trim end ${asset.name} ${track.name}`}
                  disabled={batch || isLocked(c)}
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
          <div className="playhead-line" style={{ left: (frame / fps) * zoom }} />
        </div>
      </div>
    );
  }
  return (
    <section className="editing-timeline" aria-label="Timeline editor">
      <div className="timeline-toolbar">
        <strong>
          Timeline <span>· {project.tracks.length} tracks</span>
        </strong>
        <button aria-label="Undo" disabled={busy || !history.past.length} onClick={() => void undo()}>
          <Undo2 size={15} />
        </button>
        <button aria-label="Redo" disabled={busy || !history.future.length} onClick={() => void undo(true)}>
          <Redo2 size={15} />
        </button>
        <button title="Hold Alt while dragging to bypass snapping" aria-label="Snap to clip edges" aria-pressed={snapping} onClick={() => setSnapping(v => !v)}>Snap</button>
        <button aria-label="Multi-select clips" aria-pressed={batch} onClick={setBatchMode}>Multi-select</button>
        <button aria-label="Razor tool" disabled={batch} aria-pressed={razor} onClick={() => setRazor(!razor)}>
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
                  { id: newId(), name: 'Captions', kind, muted: false, solo: false, locked: false, clips: [] },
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
          Zoom to fit
        </button>
        <button disabled={busy} onClick={() => void addMarker(frame)}>
          + Marker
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
      {batch && <div role="group" aria-label="Batch editing" className="batch-editor">
        <strong>{liveBatchIds.length} selected (linked pairs included)</strong>
        <label>Batch offset frames<input aria-label="Batch offset frames" type="number" step={1} value={Number.isNaN(batchOffset)?'':batchOffset} onChange={e=>setBatchOffset(e.currentTarget.valueAsNumber)}/></label>
        <button disabled={busy || !liveBatchIds.length || !Number.isInteger(batchOffset) || batchOffset===0} onClick={()=>void edit({type:'moveMany',clipIds:liveBatchIds,delta:batchOffset})}>Move selected</button>
        <button disabled={busy || !liveBatchIds.length} onClick={()=>void batchRemove()}>Delete selected clips</button>
        <button disabled={!liveBatchIds.length} onClick={()=>setBatchIds(new Set())}>Clear selection</button>
        <span>Click clip labels to select; trim and single-clip tools are disabled. Moves preserve relative timing and reject conflicts atomically.</span>
      </div>}
      <div className="transport">
        <button
          aria-label="Previous edit"
          disabled={!end || frame <= 0}
          onClick={() => seek(edges.filter((x) => x < frame).pop() ?? 0)}
        >
          ‹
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
          ›
        </button>
        <button aria-label="Previous frame" disabled={frame <= 0} onClick={()=>seek(frame-1)}>−1f</button>
        <button aria-label="Next frame" disabled={frame >= end} onClick={()=>seek(frame+1)}>+1f</button>
        <input aria-label="Scrub sequence" type="range" min={0} max={end} disabled={!end} value={Math.round(frame)} onChange={e=>seek(e.currentTarget.valueAsNumber)}/>
        <output aria-label="Playhead time">
          {timecode(frame,fps)} / {timecode(end,fps)}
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
        <span>Audio-master clock · {fps} fps</span>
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
        <div className="timeline-canvas" style={{ width: width + 150, minWidth: '100%' }}>
          <div className="timeline-ruler">
            <div className="ruler-label">TRACKS</div>
            <div
              className="ruler"
              style={{ width, flexGrow: 1 }}
              onClick={(event) =>
                seek(
                  Math.min(end, ((event.clientX - event.currentTarget.getBoundingClientRect().left) / zoom) * fps),
                )
              }
            >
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
          {project.tracks.map(row)}
          {!project.tracks.length && (
            <p className="timeline-empty">
              Start with a clip from the <a href={studioHref(project.id, 'media')}>media library</a>.
            </p>
          )}
        </div>
      </div>
      {!batch && clip && (
        <div className="clip-inspector" key={`${clip.id}-${project.revision}`}>
          <strong>Selected clip {clip.linkId ? '· linked A/V' : ''}</strong>
          <label>
            Start frame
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
            Trim in frame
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
            Trim out frame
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
          <a href={studioHref(project.id, 'finish')}>Inspector</a>
          {clip.linkId && (
            <>
              <label>
                Overlap frames
                <input
                  type="number"
                  min={1}
                  max={fps * 10}
                  value={handles}
                  onChange={(e) => setHandles(Math.max(1, Math.min(fps * 10, Math.round(Number(e.target.value)))))}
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
              <span>J/L cuts unlink the pair and need unused source audio.</span>
            </>
          )}
          <span>
            Source in: {clip.sourceIn} · Duration: {clip.duration} frames
          </span>
        </div>
      )}
      <p className="timeline-help">
        Top picture layer is foremost · Drag clips to move · Drag edges to trim · S to split · M to add a marker · Space to play · Ctrl/⌘ Z to undo
        · 50 edits per session
      </p>
    </section>
  );
}
