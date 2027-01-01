import { useState } from 'react';
import { Box, Film, Music2 } from 'lucide-react';
import { useProject } from './store';
import type { Asset } from './project';
import { studioHref } from './routes';
import { SourceMonitor } from './SourceMonitor';
import { useCachedMediaPreview } from './mediaPreviewCache';

function Shot({ asset, open }: { asset: Asset; open: () => void }) {
  const preview = useCachedMediaPreview(asset);
  const Icon = asset.kind === 'scene3d' ? Box : asset.kind === 'audio' ? Music2 : Film;
  return (
    <button
      type="button"
      title={asset.name}
      aria-label={'View source ' + asset.name}
      draggable
      onDragStart={(e) => e.dataTransfer.setData('application/studiocut-asset', asset.id)}
      onClick={open}
    >
      {preview.image ? <img alt="" src={preview.image} /> : <Icon size={18} />}
      <span>
        {asset.name}
        <small>
          {asset.bin || asset.kind} · {asset.duration === null ? 'Still' : asset.duration.toFixed(1) + ' s'}
        </small>
      </span>
    </button>
  );
}
export function QuickBin() {
  const project = useProject((s) => s.project)!;
  const [query, setQuery] = useState('');
  const [selected, select] = useState('');
  const [limit, setLimit] = useState(24);
  const asset = project.assets.find((a) => a.id === selected);
  const visible = project.assets.filter((a) =>
    (a.name + ' ' + a.bin).toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <aside className="media-dock" aria-label="Source bin">
        <header>
          <b>Sources · {project.assets.length}</b>
          <a href={studioHref(project.id, 'media')}>Manage</a>
        </header>
        <input
          type="search"
          placeholder="Find footage…"
          aria-label="Find footage"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(24);
          }}
        />
        {visible.slice(0, limit).map((a) => (
          <Shot
            asset={a}
            key={a.id}
            open={() => {
              if (a.kind === 'scene3d') location.hash = studioHref(project.id, 'finish', 'scene3d');
              else select(a.id);
            }}
          />
        ))}
        {!visible.length && <p>{query ? 'No matching sources' : 'Add footage from Media to start.'}</p>}
        {visible.length > limit && <button onClick={() => setLimit(limit + 24)}>Show more</button>}
      </aside>
      {asset && <SourceMonitor asset={asset} close={() => select('')} />}
    </>
  );
}
