import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Asset } from './project';
import { mediaUrl } from './playback';
import { timecode } from './sequence';
import { sourceFrameLimit, timelineEnd } from './timeline';
import { useProject } from './store';

/** Local source viewing and marks; only a successful typed timeline command mutates the project. */
export function SourceMonitor({ asset, close }: { asset: Asset; close: () => void }) {
  const project = useProject(s => s.project)!;
  const busy = useProject(s => s.busy);
  const opened = useRef({ id: project.id, revision: project.revision });
  const fps = project.settings.fps;
  const still = asset.kind === 'image';
  const limit = sourceFrameLimit(asset, fps);
  const initialOut = still ? Math.min(fps * 5, limit) : limit;
  const [at, setAt] = useState(0);
  const [markIn, setIn] = useState(0);
  const [markOut, setOut] = useState(initialOut);
  const [url, setUrl] = useState('');
  const [sourceError, setSourceError] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [attachmentVersion, setAttachmentVersion] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const media = useRef<HTMLMediaElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const trackValid = Number.isSafeInteger(markIn) && Number.isSafeInteger(markOut) && markIn >= 0 && markOut > markIn && markOut <= limit && (!still || markIn === 0);
  useEffect(() => {
    useProject.setState({playing:false});
    dialog.current?.showModal();
    const refresh = () => setAttachmentVersion(v => v + 1);
    const onNavigate = () => { media.current?.pause(); close(); };
    window.addEventListener('studiocut-media-attached', refresh);
    window.addEventListener('hashchange', onNavigate);
    return () => {
      media.current?.pause();
      window.removeEventListener('studiocut-media-attached', refresh);
      window.removeEventListener('hashchange', onNavigate);
    };
  }, []);
  useEffect(() => {
    let active = true;
    setUrl(''); setSourceError(''); setLoading(true);
    void mediaUrl(asset).then(value => { if (active) setUrl(value); }).catch(e => { if (active) setSourceError(String(e)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [asset.id, asset.modifiedNs, attachmentVersion]);
  function seek(frame: number) {
    const next = Math.min(limit, Math.max(0, Math.round(frame)));
    if (!Number.isFinite(next)) return;
    const el = media.current;
    if (el) {
      el.pause();
      if (el.readyState) el.currentTime = Math.min(Number.isFinite(el.duration) ? el.duration : next / fps, next / fps);
    }
    setAt(next);
  }
  function togglePlay() {
    const el = media.current;
    if (!el) return;
    if (!el.paused) { el.pause(); return; }
    if (at >= limit) { el.currentTime = 0; setAt(0); }
    useProject.setState({playing:false});
    void el.play().catch(e => setSourceError(`Playback failed: ${String(e)}`));
  }
  function mark(which: 'in' | 'out') {
    if (which === 'in') setIn(at);
    else setOut(at);
  }
  function key(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest('input,select,textarea')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); seek(at + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? fps : 1));
    } else if (!still && ['i','o'].includes(event.key.toLowerCase())) {
      event.preventDefault(); mark(event.key.toLowerCase() === 'i' ? 'in' : 'out');
    } else if (event.code === 'Space' && !(event.target as HTMLElement).closest('button,a,summary')) {
      event.preventDefault(); togglePlay();
    }
  }
  async function apply(mode: 'place' | 'insert' | 'append') {
    if (!trackValid || busy || submitting) return;
    const state = useProject.getState();
    if (state.project?.id !== opened.current.id || state.project.revision !== opened.current.revision) {
      setError('The project changed since opening this source. Close and reopen it to mark this edit against the current timeline.'); return;
    }
    setError(''); setSubmitting(true); media.current?.pause();
    await state.edit({type:'addClip',assetId:asset.id,start:mode==='append'?timelineEnd(state.project.tracks):Math.round(state.frame),mode:mode==='append'?'place':mode,sourceIn:markIn,duration:markOut-markIn});
    const result = useProject.getState();
    setSubmitting(false);
    if (result.project?.id === opened.current.id && result.project.revision !== opened.current.revision && !result.error) close();
    else setError(result.error || 'The timeline did not change. Try again.');
  }
  const bindMedia = useCallback((element: HTMLMediaElement | null) => {
    if (media.current && media.current !== element) media.current.pause();
    media.current = element;
  }, []);
  const mediaEvents = {
    onTimeUpdate: (event: React.SyntheticEvent<HTMLMediaElement>) => setAt(Math.min(limit, Math.max(0, Math.floor(event.currentTarget.currentTime * fps + 1e-6)))),
    onPlay: () => setPlaying(true), onPause: () => setPlaying(false), onEnded: () => setPlaying(false),
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => { event.currentTarget.currentTime = Math.min(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : at/fps, at/fps); },
    onError: () => { setSourceError('This media could not be played by the source monitor. Mark using verified source metadata or reattach an original with a supported codec.'); setPlaying(false); },
  };
  return <dialog className="source-monitor" ref={dialog} aria-label="Source monitor" onKeyDown={key} onCancel={event => { event.preventDefault(); if (!submitting) close(); }} onClose={close}>
    <header><div><span className="kicker">SOURCE MONITOR · ORIGINAL MEDIA</span><h2>{asset.name}</h2></div><button type="button" className="button secondary" disabled={submitting} onClick={close}>Close source</button></header>
    <p>Source marks are independent of the program timeline. Nothing changes until you place or insert.</p>
    <div className="source-display" tabIndex={0} aria-label="Original source preview">
      {url && asset.kind === 'video' && <video ref={bindMedia} src={url} playsInline preload="metadata" {...mediaEvents}/>}
      {url && asset.kind === 'audio' && <audio ref={bindMedia} src={url} preload="metadata" {...mediaEvents}/>}
      {url && still && <img src={url} alt={`Source ${asset.name}`}/>}
      {!url && <span>{loading ? 'Loading original…' : 'Source preview unavailable'}</span>}
      {url && asset.kind === 'audio' && <span>Audio source · listen using transport below</span>}
    </div>
    {sourceError && <p className="source-warning" role="status">{sourceError}</p>}
    {!still && <><div className="source-transport">
      <button className="button secondary" onClick={() => seek(at-1)} disabled={at<=0}>Previous frame</button>
      <button className="button secondary" onClick={togglePlay} disabled={!url || !!sourceError}>{playing ? 'Pause source' : 'Play source'}</button>
      <button className="button secondary" onClick={() => seek(at+1)} disabled={at>=limit}>Next frame</button>
      <label>Source playhead frame<input type="number" min={0} max={limit} step={1} value={at} onChange={e => { if(e.currentTarget.value !== '') seek(Number(e.currentTarget.value)); }}/></label>
    </div><input aria-label="Source scrubber" type="range" min={0} max={limit} step={1} value={at} onChange={e=>seek(Number(e.target.value))}/></>}
    <code>Source {timecode(at,fps)}</code>
    <div className="source-range">
      <label>Source In frame<input type="number" min={0} max={Math.max(0,limit-1)} step={1} disabled={still} value={Number.isNaN(markIn)?'':markIn} onChange={e=>setIn(e.currentTarget.valueAsNumber)}/></label>
      {!still && <button className="button secondary" onClick={()=>mark('in')}>Mark In (I)</button>}
      <label>{still ? 'Still duration frames' : 'Source Out frame (exclusive)'}<input type="number" min={1} max={limit} step={1} value={Number.isNaN(markOut)?'':markOut} onChange={e=>setOut(e.currentTarget.valueAsNumber)}/></label>
      {!still && <button className="button secondary" onClick={()=>mark('out')}>Mark Out (O)</button>}
      <button className="button secondary" onClick={()=>{setIn(0);setOut(initialOut);}}>Clear marks</button>
    </div>
    <p>{trackValid ? `${markOut-markIn} project-rate frames · ${((markOut-markIn)/fps).toFixed(3)} s · ${fps} fps` : 'Choose a valid In and exclusive Out within the source.'}</p>
    <p className="source-warning">Place uses a free compatible track. Insert shifts downstream clips at a clear boundary; timeline markers stay fixed. Video and its source audio remain linked.</p>
    {error && <p role="alert" className="error">{error}</p>}
    <footer><button className="button secondary" disabled={!trackValid||busy||submitting} onClick={()=>void apply('append')}>Append range</button><button className="button secondary" disabled={!trackValid||busy||submitting} onClick={()=>void apply('place')}>Place marked range</button><button className="button primary" disabled={!trackValid||busy||submitting} onClick={()=>void apply('insert')}>Insert marked range</button></footer>
  </dialog>;
}
