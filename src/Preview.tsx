import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { native, useProject } from './store';
import { reframeFocusAt } from './analysis';
import { getEncoderPreference } from './preferences';
import { audible, timelineEnd, type Clip } from './timeline';
import { activeFaceTracks, type Asset, type FaceTrack } from './project';
import { mediaUrl, TimelinePlayer } from './playback';
import { zoomAt } from './effects';
import { EffectPreview } from './EffectPreview';
import { PROXY_TOGGLED_EVENT, isProxyPreferred } from './ProxyToggle';
import { pictureLayers, transformAt } from './previewComposition';
import { maskStyle } from './maskPreview';
import { SceneCanvas } from './SceneCanvas';
import './previewComposition.css';

function PictureLayer({ asset, clip, trackName, frame, fps, playing, facePlan, attachmentVersion, proxyVersion, sceneWidth, sceneHeight }: {
  asset: Asset; clip: Clip; trackName: string; frame: number; fps: number; playing: boolean;
  facePlan?: FaceTrack; attachmentVersion: number; proxyVersion: number; sceneWidth:number; sceneHeight:number;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const sceneCanvas=useRef<HTMLCanvasElement>(null);
  const sceneAsset=asset.kind==='scene3d';
  const [source, setSource] = useState<{ url: string; proxy: boolean } | null>(null);
  const [sourceError, setSourceError] = useState('');
  const [fallback, setFallback] = useState(false);
  const [proxyFailed, setProxyFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setSource(null); setSourceError(''); setFallback(false); setProxyFailed(false);
    if(sceneAsset)return;
    const load = async () => {
      if (native && isProxyPreferred(asset.id)) {
        try {
          const path = await invoke<string>('proxy_playback_source', { id: asset.id });
          if (!cancelled) setSource({ url: convertFileSrc(path), proxy: true });
          return;
        } catch { if (!cancelled) setFallback(true); }
      }
      const url = await mediaUrl(asset);
      if (!cancelled) setSource({ url, proxy: false });
    };
    void load().catch(error => {
      if (!cancelled) { setSourceError(String(error)); useProject.setState({ playing: false }); }
    });
    return () => { cancelled = true; };
  }, [asset, attachmentVersion, proxyVersion]);
  useEffect(() => {
    if (sceneAsset||!proxyFailed) return;
    let cancelled = false;
    setFallback(true); setSource(null);
    void mediaUrl(asset).then(url => {
      if (!cancelled) setSource({ url, proxy: false });
    }).catch(error => {
      if (!cancelled) { setSourceError(String(error)); useProject.setState({ playing: false }); }
    });
    return () => { cancelled = true; };
  }, [asset, proxyFailed]);
  const speed = clip.effects?.finishing?.speed ?? 1;
  const sourceFrame = clip.sourceIn + (frame - clip.start)*speed;
  const zoom = zoomAt(clip.effects?.zoom ?? [], sourceFrame);
  const finish = clip.effects?.finishing;
  const transform = transformAt(finish?.transforms ?? [], sourceFrame);
  const faceFocus = facePlan ? reframeFocusAt(facePlan, (frame - clip.start) / fps) : null;
  const grade = finish && (finish.brightness !== 0 || finish.contrast !== 1 || finish.saturation !== 1)
    ? `brightness(${Math.max(0, 1 + finish.brightness)}) contrast(${finish.contrast}) saturate(${finish.saturation})` : '';
  const mediaStyle: CSSProperties = faceFocus ? { objectFit: 'cover', objectPosition: `${faceFocus.x*100}% ${faceFocus.y*100}%` } : {};
  useEffect(() => {
    const element = video.current;
    if (!element || !source?.url) return;
    // Only the audio-clock mixer owns sound; never unmute the video element.
    element.muted = true;
    const time = sourceFrame / fps;
    const sync = () => {
      try {
        element.playbackRate = speed;
        if (Math.abs(element.currentTime - time) > (playing ? 0.08 : 0.001)) element.currentTime = time;
        if (playing && element.paused) void element.play().catch(error => {
          if (element.isConnected && useProject.getState().playing) useProject.setState({ playing: false, error: `Video playback failed: ${error}` });
        });
        if (!playing) element.pause();
      } catch (error) {
        useProject.setState({ playing: false, error: `Video playback failed: ${error}` });
      }
    };
    if (element.readyState) sync();
    else element.addEventListener('loadedmetadata', sync, { once: true });
    return () => element.removeEventListener('loadedmetadata', sync);
  }, [sourceFrame, fps, playing, source, speed]);
  function onMediaError() {
    if (source?.proxy && !proxyFailed) { setProxyFailed(true); return; }
    setSourceError('Source cannot be decoded by this WebView. Try a compatible H.264 proxy or relink the original media.');
    useProject.setState({ playing: false });
  }
  return <div className={`picture-layer${sceneAsset?' scene-picture-layer':''}`} data-track={trackName} data-clip-id={clip.id} aria-label={`Picture layer: ${trackName} — ${asset.name}`}>
    <div className="picture-transform" style={{ transform: `translate(${transform.x*100}%, ${transform.y*100}%) scale(${transform.scale})`, opacity: transform.opacity }}>
      <div className="picture-crop" style={maskStyle(finish?.mask)}>
        <div className="effect-stage picture-zoom" style={{ transform: `scale(${zoom.scale})`, transformOrigin: `${zoom.x*100}% ${zoom.y*100}%`, filter: grade || undefined }}>
          {sceneAsset ? (asset.scene3d ? <SceneCanvas scene={asset.scene3d} frame={sourceFrame} width={sceneWidth} height={sceneHeight} canvasRef={sceneCanvas} label={`Live 3D layer ${asset.name}`} onFailure={()=>useProject.setState({playing:false})}/> : <p role="alert" className="picture-layer-notice">Scene data missing; cannot render this 3D layer.</p>) : source?.url && (asset.kind === 'image'
            ? <img key={source.url} ref={image} src={source.url} alt={asset.name} style={mediaStyle} onError={onMediaError} />
            : <video key={source.url} muted ref={video} src={source.url} playsInline preload="auto" style={mediaStyle} onError={onMediaError} />)}
          {!sceneAsset&&source?.url && !finish?.cube && clip.effects?.lut && <EffectPreview key={`${source.url}:${clip.effects.lut}`} source={asset.kind === 'image' ? image : video} image={asset.kind === 'image'} preset={clip.effects.lut} frame={frame} />}
          {!sceneAsset&&!source && !sourceError && <span className="picture-status">Loading {asset.name}…</span>}
          {source && !source.url && <span className="picture-status">No playable address returned for {asset.name}.</span>}
        </div>
      </div>
    </div>
    {sourceError && <p className="picture-layer-notice" role="alert">{asset.name}: {sourceError}</p>}
    {fallback && !sourceError && <small className="picture-layer-notice">Proxy unavailable · using original</small>}
  </div>;
}

export function Preview() {
  const { project, playing, frame } = useProject();
  const faceTracks = project ? activeFaceTracks(project) : {};
  const screen = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [attachmentVersion, setAttachmentVersion] = useState(0);
  const [proxyVersion, setProxyVersion] = useState(0);
  const [encoderNote, setEncoderNote] = useState('');
  useEffect(() => {
    if (!native) return;
    let cancelled = false;
    void invoke<{ hardware: boolean; note: string }>('preview_encoder_status', { preference: getEncoderPreference() })
      .then(selection => { if (!cancelled && !selection.hardware) setEncoderNote(selection.note); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    const element = screen.current;
    if (!element) return;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setViewport({ width, height });
    });
    observer.observe(element); return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const attachment = () => setAttachmentVersion(v => v + 1);
    const proxy = () => setProxyVersion(v => v + 1);
    window.addEventListener('studiocut-media-attached', attachment);
    window.addEventListener(PROXY_TOGGLED_EVENT, proxy);
    return () => {
      window.removeEventListener('studiocut-media-attached', attachment);
      window.removeEventListener(PROXY_TOGGLED_EVENT, proxy);
    };
  }, []);
  useEffect(() => {
    if (!project || !playing || !timelineEnd(project.tracks)) return;
    const player = new TimelinePlayer(project, frame => useProject.setState({ frame }),
      error => useProject.setState({ playing: false, ...(error ? { error } : {}) }));
    void player.play(useProject.getState().frame).catch(error => useProject.setState({ playing: false, error: String(error) }));
    return () => player.dispose();
  }, [project, playing]);
  const layers = project ? pictureLayers(project, frame) : [];
  const top = layers.at(-1);
  // Maintain the existing single-shot tracked crop preview. Multiple layers stay
  // on the project canvas; the export-only cover crop may differ.
  const facePlan = top && layers.length === 1 && faceTracks[top.clip.id] ? faceTracks[top.clip.id] : undefined;
  const settings = project?.settings;
  const ratio = facePlan ? (facePlan.target === '9:16' ? 9/16 : 1) : settings ? settings.width / settings.height : 16/9;
  const width = Math.min(viewport.width, viewport.height * ratio);
  const sceneWidth=Math.max(1,Math.round(Math.min(width,1280,settings?.width??1280)));
  const sceneHeight=Math.max(1,Math.round(sceneWidth/ratio));
  const captions = project?.tracks.filter(t => t.kind === 'caption' && audible(t, project.tracks)).flatMap(t => t.clips).filter(c => frame >= c.start && frame < c.start + c.duration) ?? [];
  const hasGrade = layers.some(({clip}) => {
    const f = clip.effects?.finishing;
    return clip.effects?.lut || (f && (f.brightness !== 0 || f.contrast !== 1 || f.saturation !== 1 || f.balance.some(v => v !== 0) || f.cube));
  });
  return <section className="preview-player" aria-label="Program preview">
    <div className="preview-heading"><span>PROGRAM MONITOR</span><span>{settings?.width} × {settings?.height}</span></div>
    <div ref={screen} className="preview-screen">
      <div className="picture-composition" aria-label="Layered picture" style={{ width, height: width/ratio }}>
        {layers.length ? layers.map(({clip, asset, track}) => <PictureLayer key={clip.id} {...{ clip, asset, trackName: track.name, frame, fps: settings!.fps, playing, facePlan, attachmentVersion, proxyVersion, sceneWidth, sceneHeight }} />) :
          <div className="preview-empty"><span>StudioCut</span><p>{project && timelineEnd(project.tracks) ? 'No visible video at the playhead' : 'Add a clip to begin your edit'}</p></div>}
        {captions.map(c => <div key={c.id} className={`caption-overlay caption-${c.caption!.preset}`} aria-label="Captions">{c.caption!.words.filter(w => w.end > c.sourceIn && w.start < c.sourceIn + c.duration).map((word, i) => <span key={i} className={frame - c.start + c.sourceIn >= word.start && frame - c.start + c.sourceIn < word.end ? 'active-word' : ''}>{word.text}</span>)}</div>)}
      </div>
    </div>
    <div className="preview-footer"><span>{top ? `${top.asset.name} · ${layers.length} picture layer${layers.length === 1 ? '' : 's'}` : 'No visible picture'}</span>
      {hasGrade && <span>Grade preview is approximate; custom LUT and RGB balance are export-only.{layers.some(({asset,clip})=>asset.kind==='scene3d'&&clip.effects?.lut)?' 3D LUT presets apply on export.':''}</span>}
      {facePlan && <span>Face-tracked {facePlan.target} preview is approximate — exact crop applies on export.</span>}
      {!facePlan && layers.some(({clip}) => !!faceTracks[clip.id]) && <span>Multiple layers use the project canvas; tracked cover crop applies on export.</span>}
      {encoderNote && <span>{encoderNote}</span>}
      <span>{playing ? 'Playing · audio clock' : 'Paused'}</span></div>
  </section>;
}
