import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Play, Pause, X, Scan, Maximize2, Minimize2, MonitorPlay } from 'lucide-react';
import { timecode } from './sequence';
import { invoke } from '@tauri-apps/api/core';
import { native, useProject } from './store';
import { reframeFocusAt } from './analysis';
import { getEncoderPreference } from './preferences';
import type { Asset, Project } from './project';
import { audible, timelineEnd } from './timeline';
import { mediaUrl, TimelinePlayer } from './playback';
import { zoomAt } from './effects';
import { EffectPreview } from './EffectPreview';
import { PROXY_TOGGLED_EVENT, isProxyPreferred } from './ProxyToggle';

type Viewer = {
  project: Project | null;
  playing: boolean;
  frame: number;
  title: string;
  change: (update: { playing?: boolean; frame?: number; error?: string }) => void;
};
export function Preview() {
  const { project, playing, frame } = useProject();
  return (
    <Monitor project={project} playing={playing} frame={frame} title="Program" change={useProject.setState} />
  );
}
function Monitor({ project, playing, frame, title, change }: Viewer) {
  const faceTracks = useProject((s) => s.faceTracks);
  const [guides, setGuides] = useState(false);
  const [large, setLarge] = useState(false);
  useEffect(() => {
    if (!large) return;
    const exit = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLarge(false);
    };
    const reset = () => setLarge(false);
    window.addEventListener('keydown', exit);
    window.addEventListener('hashchange', reset);
    return () => {
      window.removeEventListener('keydown', exit);
      window.removeEventListener('hashchange', reset);
    };
  }, [large]);
  const video = useRef<HTMLVideoElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [url, setUrl] = useState('');
  const [sourceError, setSourceError] = useState('');
  const [attachmentVersion, setAttachmentVersion] = useState(0);
  const [proxyVersion, setProxyVersion] = useState(0);
  // Hardware-encoder status for preview proxy work (see media.rs
  // preview_encoder_status). The program monitor itself is a plain
  // <video> element decoded by the WebView, so there is nothing to
  // accelerate there; this note only covers the FFmpeg proxy encode.
  // Shown only when no hardware encoder is available. Probing is
  // advisory: preview works unchanged when it fails or is unavailable.
  type EncoderSelection = { encoder: string; hardware: boolean; note: string };
  const [encoderNote, setEncoderNote] = useState('');
  useEffect(() => {
    if (!native || title !== 'Program') return;
    let cancelled = false;
    void invoke<EncoderSelection>('preview_encoder_status', { preference: getEncoderPreference() })
      .then((selection) => {
        if (!cancelled && !selection.hardware) setEncoderNote(selection.note);
      })
      .catch(() => {
        /* Encoder probing is advisory only; preview works without it. */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    const refresh = () => setAttachmentVersion((v) => v + 1);
    window.addEventListener('studiocut-media-attached', refresh);
    return () => window.removeEventListener('studiocut-media-attached', refresh);
  }, []);
  useEffect(() => {
    const refresh = () => setProxyVersion((v) => v + 1);
    window.addEventListener(PROXY_TOGGLED_EVENT, refresh);
    return () => window.removeEventListener(PROXY_TOGGLED_EVENT, refresh);
  }, []);
  const active = project?.tracks
    .filter((t) => t.kind === 'video' && audible(t, project.tracks))
    .flatMap((t) => t.clips.filter((c) => c.start <= frame && c.start + c.duration > frame))[0];
  const asset = project?.assets.find((a) => a.id === active?.assetId);
  // Only the mixer owns sound. A muted or solo-excluded audio track
  // must never become audible through its corresponding video element.
  const speed = active?.effects?.finishing?.speed ?? 1;
  const zoom = zoomAt(
    active?.effects?.zoom ?? [],
    (frame - (active?.start ?? 0)) * speed + (active?.sourceIn ?? 0),
  );
  const transform = {
    transform: `scale(${zoom.scale})`,
    transformOrigin: `${zoom.x * 100}% ${zoom.y * 100}%`,
  };
  // Face-tracked reframe preview: when the active clip has a saved
  // face-tracked plan (Analysis §07), the monitor shows the plan's
  // target aspect with the media cover-cropped and panned to the
  // tracked face at the playhead. CSS approximation only — the exact
  // crop is applied by FFmpeg on export.
  const facePlan =
    active && faceTracks[active.id]?.method === 'face-tracked' ? faceTracks[active.id] : undefined;
  const faceFocus =
    facePlan && active && project
      ? reframeFocusAt(facePlan, (frame - active.start) / project.settings.fps)
      : null;
  const stageStyle: CSSProperties = facePlan
    ? {
        ...transform,
        aspectRatio: facePlan.target === '9:16' ? '9 / 16' : '1 / 1',
        height: '100%',
        width: 'auto',
        maxWidth: '100%',
      }
    : transform;
  // CSS-filter approximation of the finishing grade (brightness/contrast/
  // saturation) on the media element only — the LUT canvas overlay is a
  // sibling and is not filtered. Approximation only: the exact grade is
  // applied by FFmpeg on export.
  const finishing = active?.effects?.finishing;
  const grade =
    finishing && (finishing.brightness !== 0 || finishing.contrast !== 1 || finishing.saturation !== 1)
      ? `brightness(${1 + finishing.brightness}) contrast(${finishing.contrast}) saturate(${finishing.saturation})`
      : '';
  // The face-tracked media style combines the grade filter with the
  // cover-crop pan; it must come after `grade` is defined.
  const mediaStyle: CSSProperties | undefined =
    faceFocus || grade
      ? {
          ...(grade ? { filter: grade } : {}),
          ...(faceFocus
            ? {
                objectFit: 'cover',
                objectPosition: `${faceFocus.x * 100}% ${faceFocus.y * 100}%`,
                width: '100%',
                height: '100%',
              }
            : {}),
        }
      : undefined;
  const captions =
    project?.tracks
      .filter((t) => t.kind === 'caption' && audible(t, project.tracks))
      .flatMap((t) => t.clips)
      .filter((c) => frame >= c.start && frame < c.start + c.duration) ?? [];
  useEffect(() => {
    let cancelled = false;
    setUrl('');
    setSourceError('');
    if (asset) {
      // When the user prefers the proxy for this asset, try it first and
      // fall back to the original media on any error. Export always uses
      // the original.
      const load = async () => {
        if (isProxyPreferred(asset.id)) {
          try {
            const proxyUrl = await invoke<string>('proxy_playback_source', { id: asset.id });
            if (!cancelled) {
              setUrl(proxyUrl);
              return;
            }
          } catch {
            /* fall through to the original media */
          }
        }
        void mediaUrl(asset)
          .then((url) => {
            if (!cancelled) setUrl(url);
          })
          .catch((error) => {
            if (!cancelled) {
              setSourceError(String(error));
              change({ playing: false });
            }
          });
      };
      void load();
    }
    return () => {
      cancelled = true;
    };
  }, [asset?.id, asset?.sourcePath, asset?.modifiedNs, attachmentVersion, proxyVersion]);
  useEffect(() => {
    if (!project || !playing || !timelineEnd(project.tracks)) return;
    let live = true;
    const player = new TimelinePlayer(
      project,
      (frame) => live && change({ frame }),
      (error) => live && change({ playing: false, ...(error ? { error } : {}) }),
    );
    void player.play(frame).catch((error) => live && change({ playing: false, error: String(error) }));
    return () => {
      live = false;
      player.dispose();
    };
  }, [project, playing]);
  useEffect(() => {
    const element = video.current;
    if (!element || !active || !project || !url) return;
    element.muted = true;
    element.playbackRate = speed;
    const time = (active.sourceIn + (frame - active.start) * speed) / project.settings.fps;
    const synchronize = () => {
      if (Math.abs(element.currentTime - time) > (playing ? 0.08 : 0.001)) element.currentTime = time;
      if (playing && element.paused)
        void element.play().catch((error) => {
          if (error.name !== 'AbortError' && element.isConnected)
            change({ playing: false, error: 'Video playback failed. Check the media codec.' });
        });
      if (!playing) element.pause();
    };
    if (element.readyState) synchronize();
    else element.addEventListener('loadedmetadata', synchronize, { once: true });
    return () => element.removeEventListener('loadedmetadata', synchronize);
  }, [frame, playing, active, project, url, speed]);
  const ratio = facePlan
    ? facePlan.target === '9:16'
      ? 9 / 16
      : 1
    : project
      ? project.settings.width / project.settings.height
      : 16 / 9;
  return (
    <section className={'preview-player' + (large ? ' monitor-full' : '')} aria-label={title + ' preview'}>
      <div className="preview-heading">
        <MonitorPlay size={16} />
        <span>{title}</span>
        <span>
          {project?.settings.width} × {project?.settings.height} · {project?.settings.fps} fps
        </span>
        <button
          className="icon-button"
          title="Safe area guides"
          aria-label="Safe area guides"
          aria-pressed={guides}
          onClick={() => setGuides(!guides)}
        >
          <Scan size={16} />
        </button>
        {title === 'Program' && (
          <button
            className="icon-button"
            title="Expand monitor (Escape to exit)"
            aria-label={large ? 'Restore monitor' : 'Expand monitor'}
            onClick={() => setLarge(!large)}
          >
            {large ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        )}
      </div>
      <div className="preview-screen">
        <div
          className="program-canvas"
          style={{ aspectRatio: ratio, width: 'min(100cqw, ' + ratio * 100 + 'cqh)' }}
        >
          {sourceError ? (
            <p role="alert">{sourceError}</p>
          ) : asset && url ? (
            <div className="effect-stage" style={stageStyle}>
              {asset.kind === 'image' ? (
                <img ref={image} src={url} alt={asset.name} style={mediaStyle} />
              ) : (
                <video
                  muted
                  ref={video}
                  src={url}
                  playsInline
                  preload="auto"
                  style={mediaStyle}
                  onError={() => {
                    setSourceError(
                      'This video codec is not supported by this WebView. Use an H.264 MP4 or WebM source.',
                    );
                    change({ playing: false });
                  }}
                />
              )}
              {active?.effects?.lut && (
                <EffectPreview
                  key={`${url}:${active.effects.lut}`}
                  source={asset.kind === 'image' ? image : video}
                  image={asset.kind === 'image'}
                  preset={active.effects.lut}
                  frame={frame}
                />
              )}
            </div>
          ) : (
            <div className="preview-empty">
              <span>{asset ? 'Loading source…' : 'StudioCut'}</span>
              <p>
                {project && timelineEnd(project.tracks)
                  ? 'No visible video at the playhead'
                  : 'Add a clip to begin your edit'}
              </p>
            </div>
          )}
          {captions.map((c) => (
            <div key={c.id} className={`caption-overlay caption-${c.caption!.preset}`} aria-label="Captions">
              {c
                .caption!.words.filter((w) => w.end > c.sourceIn && w.start < c.sourceIn + c.duration)
                .map((word, i) => (
                  <span
                    key={i}
                    className={
                      frame - c.start + c.sourceIn >= word.start && frame - c.start + c.sourceIn < word.end
                        ? 'active-word'
                        : ''
                    }
                  >
                    {word.text}
                  </span>
                ))}
            </div>
          ))}
          {guides && <div className="safe-areas" aria-hidden="true" />}
        </div>
      </div>
      <div className="preview-footer">
        <code>{timecode(frame, project?.settings.fps ?? 30)}</code>
        <span>{active ? asset?.name : 'No visible picture'}</span>
        {grade && <span>Grade preview is approximate — exact grade applies on export</span>}
        {facePlan && (
          <span>
            Face-tracked {facePlan.target} preview is approximate — the exact crop applies on export
          </span>
        )}
        {encoderNote && <span>{encoderNote}</span>}
        <span>{playing ? 'Playing' : 'Paused'}</span>
      </div>
      {large && (
        <button
          className="button secondary"
          disabled={!project || !timelineEnd(project.tracks)}
          onClick={() => {
            if (project && frame >= timelineEnd(project.tracks)) useProject.getState().seek(0);
            change({ playing: !playing });
          }}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
      )}
    </section>
  );
}

// A screening has an independent clock. The saved project, history, selection
// and program playhead stay unchanged until an explicit source edit or approval.
export function Screening({
  project,
  source,
  close,
}: {
  project: Project;
  source?: Asset;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const end = timelineEnd(project.tracks);
  const fps = project.settings.fps;
  const [{ frame, playing, error }, setViewer] = useState({ frame: 0, playing: false, error: '' });
  const [range, setRange] = useState({ inFrame: 0, outFrame: end });
  const { inFrame, outFrame } = range;
  const change: Viewer['change'] = (patch) => setViewer((current) => ({ ...current, ...patch }));
  const seek = (f: number) =>
    change({ frame: Math.max(0, Math.min(end - 1, Math.floor(f))), playing: false });
  function mark(start: boolean) {
    const f = Math.min(Math.floor(frame), end - 1);
    if (start) setRange({ inFrame: f, outFrame: f >= outFrame ? end : outFrame });
    else setRange({ inFrame: f < inFrame ? 0 : inFrame, outFrame: f + 1 });
    change({ playing: false });
  }
  function toggle() {
    change({ playing: !playing, frame: frame >= end ? 0 : frame, error: '' });
  }
  useEffect(() => {
    useProject.setState({ playing: false });
    const el = dialog.current!;
    el.showModal();
    const leave = () => el.close();
    window.addEventListener('hashchange', leave);
    return () => window.removeEventListener('hashchange', leave);
  }, []);
  async function insert(append: boolean) {
    const state = useProject.getState();
    if (!source || !state.project || state.busy || state.project.id !== project.id) return;
    change({ playing: false });
    await state.edit({
      type: 'addClip',
      assetId: source.id,
      range,
      start: append ? timelineEnd(state.project.tracks) : Math.round(state.frame),
    });
    const error = useProject.getState().error;
    if (error) change({ error });
    else close();
  }
  return (
    <dialog
      ref={dialog}
      className="screening"
      aria-label={source ? 'Source monitor' : 'Draft screening'}
      onClose={close}
      onKeyDown={(e) => {
        if (e.altKey || e.metaKey || e.ctrlKey) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          seek(frame + (e.key === 'ArrowLeft' ? -1 : 1));
        }
        if (e.code === 'Space' && !(e.target as HTMLElement).closest('button')) {
          e.preventDefault();
          toggle();
        }
        if (source && ['i', 'o'].includes(e.key.toLowerCase())) mark(e.key.toLowerCase() === 'i');
      }}
    >
      <header>
        <strong>{source ? source.name : 'Preview selected edits'}</strong>
        <span>{source ? 'I / O to mark source frames' : 'Draft · timeline unchanged'}</span>
        <button className="icon-button" aria-label="Close monitor" onClick={close}>
          <X size={18} />
        </button>
      </header>
      <Monitor
        title={source ? 'Source' : 'Draft'}
        project={project}
        playing={playing}
        frame={frame}
        change={change}
      />
      <div className="screen-controls">
        <button
          className="button secondary"
          aria-label={playing ? 'Pause screening' : 'Play screening'}
          onClick={toggle}
        >
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <input
          type="range"
          aria-label="Screening frame"
          min={0}
          max={end - 1}
          value={Math.min(Math.floor(frame), end - 1)}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <code>{timecode(end, fps)}</code>
      </div>
      {source && (
        <div className="screen-controls">
          <button className="button secondary" onClick={() => mark(true)}>
            Mark in
          </button>
          <code>{timecode(inFrame, fps)}</code>
          <button className="button secondary" onClick={() => mark(false)}>
            Mark out
          </button>
          <code>{timecode(outFrame - 1, fps)}</code>
          <span>{outFrame - inFrame} frames</span>
          <button className="button secondary" onClick={() => void insert(false)}>
            Insert range
          </button>
          <button className="button primary" onClick={() => void insert(true)}>
            Append range
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </dialog>
  );
}
