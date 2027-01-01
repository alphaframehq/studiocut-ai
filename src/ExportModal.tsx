import { useShallow } from 'zustand/react/shallow';
import { Exchange } from './Exchange';
import { useDeliveryQueue, startBatch, dropDelivery, addDelivery } from './deliveryQueue';
import { inspectSequence } from './sequence';
import { studioHref } from './routes';
import { useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useProject } from './store';
import { getEncoderPreference, getExportUseProxy, getStyleDna, setExportUseProxy } from './preferences';
import { mixerGainsForProject } from './AudioMixer';
import { activeFaceTracks } from './project';
import { renderPreflight } from './renderPreflight';
import { sceneDeliveryError, startSceneAwareExport, activeSceneAssets } from './sceneExport';
import './finishing.css';
import {
  useNativeExportJob,
  registerNativeExport,
  cancelNativeExport,
  type NativeExportJob as Job,
} from './nativeExportObserver';
const active = (job: Job | null) => !!job && ['probing', 'rendering', 'validating'].includes(job.state);
// Mirror of the Rust width() rule in filtergraph.rs (even-rounded 9:16).
const exportWidth = (aspect: string, height: number) =>
  aspect === 'vertical'
    ? Math.round((height * 9) / 16) % 2 === 1
      ? Math.round((height * 9) / 16) + 1
      : Math.round((height * 9) / 16)
    : aspect === 'square'
      ? height
      : (height * 16) / 9;
const presets = [
  { id: 'youtube', label: 'YouTube · 16:9', aspect: 'landscape', height: 1080, fill: 'fit' },
  { id: 'shorts', label: 'Shorts · 9:16', aspect: 'vertical', height: 1920, fill: 'cover' },
  { id: 'reels', label: 'Reels · 9:16', aspect: 'vertical', height: 1920, fill: 'cover' },
] as const;
export function ExportModal({ hidden = false }: { hidden?: boolean }) {
  const { project, busy, recovery } = useProject(useShallow(({ frame: _frame, ...rest }) => rest));
  const faceTracks = project ? activeFaceTracks(project) : {};
  const dialog = useRef<HTMLDialogElement>(null);
  const { job, projectId: jobProject, connectionError, cancellationRequested } = useNativeExportJob();
  const [pending, setPending] = useState(false),
    [error, setError] = useState('');
  const [container, setContainer] = useState('mp4'),
    [height, setHeight] = useState(1080),
    [fps, setFps] = useState(30),
    [encoder, setEncoder] = useState<string>(getEncoderPreference),
    [output, setOutput] = useState('');
  const [aspect, setAspect] = useState('landscape'),
    [fill, setFill] = useState('fit'),
    [preset, setPreset] = useState<string>('youtube');
  const [useProxy, setUseProxy] = useState(getExportUseProxy);
  const master = encoder === 'prores_ks';
  const masterError = master && (container !== 'mov' || useProxy);
  // Face tracks for cover export: clips in this project with a saved
  // face-tracked plan (Analysis §07) whose target matches the export
  // aspect. Only built for cover exports; fit exports and clips
  // without a plan stay centred.
  const exportFaceTracks: Record<string, { tSeconds: number; focusX: number; focusY: number }[]> = (() => {
    if (fill !== 'cover' || !project) return {};
    const wanted = aspect === 'vertical' ? '9:16' : aspect === 'square' ? '1:1' : null;
    if (!wanted) return {};
    const tracks: Record<string, { tSeconds: number; focusX: number; focusY: number }[]> = {};
    for (const track of project.tracks)
      for (const clip of track.clips) {
        const plan = faceTracks[clip.id];
        if (plan && plan.target === wanted && plan.keyframes.length) {
          tracks[clip.id] = plan.keyframes.map((k) => ({
            tSeconds: k.tSeconds,
            focusX: k.focusX,
            focusY: k.focusY,
          }));
        }
      }
    return tracks;
  })();
  const faceTrackCount = Object.keys(exportFaceTracks).length;
  const coverage = useMemo(() => project && inspectSequence(project), [project]);
  const preflight = project ? renderPreflight(project, fps) : null;
  const sceneCount = project ? activeSceneAssets(project).length : 0;
  const sceneError = project ? sceneDeliveryError(project, { height, fps, aspect, fill, useProxy }) : null;
  const hasClips = !!preflight?.activeMediaClips;
  function matchCanvas() {
    if (!project) return;
    const { width, height, fps } = project.settings;
    const format = width === height ? 'square' : width < height ? 'vertical' : 'landscape';
    setAspect(format);
    setFill('fit');
    setPreset('canvas');
    setFps(fps);
    setHeight(format === 'vertical' ? 1920 : height === 2160 ? 2160 : 1080);
  }
  function changeContainer(next: string) {
    setContainer(next);
    setOutput((path) => path.replace(/\.(mp4|mov)$/i, '.' + next));
    if (next !== 'mov' && master) {
      setEncoder(getEncoderPreference());
      setPreset('custom');
    }
  }
  function selectMaster() {
    matchCanvas();
    changeContainer('mov');
    setEncoder('prores_ks');
    setUseProxy(false);
    setPreset('master');
  }
  async function choose() {
    setPending(true);
    setError('');
    try {
      const path = await invoke<string | null>('choose_export_path', { container });
      if (path) setOutput(path);
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }
  const queue = useDeliveryQueue();
  const deliverySettings = () => ({
    container,
    height,
    fps,
    encoder,
    aspect,
    fill,
    useProxy,
    trackGains: mixerGainsForProject(
      project!,
      project!.tracks.filter((t) => t.kind === 'audio').map((t) => t.id),
    ),
    faceTracks: exportFaceTracks,
  });
  const close = () => {
    dialog.current?.close();
  };
  return (
    <>
      {!hidden && (
        <button
          className="button primary"
          disabled={!project || busy || !!recovery}
          onClick={() => {
            setError('');
            if (!active(job)) {
              setEncoder(getEncoderPreference());
              setUseProxy(getExportUseProxy());
              matchCanvas();
            }
            useProject.setState({ playing: false });
            dialog.current?.showModal();
          }}
        >
          Export
        </button>
      )}
      <dialog ref={dialog} className="export-dialog" aria-labelledby="export-title">
        <header>
          <div>
            <span className="finish-kicker">LOCAL RENDER ENGINE</span>
            <h2 id="export-title">Export your cut</h2>
          </div>
          <button aria-label="Close export" onClick={close}>
            Close
          </button>
        </header>
        <p>
          Originals stay untouched. The finished file appears only after FFprobe validation. Existing files
          are never overwritten.
        </p>
        {!isTauri() && (
          <p className="finish-warning" role="status">
            Export requires the desktop app and installed FFmpeg / FFprobe. Browser preview cannot render
            local media.
          </p>
        )}
        {!hasClips && (
          <p role="status" className="finish-warning">
            Add or enable a video, still image or audio clip before exporting. Muted and solo-excluded tracks
            do not count.
          </p>
        )}
        {project && coverage && coverage.end > 0 && (
          <div className="export-checks">
            <span>{coverage.issues.length} picture or audio gaps</span>
            <a href={studioHref(project.id, 'review')} onClick={close}>
              Review sequence checks →
            </a>
          </div>
        )}
        {preflight && (
          <section aria-label="Render preflight">
            <p>
              {preflight.activeMediaClips} active media clips · {preflight.limit} decoder budget per range ·{' '}
              {preflight.durationSeconds.toFixed(1)} seconds · {preflight.videoClips} picture +{' '}
              {preflight.audioClips} audio entries.
            </p>
            {preflight.error && (
              <p className="finish-warning" role="alert">
                {preflight.error}
              </p>
            )}
            {sceneError && (
              <p className="finish-warning" role="alert">
                {sceneError}
              </p>
            )}
            {sceneCount > 0 && (
              <p role="status">
                {sceneCount} editable 3D {sceneCount === 1 ? 'scene' : 'scenes'} · frame-indexed local
                rendering with bounded native streaming; no scene is flattened in the project.
              </p>
            )}
            {preflight.warning && <p className="finish-warning">{preflight.warning}</p>}
          </section>
        )}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              !project ||
              !isTauri() ||
              !hasClips ||
              preflight?.error ||
              sceneError ||
              masterError ||
              queue.running ||
              queue.items.length ||
              pending ||
              active(job)
            )
              return;
            if (!output.toLowerCase().endsWith('.' + container)) {
              setError('Choose a file ending in .' + container);
              return;
            }
            setPending(true);
            setError('');
            try {
              registerNativeExport(
                await startSceneAwareExport(project, output, deliverySettings()),
                project.id,
              );
            } catch (e) {
              setError(String(e));
            } finally {
              setPending(false);
            }
          }}
        >
          <fieldset disabled={active(job) || pending || queue.running}>
            <legend>Output settings</legend>
            <div className="finish-grid" role="group" aria-label="Platform preset">
              <button
                className="button secondary"
                type="button"
                aria-pressed={preset === 'canvas'}
                onClick={matchCanvas}
              >
                Project canvas
              </button>
              <button
                className="button secondary"
                type="button"
                aria-pressed={preset === 'style'}
                onClick={() => {
                  const dna = getStyleDna();
                  setAspect(dna.aspect);
                  setFill(dna.fill);
                  setHeight(dna.aspect === 'vertical' ? 1920 : 1080);
                  setPreset('style');
                }}
              >
                My style
              </button>
              <button
                className={`button secondary${master ? ' preset-on' : ''}`}
                type="button"
                aria-pressed={master}
                onClick={selectMaster}
              >
                Master · ProRes 422 MOV
              </button>
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`button secondary${preset === p.id ? ' preset-on' : ''}`}
                  aria-pressed={preset === p.id}
                  onClick={() => {
                    if (master) {
                      changeContainer('mp4');
                      setEncoder(getEncoderPreference());
                    }
                    setPreset(p.id);
                    setAspect(p.aspect);
                    setHeight(p.height);
                    setFill(p.fill);
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="finish-grid">
              <label>
                Aspect
                <select
                  value={aspect}
                  onChange={(e) => {
                    setAspect(e.target.value);
                    setHeight(e.target.value === 'vertical' ? 1920 : 1080);
                    setPreset('custom');
                  }}
                >
                  <option value="landscape">16:9 · Landscape</option>
                  <option value="vertical">9:16 · Vertical</option>
                  <option value="square">1:1 · Square</option>
                </select>
              </label>
              <label>
                Frame fill
                <select
                  value={fill}
                  onChange={(e) => {
                    setFill(e.target.value);
                    setPreset('custom');
                  }}
                >
                  <option value="fit">Fit · bars added</option>
                  <option value="cover">Cover · fills frame, crops edges</option>
                </select>
              </label>
              <label>
                Container
                <select value={container} onChange={(e) => changeContainer(e.target.value)}>
                  <option value="mp4">MP4</option>
                  <option value="mov">MOV</option>
                </select>
              </label>
              <label>
                Resolution
                <select
                  value={height}
                  onChange={(e) => {
                    setPreset('custom');
                    setHeight(Number(e.target.value));
                  }}
                >
                  <option value={360}>{exportWidth(aspect, 360)} × 360 · Review copy</option>
                  <option value={1080}>{exportWidth(aspect, 1080)} × 1080</option>
                  {aspect === 'vertical' && <option value={1920}>1080 × 1920 · Full HD</option>}
                  <option value={2160}>{exportWidth(aspect, 2160)} × 2160</option>
                </select>
              </label>
              <label>
                Frame rate
                <select value={fps} onChange={(e) => setFps(Number(e.target.value))}>
                  {[24, 25, 30, 50, 60].map((n) => (
                    <option key={n} value={n}>
                      {n} fps
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Encoder
              <select
                aria-label="Encoder"
                value={encoder}
                onChange={(e) => {
                  setEncoder(e.target.value);
                  if (e.target.value === 'prores_ks') {
                    changeContainer('mov');
                    setUseProxy(false);
                    setPreset('master');
                  } else if (master) setPreset('custom');
                }}
              >
                <option value="auto">Auto · probe hardware, then CPU</option>
                <option value="libx264">libx264 · CPU</option>
                <option value="h264_nvenc">NVIDIA · H.264</option>
                <option value="hevc_videotoolbox">Apple VideoToolbox · HEVC</option>
                <option value="h264_amf">AMD AMF · H.264</option>
                <option value="h264_qsv">Intel Quick Sync · H.264</option>
                <option value="prores_ks">ProRes 422 Standard · 24-bit PCM (MOV)</option>
              </select>
            </label>
            <small>
              {master
                ? 'The selected FFmpeg must pass a real ProRes / PCM MOV probe at this resolution and frame rate; no codec fallback is used. '
                : 'Each hardware candidate runs a real encode probe. If unavailable, libx264 CPU fallback is disclosed below. '}
              {fill === 'cover'
                ? `Cover fills the frame edge to edge; the sides or top and bottom are cropped. ${faceTrackCount > 0 ? `The crop follows the tracked face in ${faceTrackCount} clip${faceTrackCount === 1 ? '' : 's'} with a saved face-tracked plan; other clips stay centred.` : 'Plan a face-tracked reframe in Analysis §07 to make the crop follow a face; otherwise it stays centred.'}`
                : 'Fit keeps the whole frame; bars fill the unused space.'}
            </small>
            {master && (
              <p className="finish-warning" role="status">
                Mezzanine delivery: ProRes 422 Standard (10-bit 4:2:2 encoding) + stereo 48 kHz 24-bit PCM.
                The current 8-bit compositing pipeline is unchanged; this is not HDR, RAW preservation or
                color-managed mastering. Use original media and allow substantial free disk space.
              </p>
            )}
            {masterError && (
              <p className="finish-warning" role="alert">
                Master export requires MOV and original media.
              </p>
            )}
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={useProxy}
                disabled={master}
                onChange={(e) => {
                  const next = e.target.checked;
                  setUseProxy(next);
                  setExportUseProxy(next);
                }}
                style={{ marginTop: 2 }}
              />
              <span>Render from 540p proxy files when available</span>
            </label>
            {useProxy && (
              <p className="finish-warning" role="status">
                Proxy export is lower resolution (540p). Clips without a ready proxy use the original media.
                The export summary states how many clips used proxies. Original files are never modified.
              </p>
            )}
            <label>
              Absolute output path
              <input
                required
                value={output}
                onChange={(e) => setOutput(e.target.value)}
                placeholder={`Full path to a new .${container} file`}
              />
            </label>
            <div className="director-actions">
              {isTauri() && (
                <button className="button secondary" type="button" onClick={() => void choose()}>
                  Browse…
                </button>
              )}
              {isTauri() && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={
                    !hasClips ||
                    !!preflight?.error ||
                    !!sceneError ||
                    masterError ||
                    !output.trim() ||
                    queue.items.length >= 8
                  }
                  onClick={() => {
                    if (!project) return;
                    try {
                      addDelivery(project, output, deliverySettings());
                      setOutput('');
                      setError('');
                    } catch (e) {
                      setError(String(e));
                    }
                  }}
                >
                  Add to queue
                </button>
              )}
              <button
                className="button primary"
                type="submit"
                disabled={
                  !!queue.items.length ||
                  !isTauri() ||
                  !hasClips ||
                  !!preflight?.error ||
                  !!sceneError ||
                  masterError ||
                  !output.trim()
                }
              >
                Start export
              </button>
            </div>
          </fieldset>
        </form>
        {project && (
          <Exchange
            key={project.id + ':' + project.revision}
            project={project}
            disabled={busy || queue.running || pending || active(job)}
          />
        )}
        {isTauri() && (queue.items.length > 0 || queue.message) && (
          <section aria-label="Delivery queue">
            <h3>Delivery queue · {queue.items.length} waiting</h3>
            {queue.items.length > 0 && (
              <p>Session only. Edits clear waiting outputs. A failed or cancelled render stops the batch.</p>
            )}
            {queue.items.map((item) => (
              <p key={item.id}>
                {item.output} ·{' '}
                {item.settings.stemTrackId
                  ? 'WAV · ' + project?.tracks.find((t) => t.id === item.settings.stemTrackId)?.name
                  : item.settings.height +
                    'p · ' +
                    item.settings.fps +
                    ' fps · ' +
                    item.settings.encoder}{' '}
                · r{item.revision}
                <button className="button secondary" onClick={() => dropDelivery(item.id)}>
                  Remove from queue
                </button>
              </p>
            ))}
            {queue.items.length > 0 && !queue.running && (
              <button
                className="button primary"
                disabled={pending || active(job) || busy}
                onClick={() => void startBatch()}
              >
                Start queue
              </button>
            )}
            {queue.message && <p role="status">{queue.message}</p>}
          </section>
        )}
        {job && (
          <section className="export-progress" aria-live="polite">
            <strong>
              {job.state} · {Math.round(job.progress * 100)}%
            </strong>
            <progress aria-label="Export progress" max={1} value={job.progress} />
            <p>{job.disclosure}</p>
            <small>
              {job.output} ·{' '}
              {jobProject === null
                ? 'Project not reported'
                : jobProject === project?.id
                  ? 'Current project'
                  : 'Another project'}
            </small>
            {job.error && <p role="alert">{job.error}</p>}
            {active(job) && (
              <button
                disabled={cancellationRequested === job.id}
                onClick={async () => {
                  try {
                    await cancelNativeExport(job.id);
                  } catch (e) {
                    setError(String(e));
                  }
                }}
              >
                {cancellationRequested === job.id ? 'Cancellation requested' : 'Cancel export'}
              </button>
            )}
          </section>
        )}
        {connectionError && <p role="alert">{connectionError}</p>}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <footer>
          Closing this window leaves the desktop export running. Monitor progress in Jobs or reopen this
          dialog.
        </footer>
      </dialog>
    </>
  );
}
