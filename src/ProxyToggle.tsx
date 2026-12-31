import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { native, useProject } from './store';
import { activeJob, publishJob, useJobs } from './jobRegistry';
import { audible, newId } from './timeline';
import { getEncoderPreference } from './preferences';

type ProxyStatus = {
  state: 'missing' | 'ready' | 'generating' | 'failed';
  proxyPath: string | null; width: number | null; height: number | null;
  sizeBytes: number | null; encoder: string | null; error: string | null;
};

/** Event dispatched when the proxy/original preference changes for an
 * asset. The preview player does not listen to it yet — the coordinator
 * wires `Preview` to `isProxyPreferred` (see the Phase 5 handover). */
export const PROXY_TOGGLED_EVENT = 'studiocut-proxy-toggled';

function preferenceKey(assetId: string) {
  return `studiocut-proxy-preferred:${assetId}`;
}

/** Whether the user prefers the proxy for this asset in preview.
 * Read by the preview player once it is connected to this preference. */
export function isProxyPreferred(assetId: string): boolean {
  return localStorage.getItem(preferenceKey(assetId)) === '1';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProxyToggle() {
  const { project, frame } = useProject();
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [useProxy, setUseProxy] = useState(false);
  const active = project?.tracks.filter(t => t.kind === 'video' && audible(t, project.tracks)).flatMap(t => t.clips.filter(c => c.start <= frame && c.start + c.duration > frame))[0];
  const asset = project?.assets.find(a => a.id === active?.assetId&&a.kind!=='scene3d');
  const assetId = asset?.id;
  const latestAsset = useRef(assetId);latestAsset.current=assetId;
  const activeProxyJob = useJobs(s=>Object.values(s.records).some(job=>job.id.startsWith(`proxy:${assetId}:`)&&activeJob(job)));

  const refresh = useCallback(async () => {
    if (!assetId || !native) { setStatus(null); return; }
    try {
      const found=await invoke<ProxyStatus>('proxy_status', { id: assetId });
      if(latestAsset.current===assetId)setStatus(found);
    } catch (e) { if(latestAsset.current===assetId)setError(String(e)); }
  }, [assetId]);

  useEffect(() => {
    setError('');setStatus(null);
    if (assetId) setUseProxy(isProxyPreferred(assetId));
    void refresh();
  }, [assetId, refresh]);

  // Native generation clones and verifies the source asset before work; it writes only the proxy cache.
  // Registry completion is independent of this panel's lifetime or the project remaining open.
  const runProxy = async (deleting=false) => {
    if (!native || !assetId || !asset || !project || busy || Object.values(useJobs.getState().records).some(job=>job.id.startsWith(`proxy:${assetId}:`)&&activeJob(job))) return;
    const job={id:`proxy:${assetId}:${newId()}`,projectId:project.id,label:deleting?'Delete proxy':'Generate 540p proxy',mutatesProject:false};
    setBusy(true);setError('');
    publishJob({...job,status:'running',detail:asset.name});
    try {
      const next=await invoke<ProxyStatus>(deleting?'delete_proxy':'generate_proxy',deleting?{id:assetId}:{id:assetId,preference:getEncoderPreference()});
      if(latestAsset.current===assetId)setStatus(next);
      const ok=deleting?next.state==='missing':next.state==='ready';
      if(ok){
        publishJob({...job,status:'succeeded',detail:`${asset.name} · ${deleting?'cache removed':`proxy ready${next.encoder?` · ${next.encoder}`:''}`}`});
        if(deleting){if(latestAsset.current===assetId)setUseProxy(false);localStorage.removeItem(preferenceKey(assetId));}
      }else{
        const reason=next.error||`Native cache operation returned ${next.state}; readiness not confirmed.`;
        publishJob({...job,status:next.state==='failed'?'failed':'unknown',detail:`${asset.name} · ${reason}`});
        if(latestAsset.current===assetId)setError(reason);
      }
    }catch(e){
      publishJob({...job,status:'failed',detail:`${asset.name} · ${String(e)}`});
      if(latestAsset.current===assetId)setError(String(e));
    }finally{setBusy(false);}
  };
  const togglePreference = () => {
    if (!assetId) return;
    const next = !useProxy;
    setUseProxy(next);
    localStorage.setItem(preferenceKey(assetId), next ? '1' : '0');
    window.dispatchEvent(new CustomEvent(PROXY_TOGGLED_EVENT, { detail: { assetId, useProxy: next } }));
  };

  if (!project) return null;
  return <section className="proxy-toggle" aria-label="Proxy workflow">
    <header><strong>Proxy</strong><span>540p PREVIEW PROXY</span></header>
    <p className="finish-note">
      Proxies are low-resolution copies for smoother preview. Originals are never modified. Export uses the original media unless the proxy option is enabled in the export settings.
    </p>
    {!native && <p className="finish-note">Proxy generation requires the desktop application.</p>}
    {!asset
      ? <p className="finish-note">Place the playhead over a video clip to manage its proxy.</p>
      : <>
        <p className="finish-note">{asset.name} — {status?.state === 'ready'
          ? `proxy ready · ${status.width} × ${status.height}${status.sizeBytes ? ` · ${formatBytes(status.sizeBytes)}` : ''}${status.encoder ? ` · encoder ${status.encoder}` : ''}`
          : status?.state === 'generating' ? 'proxy generating…'
          : status?.state === 'failed' ? `proxy generation failed${status.error ? `: ${status.error}` : ''}`
          : 'no proxy yet'}</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="button secondary" onClick={() => void runProxy()} disabled={!native || busy || activeProxyJob || status?.state === 'generating' || status?.state === 'ready'}>
            {busy || activeProxyJob ? 'Generating…' : status?.state === 'ready' ? 'Proxy ready' : 'Generate 540p proxy'}
          </button>
          {status?.state === 'ready' && <button className="button secondary" onClick={() => void runProxy(true)} disabled={!native || busy || activeProxyJob}>Delete proxy</button>}
          <button className="button secondary" onClick={() => void refresh()} disabled={!native || busy}>Refresh status</button>
        </div>
        {status?.state === 'ready' && <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, marginTop: 10 }}>
          <input type="checkbox" checked={useProxy} onChange={togglePreference} />
          Use proxy in preview for this clip
        </label>}
        {useProxy && status?.state === 'ready' && <p className="finish-note">Preference saved. The preview player switches to the proxy once the preview wiring is connected.</p>}
      </>}
  </section>;
}
