import { useShallow } from 'zustand/react/shallow';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AudioLines,
  Film,
  Plus,
  ListPlus,
  MoreHorizontal,
  BetweenHorizontalStart,
  FolderOpen,
  Import,
} from 'lucide-react';
import { native, useProject } from './store';
import type { Asset, Project } from './project';
import { validateProject } from './project';
import { timelineEnd, editTimeline } from './timeline';
import { attachMedia, attachedFile } from './playback';
import { Screening } from './Preview';
import { importBrowserFiles, usePoster } from './footage';

function MediaCard({ asset, missing, bins }: { asset: Asset; missing: boolean; bins: string[] }) {
  const { busy, renameAsset, removeAsset, relinkAsset } = useProject(
    useShallow(({ busy, renameAsset, removeAsset, relinkAsset }) => ({
      busy,
      renameAsset,
      removeAsset,
      relinkAsset,
    })),
  );
  const preview = usePoster(asset);
  const [screen, setScreen] = useState<Project | null>(null);
  function openSource() {
    const project = useProject.getState().project;
    if (!project) return;
    try {
      setScreen(
        editTimeline(
          { ...project, tracks: [], markers: [], assets: [asset] },
          { type: 'addClip', assetId: asset.id, start: 0 },
        ),
      );
    } catch (e) {
      setError(String(e));
    }
  }
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(asset.name);
  const [relinkPath, setRelinkPath] = useState('');
  const [binDraft, setBinDraft] = useState(asset.bin ?? '');
  const [newBin, setNewBin] = useState('');
  async function applyBin() {
    const bin = newBin.trim() || binDraft;
    if (bin === (asset.bin ?? '') || bin.length > 80) return;
    const project = useProject.getState().project;
    if (!project || busy) return;
    useProject.setState({ busy: true, playing: false });
    try {
      const next = native
        ? validateProject(await invoke<Project>('set_asset_bin', { assetId: asset.id, bin }))
        : validateProject({
            ...structuredClone(project),
            assets: project.assets.map((a) => (a.id === asset.id ? { ...a, bin } : a)),
            revision: project.revision + 1,
          });
      useProject.setState({
        project: next,
        saved: false,
        message: bin ? `“${asset.name}” moved to bin “${bin}”.` : `“${asset.name}” moved to Unsorted.`,
      });
      setNewBin('');
    } catch (e) {
      setError(String(e));
    } finally {
      useProject.setState({ busy: false });
    }
  }
  const peaks = preview.peaks;
  const bars = peaks
    ? Array.from({ length: Math.min(peaks.length, 80) }, (_, i) => {
        const count = Math.min(peaks.length, 80);
        const start = Math.floor((i * peaks.length) / count);
        const end = Math.max(start + 1, Math.floor(((i + 1) * peaks.length) / count));
        return Math.max(...peaks.slice(start, end));
      })
    : [];
  const append = (end: boolean) => {
    const { project, edit, frame } = useProject.getState();
    if (project)
      void edit({
        type: 'addClip',
        assetId: asset.id,
        start: end ? timelineEnd(project.tracks) : Math.round(frame),
      });
  };
  return (
    <article className="media-card">
      <div className="asset-item">
        <button
          className="media-art"
          title="Open source or drag to a track"
          disabled={missing || busy || (!native && !attachedFile(asset.id))}
          aria-label={'Open source ' + asset.name}
          onClick={openSource}
          draggable={!missing && !busy}
          onDragStart={(e) => e.dataTransfer.setData('application/studiocut-asset', asset.id)}
        >
          {preview.image ? (
            <img src={preview.image} draggable={false} alt={'Thumbnail of ' + asset.name} />
          ) : asset.kind === 'audio' ? (
            <AudioLines size={22} />
          ) : (
            <Film size={22} />
          )}
        </button>
        {screen && <Screening project={screen} source={asset} close={() => setScreen(null)} />}
        <button
          className="asset-info"
          aria-expanded={expanded}
          title={asset.name}
          onClick={() => setExpanded(!expanded)}
        >
          <strong>{asset.name}</strong>
          <span>
            {asset.kind} · {asset.duration === null ? 'Still' : asset.duration.toFixed(1) + ' s'}
            {asset.height ? ' · ' + asset.height + 'p' : ''}
          </span>
        </button>
        <button
          className="icon-button"
          title="Append to timeline"
          aria-label="Append to timeline"
          disabled={missing || busy}
          onClick={() => append(true)}
        >
          <ListPlus size={17} />
        </button>
        <button
          className="icon-button"
          title="Insert at playhead"
          aria-label="Insert at playhead"
          disabled={missing || busy}
          onClick={() => append(false)}
        >
          <BetweenHorizontalStart size={16} />
        </button>
        <button
          className="icon-button"
          title="Media details"
          aria-label={'Details for ' + asset.name}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
      {missing && (
        <p className="error" role="alert">
          Original missing. Relink below.
        </p>
      )}
      {!native && (!attachedFile(asset.id) || expanded) && (
        <label className="reattach">
          Reattach original
          <input
            aria-label={'Reattach ' + asset.name}
            type="file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              try {
                attachMedia(asset, file);
                setError('');
                useProject.setState({ playing: false, message: asset.name + ' attached for this session.' });
              } catch (e) {
                setError(String(e));
              }
              e.target.value = '';
            }}
          />
        </label>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {(expanded || missing) && (
        <div className="asset-details">
          <p>
            {[
              asset.width ? asset.width + ' × ' + asset.height : '',
              asset.videoCodec,
              asset.audioCodec,
              asset.fps ? asset.fps.toFixed(2) + ' fps' : '',
              asset.sampleRate ? asset.sampleRate / 1000 + ' kHz' : '',
              preview.error,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {bars.length > 0 && (
            <svg
              className="waveform"
              viewBox={'0 0 ' + bars.length * 3 + ' 40'}
              role="img"
              aria-label={'Waveform of ' + asset.name}
            >
              {bars.map((peak, i) => (
                <rect key={i} x={i * 3} y={20 - peak * 19} width="2" height={Math.max(1, peak * 38)} />
              ))}
            </svg>
          )}
          <details>
            <summary>Organize in bins</summary>
            <div className="media-bin">
              <label>
                Bin
                <select
                  aria-label={`Bin for ${asset.name}`}
                  value={binDraft}
                  onChange={(e) => setBinDraft(e.target.value)}
                >
                  <option value="">Unsorted</option>
                  {bins.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                New bin
                <input
                  aria-label={`New bin for ${asset.name}`}
                  value={newBin}
                  onChange={(e) => setNewBin(e.target.value)}
                  placeholder="New bin name…"
                  maxLength={80}
                />
              </label>
              <button
                className="button secondary"
                onClick={() => void applyBin()}
                disabled={!newBin.trim() && binDraft === (asset.bin ?? '')}
              >
                Set bin
              </button>
            </div>
          </details>
          <div className="asset-actions">
            <button
              className="text-button"
              disabled={busy}
              onClick={() => {
                setNameDraft(asset.name);
                setRenaming(!renaming);
              }}
            >
              Rename
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm('Remove ' + asset.name + ' from this project? The original stays untouched.')
                )
                  void removeAsset(asset.id);
              }}
            >
              Delete
            </button>
          </div>
          {renaming && (
            <form
              className="media-rename"
              onSubmit={(e) => {
                e.preventDefault();
                if (nameDraft.trim() && nameDraft.trim() !== asset.name)
                  void renameAsset(asset.id, nameDraft.trim());
                setRenaming(false);
              }}
            >
              <label>
                Rename media
                <input
                  aria-label={`Rename ${asset.name}`}
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  maxLength={120}
                />
              </label>
              <button className="button secondary" type="submit">
                Save name
              </button>
              <button className="text-button" type="button" onClick={() => setRenaming(false)}>
                Cancel
              </button>
            </form>
          )}
          {missing && native && (
            <form
              className="media-relink"
              onSubmit={(e) => {
                e.preventDefault();
                if (relinkPath.trim()) void relinkAsset(asset.id, relinkPath.trim());
              }}
            >
              <label>
                New location (absolute path)
                <input
                  aria-label={`Relink ${asset.name}`}
                  value={relinkPath}
                  onChange={(e) => setRelinkPath(e.target.value)}
                  placeholder="/new/location/clip.mp4"
                  spellCheck={false}
                />
              </label>
              <button className="button secondary" type="submit" disabled={!relinkPath.trim()}>
                Relink
              </button>
            </form>
          )}
        </div>
      )}
    </article>
  );
}

export function MediaLibrary() {
  const { project, busy, importMedia } = useProject(
    useShallow(({ project, busy, importMedia }) => ({ project, busy, importMedia })),
  );
  const picker = useRef<HTMLInputElement>(null);
  const [paths, setPaths] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'all' | 'video' | 'audio' | 'image'>('all');
  const [binFilter, setBinFilter] = useState<string>('all');
  const [missing, setMissing] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!native || !project) {
      setMissing(new Set());
      return;
    }
    let active = true;
    void invoke<string[]>('media_missing')
      .then((ids) => {
        if (active) setMissing(new Set(ids));
      })
      .catch(() => {
        if (active) setMissing(new Set());
      });
    return () => {
      active = false;
    };
  }, [project?.id, project?.revision]);
  if (!project)
    return (
      <div className="media-empty">
        <div className="stack-icon">
          <Film size={24} />
        </div>
        <h3>A home for your footage</h3>
        <p>Create a project to start organizing your next edit.</p>
        <span className="small-tag">NON-DESTRUCTIVE BY DESIGN</span>
      </div>
    );
  const bins = [...new Set(project.assets.map((a) => a.bin ?? '').filter(Boolean))].sort();
  const visible = project.assets.filter(
    (a) =>
      (kind === 'all' || a.kind === kind) &&
      (binFilter === 'all' || (a.bin ?? '') === binFilter) &&
      a.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <div className="media-library">
      <div className="panel-title">
        <FolderOpen size={17} />
        <h2>Media</h2>
        <span>{project.assets.length} files</span>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => (native ? void importMedia() : picker.current?.click())}
          aria-label="Import media"
        >
          <Import size={14} />
          Import
        </button>
      </div>
      {!native && (
        <input
          hidden
          aria-label="Import local files"
          type="file"
          multiple
          ref={picker}
          accept="audio/*,video/*,image/jpeg,image/png,image/webp"
          onChange={(e) => {
            void importBrowserFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      )}
      {native ? (
        <details>
          <summary>Import by local path</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void importMedia(
                paths
                  .split('\n')
                  .map((p) => p.trim())
                  .filter(Boolean),
              );
            }}
          >
            <label htmlFor="media-paths">Absolute file paths, one per line</label>
            <textarea
              id="media-paths"
              value={paths}
              onChange={(e) => setPaths(e.target.value)}
              rows={3}
              required
            />
            <button className="button secondary" disabled={busy || !paths.trim()}>
              Import paths
            </button>
          </form>
        </details>
      ) : (
        <details className="browser-limits">
          <summary>Local preview · 64 MB / 3 min each</summary>
          <p>
            Reattach files after reopening. Relink browser imports on desktop for FFmpeg export. Check for
            unsupported audio before editing.
          </p>
        </details>
      )}
      {busy && <p className="import-note">Processing media…</p>}
      {project.assets.length > 0 && (
        <div className="media-filter" role="search">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search media"
            aria-label="Search media by name"
          />
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as typeof kind)}
            aria-label="Filter media by kind"
          >
            <option value="all">All kinds</option>
            <option value="video">Video</option>
            <option value="audio">Audio</option>
            <option value="image">Images</option>
          </select>
          <span aria-live="polite">
            {visible.length} of {project.assets.length}
          </span>
        </div>
      )}
      {(bins.length > 0 || binFilter !== 'all') && (
        <div className="media-filter" role="group" aria-label="Filter media by bin">
          <button
            className={`toggle-button${binFilter === 'all' ? ' on' : ''}`}
            aria-pressed={binFilter === 'all'}
            onClick={() => setBinFilter('all')}
          >
            All bins
          </button>
          <button
            className={`toggle-button${binFilter === '' ? ' on' : ''}`}
            aria-pressed={binFilter === ''}
            onClick={() => setBinFilter('')}
          >
            Unsorted
          </button>
          {bins.map((b) => (
            <button
              key={b}
              className={`toggle-button${binFilter === b ? ' on' : ''}`}
              aria-pressed={binFilter === b}
              onClick={() => setBinFilter(b)}
            >
              {b}
            </button>
          ))}
        </div>
      )}
      {project.assets.length ? (
        visible.length ? (
          <div className="media-list">
            {visible.map((asset) => (
              <MediaCard
                key={`${asset.id}:${asset.modifiedNs}:${asset.bin}`}
                asset={asset}
                missing={missing.has(asset.id)}
                bins={bins}
              />
            ))}
          </div>
        ) : (
          <div className="media-empty">
            <Film size={24} />
            <h3>No matches</h3>
            <p>
              Nothing in the bin matches that search or filter. Clear it to see all {project.assets.length}{' '}
              assets.
            </p>
          </div>
        )
      ) : (
        <div className="media-empty">
          <Film size={28} />
          <h3>Bring in your footage</h3>
          <p>Choose video, audio or stills. Original files stay untouched.</p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => (native ? void importMedia() : picker.current?.click())}
          >
            <Plus size={15} />
            Choose files
          </button>
        </div>
      )}
    </div>
  );
}
