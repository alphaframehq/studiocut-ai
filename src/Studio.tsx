import { useShallow } from 'zustand/react/shallow';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AudioLines,
  Captions,
  Film,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  FolderOpen,
  GalleryVerticalEnd,
  Monitor,
  Plus,
  ScanLine,
  SlidersHorizontal,
  Sparkles,
  Unplug,
  Workflow,
} from 'lucide-react';
import { native, useProject } from './store';
import { getRecentProjects } from './preferences';
import { MediaLibrary } from './MediaLibrary';
import { Timeline } from './TimelinePanel';
import { Preview } from './Preview';
import { AnalysisPanel } from './AnalysisPanel';
import { DirectorPanel } from './DirectorPanel';
import { FinishingPanel } from './FinishingPanel';
import { McpPanel } from './McpPanel';
import { ApiConnectionsPanel } from './ApiConnectionsPanel';
import { ScopesPanel } from './ScopesPanel';
import { AudioMixer } from './AudioMixer';
import { ProxyToggle } from './ProxyToggle';
import { SequenceReview } from './SequenceReview';
import { SetupCheck } from './SetupCheck';

const tools = [
  ['media', 'Media', Film, MediaLibrary],
  ['director', 'AI Director', Sparkles, DirectorPanel],
  ['analysis', 'Analysis', Captions, AnalysisPanel],
  ['inspector', 'Inspector', SlidersHorizontal, FinishingPanel],
  ['audio', 'Mixer', AudioLines, AudioMixer],
  ['scopes', 'Scopes', ScanLine, ScopesPanel],
  ['review', 'Review', ListChecks, SequenceReview],
  ['proxies', 'Proxies', GalleryVerticalEnd, ProxyToggle],
  ['connections', 'APIs', Unplug, ApiConnectionsPanel],
  ['mcp', 'MCP', Workflow, McpPanel],
] as const;
export type Tool = (typeof tools)[number][0];
export function currentRoute(): Tool | 'projects' {
  const id = location.hash.slice(2);
  return tools.find(([key]) => key === id)?.[0] ?? 'projects';
}

export function Projects({
  create,
  open,
  recent,
}: {
  create: (format: string) => void;
  open: () => void;
  recent: (path: string) => void;
}) {
  const { project, busy, autosaving, saved } = useProject(
    useShallow(({ project, busy, autosaving, saved }) => ({ project, busy, autosaving, saved })),
  );
  const files = native ? getRecentProjects() : [];
  const disabled = busy || autosaving;
  return (
    <main className="projects">
      <div className="project-intro">
        <div>
          <span className="kicker">{native ? 'Desktop studio' : 'Browser preview'}</span>
          <h1>Projects</h1>
        </div>
        <button className="button secondary" onClick={open} disabled={disabled}>
          <FolderOpen size={16} />
          Open project
        </button>
      </div>
      <section className="new-canvas" aria-label="Create a project">
        <div>
          <h2>Start a new edit</h2>
          <p>Choose a canvas size and frame rate. You can import footage after creating your project.</p>
          <button className="button primary" disabled={disabled} onClick={() => create('1920x1080')}>
            <Plus size={18} />
            New project
          </button>
        </div>
        <div className="cut-art" aria-hidden="true">
          <div className="cut-ruler" />
          <div className="cut-strip" />
          <div className="cut-strip" />
          <div className="wave-strip">
            {Array.from({ length: 84 }, (_, i) => (
              <i
                key={i}
                style={{ height: 16 + 80 * Math.abs(Math.sin(i * 0.47) * Math.cos(i * 0.088)) + '%' }}
              />
            ))}
          </div>
        </div>
      </section>
      <div className="canvas-options">
        {(
          [
            ['Landscape', '1920x1080', '16 / 9'],
            ['Portrait', '1080x1920', '9 / 16'],
            ['Square', '1080x1080', '1'],
            ['4K', '3840x2160', '16 / 9'],
          ] as const
        ).map(([title, format, aspect]) => (
          <button key={format} disabled={disabled} onClick={() => create(format)}>
            <span>
              <i style={{ aspectRatio: aspect }} />
            </span>
            <div>
              <strong>{title}</strong>
              <small>{format.replace('x', ' × ')}</small>
            </div>
            <Plus size={16} />
          </button>
        ))}
      </div>
      {project && (
        <a className="project-row resume" href="#/media">
          <Film size={20} />
          <div>
            <small>Current session · {saved ? 'Saved' : 'Unsaved changes'}</small>
            <strong>{project.name}</strong>
          </div>
          Resume edit →
        </a>
      )}
      {native ? (
        <>
          <h2>Recent projects</h2>
          {files.length ? (
            files.map((r) => (
              <button className="project-row" key={r.path} disabled={disabled} onClick={() => recent(r.path)}>
                <Film size={18} />
                <div>
                  <strong>{r.name}</strong>
                  <small title={r.path}>{r.path}</small>
                </div>
                <time>{new Date(r.openedAt).toLocaleDateString()}</time>
              </button>
            ))
          ) : (
            <p>Saved projects will appear here.</p>
          )}
          <SetupCheck />
        </>
      ) : (
        <p className="browser-hint">
          <Monitor size={18} />
          Import short clips or open a .studiocut file. Use the desktop app for FFmpeg, AI model requests and
          export.
        </p>
      )}
    </main>
  );
}

function Dock({ tool }: { tool: Tool }) {
  const selected = useProject((s) => s.selected);
  const active = tool === 'media' ? (selected ? 'inspector' : 'review') : tool;
  const [seen, setSeen] = useState<Set<Tool>>(() => new Set());
  useEffect(() => {
    setSeen((prev) => (prev.has(active) ? prev : new Set(prev).add(active)));
  }, [active]);
  return (
    <aside className="dock tool-dock" aria-label="Editing panel">
      {tools.map(([id, , , Panel]) => {
        if (id === 'media' || (active !== id && (!seen.has(id) || id === 'scopes'))) return null;
        return (
          <div key={id} hidden={active !== id} className="dock-panel">
            {tool === 'media' && !selected && id === 'review' && (
              <div className="assistant-start">
                <Sparkles size={19} />
                <h2>AI Director</h2>
                <p>Arrange your takes, choose the editing team and review the cut before applying it.</p>
                <a href="#/director">Open Director →</a>
              </div>
            )}
            <Panel />
            {id === 'director' && <a href="#/connections">Manage API connections →</a>}
            {tool !== 'media' && <a href="#/media">Back to media →</a>}
          </div>
        );
      })}
    </aside>
  );
}
function ProjectInfo() {
  const p = useProject((s) => s.project);
  if (!p) return null;
  return (
    <details className="project-info">
      <summary>Project details</summary>
      <p>
        {p.settings.width} × {p.settings.height} · {p.settings.fps} fps · 48 kHz
      </p>
      <p>
        {p.assets.length} media files · {p.tracks.length} tracks ·{' '}
        {p.tracks.reduce((sum, t) => sum + t.clips.length, 0)} clips
      </p>
      <p>Project format v{p.schemaVersion} · 50 undo steps per session</p>
    </details>
  );
}

export function Studio({ tool }: { tool: Tool }) {
  const [height, setHeight] = useState(39);
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(true);
  const [wide, setWide] = useState(() => matchMedia('(min-width: 1150px)').matches);
  useEffect(() => {
    const query = matchMedia('(min-width: 1150px)');
    const update = () => setWide(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (tool === 'media') setLeft(true);
    else setRight(true);
  }, [tool]);
  const showLeft = wide ? left : tool === 'media';
  const showRight = wide ? right : tool !== 'media';
  const stage = useRef<HTMLDivElement>(null);
  const resize = (value: number) => setHeight(Math.min(64, Math.max(25, value)));
  return (
    <main className="studio">
      <nav className="tool-nav" aria-label="Editing tools">
        {tools.map(([id, label, Icon]) => (
          <a
            key={id}
            href={'#/' + id}
            onClick={() => (id === 'media' ? setLeft(true) : setRight(true))}
            aria-current={tool === id ? 'page' : undefined}
          >
            <Icon size={18} />
            {label}
          </a>
        ))}
        {wide && (
          <div className="dock-switches">
            <button
              className="icon-button"
              aria-label="Media panel"
              title="Show or hide media"
              aria-pressed={left}
              onClick={() => setLeft(!left)}
            >
              {left ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
            </button>
            <button
              className="icon-button"
              aria-label="Editing panel"
              title="Show or hide editing panel"
              aria-pressed={right}
              onClick={() => setRight(!right)}
            >
              {right ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
            </button>
          </div>
        )}
      </nav>
      <div className="stage" ref={stage} style={{ '--timeline-size': height + '%' } as CSSProperties}>
        <div className="workspace-top" data-wide={wide} data-left={showLeft} data-right={showRight}>
          <aside className="dock media-dock" hidden={!showLeft} aria-label="Media library">
            <div className="dock-panel">
              <MediaLibrary />
              <ProjectInfo />
            </div>
          </aside>
          <Preview />
          <div className="tool-slot" hidden={!showRight}>
            <Dock tool={tool} />
          </div>
        </div>
        <div
          className="panel-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Timeline height"
          aria-valuenow={height}
          aria-valuemin={25}
          aria-valuemax={64}
          tabIndex={0}
          onDoubleClick={() => resize(39)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              resize(height + (e.key === 'ArrowUp' ? 5 : -5));
            }
          }}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const rect = stage.current!.getBoundingClientRect();
            resize(Math.round((100 * (rect.bottom - e.clientY)) / rect.height));
          }}
        />
        <Timeline />
      </div>
    </main>
  );
}
